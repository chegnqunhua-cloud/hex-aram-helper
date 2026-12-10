import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, extname, join, resolve } from 'path'
import { app, dialog, ipcMain, nativeImage, protocol, shell } from 'electron'
import { buildShopAdvice, getAdvisorMetrics, resetRecommendationFatigue, shouldAutoShowShopStrip } from '../shared/buildAdvisor'
import { deriveLocalDamageProfiles, type LocalDamageSample } from '../shared/damageProfile'
import { buildChampSelectAdvice } from '../shared/champSelectAdvisor'
import { decideLiveTransition } from '../shared/liveState'
import {
  evaluateAugmentSlots,
  getAugmentCatalogIndex,
  getHeroCatalogSummary,
  pickDistinctSimIds,
  resolveHeroIdFromLive
} from '../shared/scoring'
import type {
  AiCoachConfig,
  AppDiagnostics,
  AugmentCatalogRow,
  CalibrationProfile,
  CatalogHeroRow,
  DamageFieldProbe,
  ChampSelectAdvicePayload,
  CloudSyncResult,
  FreezeCapturePayload,
  HeroCatalogSummary,
  HistoryOverviewPayload,
  LiveGameSummary,
  MatchPlayerDigest,
  MatchRecord,
  MatchRoundSnapshot,
  OverlayPayload,
  SelectedAugmentRef,
  ShopAdvicePayload,
  UiSettings,
  UpdateCheckResult
} from '../shared/types'
import { isAllowedDownloadUrl, isAllowedUpdateUrl } from '../shared/updateLogic'
import {
  buildHistoryReviewPrompt,
  buildSingleMatchPrompt,
  diagnoseMatchCounters,
  enrichMatchRecordMetrics,
  summarizeMatchHistory
} from '../shared/matchReview'
import { callOpenAiCompatibleReview } from './aiCoach'
import { getHotCacheDir, loadOfflineSnapshot, loadSnapshotFromDir, type LoadedSnapshot } from './bundleLoader'
import { checkAndApplyUpdates } from './dataUpdater'
import { registerIconProtocol } from './iconCache'
import { fetchCloudGameDetailLcu, fetchPlayerProfileLcu, fetchSelfCloudKiwiMatchesLcu } from './lcuCloudClient'
import {
  getLcuAuthState,
  pollLcuReadOnly,
  pollLiveClient2999,
  requestLoopbackJson,
  setLocalClientLogger
} from './localClient'
import { initLogger, logError, logInfo, logWarn } from './logger'
import { MAX_RETAINED_MATCHES, MatchStore } from './matchStore'
import { OcrBridge, type OcrFrameResponse } from './ocrBridge'
import { acquireSingleInstanceLock, WindowManager } from './windowManager'

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'hex-asset',
    privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false }
  }
])

let snapshot: LoadedSnapshot
const winMgr = new WindowManager()
const ocrBridge = new OcrBridge()

let minimalMode = true
let currentHudScale = 100
let overlayOpacity = 0.96
let overlayScale = 1.0
const DEFAULT_UPDATE_MANIFEST_URL =
  'https://github.com/chegnqunhua-cloud/hex-aram-helper/releases/download/data-latest/manifest.json'

let uiTheme: 'light' | 'dark' = 'light'
let updateManifestUrl = process.env.HEX_UPDATE_MANIFEST_URL?.trim() || DEFAULT_UPDATE_MANIFEST_URL
let lastUpdateCheck: UpdateCheckResult | null = null
/** 上次启动自动热更检查的时间戳（ms）；0 表示本机还没自动检查过 */
let lastAutoUpdateCheckAt = 0
/** 自动检查的最小间隔：同一天反复开关客户端不必每次都打远端 */
const AUTO_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
/** 等 OCR sidecar 与首轮轮询起来之后再检查，避免和启动抢网络/抢快照重载 */
const AUTO_UPDATE_CHECK_DELAY_MS = 8000
let aiConfig: AiCoachConfig = {
  apiBaseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat'
}
let matchStore: MatchStore | null = null
/** 本地实测伤害画像（随对局记录增长，仅在记录变化时重算） */
let localDamageProfiles: Record<string, LocalDamageSample> | undefined


function refreshLocalDamageProfiles(): void {
  if (!matchStore) return
  try {
    const records = matchStore.loadRecords()
    const profiles = deriveLocalDamageProfiles(records)
    localDamageProfiles = Object.keys(profiles).length > 0 ? profiles : undefined
  } catch (err) {
    logWarn('history', 'Failed to derive local damage profiles', {
      error: err instanceof Error ? err.message : String(err)
    })
  }
}
let currentOverlay: OverlayPayload | null = null
let latestFrozenCapture: FreezeCapturePayload | null = null
let pollTimer: NodeJS.Timeout | null = null
let ocrTimer: NodeJS.Timeout | null = null
let isPolling = false
let isOcrScanning = false
let isQuitting = false
let liveFailStreak = 0
/** 连续没读到 in_kiwi 的 tick 数（含断连与 player_unknown），用于离开对局的防抖 */
let liveKiwiMissStreak = 0
let wasInKiwi = false
let lastLcuLogSig = ''
let lastLiveLogSig = ''
let lastAutoOcrSkipKey = ''
let lastAutoOcrSkipLogAt = 0
/** OCR 轮询连续失败次数：只用于日志节流，避免持续故障把 runtime.log 刷爆 */
let ocrTickFailStreak = 0
let autoScanPausedForCalibration = false
let dismissedShopTrigger: 'dead' | 'opening' | null = null
let dismissedChampSelect = false
let anchorAbsentStreak = 0
let selectedAugments: SelectedAugmentRef[] = []
let recentAugments: SelectedAugmentRef[] = []

interface ActiveMatchDraft {
  id: string
  startedAt: number
  durationSec: number
  heroId: string
  heroEn: string
  heroName: string
  heroTitle: string
  result: 'win' | 'loss' | 'unknown'
  kills: number
  deaths: number
  assists: number
  level: number
  finalGold: number
  unspentHighGoldDeaths: number
  countedDeathHighGold: boolean
  finalItemIds: string[]
  allies: MatchPlayerDigest[]
  enemies: MatchPlayerDigest[]
  roundsMap: Map<number, MatchRoundSnapshot>
}

let activeMatchDraft: ActiveMatchDraft | null = null
/** 买装面板会话序号：每次“进入死亡/开局买装”算一次新会话，用于推荐疲劳计数 */
let shopSessionSeq = 0
let lastShopTrigger: 'dead' | 'opening' | null = null

function toPlayerDigest(
  rawName: string,
  dispName: string,
  kills: number,
  deaths: number,
  assists: number,
  itemIds: string[],
  playerName?: string
): MatchPlayerDigest {
  const hid = resolveHeroIdFromLive(snapshot.bundle, rawName, dispName)
  const h = hid ? snapshot.bundle.heroes[hid] : undefined
  return {
    heroId: hid,
    en: h?.en ?? '',
    name: h?.n ?? (dispName || rawName || '未知英雄'),
    playerName: playerName || undefined,
    kills,
    deaths,
    assists,
    itemIds
  }
}

function updateActiveDraftFromLive(live: LiveGameSummary, heroId: string | null): void {
  if (!activeMatchDraft) return
  if (heroId && snapshot.bundle.heroes[heroId]) {
    const h = snapshot.bundle.heroes[heroId]
    activeMatchDraft.heroId = heroId
    activeMatchDraft.heroEn = h.en
    activeMatchDraft.heroName = h.n
    activeMatchDraft.heroTitle = h.t
  }
  activeMatchDraft.durationSec = Math.max(activeMatchDraft.durationSec, Math.round(live.gameTime))
  activeMatchDraft.level = Math.max(activeMatchDraft.level, live.activeLevel)
  activeMatchDraft.finalGold = Math.round(live.currentGold)
  if (live.myScores) {
    activeMatchDraft.kills = live.myScores.kills
    activeMatchDraft.deaths = live.myScores.deaths
    activeMatchDraft.assists = live.myScores.assists
  }
  if (live.ownedItemIds.length > 0 || activeMatchDraft.durationSec > 5) {
    activeMatchDraft.finalItemIds = [...live.ownedItemIds]
  }
  if (live.isDead) {
    if (!activeMatchDraft.countedDeathHighGold && live.currentGold >= 2500) {
      activeMatchDraft.unspentHighGoldDeaths += 1
      activeMatchDraft.countedDeathHighGold = true
    }
  } else {
    activeMatchDraft.countedDeathHighGold = false
  }
  if (live.gameResult === 'win' || live.gameResult === 'loss') {
    activeMatchDraft.result = live.gameResult
  }
  if (live.allies && live.allies.length > 0) {
    activeMatchDraft.allies = live.allies.map((a) =>
      toPlayerDigest(a.rawChampionName, a.championName, a.kills, a.deaths, a.assists, a.itemIds, a.playerName)
    )
  }
  if (live.enemies.length > 0) {
    activeMatchDraft.enemies = live.enemies.map((e) =>
      toPlayerDigest(e.rawChampionName, e.championName, e.kills ?? 0, e.deaths ?? 0, e.assists ?? 0, e.itemIds, e.playerName)
    )
  }
}

function syncPickedAugmentsIntoDraft(): void {
  if (!activeMatchDraft) return
  const pickedSet = new Map(selectedAugments.map((a) => [a.id, a]))
  for (const [roundNum, snap] of activeMatchDraft.roundsMap.entries()) {
    const matched = snap.offered.find((o) => o.id && pickedSet.has(o.id))
    activeMatchDraft.roundsMap.set(roundNum, {
      ...snap,
      pickedId: matched?.id ?? snap.pickedId ?? null,
      pickedName: matched?.name ?? snap.pickedName ?? null
    })
  }
}

/** 对局中从 gameflow session 读到的 gameId（结算时写进记录，便于与云同步按 gameId 对齐） */
let currentLiveGameId: number | null = null
/**
 * 用户手动取消勾选的强化 id：自动采集不能把它们又补回来，否则"取消"会被下一 tick 撤销。
 * 新局开始时清空（此时局内直读才是权威）。
 */
const manuallyDismissedAugments = new Set<string>()

/** bundle.augments 的键集合缓存（每 tick 新建 Set 没必要，构建 237 项） */
let knownAugmentIdSet: Set<string> | null = null

function getKnownAugmentIds(): Set<string> {
  if (!knownAugmentIdSet) knownAugmentIdSet = new Set(Object.keys(snapshot.bundle.augments))
  return knownAugmentIdSet
}

/**
 * 把局内直读到的已选强化并入 selectedAugments（P0-1 层 1）。
 *
 * 只做"增补"不做"覆盖"：手动勾选的内容不会被冲掉，重开新局时 selectedAugments 已在
 * 新局分支里清空。round 按累计数量顺推——已选强化只能增加，顺序即选择顺序。
 */
function syncLiveSelectedAugments(live: LiveGameSummary): void {
  if (!activeMatchDraft || !matchStats.active) return
  const ids = live.detectedAugmentIds ?? []
  if (ids.length === 0) return
  const have = new Set(selectedAugments.map((a) => a.id))
  const added: SelectedAugmentRef[] = []
  for (const id of ids) {
    if (have.has(id) || manuallyDismissedAugments.has(id)) continue
    const aug = snapshot.bundle.augments[id]
    if (!aug) continue
    have.add(id)
    added.push({
      id,
      name: aug.n,
      rarity: aug.r,
      round: selectedAugments.length + added.length + 1
    })
  }
  if (added.length === 0) return
  selectedAugments = [...selectedAugments, ...added]
  logInfo('match', 'Auto-detected picked augments from live client data', {
    added: added.map((a) => a.name).join(','),
    total: selectedAugments.length
  })
  syncPickedAugmentsIntoDraft()
  recomputeShopAndPush()
}

function recordOverlayIntoDraft(payload: OverlayPayload): void {
  if (!activeMatchDraft || payload.isSimulation || (payload.viewMode ?? 'augments') !== 'augments') return
  const pickedIds = new Set(selectedAugments.map((a) => a.id))
  const offered = payload.slots.map((s) => ({
    id: s.augmentId,
    name: s.name,
    rarity: s.rarity,
    verdict: s.verdict,
    deltaWinRate: s.deltaWinRate,
    isBest: s.isBest
  }))
  const matched = offered.find((o) => o.id && pickedIds.has(o.id))
  // 影子首推：只按相对增量排序（不看 lift 加权）。存下来是为了日后能用真实 pickedId
  // 检验"lift 加权是否真的比纯增量更准"——否则这套排序永远只是信仰。
  const altBest = [...offered].sort((a, b) => b.deltaWinRate - a.deltaWinRate)[0]
  activeMatchDraft.roundsMap.set(payload.round, {
    round: payload.round,
    offered,
    pickedId: matched?.id ?? null,
    pickedName: matched?.name ?? null,
    altBestId: altBest?.id ?? null
  })
}

/**
 * P0-3 伤害字段体检：拉最近一局详情，只取 stats 的【键名】。
 * 用来判定 `physicalDamageDealtToChampions` 到底存不存在——存在就修解析口径，
 * 不存在就把"本地实测"的文案撤掉，不继续假装有实测。
 */
async function probeDamageFields(): Promise<DamageFieldProbe> {
  const records = matchStore?.loadRecords() ?? []
  const target = records.find((r) => typeof r.gameId === 'number' && (r.gameId ?? 0) > 0)
  if (!target?.gameId) {
    return {
      ok: false,
      keys: [],
      hasPhysical: false,
      hasMagic: false,
      error: '本地还没有带 gameId 的对局：先打完一局并「同步云端战绩」再体检'
    }
  }
  const auth = await getLcuAuthState()
  if (!auth.ok) {
    return { ok: false, keys: [], hasPhysical: false, hasMagic: false, error: auth.error }
  }
  try {
    const res = await requestLoopbackJson(
      auth.port,
      `/lol-match-history/v1/games/${target.gameId}`,
      auth.authHeader,
      6000
    )
    const data = res.data as { participants?: Array<{ stats?: Record<string, unknown> }> }
    const parts = Array.isArray(data?.participants) ? data.participants : []
    const stats = parts.find((p) => p?.stats && Object.keys(p.stats).length > 0)?.stats ?? {}
    const keys = Object.keys(stats).sort()
    const phys = Number(stats.physicalDamageDealtToChampions)
    const magic = Number(stats.magicDamageDealtToChampions)
    const total = Number(stats.totalDamageDealtToChampions)
    const hasPhysical = Number.isFinite(phys)
    const hasMagic = Number.isFinite(magic)
    logInfo('diag', 'Damage field probe', {
      gameId: target.gameId,
      keyCount: keys.length,
      hasPhysical,
      hasMagic,
      keys: keys.join(',')
    })
    return {
      ok: true,
      gameId: target.gameId,
      keys,
      hasPhysical,
      hasMagic,
      ...(hasPhysical ? { physicalSample: phys } : {}),
      ...(hasMagic ? { magicSample: magic } : {}),
      ...(Number.isFinite(total) ? { totalSample: total } : {})
    }
  } catch (err) {
    return {
      ok: false,
      keys: [],
      hasPhysical: false,
      hasMagic: false,
      error: `读取对局详情失败：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

function buildHistoryOverview(): HistoryOverviewPayload {
  const records = (matchStore?.loadRecords() ?? []).map(enrichMatchRecordMetrics)
  return {
    records,
    summary: summarizeMatchHistory(records),
    maxRetained: MAX_RETAINED_MATCHES
  }
}

function finalizeAndSaveActiveMatch(reason: string): void {
  if (!activeMatchDraft || !matchStore) {
    activeMatchDraft = null
    return
  }
  const d = activeMatchDraft
  activeMatchDraft = null
  const enoughData = d.durationSec >= 90 || (d.roundsMap.size > 0 && d.durationSec >= 30)
  if (!d.heroId || !enoughData) return

  const rounds = Array.from(d.roundsMap.values()).sort((a, b) => a.round - b.round)
  const finalItemNames = d.finalItemIds
    .map((id) => snapshot.bundle.items[id]?.n ?? '')
    .filter(Boolean)
  const counterMissed = diagnoseMatchCounters(snapshot.bundle, d.heroId, d.finalItemIds, d.enemies)

  const record: MatchRecord = {
    id: d.id,
    ...(currentLiveGameId ? { gameId: currentLiveGameId } : {}),
    source: 'live2999',
    startedAt: d.startedAt,
    endedAt: Date.now(),
    durationSec: d.durationSec,
    patch: snapshot.bundle.patch,
    heroId: d.heroId,
    heroEn: d.heroEn,
    heroName: d.heroName,
    heroTitle: d.heroTitle,
    result: d.result,
    kills: d.kills,
    deaths: d.deaths,
    assists: d.assists,
    level: d.level,
    finalGold: d.finalGold,
    unspentHighGoldDeaths: d.unspentHighGoldDeaths,
    finalItemIds: d.finalItemIds,
    finalItemNames,
    allies: d.allies,
    enemies: d.enemies,
    rounds,
    selectedAugments: [...selectedAugments],
    counterMissed
  }
  const updated = matchStore.appendMatch(record)
  refreshLocalDamageProfiles()
  logInfo('history', 'Saved KIWI match record', {
    reason,
    hero: record.heroName,
    result: record.result,
    kda: `${record.kills}/${record.deaths}/${record.assists}`,
    rounds: record.rounds.length,
    totalRetained: updated.length
  })
  const enrichedUpdated = updated.map(enrichMatchRecordMetrics)
  winMgr.mainWindow?.webContents.send('history:updated', {
    records: enrichedUpdated,
    summary: summarizeMatchHistory(enrichedUpdated),
    maxRetained: MAX_RETAINED_MATCHES
  } satisfies HistoryOverviewPayload)
}

interface MatchTelemetry {
  active: boolean
  hero: string
  startedAt: number
  okFrames: number
  maxRound: number
  aliasUnmatched: number
  emptyText: number
  partialDrops: number
  detRuns: number
  autoCalibrations: number
  captureMs: number[]
  ocrMs: number[]
}

function createEmptyMatchStats(): MatchTelemetry {
  return {
    active: false,
    hero: '',
    startedAt: 0,
    okFrames: 0,
    maxRound: 0,
    aliasUnmatched: 0,
    emptyText: 0,
    partialDrops: 0,
    detRuns: 0,
    autoCalibrations: 0,
    captureMs: [],
    ocrMs: []
  }
}

let matchStats: MatchTelemetry = createEmptyMatchStats()

function calcAvgP95(nums: number[]): string {
  if (nums.length === 0) return 'n/a'
  const sorted = [...nums].sort((a, b) => a - b)
  const avg = sorted.reduce((acc, v) => acc + v, 0) / sorted.length
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
  return `avg=${Math.round(avg)}ms/p95=${Math.round(p95)}ms(n=${sorted.length})`
}

function flushMatchSummary(reason: string): void {
  if (!matchStats.active) return
  const durSec = Math.max(0, Math.round((Date.now() - matchStats.startedAt) / 1000))
  logInfo('summary', 'KIWI match telemetry summary', {
    reason,
    hero: matchStats.hero || 'unknown',
    durationSec: durSec,
    maxRound: matchStats.maxRound,
    okFrames: matchStats.okFrames,
    aliasUnmatched: matchStats.aliasUnmatched,
    emptyText: matchStats.emptyText,
    partialDrops: matchStats.partialDrops,
    detRuns: matchStats.detRuns,
    autoCalibrations: matchStats.autoCalibrations,
    capture: calcAvgP95(matchStats.captureMs),
    ocr: calcAvgP95(matchStats.ocrMs)
  })
  matchStats = createEmptyMatchStats()
}

let cachedDiagnostics: AppDiagnostics

function resolveLogDir(): string {
  const repoCandidate = resolve(app.getAppPath(), '..')
  if (existsSync(join(repoCandidate, 'ocr-worker')) || existsSync(join(repoCandidate, '启动助手.bat'))) {
    return join(repoCandidate, 'logs')
  }
  return join(app.getPath('userData'), 'logs')
}

function getSettingsPath(): string {
  return join(app.getPath('userData'), 'settings.json')
}

function loadUserSettings(): void {
  const p = getSettingsPath()
  if (!existsSync(p)) return
  try {
    const data = JSON.parse(readFileSync(p, 'utf-8')) as {
      hudScale?: unknown
      overlayOpacity?: unknown
      overlayScale?: unknown
      uiTheme?: unknown
      updateManifestUrl?: unknown
      lastAutoUpdateCheckAt?: unknown
      aiConfig?: Partial<AiCoachConfig>
    }
    const sc = Number(data.hudScale)
    if (Number.isFinite(sc) && sc >= 40 && sc <= 200) {
      currentHudScale = Math.round(sc)
    }
    const op = Number(data.overlayOpacity)
    if (Number.isFinite(op) && op >= 0.72 && op <= 1.0) {
      overlayOpacity = Math.round(op * 100) / 100
    }
    const os = Number(data.overlayScale)
    if (Number.isFinite(os) && os >= 0.85 && os <= 1.15) {
      overlayScale = Math.round(os * 100) / 100
    }
    if (data.uiTheme === 'dark' || data.uiTheme === 'light') {
      uiTheme = data.uiTheme
    }
    if (!process.env.HEX_UPDATE_MANIFEST_URL?.trim() && typeof data.updateManifestUrl === 'string') {
      updateManifestUrl = data.updateManifestUrl.trim()
    }
    const lastCheck = Number(data.lastAutoUpdateCheckAt)
    if (Number.isFinite(lastCheck) && lastCheck > 0 && lastCheck <= Date.now()) {
      lastAutoUpdateCheckAt = lastCheck
    }
    if (data.aiConfig && typeof data.aiConfig === 'object') {
      aiConfig = {
        apiBaseUrl: typeof data.aiConfig.apiBaseUrl === 'string' && data.aiConfig.apiBaseUrl.trim() ? data.aiConfig.apiBaseUrl.trim() : aiConfig.apiBaseUrl,
        apiKey: typeof data.aiConfig.apiKey === 'string' ? data.aiConfig.apiKey : '',
        model: typeof data.aiConfig.model === 'string' && data.aiConfig.model.trim() ? data.aiConfig.model.trim() : aiConfig.model
      }
    }
  } catch {
    // ignore corrupt settings file and keep defaults
  }
}

function saveUserSettings(): void {
  const p = getSettingsPath()
  try {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(
      p,
      JSON.stringify(
        { hudScale: currentHudScale, overlayOpacity, overlayScale, uiTheme, updateManifestUrl, lastAutoUpdateCheckAt, aiConfig },
        null,
        2
      ),
      'utf-8'
    )
  } catch {
    // non-fatal
  }
}

function buildSimulationPayload(slotCount: 3 | 4, heroId = '157'): OverlayPayload {
  const resolvedHeroId = snapshot.bundle.heroes[heroId] ? heroId : Object.keys(snapshot.bundle.heroes)[0]
  const hero = snapshot.bundle.heroes[resolvedHeroId]
  const augMap = snapshot.bundle.hero_augments[resolvedHeroId] ?? {}

  // Pick realistic augments from a SINGLE rarity (prefer Prismatic=2, fallback Gold=1)
  const eligible = Object.entries(augMap)
    .filter(([, tuple]) => tuple[0] >= 250)
    .map(([aid, tuple]) => ({
      aid,
      rarity: snapshot.bundle.augments[aid]?.r ?? 0,
      wrBps: tuple[2]
    }))

  let pool = eligible.filter((x) => x.rarity === 2)
  if (pool.length < slotCount) {
    pool = eligible.filter((x) => x.rarity === 1)
  }
  if (pool.length < slotCount) {
    pool = eligible
  }
  pool.sort((a, b) => b.wrBps - a.wrBps)

  const pickedIds =
    pool.length >= slotCount
      ? pickDistinctSimIds(pool, slotCount)
      : Object.keys(snapshot.bundle.augments).slice(0, slotCount)

  const rerolledFlags = new Array<boolean>(slotCount).fill(false)
  const slots = evaluateAugmentSlots(snapshot.bundle, resolvedHeroId, pickedIds, rerolledFlags)

  return {
    visible: true,
    viewMode: 'augments',
    minimalMode,
    isSimulation: true,
    heroId: resolvedHeroId,
    heroEn: hero.en,
    heroName: hero.n,
    heroTitle: hero.t,
    slotCount,
    round: 1,
    slots,
    uiOpacity: overlayOpacity,
    uiScale: overlayScale,
    shop: null
  }
}

function buildShopOverlayPayload(shop: ShopAdvicePayload): OverlayPayload {
  const hero = snapshot.bundle.heroes[shop.heroId]
  return {
    visible: true,
    viewMode: 'shop',
    minimalMode,
    isSimulation: shop.isSimulation,
    heroId: shop.heroId,
    heroEn: shop.heroEn || hero?.en || '',
    heroName: shop.heroName,
    heroTitle: hero?.t ?? '',
    slotCount: 3,
    round: 1,
    slots: [],
    uiOpacity: overlayOpacity,
    uiScale: overlayScale,
    shop
  }
}

function buildSimulationShopPayload(heroId = '157'): OverlayPayload | null {
  const resolvedHeroId = snapshot.bundle.heroes[heroId] ? heroId : Object.keys(snapshot.bundle.heroes)[0]
  const core0 = snapshot.bundle.core_builds[resolvedHeroId]?.[0]?.[0]?.[0]
  const sampleOwned = core0 && snapshot.bundle.items[core0]?.f?.[0] ? [snapshot.bundle.items[core0].f[0]] : []
  const sampleAugIds = Object.keys(snapshot.bundle.hero_augment_items[resolvedHeroId] ?? {}).slice(0, 1)
  const shop = buildShopAdvice(snapshot.bundle, resolvedHeroId, {
    currentGold: 2350,
    isDead: true,
    respawnTimer: 18,
    gameTime: 540,
    ownedItemIds: sampleOwned,
    enemies: [
      { rawChampionName: 'Ahri', championName: '阿狸', level: 11, itemIds: ['3153'] },
      { rawChampionName: 'Lux', championName: '拉克丝', level: 11, itemIds: ['3072'] },
      { rawChampionName: 'Syndra', championName: '辛德拉', level: 10, itemIds: [] },
      { rawChampionName: 'Soraka', championName: '索拉卡', level: 10, itemIds: [] },
      { rawChampionName: 'Malphite', championName: '墨菲特', level: 11, itemIds: ['3075'] }
    ],
    selectedAugmentIds: sampleAugIds,
    trigger: 'manual',
    isSimulation: true
  })
  return shop ? buildShopOverlayPayload(shop) : null
}

function buildChampSelectOverlayPayload(cs: ChampSelectAdvicePayload): OverlayPayload {
  return {
    visible: true,
    viewMode: 'champ_select',
    minimalMode,
    isSimulation: cs.isSimulation,
    heroId: cs.myHero?.id ?? '',
    heroEn: cs.myHero?.en ?? '',
    heroName: cs.myHero?.name ?? '',
    heroTitle: cs.myHero?.title ?? '',
    slotCount: 3,
    round: 1,
    slots: [],
    uiOpacity: overlayOpacity,
    uiScale: overlayScale,
    shop: null,
    champSelect: cs
  }
}

function buildSimulationChampSelectPayload(heroId = '157'): OverlayPayload {
  const resolvedHeroId = snapshot.bundle.heroes[heroId] ? heroId : Object.keys(snapshot.bundle.heroes)[0]
  const pickIfValid = (ids: string[]): string[] => ids.filter((id) => Boolean(snapshot.bundle.heroes[id]) && id !== resolvedHeroId)
  const myTeam = [resolvedHeroId, ...pickIfValid(['103', '99', '22', '37']).slice(0, 4)]
  const bench = pickIfValid(['54', '238', '17', '64', '412', '81']).slice(0, 5)
  const cs = buildChampSelectAdvice(
    snapshot.bundle,
    {
      active: true,
      myChampionId: resolvedHeroId,
      mySpellIds: [4, 14],
      myTeamHeroIds: myTeam,
      benchHeroIds: bench,
      rerollsRemaining: 2
    },
    '海克斯大乱斗',
    true
  )
  return buildChampSelectOverlayPayload(cs)
}

function isAugmentOverlayVisible(): boolean {
  return Boolean(currentOverlay && currentOverlay.visible && (currentOverlay.viewMode ?? 'augments') === 'augments')
}

function buildOverlayFromOcr(res: OcrFrameResponse, explicitHeroId?: string): OverlayPayload | null {
  if (!res.slots || res.slots.length === 0) return null
  const heroId = explicitHeroId
    ? snapshot.bundle.heroes[explicitHeroId]
      ? explicitHeroId
      : null
    : resolveHeroIdFromLive(
        snapshot.bundle,
        cachedDiagnostics?.live?.activeRawHeroName ?? '',
        cachedDiagnostics?.live?.activeHeroName ?? ''
      )
  if (!heroId) return null
  const hero = snapshot.bundle.heroes[heroId]
  if (!hero) return null

  const slotCount: 3 | 4 = res.slot_count === 4 ? 4 : 3
  const augIds = res.slots.map((s) => s.augment_id ?? '')
  const ambiguousList = res.slots.map((s) => s.ambiguous_ids)
  const rerolled = res.slot_rerolled ?? new Array<boolean>(augIds.length).fill(false)
  const evals = evaluateAugmentSlots(snapshot.bundle, heroId, augIds, rerolled, 0.005, ambiguousList)

  return {
    visible: true,
    viewMode: 'augments',
    minimalMode,
    isSimulation: false,
    heroId,
    heroEn: hero.en,
    heroName: hero.n,
    heroTitle: hero.t,
    slotCount,
    round: res.round ?? 1,
    slots: evals,
    selectedAugmentIds: selectedAugments.map((a) => a.id),
    uiOpacity: overlayOpacity,
    uiScale: overlayScale,
    shop: null
  }
}

function overlaySignature(p: OverlayPayload | null): string {
  if (!p || !p.visible) return 'hidden'
  if (p.viewMode === 'champ_select' && p.champSelect) {
    return `cs:${p.isSimulation}:${p.champSelect.myHero?.id ?? ''}:${p.champSelect.myTeam.map((m) => m.id).join(',')}:${p.champSelect.benchRanked.map((b) => b.id).join(',')}`
  }
  if (p.viewMode === 'shop' && p.shop) {
    return `shop:${p.isSimulation}:${p.shop.trigger}:${p.shop.heroId}:${p.shop.selectedAugments.map((a) => a.id).join(',')}:${p.shop.coreTargets.map((t) => `${t.id}:${t.source}:${t.canBuyNow}`).join(',')}:${p.shop.counterAlerts.map((a) => a.kind).join(',')}`
  }
  return `aug:${p.isSimulation}:${p.heroId}:${p.slotCount}:${p.round}:${p.slots.map((s) => s.augmentId || '_').join(',')}:${(p.selectedAugmentIds ?? []).join(',')}`
}

function pushOverlay(payload: OverlayPayload | null): void {
  const prevVisible = Boolean(currentOverlay?.visible)
  const prevSig = overlaySignature(currentOverlay)
  const nextPayload = payload
    ? { ...payload, uiOpacity: overlayOpacity, uiScale: overlayScale }
    : null
  currentOverlay = nextPayload
  if (nextPayload && nextPayload.visible) {
    const mode = nextPayload.viewMode ?? 'augments'
    winMgr.positionOverlayForMode(mode, nextPayload.slotCount)
    winMgr.setOverlayVisible(true)
    winMgr.overlayWindow?.webContents.send('overlay:update', nextPayload)
    const nextSig = overlaySignature(nextPayload)
    if (nextSig !== prevSig) {
      if (mode === 'champ_select' && nextPayload.champSelect) {
        logInfo('overlay', 'Show/update champ select overlay', {
          sim: nextPayload.isSimulation,
          hero: nextPayload.champSelect.myHero?.name ?? 'none',
          spellsOk: nextPayload.champSelect.myHero?.spellsMatched ?? false,
          team: nextPayload.champSelect.myTeam.map((m) => m.name).join(','),
          bench: nextPayload.champSelect.benchRanked.map((b) => `${b.name}${b.compFitTag ? `(${b.compFitTag})` : ''}`).join(','),
          summary: nextPayload.champSelect.teamAnalysis.summary
        })
      } else if (mode === 'shop' && nextPayload.shop) {
        const top = nextPayload.shop.coreTargets[0]
        logInfo('overlay', 'Show/update death shop strip', {
          sim: nextPayload.isSimulation,
          trigger: nextPayload.shop.trigger,
          hero: nextPayload.shop.heroName,
          gold: nextPayload.shop.currentGold,
          owned: nextPayload.shop.ownedItems.map((i) => i.name).join(',') || 'none',
          nextCore: top ? `${top.name}(${top.canBuyNow ? 'BUY' : `short=${top.goldShort}G`})` : 'none',
          comps: top?.affordableComponents.map((c) => `${c.name}:${c.remainingCost}G`).join(',') || 'none',
          counters: nextPayload.shop.counterAlerts.map((a) => `${a.kind}:${a.primaryItem.name}`).join(',') || 'none'
        })
      } else {
        logInfo('overlay', 'Show/update overlay', {
          sim: nextPayload.isSimulation,
          heroId: nextPayload.heroId,
          hero: nextPayload.heroName,
          slots: nextPayload.slotCount,
          round: nextPayload.round,
          cards: nextPayload.slots.map((s) => `${s.name || '未识别'}(${s.rerollAdvice})`).join(' | ')
        })
      }
    }
  } else {
    winMgr.setOverlayVisible(false)
    if (prevVisible) {
      logInfo('overlay', 'Hide overlay')
    }
  }
}

function pushNotice(msg: string): void {
  winMgr.mainWindow?.webContents.send('diag:notice', msg)
}

function recomputeShopAndPush(): void {
  if (!cachedDiagnostics) return
  const live = cachedDiagnostics.live
  const heroId = cachedDiagnostics.activeHeroId
  const shopTrigger = shouldAutoShowShopStrip(live)
  const shopSessionId = shopTrigger && heroId ? `${heroId}:${shopSessionSeq}` : undefined
  const liveShopAdvice =
    live.state === 'in_kiwi' && heroId
      ? buildShopAdvice(snapshot.bundle, heroId, {
          currentGold: live.currentGold,
          isDead: live.isDead,
          respawnTimer: live.respawnTimer,
          gameTime: live.gameTime,
          ownedItemIds: live.ownedItemIds,
          enemies: live.enemies,
          selectedAugmentIds: selectedAugments.map((a) => a.id),
          trigger: shopTrigger ?? 'manual',
          isSimulation: false,
          recommendationSessionId: shopSessionId,
          localDamage: localDamageProfiles
        })
      : null

  cachedDiagnostics = {
    ...cachedDiagnostics,
    selectedAugments: [...selectedAugments],
    recentAugments: [...recentAugments],
    shopAdvice: liveShopAdvice,
    lastUpdatedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false })
  }
  winMgr.mainWindow?.webContents.send('diag:update', cachedDiagnostics)

  if (currentOverlay && currentOverlay.visible && !currentOverlay.isSimulation) {
    if (currentOverlay.viewMode === 'shop' && liveShopAdvice) {
      pushOverlay(buildShopOverlayPayload(liveShopAdvice))
    } else if ((currentOverlay.viewMode ?? 'augments') === 'augments') {
      pushOverlay({
        ...currentOverlay,
        selectedAugmentIds: selectedAugments.map((a) => a.id)
      })
    }
  }
}

function recordRecentRecognizedAugments(res: OcrFrameResponse): void {
  if (!res.slots) return
  const round = res.round ?? 1
  for (const s of res.slots) {
    const aid = s.augment_id
    if (!aid) continue
    const aug = snapshot.bundle.augments[aid]
    if (!aug) continue
    const idx = recentAugments.findIndex((x) => x.id === aid)
    const entry: SelectedAugmentRef = { id: aid, name: aug.n, rarity: aug.r, round }
    if (idx >= 0) {
      recentAugments[idx] = entry
    } else {
      recentAugments = [entry, ...recentAugments].slice(0, 12)
    }
  }
}

function refreshDiagnosticsOcr(): void {
  const nextDiag: AppDiagnostics = {
    ...cachedDiagnostics,
    ocr: ocrBridge.getStatus(),
    lastUpdatedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false })
  }
  const prevSig = JSON.stringify({ ...cachedDiagnostics, lastUpdatedAt: '' })
  const nextSig = JSON.stringify({ ...nextDiag, lastUpdatedAt: '' })
  cachedDiagnostics = nextDiag
  if (prevSig !== nextSig) {
    winMgr.mainWindow?.webContents.send('diag:update', nextDiag)
  }
}

async function reloadActiveSnapshot(nextSnapshot: LoadedSnapshot): Promise<void> {
  snapshot = nextSnapshot
  knownAugmentIdSet = null

  const patchInfo = snapshot.manifest.patches[snapshot.manifest.default_patch]
  const bundlePath = join(snapshot.snapshotDir, patchInfo.bundle)
  const aliasesPath = join(snapshot.snapshotDir, snapshot.manifest.aliases.file)

  if (cachedDiagnostics) {
    cachedDiagnostics = {
      ...cachedDiagnostics,
      bundlePatch: snapshot.bundle.patch,
      priorPatch: snapshot.bundle.prior_patch,
      bundleGeneratedAt: snapshot.bundle.generated_at,
      dataCutoff: snapshot.dataCutoff,
      snapshotSource: snapshot.snapshotSource,
      bundleVerified: snapshot.verified,
      bundleSizeBytes: snapshot.bundleBytes,
      heroCount: Object.keys(snapshot.bundle.heroes).length,
      augmentCount: Object.keys(snapshot.bundle.augments).length,
      rulesVersion: snapshot.rulesVersion,
      rulesState: snapshot.rulesState,
      updateManifestUrl,
      lastUpdateCheck,
      lastUpdatedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false })
    }
    winMgr.mainWindow?.webContents.send('diag:update', cachedDiagnostics)
    recomputeShopAndPush()
  }

  await ocrBridge.restartWithPaths(bundlePath, aliasesPath)
  refreshDiagnosticsOcr()
}

function detectAspectLabel(w: number, h: number): string {
  if (w <= 0 || h <= 0) return '16:9'
  const r = w / h
  const std: Array<[string, number]> = [
    ['16:9', 16 / 9],
    ['16:10', 16 / 10],
    ['21:9', 21 / 9],
    ['32:9', 32 / 9],
    ['4:3', 4 / 3]
  ]
  std.sort((a, b) => Math.abs(a[1] - r) - Math.abs(b[1] - r))
  return std[0][0]
}

async function openFreezeCalibration(): Promise<{ ok: boolean; message?: string }> {
  const res = await ocrBridge.freezeCapture()
  if (!('image_data_url' in res)) {
    const msg = res.message || '冻结截图失败，请检查 ocr-worker 是否就绪'
    pushNotice(msg)
    return { ok: false, message: msg }
  }
  latestFrozenCapture = res
  const calWin = winMgr.openCalibrationWindow()
  if (calWin.webContents.isLoading()) {
    calWin.webContents.once('did-finish-load', () => {
      calWin.webContents.send('calibration:data', res)
    })
  } else {
    calWin.webContents.send('calibration:data', res)
  }
  if (res.message) {
    pushNotice(res.message)
  }
  return { ok: true }
}

async function handleOcrResponse(res: OcrFrameResponse, manual: boolean, explicitHeroId?: string): Promise<string> {
  refreshDiagnosticsOcr()
  if (matchStats.active && !manual) {
    if (typeof res.capture_ms === 'number' && res.capture_ms > 0 && matchStats.captureMs.length < 2000) {
      matchStats.captureMs.push(res.capture_ms)
    }
    if (res.det_used) matchStats.detRuns += 1
    if (res.auto_calibrated) matchStats.autoCalibrations += 1
  }

  if (res.kind === 'ok' && res.slots && res.matched_count && res.matched_count > 0) {
    anchorAbsentStreak = 0
    lastAutoOcrSkipKey = ''
    if (!manual) {
      recordRecentRecognizedAugments(res)
    }
    if (matchStats.active && !manual) {
      matchStats.okFrames += 1
      matchStats.maxRound = Math.max(matchStats.maxRound, res.round ?? 0)
      if (typeof res.elapsed_ms === 'number' && matchStats.ocrMs.length < 2000) {
        matchStats.ocrMs.push(res.elapsed_ms)
      }
    }
    const slotSummary = res.slots
      .map((s) => `[${s.slot_index}]${s.matched_name ?? '未识别'}(${s.match_mode}:${Math.round(s.match_score)} raw=${s.raw_text || '-'})`)
      .join(' | ')
    logInfo('ocr', manual ? 'Manual recognition matched' : 'Auto recognition matched', {
      source: res.capture_source ?? 'unknown',
      aspect: res.aspect_ratio,
      scale: res.ui_scale,
      slots: res.slot_count,
      matched: res.matched_count,
      round: res.round,
      detUsed: res.det_used ? true : undefined,
      autoCalibrated: res.auto_calibrated ? true : undefined,
      captureMs: typeof res.capture_ms === 'number' ? Math.round(res.capture_ms) : undefined,
      elapsedMs: typeof res.elapsed_ms === 'number' ? Math.round(res.elapsed_ms) : undefined,
      cards: slotSummary
    })
    const payload = buildOverlayFromOcr(res, explicitHeroId)
    if (payload) {
      recordOverlayIntoDraft(payload)
      pushOverlay(payload)
      if (res.message && res.message.includes('自动定位')) {
        pushNotice(res.message)
      }
      const ms = typeof res.elapsed_ms === 'number' ? ` (${Math.round(res.elapsed_ms)} ms)` : ''
      return `已识别 ${res.matched_count}/${payload.slotCount} 张强化卡${ms}`
    }
    const unknownHeroMsg = '已识别到强化卡，但未能从 2999 匹配到当前英雄（严禁按亚索代替）'
    logWarn('ocr', 'Cards matched but active hero unresolved from 2999', {
      rawHero: cachedDiagnostics?.live?.activeRawHeroName ?? '',
      heroName: cachedDiagnostics?.live?.activeHeroName ?? ''
    })
    if (manual) pushNotice(unknownHeroMsg)
    return unknownHeroMsg
  }

  if (matchStats.active && !manual) {
    if (res.code === 'ALIAS_UNMATCHED') matchStats.aliasUnmatched += 1
    else if (res.code === 'OCR_EMPTY_TEXT') matchStats.emptyText += 1
    else if (res.code === 'PARTIAL_SLOTS_HIT') matchStats.partialDrops += 1
  }

  const rawSlotsText =
    res.slots && res.slots.length > 0
      ? res.slots.map((s) => `${s.slot_index}:${s.raw_text || '-'}(${s.match_mode}:${Math.round(s.match_score)})`).join(' | ')
      : undefined
  const skipKey = `${res.kind}:${res.code ?? 'NONE'}:${rawSlotsText ?? res.message ?? ''}`
  const now = Date.now()
  if (manual || res.kind === 'fatal_error' || res.det_used || skipKey !== lastAutoOcrSkipKey || now - lastAutoOcrSkipLogAt >= 30_000) {
    lastAutoOcrSkipKey = skipKey
    lastAutoOcrSkipLogAt = now
    const logFn = res.kind === 'fatal_error' ? logError : res.kind === 'stage_skip' ? logInfo : logWarn
    logFn('ocr', manual ? 'Manual recognition result' : 'Auto scan status', {
      kind: res.kind,
      code: res.code ?? 'NONE',
      source: res.capture_source,
      aspect: res.aspect_ratio,
      scale: res.ui_scale,
      detUsed: res.det_used ? true : undefined,
      captureMs: typeof res.capture_ms === 'number' ? Math.round(res.capture_ms) : undefined,
      elapsedMs: typeof res.elapsed_ms === 'number' ? Math.round(res.elapsed_ms) : undefined,
      rawSlots: rawSlotsText,
      message: res.message ?? ''
    })
  }

  if (!manual && res.code === 'PROFILE_MISMATCH' && !autoScanPausedForCalibration) {
    autoScanPausedForCalibration = true
    const pauseMsg = res.message || '当前分辨率/缩放尚未标定，已暂停自动抓屏（零游戏开销），请按 Ctrl+Shift+F8 校准后自动恢复'
    logInfo('ocr', 'Auto scan paused due to PROFILE_MISMATCH (zero capture until calibrated)', {
      aspect: res.aspect_ratio,
      scale: res.ui_scale
    })
    pushNotice(pauseMsg)
  }

  if (res.kind === 'stage_skip' && res.code === 'ANCHOR_NOT_CARD_SCREEN') {
    anchorAbsentStreak += 1
    // 2-frame (~0.5s) debounce prevents single-frame reroll flip flashes from hiding overlay or peeking death shop
    if (
      (manual || anchorAbsentStreak >= 2) &&
      currentOverlay &&
      !currentOverlay.isSimulation &&
      (currentOverlay.viewMode ?? 'augments') === 'augments'
    ) {
      pushOverlay(null)
    }
    if (manual) {
      pushNotice('当前未检测到选卡画面，可用「离线截图识卡测试」或进入对局后再按 F8')
    }
    return res.message || '非选卡画面'
  }
  if (res.kind === 'stage_skip' && res.code === 'FRAME_DUPLICATE_SKIP') {
    anchorAbsentStreak = 0
    return res.message || '卡片未变化'
  }
  if (manual && res.message) {
    pushNotice(res.message)
  }
  return res.message || '未识别到强化卡'
}

async function runManualRecognition(trigger = 'hotkey_f8'): Promise<void> {
  anchorAbsentStreak = 0
  logInfo('ocr', 'Manual recognition triggered', { trigger })
  const ocrStatus = ocrBridge.getStatus()
  if (!ocrStatus.ready && !ocrBridge.canAutoRestart()) {
    // 只有"环境缺失"或"本局重启额度用完"才拒绝；单纯的 ready=false（刚崩/刚超时）
    // 应该让下面的 pollLive 去拉起新 worker，否则 F8 在超时后就是死键。
    pushNotice(`OCR 引擎不可用：${ocrStatus.lastMessage || '请先检查 ocr-worker/.venv（如需假预览请点主界面模拟按钮）'}`)
    return
  }
  try {
    const res = await ocrBridge.pollLive({ force: true, ui_scale: currentHudScale })
    if (res.code !== 'PROFILE_MISMATCH') {
      autoScanPausedForCalibration = false
    }
    await handleOcrResponse(res, true)
  } catch (err) {
    // 手动识别同样要兜住：否则按 F8 超时会抛未捕获拒绝，且 autoscan 循环无法靠它复活。
    const msg = err instanceof Error ? err.message : String(err)
    logWarn('ocr', 'Manual recognition failed', { trigger, err: msg })
    pushNotice(`识别失败：${msg || 'OCR 请求超时'}（自动识卡仍会继续重试）`)
  }
}

function scheduleNextOcrScan(delayMs: number): void {
  if (isQuitting) return
  if (ocrTimer) clearTimeout(ocrTimer)
  ocrTimer = setTimeout(() => {
    void runAutoOcrScan()
  }, delayMs)
}

async function runAutoOcrScan(): Promise<void> {
  if (isOcrScanning || isQuitting) return
  let nextDelayMs = 500
  const ocrStatus = ocrBridge.getStatus()
  // 注意：`ready === false` 不代表"放弃"。worker 超时被杀后 ready 一直是 false，
  // 而唯一能把它置回 true 的路径就是本循环的 pollLive → ensureAlive → start。
  // 以前这里写死 `ocrStatus.ready`，等于把自愈入口也一起锁死 → 一次超时本场永久停扫。
  const ocrAttemptable = ocrStatus.ready || ocrBridge.canAutoRestart()
  if (cachedDiagnostics?.live?.state === 'in_kiwi' && ocrAttemptable) {
    if (autoScanPausedForCalibration) {
      nextDelayMs = 2000
    } else {
      isOcrScanning = true
      try {
        const res = await ocrBridge.pollLive({ force: false, ui_scale: currentHudScale })
        await handleOcrResponse(res, false)
        const cardOverlayActive = Boolean(
          currentOverlay && currentOverlay.visible && !currentOverlay.isSimulation && (currentOverlay.viewMode ?? 'augments') === 'augments'
        )
        nextDelayMs = autoScanPausedForCalibration ? 2000 : cardOverlayActive ? 280 : 500
        ocrTickFailStreak = 0
      } catch (err) {
        // 关键：pollLive 超时（8s）会 reject。以前这里没有 catch，异常直接逃出本函数，
        // scheduleNextOcrScan 永远不会再被调用 → 整场对局自动识卡彻底停摆。
        // 现在把失败吞在本层，循环一定继续；worker 由 ensureAlive() 在下一 tick 自动重启。
        ocrTickFailStreak += 1
        nextDelayMs = 1000
        if (ocrTickFailStreak === 1 || ocrTickFailStreak === 3 || ocrTickFailStreak % 10 === 0) {
          logWarn('ocr', 'Auto scan tick failed; loop kept alive', {
            err: err instanceof Error ? err.message : String(err),
            streak: ocrTickFailStreak,
            nextDelayMs
          })
        }
      } finally {
        isOcrScanning = false
      }
    }
  }
  scheduleNextOcrScan(nextDelayMs)
}

function scheduleNextPoll(delayMs: number): void {
  if (isQuitting) return
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = setTimeout(() => {
    void runPollTick()
  }, delayMs)
}

async function runPollTick(): Promise<void> {
  if (isPolling || isQuitting) return
  isPolling = true
  let nextDelayMs = 2000
  try {
    const [lcu, live] = await Promise.all([
      pollLcuReadOnly(snapshot.bundle),
      pollLiveClient2999(getKnownAugmentIds())
    ])
    if (live.connected) {
      liveFailStreak = 0
      nextDelayMs = 1000
    } else {
      liveFailStreak += 1
      nextDelayMs = liveFailStreak >= 3 ? 3000 : 2000
    }

    const nowInKiwi = live.state === 'in_kiwi'
    // 2999 一次 800ms 超时就会得到 connected:false / state:'disconnected'；
    // 而 `player_unknown` 是 connected:true 但"没匹配到本人"的瞬态，同样不能当结束。
    // 所以这里统计的是"连续没读到 in_kiwi"，而不是"连续断连"。
    liveKiwiMissStreak = nowInKiwi ? 0 : wasInKiwi ? liveKiwiMissStreak + 1 : 0
    // 单次抖动不能结算对局（否则同局被拆成多条记录、已选强化与出装联动全丢），
    // 只有 state==='not_kiwi'（客户端明确说已回大厅）或连续 LIVE_LOST_END_TICKS 次没读到 KIWI 才算真结束。
    const transition = decideLiveTransition({
      wasInKiwi,
      nowInKiwi,
      state: live.state,
      missStreak: liveKiwiMissStreak
    })
    if (transition.startMatch) {
      matchStats = createEmptyMatchStats()
      matchStats.active = true
      matchStats.hero = live.activeHeroName || live.activeRawHeroName
      matchStats.startedAt = Date.now()
      anchorAbsentStreak = 0
      selectedAugments = []
      recentAugments = []
      manuallyDismissedAugments.clear()
      currentLiveGameId = null
      shopSessionSeq = 0
      lastShopTrigger = null
      resetRecommendationFatigue()
      activeMatchDraft = {
        id: `m_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        startedAt: Date.now(),
        durationSec: Math.round(live.gameTime),
        heroId: '',
        heroEn: '',
        heroName: live.activeHeroName || '',
        heroTitle: '',
        result: 'unknown',
        kills: 0,
        deaths: 0,
        assists: 0,
        level: live.activeLevel,
        finalGold: Math.round(live.currentGold),
        unspentHighGoldDeaths: 0,
        countedDeathHighGold: false,
        finalItemIds: [],
        allies: [],
        enemies: [],
        roundsMap: new Map()
      }
    } else if (transition.endMatch) {
      finalizeAndSaveActiveMatch('match_ended')
      flushMatchSummary('match_ended')
      autoScanPausedForCalibration = false
      anchorAbsentStreak = 0
      selectedAugments = []
      recentAugments = []
      void ocrBridge.resetMatch()
      if (currentOverlay && !currentOverlay.isSimulation) {
        pushOverlay(null)
      }
    } else if (nowInKiwi && matchStats.active && !matchStats.hero && live.activeHeroName) {
      matchStats.hero = live.activeHeroName
    }
    if (nowInKiwi) {
      if (typeof lcu.activeGameId === 'number' && lcu.activeGameId > 0) {
        currentLiveGameId = lcu.activeGameId
      }
      syncLiveSelectedAugments(live)
    }
    wasInKiwi = transition.nextWasInKiwi

    const inKiwiChampSelect =
      lcu.connected && lcu.phase === 'ChampSelect' && lcu.isKiwiQueue && Boolean(lcu.champSelect?.active)
    const champSelectAdvice =
      inKiwiChampSelect && lcu.champSelect
        ? buildChampSelectAdvice(snapshot.bundle, lcu.champSelect, lcu.queueName, false)
        : null

    const resolvedLiveHeroId =
      live.connected && live.playerMatched
        ? resolveHeroIdFromLive(snapshot.bundle, live.activeRawHeroName, live.activeHeroName)
        : champSelectAdvice?.myHero?.id ?? null

    if (nowInKiwi && live.connected && live.playerMatched) {
      updateActiveDraftFromLive(live, resolvedLiveHeroId)
    }

    const shopTrigger = shouldAutoShowShopStrip(live)
    if (shopTrigger !== lastShopTrigger) {
      if (shopTrigger) shopSessionSeq += 1
      lastShopTrigger = shopTrigger
    }
    const shopSessionId =
      shopTrigger && resolvedLiveHeroId ? `${resolvedLiveHeroId}:${shopSessionSeq}` : undefined
    const liveShopAdvice =
      live.state === 'in_kiwi' && resolvedLiveHeroId
        ? buildShopAdvice(snapshot.bundle, resolvedLiveHeroId, {
            currentGold: live.currentGold,
            isDead: live.isDead,
            respawnTimer: live.respawnTimer,
            gameTime: live.gameTime,
            ownedItemIds: live.ownedItemIds,
            enemies: live.enemies,
            selectedAugmentIds: selectedAugments.map((a) => a.id),
            trigger: shopTrigger ?? 'manual',
            isSimulation: false,
            recommendationSessionId: shopSessionId,
            localDamage: localDamageProfiles
          })
        : null

    if (inKiwiChampSelect && champSelectAdvice) {
      if (!isAugmentOverlayVisible() && !dismissedChampSelect) {
        pushOverlay(buildChampSelectOverlayPayload(champSelectAdvice))
      }
    } else {
      dismissedChampSelect = false
      if (currentOverlay && !currentOverlay.isSimulation && currentOverlay.viewMode === 'champ_select') {
        pushOverlay(null)
      }
      if (shopTrigger === null) {
        dismissedShopTrigger = null
        if (currentOverlay && !currentOverlay.isSimulation && currentOverlay.viewMode === 'shop') {
          pushOverlay(null)
        }
      } else if (liveShopAdvice && !isAugmentOverlayVisible() && dismissedShopTrigger !== shopTrigger) {
        pushOverlay(buildShopOverlayPayload(liveShopAdvice))
      }
    }

    const nextDiag: AppDiagnostics = {
      clientVersion: app.getVersion(),
      bundlePatch: snapshot.bundle.patch,
      priorPatch: snapshot.bundle.prior_patch,
      bundleGeneratedAt: snapshot.bundle.generated_at,
      dataCutoff: snapshot.dataCutoff,
      snapshotSource: snapshot.snapshotSource,
      bundleVerified: snapshot.verified,
      bundleSizeBytes: snapshot.bundleBytes,
      heroCount: Object.keys(snapshot.bundle.heroes).length,
      augmentCount: Object.keys(snapshot.bundle.augments).length,
      rulesVersion: snapshot.rulesVersion,
      rulesState: snapshot.rulesState,
      updateManifestUrl,
      lastUpdateCheck,
      advisorMetrics: getAdvisorMetrics(),
      hotkeyConflicts: winMgr.hotkeyConflicts,
      activeHeroId: resolvedLiveHeroId,
      selectedAugments: [...selectedAugments],
      recentAugments: [...recentAugments],
      uiSettings: { overlayOpacity, overlayScale, theme: uiTheme },
      shopAdvice: liveShopAdvice,
      champSelectAdvice,
      lcu,
      live,
      ocr: ocrBridge.getStatus(),
      lastUpdatedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false })
    }

    const lcuSig = JSON.stringify({
      c: lcu.connected,
      p: lcu.phase,
      q: lcu.queueId,
      k: lcu.isKiwiQueue,
      eb: Boolean(lcu.elevationBlocked),
      e: lcu.lastError
    })
    if (lcuSig !== lastLcuLogSig) {
      lastLcuLogSig = lcuSig
      const fn = lcu.lastError ? logWarn : logInfo
      fn('lcu', 'LCU state changed', {
        connected: lcu.connected,
        phase: lcu.phase,
        queueId: lcu.queueId,
        queueName: lcu.queueName,
        isKiwiQueue: lcu.isKiwiQueue,
        elevationBlocked: lcu.elevationBlocked ? true : undefined,
        lastError: lcu.lastError
      })
    }

    const liveSig = JSON.stringify({
      c: live.connected,
      s: live.state,
      m: live.mode,
      rh: live.activeRawHeroName,
      h: live.activeHeroName,
      pm: live.playerMatched,
      pc: live.playerCount,
      augs: live.detectedAugmentKeys,
      e: live.lastError
    })
    if (liveSig !== lastLiveLogSig) {
      lastLiveLogSig = liveSig
      const fn = live.state === 'error' ? logWarn : logInfo
      fn('live2999', 'Live Client state changed', {
        connected: live.connected,
        state: live.state,
        mode: live.mode,
        playerMatched: live.playerMatched,
        rawHero: live.activeRawHeroName,
        hero: live.activeHeroName,
        players: live.playerCount,
        augmentKeys: live.detectedAugmentKeys.join(','),
        lastError: live.lastError,
        message: live.errorMessage
      })
    }

    // Diff-push diagnostics only when meaningful state changes
    const prevSig = JSON.stringify({ ...cachedDiagnostics, lastUpdatedAt: '' })
    const nextSig = JSON.stringify({ ...nextDiag, lastUpdatedAt: '' })
    cachedDiagnostics = nextDiag
    if (prevSig !== nextSig) {
      winMgr.mainWindow?.webContents.send('diag:update', nextDiag)
    }
  } finally {
    isPolling = false
    scheduleNextPoll(nextDelayMs)
  }
}

/**
 * 检查并应用数据包热更（手动按钮与启动自动检查共用这一条路径）。
 *
 * 抽成独立函数而不是留在 ipc 回调里，是为了让启动时的静默检查走完全相同的
 * 校验 / 原子写 / 快照热重载流程——两条路径分叉过一次就会有一边悄悄漏掉 sha 校验。
 */
async function runUpdateCheck(overrideUrl?: string): Promise<UpdateCheckResult> {
  const targetUrl = (typeof overrideUrl === 'string' ? overrideUrl : updateManifestUrl).trim()
  const res = await checkAndApplyUpdates({
    manifestUrl: targetUrl,
    cacheDir: getHotCacheDir(),
    currentClientVersion: app.getVersion(),
    currentBundlePatch: snapshot.bundle.patch,
    currentBundleSha256: snapshot.bundleSha256,
    currentAliasesSha256: snapshot.aliasesSha256,
    currentRulesSha256: snapshot.rulesSha256
  })
  lastUpdateCheck = res
  logInfo('updater', 'Checked updates', {
    status: res.status,
    ok: res.ok,
    dataUpdated: res.dataUpdated,
    clientUpdateAvailable: res.clientUpdateAvailable,
    remotePatch: res.remotePatch
  })
  if (res.dataUpdated) {
    try {
      const nextSnap = loadSnapshotFromDir(getHotCacheDir(), 'hot_cache')
      await reloadActiveSnapshot(nextSnap)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logWarn('updater', 'Failed to hot-reload downloaded snapshot; keeping active snapshot', { error: msg })
      const failedRes: UpdateCheckResult = {
        ...res,
        ok: false,
        status: 'error',
        dataUpdated: false,
        message: `热更新包写入后重载失败（仍使用当前数据包）：${msg}`
      }
      lastUpdateCheck = failedRes
      if (cachedDiagnostics) {
        cachedDiagnostics = { ...cachedDiagnostics, lastUpdateCheck: failedRes }
        winMgr.mainWindow?.webContents.send('diag:update', cachedDiagnostics)
      }
      return failedRes
    }
  } else if (cachedDiagnostics) {
    cachedDiagnostics = { ...cachedDiagnostics, lastUpdateCheck: res }
    winMgr.mainWindow?.webContents.send('diag:update', cachedDiagnostics)
  }
  return res
}

/** 启动后静默检查一次数据包热更：失败只写日志，不弹窗、不打断开局 */
function scheduleAutoUpdateCheck(): void {
  if (!updateManifestUrl.trim()) {
    logInfo('updater', 'Auto update check skipped: manifest url not configured')
    return
  }
  const since = Date.now() - lastAutoUpdateCheckAt
  if (lastAutoUpdateCheckAt > 0 && since < AUTO_UPDATE_CHECK_INTERVAL_MS) {
    logInfo('updater', 'Auto update check skipped: checked recently', {
      hoursAgo: Math.round(since / 3_600_000)
    })
    return
  }
  setTimeout(() => {
    // 命中更新会热重载快照并重启识别进程；正在局内时宁可不更新，也别在团战里换数据。
    // 此时不记时间戳，下一局/下次启动会立刻补上。
    if (cachedDiagnostics?.live.state === 'in_kiwi') {
      logInfo('updater', 'Auto update check skipped: live game in progress')
      return
    }
    void runUpdateCheck(undefined)
      .then((res) => {
        // 只有真正拿到远端结论才记时间：断网/超时的下次启动立刻重试，不用干等 6 小时
        if (res.status !== 'error') {
          lastAutoUpdateCheckAt = Date.now()
          saveUserSettings()
        }
        logInfo('updater', 'Auto update check finished', {
          status: res.status,
          ok: res.ok,
          dataUpdated: res.dataUpdated,
          message: res.message
        })
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        logWarn('updater', 'Auto update check threw', { error: msg })
      })
  }, AUTO_UPDATE_CHECK_DELAY_MS)
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:get-diagnostics', () => cachedDiagnostics)
  ipcMain.handle('app:get-catalog-index', (): CatalogHeroRow[] => {
    return Object.entries(snapshot.bundle.heroes)
      .map(([id, h]) => ({
        id,
        en: h.en,
        name: h.n,
        title: h.t,
        tags: h.tags,
        games: h.g,
        winRate: h.g > 0 ? h.w / h.g : 0,
        rank: h.rk,
        balance: h.bal
      }))
      .sort((a, b) => a.rank - b.rank)
  })
  ipcMain.handle('app:get-augment-index', (): AugmentCatalogRow[] => {
    return getAugmentCatalogIndex(snapshot.bundle)
  })
  ipcMain.handle('app:get-hero-detail', (_e, heroId: string): HeroCatalogSummary | null => {
    return getHeroCatalogSummary(snapshot.bundle, heroId)
  })
  ipcMain.handle('app:update-ui-settings', (_e, partial: Partial<UiSettings>): UiSettings => {
    if (typeof partial.overlayOpacity === 'number' && Number.isFinite(partial.overlayOpacity)) {
      overlayOpacity = Math.round(Math.min(1.0, Math.max(0.72, partial.overlayOpacity)) * 100) / 100
    }
    if (typeof partial.overlayScale === 'number' && Number.isFinite(partial.overlayScale)) {
      overlayScale = Math.round(Math.min(1.15, Math.max(0.85, partial.overlayScale)) * 100) / 100
    }
    if (partial.theme === 'light' || partial.theme === 'dark') {
      uiTheme = partial.theme
    }
    saveUserSettings()
    const nextUi: UiSettings = { overlayOpacity, overlayScale, theme: uiTheme }
    if (cachedDiagnostics) {
      cachedDiagnostics = { ...cachedDiagnostics, uiSettings: nextUi }
      winMgr.mainWindow?.webContents.send('diag:update', cachedDiagnostics)
    }
    if (currentOverlay && currentOverlay.visible) {
      pushOverlay({ ...currentOverlay, uiOpacity: overlayOpacity, uiScale: overlayScale })
    }
    return nextUi
  })
  ipcMain.handle('app:open-logs-dir', async () => {
    const dir = resolveLogDir()
    await shell.openPath(dir)
    return { ok: true, path: dir }
  })
  ipcMain.handle('app:check-updates', async (_e, overrideUrl?: string): Promise<UpdateCheckResult> => {
    return runUpdateCheck(overrideUrl)
  })
  ipcMain.handle('app:save-update-config', (_e, cfg: { manifestUrl?: string }) => {
    const nextUrl = typeof cfg?.manifestUrl === 'string' ? cfg.manifestUrl.trim() : ''
    if (nextUrl && !isAllowedUpdateUrl(nextUrl)) {
      return {
        ok: false,
        manifestUrl: updateManifestUrl,
        error: '更新源地址无效：仅支持 HTTPS（本机测试允许 127.0.0.1 / localhost）'
      }
    }
    updateManifestUrl = nextUrl
    saveUserSettings()
    if (cachedDiagnostics) {
      cachedDiagnostics = { ...cachedDiagnostics, updateManifestUrl }
      winMgr.mainWindow?.webContents.send('diag:update', cachedDiagnostics)
    }
    logInfo('updater', 'Saved update manifest URL', { configured: Boolean(nextUrl) })
    return { ok: true, manifestUrl: updateManifestUrl }
  })
  ipcMain.handle('app:open-download-url', async (_e, url: string) => {
    const target = typeof url === 'string' ? url.trim() : ''
    if (!isAllowedDownloadUrl(target)) {
      return { ok: false, error: '下载链接仅允许使用安全的 HTTPS 地址' }
    }
    await shell.openExternal(target)
    return { ok: true }
  })
  ipcMain.handle('app:quit', () => {
    winMgr.requestQuit()
  })
  ipcMain.on('window:minimize', () => winMgr.minimizeMainWindow())
  ipcMain.on('window:toggle-maximize', () => winMgr.toggleMaximizeMainWindow())
  ipcMain.on('window:close', () => winMgr.closeMainWindowToTray())
  ipcMain.handle('overlay:simulate', (_e, slotCount: 3 | 4, heroId?: string) => {
    const payload = buildSimulationPayload(slotCount, heroId || '157')
    pushOverlay(payload)
    return payload
  })
  ipcMain.handle('overlay:simulate-shop', (_e, heroId?: string) => {
    const payload = buildSimulationShopPayload(heroId || '157')
    if (payload) pushOverlay(payload)
    return payload
  })
  ipcMain.handle('overlay:simulate-champ-select', (_e, heroId?: string) => {
    const payload = buildSimulationChampSelectPayload(heroId || '157')
    pushOverlay(payload)
    return payload
  })
  ipcMain.handle('match:toggle-selected-augment', (_e, augmentId: string, round = 1) => {
    const aug = snapshot.bundle.augments[augmentId]
    if (!aug) return [...selectedAugments]
    const existsIdx = selectedAugments.findIndex((a) => a.id === augmentId)
    if (existsIdx >= 0) {
      selectedAugments = selectedAugments.filter((a) => a.id !== augmentId)
      manuallyDismissedAugments.add(augmentId)
    } else {
      selectedAugments = [...selectedAugments, { id: augmentId, name: aug.n, rarity: aug.r, round }]
      manuallyDismissedAugments.delete(augmentId)
    }
    logInfo('match', 'Toggled selected augment for dynamic builds', {
      augmentId,
      name: aug.n,
      pickedCount: selectedAugments.length,
      picked: selectedAugments.map((a) => a.name).join(',') || 'none'
    })
    recomputeShopAndPush()
    syncPickedAugmentsIntoDraft()
    return [...selectedAugments]
  })
  ipcMain.handle('match:clear-selected-augments', () => {
    // 清空是显式意图：把当前这些卡记进黑名单，避免下一 tick 又被局内直读补回来
    for (const a of selectedAugments) manuallyDismissedAugments.add(a.id)
    selectedAugments = []
    logInfo('match', 'Cleared selected augments for dynamic builds')
    recomputeShopAndPush()
    return []
  })
  ipcMain.handle('diag:probe-damage-fields', () => probeDamageFields())
  ipcMain.handle('history:get-overview', () => buildHistoryOverview())
  ipcMain.handle('history:set-result', (_e, matchId: string, result: MatchRecord['result']) => {
    if (matchStore) matchStore.updateResult(matchId, result)
    return buildHistoryOverview()
  })
  ipcMain.handle('history:delete', (_e, matchId: string) => {
    if (matchStore) matchStore.deleteMatch(matchId)
    return buildHistoryOverview()
  })
  ipcMain.handle('history:seed-sample', () => {
    if (!matchStore) return buildHistoryOverview()
    const tf = snapshot.bundle.heroes['4'] ?? Object.values(snapshot.bundle.heroes)[0]
    const tfId = snapshot.bundle.heroes['4'] ? '4' : Object.keys(snapshot.bundle.heroes)[0]
    const sampleItems = ['6655', '3089', '4645', '3158', '3100'].filter((id) => Boolean(snapshot.bundle.items[id]))
    const enemies: MatchPlayerDigest[] = [
      { heroId: '103', en: 'Ahri', name: '阿狸', kills: 9, deaths: 8, assists: 16, itemIds: ['6655', '3153'] },
      { heroId: '99', en: 'Lux', name: '拉克丝', kills: 11, deaths: 6, assists: 19, itemIds: ['6655', '3089'] },
      { heroId: '37', en: 'Sona', name: '娑娜', kills: 3, deaths: 7, assists: 26, itemIds: ['6617'] },
      { heroId: '17', en: 'Teemo', name: '提莫', kills: 10, deaths: 9, assists: 12, itemIds: ['6653'] },
      { heroId: '54', en: 'Malphite', name: '墨菲特', kills: 6, deaths: 10, assists: 18, itemIds: ['3068', '3075'] }
    ]
    const sampleRecord: MatchRecord = {
      id: `sample_${Date.now()}`,
      startedAt: Date.now() - 1050 * 1000,
      endedAt: Date.now(),
      durationSec: 1020,
      patch: snapshot.bundle.patch,
      heroId: tfId,
      heroEn: tf.en,
      heroName: tf.n,
      heroTitle: tf.t,
      result: 'win',
      kills: 12,
      deaths: 7,
      assists: 21,
      level: 18,
      finalGold: 1420,
      unspentHighGoldDeaths: 1,
      finalItemIds: sampleItems,
      finalItemNames: sampleItems.map((id) => snapshot.bundle.items[id].n),
      allies: [
        { heroId: tfId, en: tf.en, name: tf.n, kills: 12, deaths: 7, assists: 21, itemIds: sampleItems },
        { heroId: '157', en: 'Yasuo', name: '亚索', kills: 14, deaths: 10, assists: 11, itemIds: [] },
        { heroId: '89', en: 'Leona', name: '蕾欧娜', kills: 4, deaths: 9, assists: 24, itemIds: [] },
        { heroId: '22', en: 'Ashe', name: '艾希', kills: 9, deaths: 6, assists: 19, itemIds: [] },
        { heroId: '412', en: 'Thresh', name: '锤石', kills: 2, deaths: 8, assists: 27, itemIds: [] }
      ],
      enemies,
      rounds: [
        {
          round: 1,
          offered: [
            { id: '3081', name: snapshot.bundle.augments['3081']?.n ?? '练级狂魔', rarity: 2, verdict: '首推', deltaWinRate: 0.042, isBest: true },
            { id: '1046', name: snapshot.bundle.augments['1046']?.n ?? '珠光护手', rarity: 2, verdict: '可选', deltaWinRate: 0.031, isBest: false },
            { id: '1001', name: snapshot.bundle.augments['1001']?.n ?? '泰坦的坚决', rarity: 2, verdict: '避坑', deltaWinRate: -0.025, isBest: false }
          ],
          pickedId: '3081',
          pickedName: snapshot.bundle.augments['3081']?.n ?? '练级狂魔'
        },
        {
          round: 2,
          offered: [
            { id: '1077', name: snapshot.bundle.augments['1077']?.n ?? '灵魂虹吸', rarity: 1, verdict: '首推', deltaWinRate: 0.029, isBest: true },
            { id: '1373', name: snapshot.bundle.augments['1373']?.n ?? '缩小引擎', rarity: 1, verdict: '可选', deltaWinRate: 0.011, isBest: false },
            { id: '2107', name: snapshot.bundle.augments['2107']?.n ?? '濒死悟道', rarity: 2, verdict: '可选', deltaWinRate: 0.014, isBest: false }
          ],
          pickedId: '1077',
          pickedName: snapshot.bundle.augments['1077']?.n ?? '灵魂虹吸'
        }
      ],
      selectedAugments: [
        { id: '3081', name: snapshot.bundle.augments['3081']?.n ?? '练级狂魔', rarity: 2, round: 1 },
        { id: '1077', name: snapshot.bundle.augments['1077']?.n ?? '灵魂虹吸', rarity: 1, round: 2 }
      ],
      counterMissed: diagnoseMatchCounters(snapshot.bundle, tfId, sampleItems, enemies),
      isSample: true
    }
    matchStore.appendMatch(sampleRecord)
    return buildHistoryOverview()
  })
  ipcMain.handle('history:build-prompt', (_e, scope: 'single' | 'recent', matchId?: string) => {
    const overview = buildHistoryOverview()
    if (scope === 'single') {
      const rec = overview.records.find((r) => r.id === matchId) ?? overview.records[0]
      if (!rec) return { prompt: '' }
      return { prompt: buildSingleMatchPrompt(rec, snapshot.bundle) }
    }
    return { prompt: buildHistoryReviewPrompt(overview.records, overview.summary) }
  })
  ipcMain.handle('history:run-ai-review', async (_e, scope: 'single' | 'recent', matchId?: string) => {
    const overview = buildHistoryOverview()
    let prompt = ''
    let targetMatchId: string | undefined
    if (scope === 'single') {
      const rec = overview.records.find((r) => r.id === matchId) ?? overview.records[0]
      if (!rec) return { ok: false, error: '当前没有可复盘的对局记录' }
      targetMatchId = rec.id
      prompt = buildSingleMatchPrompt(rec, snapshot.bundle)
    } else {
      if (overview.records.length === 0) return { ok: false, error: '当前还没有任何历史对局记录' }
      prompt = buildHistoryReviewPrompt(overview.records, overview.summary)
    }
    const aiRes = await callOpenAiCompatibleReview(aiConfig, prompt)
    if (!aiRes.ok || !aiRes.content) {
      return { ok: false, error: aiRes.error || 'AI 分析失败' }
    }
    if (scope === 'single' && targetMatchId && matchStore) {
      matchStore.saveAiReview(targetMatchId, aiRes.content)
    }
    return { ok: true, content: aiRes.content, overview: buildHistoryOverview() }
  })
  ipcMain.handle('ai:get-config', () => ({ ...aiConfig }))
  ipcMain.handle('ai:save-config', (_e, cfg: Partial<AiCoachConfig>) => {
    aiConfig = {
      apiBaseUrl: typeof cfg.apiBaseUrl === 'string' && cfg.apiBaseUrl.trim() ? cfg.apiBaseUrl.trim() : aiConfig.apiBaseUrl,
      apiKey: typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : aiConfig.apiKey,
      model: typeof cfg.model === 'string' && cfg.model.trim() ? cfg.model.trim() : aiConfig.model
    }
    saveUserSettings()
    return { ...aiConfig }
  })
  ipcMain.handle('history:sync-cloud', async (): Promise<CloudSyncResult> => {
    if (!matchStore) {
      return { ok: false, importedCount: 0, mergedCount: 0, scannedCount: 0, message: '战绩存储尚未初始化' }
    }
    const fetched = await fetchSelfCloudKiwiMatchesLcu(snapshot.bundle)
    if (!fetched.ok) {
      return {
        ok: false,
        importedCount: 0,
        mergedCount: 0,
        scannedCount: 0,
        message: fetched.error || '未能同步云端对局'
      }
    }
    const enriched = fetched.records.map((r) => ({
      ...r,
      counterMissed: diagnoseMatchCounters(snapshot.bundle, r.heroId, r.finalItemIds, r.enemies)
    }))
    const merged = matchStore.upsertMergedCloudMatches(enriched)
    refreshLocalDamageProfiles()
    const enrichedRecords = merged.records.map(enrichMatchRecordMetrics)
    const overview: HistoryOverviewPayload = {
      records: enrichedRecords,
      summary: summarizeMatchHistory(enrichedRecords),
      maxRetained: MAX_RETAINED_MATCHES
    }
    logInfo('history', 'Synced cloud KIWI matches from LCU', {
      scanned: fetched.scannedCount,
      fetchedKiwi: fetched.records.length,
      imported: merged.importedCount,
      merged: merged.mergedCount
    })
    if (merged.importedCount > 0 || merged.mergedCount > 0) {
      winMgr.mainWindow?.webContents.send('history:updated', overview)
    }
    const msg =
      merged.importedCount > 0 || merged.mergedCount > 0
        ? `云端同步完成：扫描 ${fetched.scannedCount} 局，新增 ${merged.importedCount} 局海克斯大乱斗，合并校准 ${merged.mergedCount} 局`
        : `云端同步完成（共扫描 ${fetched.scannedCount} 局），近期 ${fetched.records.length} 局海克斯大乱斗均已在本地账本中`
    return {
      ok: true,
      importedCount: merged.importedCount,
      mergedCount: merged.mergedCount,
      scannedCount: fetched.scannedCount,
      message: msg,
      overview
    }
  })
  ipcMain.handle('lcu:get-self-profile', () => {
    return fetchPlayerProfileLcu({}, snapshot.bundle)
  })
  ipcMain.handle('lcu:get-player-profile', (_e, query: { puuid?: string; name?: string }) => {
    return fetchPlayerProfileLcu(query ?? {}, snapshot.bundle)
  })
  ipcMain.handle('lcu:get-game-detail', (_e, gameId: number) => {
    return fetchCloudGameDetailLcu(Number(gameId), snapshot.bundle)
  })
  ipcMain.handle('overlay:hide', () => {
    if (currentOverlay?.viewMode === 'champ_select' && !currentOverlay.isSimulation) {
      dismissedChampSelect = true
    }
    if (currentOverlay?.viewMode === 'shop' && !currentOverlay.isSimulation && currentOverlay.shop) {
      if (currentOverlay.shop.trigger === 'dead' || currentOverlay.shop.trigger === 'opening') {
        dismissedShopTrigger = currentOverlay.shop.trigger
      }
    }
    pushOverlay(null)
  })
  ipcMain.handle('overlay:toggle-minimal', () => {
    minimalMode = !minimalMode
    if (currentOverlay) {
      pushOverlay({ ...currentOverlay, minimalMode })
    }
    return minimalMode
  })
  ipcMain.on('overlay:set-interactive', (_e, interactive: boolean) => {
    winMgr.setOverlayInteractive(Boolean(interactive))
  })
  ipcMain.handle('overlay:get-current', () => currentOverlay)
  ipcMain.handle('overlay:manual-recognize', () => runManualRecognition('overlay_btn'))

  ipcMain.handle('calibration:open', () => openFreezeCalibration())
  ipcMain.handle('calibration:get-frozen', () => latestFrozenCapture)
  ipcMain.handle('calibration:pick-image', async () => {
    const parent = winMgr.calibrationWindow ?? winMgr.mainWindow
    const dialogOpts: Electron.OpenDialogOptions = {
      title: '选择选卡界面截图',
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'webp'] }],
      properties: ['openFile']
    }
    const picked = parent ? await dialog.showOpenDialog(parent, dialogOpts) : await dialog.showOpenDialog(dialogOpts)
    if (picked.canceled || picked.filePaths.length === 0) return null
    const imgPath = picked.filePaths[0]
    const nImg = nativeImage.createFromPath(imgPath)
    const size = nImg.getSize()
    const ext = extname(imgPath).toLowerCase().replace('.', '') || 'png'
    const mime = ext === 'jpg' ? 'jpeg' : ext
    const b64 = readFileSync(imgPath).toString('base64')
    const profiles = await ocrBridge.getProfiles()
    const nextPayload: FreezeCapturePayload = {
      source: 'local_file',
      code: null,
      message: '',
      width: size.width || 1920,
      height: size.height || 1080,
      aspect_ratio: detectAspectLabel(size.width || 1920, size.height || 1080),
      image_data_url: `data:image/${mime};base64,${b64}`,
      profiles
    }
    latestFrozenCapture = nextPayload
    return nextPayload
  })
  ipcMain.handle('calibration:save-profile', async (_e, profile: CalibrationProfile, sampleImageB64?: string) => {
    const res = await ocrBridge.saveProfile(profile, sampleImageB64)
    if (res.ok) {
      currentHudScale = profile.ui_scale
      saveUserSettings()
      if (autoScanPausedForCalibration) {
        autoScanPausedForCalibration = false
        logInfo('ocr', 'Calibration saved; resuming auto OCR scan', { hudScale: currentHudScale })
        scheduleNextOcrScan(200)
      }
      if (latestFrozenCapture && res.profiles) {
        latestFrozenCapture = { ...latestFrozenCapture, profiles: res.profiles }
      }
    }
    refreshDiagnosticsOcr()
    return { ok: res.ok, message: res.message }
  })
  ipcMain.handle('calibration:close', () => {
    if (winMgr.calibrationWindow && !winMgr.calibrationWindow.isDestroyed()) {
      winMgr.calibrationWindow.close()
    }
  })
  ipcMain.handle('ocr:recognize-offline-image', async (_e, heroId?: string) => {
    const parent = winMgr.mainWindow
    const dialogOpts: Electron.OpenDialogOptions = {
      title: '选择离线选卡截图进行识卡测试',
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'webp'] }],
      properties: ['openFile']
    }
    const picked = parent ? await dialog.showOpenDialog(parent, dialogOpts) : await dialog.showOpenDialog(dialogOpts)
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, message: '已取消选择截图' }
    }
    const res = await ocrBridge.recognizeImage(picked.filePaths[0], {
      force: true,
      ui_scale: currentHudScale
    })
    const summary = await handleOcrResponse(res, true, heroId || '157')
    return { ok: res.kind === 'ok' && Boolean(res.matched_count), message: summary }
  })
  ipcMain.handle('ocr:save-user-alias', async (_e, rawText: string, augmentId: string) => {
    const ok = await ocrBridge.saveUserAlias(rawText, augmentId)
    return { ok }
  })
}

if (
  acquireSingleInstanceLock(() => {
    winMgr.showMainWindow()
  })
) {
  app.whenReady().then(() => {
    const logPath = initLogger(resolveLogDir())
    setLocalClientLogger((level, msg, meta) => {
      if (level === 'WARN') logWarn('localClient', msg, meta)
      else logInfo('localClient', msg, meta)
    })
    process.on('uncaughtException', (err) => {
      logError('process', 'Uncaught exception', { error: err.stack || err.message })
    })
    process.on('unhandledRejection', (reason) => {
      logError('process', 'Unhandled rejection', {
        reason: reason instanceof Error ? reason.stack || reason.message : String(reason)
      })
    })

    loadUserSettings()
    try {
      snapshot = loadOfflineSnapshot()
      knownAugmentIdSet = null
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logError('app', 'Failed to load offline snapshot bundle', { error: msg })
      dialog.showErrorBox('数据包加载失败', `未能加载或校验离线数据包，程序将退出。\n\n详情：${msg}`)
      app.quit()
      return
    }
    registerIconProtocol(snapshot.bundle.dd_version)
    matchStore = new MatchStore()
    refreshLocalDamageProfiles()

    logInfo('app', 'Client ready', {
      version: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      bundlePatch: snapshot.bundle.patch,
      verified: snapshot.verified,
      rulesVersion: snapshot.rulesVersion,
      rulesState: snapshot.rulesState,
      advisorMetrics: getAdvisorMetrics(),
      hudScale: currentHudScale,
      logPath
    })

    const patchInfo = snapshot.manifest.patches[snapshot.manifest.default_patch]
    const bundlePath = join(snapshot.snapshotDir, patchInfo.bundle)
    const aliasesPath = join(snapshot.snapshotDir, snapshot.manifest.aliases.file)

    cachedDiagnostics = {
      clientVersion: app.getVersion(),
      bundlePatch: snapshot.bundle.patch,
      priorPatch: snapshot.bundle.prior_patch,
      bundleGeneratedAt: snapshot.bundle.generated_at,
      dataCutoff: snapshot.dataCutoff,
      snapshotSource: snapshot.snapshotSource,
      bundleVerified: snapshot.verified,
      bundleSizeBytes: snapshot.bundleBytes,
      heroCount: Object.keys(snapshot.bundle.heroes).length,
      augmentCount: Object.keys(snapshot.bundle.augments).length,
      rulesVersion: snapshot.rulesVersion,
      rulesState: snapshot.rulesState,
      updateManifestUrl,
      lastUpdateCheck,
      advisorMetrics: getAdvisorMetrics(),
      hotkeyConflicts: [],
      activeHeroId: null,
      selectedAugments: [],
      recentAugments: [],
      uiSettings: { overlayOpacity, overlayScale, theme: uiTheme },
      shopAdvice: null,
      champSelectAdvice: null,
      lcu: {
        connected: false,
        phase: 'None',
        queueId: null,
        queueName: '',
        isKiwiQueue: false,
        champSelect: null,
        elevationBlocked: false,
        lastError: null
      },
      live: {
        connected: false,
        state: 'disconnected',
        playerMatched: false,
        mode: '',
        isKiwi: false,
        gameTime: 0,
        activeHeroName: '',
        activeRawHeroName: '',
        activeLevel: 1,
        currentGold: 0,
        isDead: false,
        respawnTimer: 0,
        ownedItemIds: [],
        enemies: [],
        playerCount: 0,
        detectedAugmentKeys: [],
        detectedAugmentIds: [],
        lastError: 'LIVE_API_UNREACHABLE',
        errorMessage: '初始化检测中...'
      },
      ocr: ocrBridge.getStatus(),
      lastUpdatedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false })
    }

    winMgr.setupStrictCsp()
    registerIpcHandlers()
    winMgr.createTray({
      onShowMain: () => winMgr.showMainWindow(),
      onToggleOverlay: () => winMgr.toggleOverlay(),
      onCalibrate: () => {
        void openFreezeCalibration()
      },
      onQuit: () => winMgr.requestQuit()
    })
    winMgr.createMainWindow(() => {
      logInfo('app', 'Main window hidden to system tray')
    }, uiTheme)
    winMgr.createOverlayWindow()

    winMgr.registerHotkeys({
      onToggleMinimal: () => {
        minimalMode = !minimalMode
        if (currentOverlay) {
          pushOverlay({ ...currentOverlay, minimalMode })
        }
      },
      onManualRecognize: () => {
        void runManualRecognition('hotkey_f8')
      },
      onFreezeCalibrate: () => {
        void openFreezeCalibration()
      }
    })
    cachedDiagnostics.hotkeyConflicts = winMgr.hotkeyConflicts
    if (winMgr.hotkeyConflicts.length > 0) {
      logWarn('hotkey', 'Global hotkey conflicts detected', {
        conflicts: winMgr.hotkeyConflicts.join(', ')
      })
    }

    void ocrBridge
      .start(bundlePath, aliasesPath)
      .catch((err) => {
        // 识别进程起不来不该连带把热更也停掉（.venv 缺失就是这种情形）
        logWarn('ocr', 'Failed to start ocr worker', {
          error: err instanceof Error ? err.message : String(err)
        })
        return false
      })
      .then(() => {
        refreshDiagnosticsOcr()
        // 热更要排在 sidecar 起来之后：命中更新会走 restartWithPaths 重载新数据包，
        // 与启动过程抢同一个进程会多一次无意义的重启。
        scheduleAutoUpdateCheck()
      })
    void runPollTick()
    scheduleNextAutoOcr()
  })

  app.on('before-quit', () => {
    // 外部退出（系统关机、Ctrl+Q、任务栏退出）也必须放行：
    // 主窗口的 close 处理器在 `!forceQuit && tray` 时会 preventDefault + hide()，
    // 以前这里只置 isQuitting，不置 forceQuit → 应用被永久挡在托盘里退不掉。
    // 但这里只能置标记：requestQuit() 尾部会调 app.quit()，而本回调正是 app.quit() 触发的，
    // 会变成 before-quit → app.quit() → before-quit 的重入。
    winMgr.markForceQuit()
    isQuitting = true
  })

  app.on('will-quit', () => {
    finalizeAndSaveActiveMatch('app_quit')
    flushMatchSummary('app_quit')
    logInfo('app', 'Application quitting')
    isQuitting = true
    if (pollTimer) clearTimeout(pollTimer)
    if (ocrTimer) clearTimeout(ocrTimer)
    ocrBridge.dispose()
    winMgr.cleanup()
  })

  app.on('window-all-closed', () => {
    if (isQuitting && process.platform !== 'darwin') {
      app.quit()
    }
  })
}

function scheduleNextAutoOcr(): void {
  scheduleNextOcrScan(280)
}
