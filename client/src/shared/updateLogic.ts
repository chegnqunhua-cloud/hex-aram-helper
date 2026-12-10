import type { ManifestData } from './types.ts'

function parseNumericSegments(raw: string, stripLeadingV = false): number[] {
  let cleaned = (raw ?? '').trim()
  if (stripLeadingV) cleaned = cleaned.replace(/^[vV]/, '')
  const core = cleaned.split(/[-+]/)[0] ?? ''
  if (!core) return [0]
  return core.split('.').map((part) => {
    const n = Number.parseInt(part, 10)
    return Number.isFinite(n) && n >= 0 ? n : 0
  })
}

function compareSegments(a: number[], b: number[]): -1 | 0 | 1 {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av < bv) return -1
    if (av > bv) return 1
  }
  return 0
}

/**
 * 语义化版本比较（支持 `0.1.0` / `v0.2.0` / `0.2.0-rc1`）。
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  return compareSegments(parseNumericSegments(a, true), parseNumericSegments(b, true))
}

/**
 * 游戏补丁号比较（`16.9` < `16.23` < `16.24`），避免字符串字典序把 16.9 排在 16.23 前面。
 */
export function comparePatch(a: string, b: string): -1 | 0 | 1 {
  return compareSegments(parseNumericSegments(a, false), parseNumericSegments(b, false))
}

/**
 * 清单中的文件名白名单校验：防路径穿越与特殊字符。
 */
export function isSafeManifestFilename(name: unknown): name is string {
  if (typeof name !== 'string') return false
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(name)) return false
  if (name.includes('..') || name === '.') return false
  return true
}

function isValidSha256(val: unknown): val is string {
  return typeof val === 'string' && /^[a-f0-9]{64}$/i.test(val)
}

/**
 * 更新源 URL 安全约束：正式源仅允许 HTTPS；本地联调与自动化测试允许 `http://127.0.0.1` / `localhost`。
 */
export function isAllowedUpdateUrl(rawUrl: string): boolean {
  const trimmed = (rawUrl ?? '').trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:') return true
    if (parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase()
      return host === '127.0.0.1' || host === 'localhost'
    }
    return false
  } catch {
    return false
  }
}

/**
 * 外部下载页链接约束：交给 `shell.openExternal` 的链接只允许 `https://`。
 */
export function isAllowedDownloadUrl(rawUrl: string): boolean {
  const trimmed = (rawUrl ?? '').trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function validateRemoteManifest(
  raw: unknown
): { ok: true; manifest: ManifestData } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '远端 manifest 格式无效（非 JSON 对象）' }
  }
  const m = raw as Partial<ManifestData>
  if (typeof m.default_patch !== 'string' || !m.default_patch.trim()) {
    return { ok: false, error: '远端 manifest 缺少 default_patch' }
  }
  const patchEntry = m.patches?.[m.default_patch]
  if (!patchEntry || !isSafeManifestFilename(patchEntry.bundle) || !isValidSha256(patchEntry.sha256)) {
    return { ok: false, error: `远端 manifest 缺少有效的 patches[${m.default_patch}] 条目或 sha256` }
  }
  if (!m.aliases || !isSafeManifestFilename(m.aliases.file) || !isValidSha256(m.aliases.sha256)) {
    return { ok: false, error: '远端 manifest 缺少有效的 aliases 校验信息' }
  }
  if (m.item_rules) {
    if (
      !isSafeManifestFilename(m.item_rules.file) ||
      !isValidSha256(m.item_rules.sha256) ||
      typeof m.item_rules.patch !== 'string'
    ) {
      return { ok: false, error: '远端 manifest 中的 item_rules 元信息格式无效' }
    }
  }
  return { ok: true, manifest: m as ManifestData }
}

export interface UpdatePlanInput {
  currentClientVersion: string
  currentBundlePatch: string
  currentBundleSha256: string
  currentAliasesSha256: string
  currentRulesSha256: string | null
  remoteManifest: ManifestData
}

export interface UpdateDecision {
  clientUpdateAvailable: boolean
  clientIncompatible: boolean
  latestClientVersion: string
  minClientVersion: string
  clientDownloadUrl: string | null
  remotePatch: string
  remoteDataCutoff?: string
  dataUpdateAvailable: boolean
  dataBlockedByClientVersion: boolean
  remoteRulesApplicable: boolean
}

/**
 * 计算客户端更新与数据包热更策略（纯函数，便于单测全覆盖）。
 */
export function evaluateUpdatePlan(input: UpdatePlanInput): UpdateDecision {
  const { remoteManifest } = input
  const latestClientVersion = (remoteManifest.latest_client_version ?? '').trim()
  const minClientVersion = (remoteManifest.min_client_version ?? '').trim()

  const clientUpdateAvailable =
    Boolean(latestClientVersion) && compareSemver(latestClientVersion, input.currentClientVersion) > 0
  const clientIncompatible =
    Boolean(minClientVersion) && compareSemver(input.currentClientVersion, minClientVersion) < 0

  const rawDl = remoteManifest.client_download_url?.trim() ?? ''
  const clientDownloadUrl = rawDl && isAllowedDownloadUrl(rawDl) ? rawDl : null

  const remotePatch = remoteManifest.default_patch.trim()
  const patchCmp = comparePatch(remotePatch, input.currentBundlePatch)
  const patchInfo = remoteManifest.patches[remotePatch]
  const remoteRulesApplicable = Boolean(
    remoteManifest.item_rules && remoteManifest.item_rules.patch === remotePatch
  )

  let hasDataDiff = false
  if (patchCmp > 0) {
    hasDataDiff = true
  } else if (patchCmp === 0) {
    const bundleDiff = patchInfo.sha256.toLowerCase() !== input.currentBundleSha256.toLowerCase()
    const aliasesDiff = remoteManifest.aliases.sha256.toLowerCase() !== input.currentAliasesSha256.toLowerCase()
    const rulesDiff =
      remoteRulesApplicable &&
      remoteManifest.item_rules!.sha256.toLowerCase() !== (input.currentRulesSha256 ?? '').toLowerCase()
    hasDataDiff = bundleDiff || aliasesDiff || rulesDiff
  }

  return {
    clientUpdateAvailable,
    clientIncompatible,
    latestClientVersion,
    minClientVersion,
    clientDownloadUrl,
    remotePatch,
    remoteDataCutoff: remoteManifest.data_cutoff ?? remoteManifest.generated_at?.slice(0, 10),
    dataUpdateAvailable: clientIncompatible ? false : hasDataDiff,
    dataBlockedByClientVersion: clientIncompatible,
    remoteRulesApplicable
  }
}

/** 数据年龄提示阈值：一周提醒、两周告警（一个常规补丁周期约 14 天） */
export const DATA_AGE_WARN_DAYS = 7
export const DATA_AGE_ALERT_DAYS = 14

/**
 * 数据截止时间的取值优先级：bundle 的完整 ISO（上游 snapshot_at，最准）
 * → manifest 的日期（老包只有这个）→ bundle.generated_at 的日期（构建戳，纯兜底）。
 *
 * 单独抽出来是因为旧包的 bundle.data_cutoff 是 undefined，直接读会让诊断里整条消失。
 */
export function pickDataCutoff(
  bundleCutoff: string | null | undefined,
  manifestCutoff: string | null | undefined,
  bundleGeneratedAt: string | null | undefined
): string | undefined {
  const fromBundle = (bundleCutoff ?? '').trim()
  if (fromBundle) return fromBundle
  const fromManifest = (manifestCutoff ?? '').trim()
  if (fromManifest) return fromManifest
  const generated = (bundleGeneratedAt ?? '').trim()
  return generated ? generated.slice(0, 10) : undefined
}

export interface DataAgeInfo {
  /** 距数据截止的整天数（向下取整，最小 1） */
  days: number
  tone: '' | 'gold' | 'red'
  dot: 'ok' | 'warn'
  text: string
}

/**
 * 把数据截止时间折算成"N 天前"与告警色。
 *
 * 入参必须是**数据截止时间**（bundle.data_cutoff，来自上游 meta.snapshot_at），
 * 不能是 generated_at：后者是产物构建戳，CI 每次空缓存重下所以恒为当天，
 * 用它算出来的天数永远接近 0，7 天/14 天两档永远不会触发（等于没有告警）。
 *
 * 纯函数并显式收 now，是为了让回归用例能钉死某个"现在"，否则用例会随日期自己变红。
 */
export function describeDataAge(
  iso: string | undefined | null,
  patchLabel: string,
  now: number = Date.now()
): DataAgeInfo | null {
  if (!iso) return null
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return null
  const days = Math.floor((now - t) / 86_400_000)
  // 未来时间（时钟回拨/数据包时间超前）不报警，宁可不显示也别误导
  if (days <= 0) return null
  return {
    days,
    text: `数据 ${days} 天前（${patchLabel || '-'}）`,
    tone: days >= DATA_AGE_ALERT_DAYS ? 'red' : days >= DATA_AGE_WARN_DAYS ? 'gold' : '',
    dot: days >= DATA_AGE_WARN_DAYS ? 'warn' : 'ok'
  }
}

