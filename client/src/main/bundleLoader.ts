import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import type { BundleData, ItemRules, ManifestData } from '../shared/types'
import { comparePatch, compareSemver, pickDataCutoff } from '../shared/updateLogic'
import { logWarn } from './logger'

export interface LoadedSnapshot {
  manifest: ManifestData
  bundle: BundleData
  aliases: Record<string, string | string[]>
  verified: boolean
  bundleBytes: number
  snapshotDir: string
  snapshotSource: 'hot_cache' | 'bundled'
  bundleSha256: string
  aliasesSha256: string
  rulesSha256: string | null
  dataCutoff?: string
  /** 规则表状态：ok=已加载并与 Patch 一致；missing=文件缺失；patch_mismatch=版本不符已停用；sha_mismatch=校验失败已停用；read_error=读取失败已降级 */
  rulesState: 'ok' | 'missing' | 'patch_mismatch' | 'sha_mismatch' | 'read_error'
  rulesVersion: string | null
}

export function getHotCacheDir(): string {
  return join(app.getPath('userData'), 'data-cache')
}

function resolveSnapshotDir(): string {
  const candidates = [
    join(app.getAppPath(), 'snapshots'),
    join(process.resourcesPath ?? '', 'snapshots'),
    join(__dirname, '../../snapshots')
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'manifest.json'))) {
      return dir
    }
  }
  throw new Error(`Offline snapshot directory not found. Tried: ${candidates.join(', ')}`)
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export function loadSnapshotFromDir(snapshotDir: string, snapshotSource: 'hot_cache' | 'bundled'): LoadedSnapshot {
  const manifest = JSON.parse(readFileSync(join(snapshotDir, 'manifest.json'), 'utf-8')) as ManifestData
  const patch = manifest.default_patch
  const patchInfo = manifest.patches[patch]
  if (!patchInfo) {
    throw new Error(`Patch ${patch} missing in manifest.json`)
  }

  const bundleBuf = readFileSync(join(snapshotDir, patchInfo.bundle))
  const aliasesBuf = readFileSync(join(snapshotDir, manifest.aliases.file))

  const actualBundleSha = sha256(bundleBuf)
  const actualAliasesSha = sha256(aliasesBuf)
  const bundleVerified = actualBundleSha === patchInfo.sha256.toLowerCase()
  const aliasesVerified = actualAliasesSha === manifest.aliases.sha256.toLowerCase()
  const bundle = JSON.parse(bundleBuf.toString('utf-8')) as BundleData

  // 规则表是可选增强件：缺失或版本不符时只降级、不阻断启动（对齐"无证据就安全回退"的原则）
  let rulesState: LoadedSnapshot['rulesState'] = 'missing'
  let rulesVersion: string | null = null
  let rulesSha256: string | null = null
  const rulesMeta = manifest.item_rules
  if (rulesMeta) {
    const rulesPath = join(snapshotDir, rulesMeta.file)
    if (!existsSync(rulesPath)) {
      rulesState = 'missing'
    } else {
      // 规则表是可选增强件：读失败/解析失败只降级，绝不阻断启动。
      // 以前这里 readFileSync + JSON.parse 裸调，文件被占用或内容损坏会直接抛到
      // 应用启动链路，整个客户端打不开。
      try {
        const rulesBuf = readFileSync(rulesPath)
        const actualRulesSha = sha256(rulesBuf)
        if (actualRulesSha !== rulesMeta.sha256.toLowerCase()) {
          rulesState = 'sha_mismatch'
        } else {
          const rules = JSON.parse(rulesBuf.toString('utf-8')) as ItemRules
          if (rules.patch !== patch) {
            rulesState = 'patch_mismatch'
          } else if (!rules.schema_version || rules.schema_version > 1) {
            rulesState = 'patch_mismatch'
          } else {
            bundle.item_rules = rules
            rulesState = 'ok'
            rulesVersion = rules.rules_version ?? null
            rulesSha256 = actualRulesSha
          }
        }
      } catch (err) {
        rulesState = 'read_error'
        logWarn('bundle', 'item_rules 读取失败，按无规则表降级', {
          file: rulesMeta.file,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
  }

  return {
    manifest,
    bundle,
    aliases: JSON.parse(aliasesBuf.toString('utf-8')) as Record<string, string | string[]>,
    verified: bundleVerified && aliasesVerified,
    bundleBytes: bundleBuf.length,
    snapshotDir,
    snapshotSource,
    bundleSha256: actualBundleSha,
    aliasesSha256: actualAliasesSha,
    rulesSha256,
    // 数据截止优先级：bundle 里的完整 ISO（上游 snapshot_at，最准）→ manifest 的日期（老包）
    // → bundle.generated_at（构建戳，仅兜底）。旧包没有 bundle.data_cutoff，不能直接读空。
    dataCutoff: pickDataCutoff(bundle.data_cutoff, manifest.data_cutoff, bundle.generated_at),
    rulesState,
    rulesVersion
  }
}

export function loadOfflineSnapshot(): LoadedSnapshot {
  const bundled = loadSnapshotFromDir(resolveSnapshotDir(), 'bundled')
  const hotDir = getHotCacheDir()
  if (existsSync(join(hotDir, 'manifest.json'))) {
    try {
      const hot = loadSnapshotFromDir(hotDir, 'hot_cache')
      const minVerOk =
        !hot.manifest.min_client_version ||
        compareSemver(app.getVersion(), hot.manifest.min_client_version) >= 0
      const patchNotStale = comparePatch(hot.bundle.patch, bundled.bundle.patch) >= 0
      if (hot.verified && minVerOk && patchNotStale) {
        return hot
      }
      logWarn('bundle', '热更新缓存未启用，已自动回退随包快照', {
        verified: hot.verified,
        minVerOk,
        hotPatch: hot.bundle.patch,
        bundledPatch: bundled.bundle.patch
      })
    } catch (err) {
      logWarn('bundle', '读取热更新缓存失败，已自动回退随包快照', {
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }
  return bundled
}
