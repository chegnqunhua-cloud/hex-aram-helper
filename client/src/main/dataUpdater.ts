import { createHash } from 'crypto'
import { mkdirSync, renameSync, writeFileSync } from 'fs'
import http from 'http'
import https from 'https'
import { join } from 'path'
import type { BundleData, ItemRules, ManifestData, UpdateCheckResult } from '../shared/types.ts'
import { evaluateUpdatePlan, isAllowedUpdateUrl, validateRemoteManifest } from '../shared/updateLogic.ts'

export interface CheckUpdatesOptions {
  manifestUrl: string
  cacheDir: string
  currentClientVersion: string
  currentBundlePatch: string
  currentBundleSha256: string
  currentAliasesSha256: string
  currentRulesSha256: string | null
  timeoutMs?: number
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export function fetchBufferSafe(
  url: string,
  opts?: { timeoutMs?: number; maxBytes?: number; maxRedirects?: number; _redirects?: number }
): Promise<Buffer> {
  const timeoutMs = opts?.timeoutMs ?? 10_000
  const maxBytes = opts?.maxBytes ?? 2 * 1024 * 1024
  const maxRedirects = opts?.maxRedirects ?? 3
  const redirects = opts?._redirects ?? 0

  if (!isAllowedUpdateUrl(url)) {
    return Promise.reject(new Error(`不允许的更新协议或地址：${url}`))
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    return Promise.reject(new Error(`无效的 URL：${url}`))
  }

  return new Promise((resolve, reject) => {
    const transport = parsedUrl.protocol === 'http:' ? http : https
    const req = transport.get(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : parsedUrl.protocol === 'http:' ? 80 : 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        headers: { 'User-Agent': 'hex-aram-helper-updater/0.1' },
        timeout: timeoutMs
      },
      (res) => {
        const code = res.statusCode ?? 500
        if ((code === 301 || code === 302 || code === 303 || code === 307 || code === 308) && res.headers.location) {
          res.resume()
          if (redirects >= maxRedirects) {
            reject(new Error('更新请求重定向次数过多'))
            return
          }
          let nextUrl: string
          try {
            nextUrl = new URL(res.headers.location, url).toString()
          } catch {
            reject(new Error('更新重定向地址格式无效'))
            return
          }
          if (!isAllowedUpdateUrl(nextUrl)) {
            reject(new Error(`更新重定向目标不安全：${nextUrl}`))
            return
          }
          fetchBufferSafe(nextUrl, {
            timeoutMs,
            maxBytes,
            maxRedirects,
            _redirects: redirects + 1
          }).then(resolve, reject)
          return
        }

        if (code >= 400) {
          res.resume()
          reject(new Error(`HTTP ${code}`))
          return
        }

        const chunks: Buffer[] = []
        let totalBytes = 0
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length
          if (totalBytes > maxBytes) {
            req.destroy(new Error(`响应体超过 ${Math.round(maxBytes / 1024)} KB 限制`))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const out = Buffer.concat(chunks)
          if (out.length === 0) {
            reject(new Error('远端返回空响应'))
            return
          }
          resolve(out)
        })
        res.on('error', reject)
      }
    )

    req.on('timeout', () => {
      req.destroy(new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`))
    })
    req.on('error', reject)
  })
}

function writeAtomic(filePath: string, content: Buffer): void {
  const tmpPath = `${filePath}.tmp`
  writeFileSync(tmpPath, content)
  renameSync(tmpPath, filePath)
}

function nowTimeStr(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false })
}

export async function checkAndApplyUpdates(opts: CheckUpdatesOptions): Promise<UpdateCheckResult> {
  const checkedAt = nowTimeStr()
  const manifestUrl = opts.manifestUrl.trim()
  const baseResult: Omit<UpdateCheckResult, 'ok' | 'status' | 'message'> = {
    checkedAt,
    currentClientVersion: opts.currentClientVersion,
    clientUpdateAvailable: false,
    clientIncompatible: false,
    clientDownloadUrl: null,
    currentPatch: opts.currentBundlePatch,
    dataUpdated: false,
    dataBlockedByClientVersion: false
  }

  if (!manifestUrl) {
    return {
      ...baseResult,
      ok: false,
      status: 'not_configured',
      message: '尚未配置更新源（Manifest URL），可在下方「更新源配置」填写 manifest.json 地址'
    }
  }

  if (!isAllowedUpdateUrl(manifestUrl)) {
    return {
      ...baseResult,
      ok: false,
      status: 'error',
      message: '更新源地址无效：远程更新仅允许 HTTPS（本机测试允许 127.0.0.1 / localhost）'
    }
  }

  try {
    const manifestBuf = await fetchBufferSafe(manifestUrl, {
      timeoutMs: opts.timeoutMs ?? 10_000,
      maxBytes: 512 * 1024
    })
    const manifestRaw = JSON.parse(manifestBuf.toString('utf-8')) as unknown
    const valid = validateRemoteManifest(manifestRaw)
    if (!valid.ok) {
      return { ...baseResult, ok: false, status: 'error', message: valid.error }
    }
    const remoteManifest: ManifestData = valid.manifest
    const decision = evaluateUpdatePlan({
      currentClientVersion: opts.currentClientVersion,
      currentBundlePatch: opts.currentBundlePatch,
      currentBundleSha256: opts.currentBundleSha256,
      currentAliasesSha256: opts.currentAliasesSha256,
      currentRulesSha256: opts.currentRulesSha256,
      remoteManifest
    })

    const withMeta = {
      ...baseResult,
      latestClientVersion: decision.latestClientVersion || undefined,
      minClientVersion: decision.minClientVersion || undefined,
      clientUpdateAvailable: decision.clientUpdateAvailable,
      clientIncompatible: decision.clientIncompatible,
      clientDownloadUrl: decision.clientDownloadUrl,
      remotePatch: decision.remotePatch,
      remoteDataCutoff: decision.remoteDataCutoff
    }

    if (decision.clientIncompatible) {
      return {
        ...withMeta,
        ok: true,
        status: 'client_required',
        clientUpdateAvailable: true,
        dataBlockedByClientVersion: true,
        message: `新数据包 (Patch ${decision.remotePatch}) 需要客户端 v${decision.minClientVersion}+，已保留当前本地数据保活，请先下载新版客户端`
      }
    }

    if (decision.dataUpdateAvailable) {
      const patchEntry = remoteManifest.patches[decision.remotePatch]
      const bundleUrl = new URL(patchEntry.bundle, manifestUrl).toString()
      const aliasesUrl = new URL(remoteManifest.aliases.file, manifestUrl).toString()

      const [bundleBuf, aliasesBuf] = await Promise.all([
        fetchBufferSafe(bundleUrl, { timeoutMs: opts.timeoutMs ?? 15_000, maxBytes: 2 * 1024 * 1024 }),
        fetchBufferSafe(aliasesUrl, { timeoutMs: opts.timeoutMs ?? 10_000, maxBytes: 512 * 1024 })
      ])

      if (sha256Hex(bundleBuf) !== patchEntry.sha256.toLowerCase()) {
        throw new Error(`数据包 ${patchEntry.bundle} SHA-256 校验失败，已中止更新`)
      }
      if (sha256Hex(aliasesBuf) !== remoteManifest.aliases.sha256.toLowerCase()) {
        throw new Error(`别名表 ${remoteManifest.aliases.file} SHA-256 校验失败，已中止更新`)
      }

      const parsedBundle = JSON.parse(bundleBuf.toString('utf-8')) as Partial<BundleData>
      if (
        parsedBundle.patch !== decision.remotePatch ||
        !parsedBundle.heroes ||
        Object.keys(parsedBundle.heroes).length === 0 ||
        !parsedBundle.augments ||
        Object.keys(parsedBundle.augments).length === 0
      ) {
        throw new Error(`数据包内容结构异常或 patch 不匹配 (${parsedBundle.patch ?? 'empty'})`)
      }
      const parsedAliases = JSON.parse(aliasesBuf.toString('utf-8')) as unknown
      if (!parsedAliases || typeof parsedAliases !== 'object' || Array.isArray(parsedAliases)) {
        throw new Error('别名表 JSON 结构无效')
      }

      let rulesBuf: Buffer | null = null
      let rulesFileName: string | null = null
      if (decision.remoteRulesApplicable && remoteManifest.item_rules) {
        rulesFileName = remoteManifest.item_rules.file
        const rulesUrl = new URL(rulesFileName, manifestUrl).toString()
        const candBuf = await fetchBufferSafe(rulesUrl, {
          timeoutMs: opts.timeoutMs ?? 10_000,
          maxBytes: 512 * 1024
        })
        if (sha256Hex(candBuf) !== remoteManifest.item_rules.sha256.toLowerCase()) {
          throw new Error(`规则表 ${rulesFileName} SHA-256 校验失败，已中止更新`)
        }
        const parsedRules = JSON.parse(candBuf.toString('utf-8')) as Partial<ItemRules>
        if (parsedRules.patch !== decision.remotePatch || !parsedRules.schema_version || parsedRules.schema_version > 1) {
          throw new Error(`规则表版本不匹配或 schema 不兼容`)
        }
        rulesBuf = candBuf
      }

      // 全部下载并校验通过后再原子落盘；manifest.json 放最后提交，保证崩溃也不会读到半截包
      mkdirSync(opts.cacheDir, { recursive: true })
      writeAtomic(join(opts.cacheDir, patchEntry.bundle), bundleBuf)
      writeAtomic(join(opts.cacheDir, remoteManifest.aliases.file), aliasesBuf)
      if (rulesBuf && rulesFileName) {
        writeAtomic(join(opts.cacheDir, rulesFileName), rulesBuf)
      }
      writeAtomic(join(opts.cacheDir, 'manifest.json'), Buffer.from(JSON.stringify(remoteManifest, null, 2), 'utf-8'))

      const clientSuffix = decision.clientUpdateAvailable
        ? `；同时发现新版客户端 v${decision.latestClientVersion}`
        : ''
      return {
        ...withMeta,
        ok: true,
        status: 'data_updated',
        dataUpdated: true,
        rulesUpdated: Boolean(rulesBuf),
        message: `数据包已热更新至 Patch ${decision.remotePatch}${decision.remoteDataCutoff ? `（截止 ${decision.remoteDataCutoff}）` : ''} 并立即生效${clientSuffix}`
      }
    }

    if (decision.clientUpdateAvailable) {
      return {
        ...withMeta,
        ok: true,
        status: 'client_update_available',
        message: `数据包已最新（Patch ${opts.currentBundlePatch}）；发现新版客户端 v${decision.latestClientVersion}`
      }
    }

    return {
      ...withMeta,
      ok: true,
      status: 'up_to_date',
      message: `数据包 (Patch ${opts.currentBundlePatch}) 与客户端 (v${opts.currentClientVersion}) 均已是最新版本`
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ...baseResult,
      ok: false,
      status: 'error',
      message: `检查更新失败（已继续使用当前本地数据包）：${msg}`
    }
  }
}
