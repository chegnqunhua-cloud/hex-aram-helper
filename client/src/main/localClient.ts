import { execFile } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import https from 'https'
import { join } from 'path'
import { promisify } from 'util'
import type {
  BundleData,
  ChampSelectSessionSummary,
  FailureCode,
  LcuSummary,
  LiveAllyPlayer,
  LiveEnemyPlayer,
  LiveGameSummary
} from '../shared/types.ts'

const execFileAsync = promisify(execFile)

export interface LcuCreds {
  port: number
  token: string
}

const PROCESS_PROBE_COOLDOWN_MS = 15_000
const COMMON_LOCKFILE_PATHS = [
  'C:\\WeGameApps\\英雄联盟\\LeagueClient\\lockfile',
  'D:\\WeGameApps\\英雄联盟\\LeagueClient\\lockfile',
  'E:\\WeGameApps\\英雄联盟\\LeagueClient\\lockfile',
  'C:\\Program Files\\Tencent Games\\英雄联盟\\LeagueClient\\lockfile',
  'D:\\Program Files\\Tencent Games\\英雄联盟\\LeagueClient\\lockfile',
  'C:\\Riot Games\\League of Legends\\lockfile',
  'D:\\Riot Games\\League of Legends\\lockfile'
]

let cachedLcuCreds: LcuCreds | null = null
let lastProcessProbeAt = 0
let cachedRiotCa: Buffer | null | undefined
let loggedEmptyCmdLineOnce = false
let lastProbeElevationBlocked = false
let emitLog: (level: 'INFO' | 'WARN', message: string, meta?: Record<string, unknown>) => void = () => {}

export function setLocalClientLogger(
  fn: (level: 'INFO' | 'WARN', message: string, meta?: Record<string, unknown>) => void
): void {
  emitLog = fn
}

function loadRiotCa(): Buffer | null {
  if (cachedRiotCa !== undefined) return cachedRiotCa
  const candidates: string[] = []
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'certs/riotgames.pem'))
  }
  if (typeof __dirname !== 'undefined') {
    candidates.push(join(__dirname, '../../certs/riotgames.pem'))
  }
  candidates.push(join(process.cwd(), 'certs/riotgames.pem'))
  candidates.push(join(process.cwd(), 'client/certs/riotgames.pem'))

  for (const pemPath of candidates) {
    if (pemPath && existsSync(pemPath)) {
      try {
        cachedRiotCa = readFileSync(pemPath)
        emitLog('INFO', 'Loaded Riot CA certificate', { path: pemPath })
        return cachedRiotCa
      } catch {
        // try next candidate
      }
    }
  }
  cachedRiotCa = null
  emitLog('WARN', 'Riot CA certificate (riotgames.pem) not found in any candidate path', {
    checked: candidates.length
  })
  return null
}

export function requestLoopbackJson(
  port: number,
  path: string,
  authHeader?: string,
  timeoutMs = 800
): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve, reject) => {
    const ca = loadRiotCa()
    const allowInsecure = process.env.HEX_ALLOW_INSECURE_LOOPBACK === '1'
    if (!ca && !allowInsecure) {
      reject(new Error('TLS_CERT_MISSING_RIOT_PEM'))
      return
    }

    const headers: Record<string, string> = {}
    if (authHeader) {
      headers.Authorization = authHeader
    }
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers,
        timeout: timeoutMs,
        ...(ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false })
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (d: Buffer) => chunks.push(d))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8')
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`HTTP_${res.statusCode}`))
            return
          }
          try {
            resolve({ status: res.statusCode ?? 200, data: JSON.parse(text) })
          } catch {
            reject(new Error('INVALID_JSON'))
          }
        })
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error('TIMEOUT'))
    })
    req.on('error', reject)
    req.end()
  })
}

export function parseLockfileContent(raw: string): LcuCreds | null {
  // format: LeagueClient:pid:port:token:https
  const parts = raw.trim().split(':')
  if (parts.length >= 4 && /^\d+$/.test(parts[2]) && parts[3]) {
    return { port: Number(parts[2]), token: parts[3] }
  }
  return null
}

export function parseLcuCommandLine(cmd: string): LcuCreds | null {
  const portMatch = cmd.match(/--app-port=(\d+)/)
  const tokenMatch = cmd.match(/--remoting-auth-token=([\w-]+)/)
  if (!portMatch || !tokenMatch) return null
  return { port: Number(portMatch[1]), token: tokenMatch[1] }
}

function tryReadLockfileCreds(): LcuCreds | null {
  const candidates = process.env.LOL_LOCKFILE_PATH
    ? [process.env.LOL_LOCKFILE_PATH, ...COMMON_LOCKFILE_PATHS]
    : COMMON_LOCKFILE_PATHS
  for (const lfPath of candidates) {
    if (!existsSync(lfPath)) continue
    try {
      const parsed = parseLockfileContent(readFileSync(lfPath, 'utf-8'))
      if (parsed) {
        emitLog('INFO', 'Discovered LCU credentials from lockfile', { path: lfPath, port: parsed.port })
        return parsed
      }
    } catch (err) {
      emitLog('WARN', 'Lockfile exists but could not be read', {
        path: lfPath,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }
  return null
}

async function isLeagueClientUxRunning(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'tasklist',
      ['/FI', 'IMAGENAME eq LeagueClientUx.exe', '/FO', 'CSV', '/NH'],
      { timeout: 800 }
    )
    return stdout.toLowerCase().includes('leagueclientux.exe')
  } catch {
    return false
  }
}

async function discoverLcuCreds(): Promise<LcuCreds | null> {
  if (cachedLcuCreds) return cachedLcuCreds
  if (process.platform !== 'win32') return null

  const fromLockfile = tryReadLockfileCreds()
  if (fromLockfile) {
    lastProbeElevationBlocked = false
    cachedLcuCreds = fromLockfile
    return cachedLcuCreds
  }

  const now = Date.now()
  if (now - lastProcessProbeAt < PROCESS_PROBE_COOLDOWN_MS) {
    return null
  }
  lastProcessProbeAt = now

  // Guard PowerShell behind lightweight tasklist so idle checks never spawn powershell.exe
  if (!(await isLeagueClientUxRunning())) {
    lastProbeElevationBlocked = false
    return null
  }

  try {
    const { stdout } = await execFileAsync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='LeagueClientUx.exe' OR Name='LeagueClientUxRender.exe'\" | Select-Object -ExpandProperty CommandLine"
      ],
      { timeout: 2500 }
    )
    const trimmed = stdout.trim()
    const parsed = parseLcuCommandLine(trimmed)
    if (!parsed) {
      lastProbeElevationBlocked = trimmed.length === 0
      if (!loggedEmptyCmdLineOnce) {
        loggedEmptyCmdLineOnce = true
        emitLog('WARN', 'LeagueClientUx.exe is running but command line has no LCU flags (possible elevation or in-game low-spec mode)', {
          stdoutLen: trimmed.length
        })
      }
      return null
    }
    lastProbeElevationBlocked = false
    loggedEmptyCmdLineOnce = false
    emitLog('INFO', 'Discovered LCU credentials via process command line', { port: parsed.port })
    cachedLcuCreds = parsed
    return cachedLcuCreds
  } catch (err) {
    if (!loggedEmptyCmdLineOnce) {
      loggedEmptyCmdLineOnce = true
      emitLog('WARN', 'Failed to query LeagueClientUx.exe command line via PowerShell', {
        error: err instanceof Error ? err.message : String(err)
      })
    }
    return null
  }
}

interface RawChampSelectSession {
  localPlayerCellId?: number
  rerollsRemaining?: number
  myTeam?: Array<{
    cellId?: number
    championId?: number
    championPickIntent?: number
    spell1Id?: number
    spell2Id?: number
  }>
  benchChampions?: Array<{ championId?: number }>
}

export function parseChampSelectSession(raw: unknown): ChampSelectSessionSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as RawChampSelectSession
  const team = Array.isArray(data.myTeam) ? data.myTeam : []
  if (team.length === 0) return null

  const localCellId = typeof data.localPlayerCellId === 'number' ? data.localPlayerCellId : -1
  const me = team.find((m) => m.cellId === localCellId) ?? null
  const myChampNum = Number(me?.championId || me?.championPickIntent || 0)
  const myChampionId = myChampNum > 0 ? String(myChampNum) : null
  const mySpellIds: [number, number] = [Number(me?.spell1Id ?? 0), Number(me?.spell2Id ?? 0)]

  const myTeamHeroIds: string[] = []
  for (const member of team) {
    const cid = Number(member.championId || member.championPickIntent || 0)
    if (cid > 0) myTeamHeroIds.push(String(cid))
  }

  const benchHeroIds: string[] = []
  const seenBench = new Set<string>()
  for (const b of Array.isArray(data.benchChampions) ? data.benchChampions : []) {
    const cid = Number(b.championId ?? 0)
    if (cid > 0) {
      const s = String(cid)
      if (!seenBench.has(s)) {
        seenBench.add(s)
        benchHeroIds.push(s)
      }
    }
  }

  return {
    active: true,
    myChampionId,
    mySpellIds,
    myTeamHeroIds,
    benchHeroIds,
    rerollsRemaining: Math.max(0, Number(data.rerollsRemaining ?? 0))
  }
}

export async function pollLcuReadOnly(bundle: BundleData): Promise<LcuSummary> {
  const creds = await discoverLcuCreds()
  if (!creds) {
    return {
      connected: false,
      phase: 'None',
      queueId: null,
      queueName: '',
      isKiwiQueue: false,
      champSelect: null,
      elevationBlocked: lastProbeElevationBlocked,
      lastError: null
    }
  }
  const auth = 'Basic ' + Buffer.from(`riot:${creds.token}`).toString('base64')
  try {
    const phaseRes = await requestLoopbackJson(creds.port, '/lol-gameflow/v1/gameflow-phase', auth, 800)
    const phase = typeof phaseRes.data === 'string' ? phaseRes.data : 'Unknown'

    let queueId: number | null = null
    let queueName = ''
    let isKiwiQueue = false
    let activeGameId: number | null = null

    try {
      const sessionRes = await requestLoopbackJson(creds.port, '/lol-gameflow/v1/session', auth, 800)
      const sData = sessionRes.data as {
        gameData?: { queue?: { id?: number; name?: string }; gameId?: number }
      }
      const gid = Number(sData?.gameData?.gameId)
      if (Number.isFinite(gid) && gid > 0) activeGameId = gid
      const qid = sData?.gameData?.queue?.id
      if (typeof qid === 'number') {
        queueId = qid
        const mapped = bundle.queues[String(qid)]
        queueName = mapped?.n ?? sData?.gameData?.queue?.name ?? `Queue #${qid}`
        isKiwiQueue = mapped?.s === 1
      }
    } catch {
      // Session endpoint is empty when idle in lobby
    }

    let champSelect: ChampSelectSessionSummary | null = null
    if (phase === 'ChampSelect') {
      try {
        const csRes = await requestLoopbackJson(creds.port, '/lol-champ-select/v1/session', auth, 800)
        champSelect = parseChampSelectSession(csRes.data)
      } catch {
        // Transiently unavailable at transition boundaries
      }
    }

    return {
      connected: true,
      phase,
      queueId,
      queueName,
      isKiwiQueue,
      champSelect,
      activeGameId,
      elevationBlocked: false,
      lastError: null
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    emitLog('WARN', 'LCU read-only request failed, clearing cached credentials', {
      port: creds.port,
      error: errMsg
    })
    cachedLcuCreds = null
    return {
      connected: false,
      phase: 'Error',
      queueId: null,
      queueName: '',
      isKiwiQueue: false,
      champSelect: null,
      elevationBlocked: false,
      lastError: errMsg
    }
  }
}

interface RawLiveItem {
  itemID?: number
  count?: number
  slot?: number
}

interface RawLivePlayer {
  riotId?: string
  riotIdGameName?: string
  riotIdTagLine?: string
  summonerName?: string
  championName?: string
  rawChampionName?: string
  team?: string
  level?: number
  isDead?: boolean
  respawnTimer?: number
  scores?: { kills?: number; deaths?: number; assists?: number }
  items?: RawLiveItem[]
  summonerSpells?: {
    summonerSpellOne?: { rawDisplayName?: string }
    summonerSpellTwo?: { rawDisplayName?: string }
  }
}

interface RawLivePayload {
  activePlayer?: {
    riotId?: string
    riotIdGameName?: string
    riotIdTagLine?: string
    summonerName?: string
    currentGold?: number
    level?: number
  }
  allPlayers?: RawLivePlayer[]
  gameData?: { gameMode?: string; gameTime?: number }
  events?: { Events?: Array<{ EventName?: string; Result?: string }> }
}

function matchActivePlayer(
  active: RawLivePayload['activePlayer'],
  players: RawLivePlayer[]
): RawLivePlayer | null {
  if (!active || players.length === 0) return null

  const activeRiotId = active.riotId?.trim()
  if (activeRiotId) {
    const byRiotId = players.find((p) => p.riotId?.trim() === activeRiotId)
    if (byRiotId) return byRiotId
  }

  const activeGameName = active.riotIdGameName?.trim()
  const activeTagLine = active.riotIdTagLine?.trim() ?? ''
  if (activeGameName) {
    const byParts = players.find(
      (p) =>
        p.riotIdGameName?.trim() === activeGameName &&
        (activeTagLine === '' || (p.riotIdTagLine?.trim() ?? '') === activeTagLine)
    )
    if (byParts) return byParts
  }

  const activeSummoner = active.summonerName?.trim()
  if (activeSummoner) {
    const bySummoner = players.find((p) => p.summonerName?.trim() === activeSummoner)
    if (bySummoner) return bySummoner
  }

  return null
}

function cleanRawChampionName(raw?: string): string {
  const s = (raw ?? '').trim()
  return s.replace(/^game_character_displayname_/i, '')
}

function extractItemIds(items?: RawLiveItem[]): string[] {
  if (!Array.isArray(items)) return []
  const ids: string[] = []
  for (const it of items) {
    const rawId = Number(it?.itemID ?? 0)
    // Exclude empty slots and standard ward/trinket slots (slot 6)
    if (!Number.isFinite(rawId) || rawId <= 0 || it?.slot === 6) continue
    const count = Math.max(1, Math.min(6, Math.round(Number(it?.count ?? 1) || 1)))
    for (let i = 0; i < count; i++) {
      ids.push(String(Math.round(rawId)))
    }
  }
  return ids
}

function extractPlayerDisplayName(p: RawLivePlayer): string {
  const full = p.riotId?.trim()
  if (full) return full
  const gn = p.riotIdGameName?.trim()
  const tl = p.riotIdTagLine?.trim()
  if (gn && tl) return `${gn}#${tl}`
  if (gn) return gn
  return p.summonerName?.trim() ?? ''
}

function extractEnemies(me: RawLivePlayer | null, players: RawLivePlayer[]): LiveEnemyPlayer[] {
  if (!me || !me.team) return []
  const myTeam = me.team
  return players
    .filter((p) => p.team && p.team !== myTeam)
    .map((p) => ({
      rawChampionName: cleanRawChampionName(p.rawChampionName),
      championName: p.championName ?? '',
      playerName: extractPlayerDisplayName(p),
      level: Number(p.level ?? 1),
      kills: Number(p.scores?.kills ?? 0),
      deaths: Number(p.scores?.deaths ?? 0),
      assists: Number(p.scores?.assists ?? 0),
      itemIds: extractItemIds(p.items)
    }))
}

function extractAllies(me: RawLivePlayer | null, players: RawLivePlayer[]): LiveAllyPlayer[] {
  if (!me || !me.team) return []
  const myTeam = me.team
  return players
    .filter((p) => p.team === myTeam)
    .map((p) => ({
      rawChampionName: cleanRawChampionName(p.rawChampionName),
      championName: p.championName ?? '',
      playerName: extractPlayerDisplayName(p),
      level: Number(p.level ?? 1),
      kills: Number(p.scores?.kills ?? 0),
      deaths: Number(p.scores?.deaths ?? 0),
      assists: Number(p.scores?.assists ?? 0),
      itemIds: extractItemIds(p.items)
    }))
}

function extractGameResult(rawEvents?: RawLivePayload['events']): 'win' | 'loss' | 'unknown' {
  const events = rawEvents?.Events
  if (!Array.isArray(events)) return 'unknown'
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.EventName === 'GameEnd') {
      const res = String(ev.Result ?? '').toLowerCase()
      if (res === 'win') return 'win'
      if (res === 'lose' || res === 'loss') return 'loss'
    }
  }
  return 'unknown'
}

/**
 * 局内"已选强化"直读（P0-1 层 1）。
 *
 * 为什么用"键名含 augment 就扫"而不是写死 `playerAugments[].augmentId`：
 * 该字段在斗魂/大乱斗之间名字不同、随客户端版本改过，写死路径一改就静默失效。
 * 这里只在**玩家对象上键名含 augment 的字段**里找，不递归进 items/scores，
 * 避免装备 id（3031 等）与强化 id（3118 等）数字空间重叠造成误收。
 * 归宿仍是 `known`（bundle.augments 的键集合）：命中不了的 id 一律丢弃。
 */
const AUGMENT_FIELD_RE = /augment/i
/**
 * 候选/池子类字段（`offeredAugments` / `augmentOptions` / `augmentPool` …）是"可选"而非"已选"。
 * 这类字段必须排除：以前只看 `/augment/i`，会把候选数组一起塞进 selectedAugments，
 * 进而污染命中率、已选栏与出装联动。
 */
const AUGMENT_CANDIDATE_RE =
  /(offer|candidate|option|choice|choos|bench|reroll|pool|available|preview|pickable)/i
/**
 * 嵌套层里"这个值本身可能就是一张已选强化"的键名：`id` / `augmentId` / `slot1` /
 * `selected` / `active` / 纯数字下标。
 *
 * 为什么需要：标量识别现在对任意递归子值生效，如果 `augment` 对象里带
 * `damage: 1353` / `gold: 1046` 这类统计值，只要恰好撞上 237 个已知强化 id
 * 就会被误收成"已选"。用键名做二次确认，把纯统计数字挡在外面。
 */
const AUGMENT_ID_KEY_RE = /(^id$|id$|augment|slot|selected|active|^\d+$)/i

function pickAugmentIdLike(value: unknown, known: Set<string>): string | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const s = String(value).trim()
  if (!/^\d{3,5}$/.test(s)) return null
  return known.has(s) ? s : null
}

function collectAugmentIds(container: unknown, known: Set<string>, out: Set<string>, depth: number): void {
  if (depth > 4 || container === null || container === undefined) return
  // 扁平标量（如 `playerAugment1: 1046`）：直接按 id 收。
  // 以前这里只处理 Array/object，标量一路穿透被静默丢掉。
  const scalar = pickAugmentIdLike(container, known)
  if (scalar) {
    out.add(scalar)
    return
  }
  if (Array.isArray(container)) {
    for (const item of container) {
      const direct = pickAugmentIdLike(item, known)
      if (direct) {
        out.add(direct)
        continue
      }
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        let hit = false
        for (const key of ['augmentId', 'augment_id', 'augmentID', 'id']) {
          const found = pickAugmentIdLike(rec[key], known)
          if (found) {
            out.add(found)
            hit = true
            break
          }
        }
        // 数组元素本身没有 id 字段时，再往下看一层（如 `[{ augment: { id: 1046 } }]`）
        if (!hit) collectAugmentIds(item, known, out, depth + 1)
      }
    }
    return
  }
  if (typeof container === 'object') {
    for (const [key, value] of Object.entries(container as Record<string, unknown>)) {
      // 已经身处 augment 子树内，可以无条件深挖（外层只放行键名含 augment 的字段）；
      // 但仍要跳过物品/属性容器：augment 与 item 的 id 数字空间有 37 个重叠。
      if (/^(items?|inventory|scores?|stats?)$/i.test(key)) continue
      // 内层同样是"可选"而非"已选"（如 `{ augments: { offered: [1353] } }`）：
      // 只在顶层过滤是不够的，候选会从嵌套层漏进来。
      if (AUGMENT_CANDIDATE_RE.test(key)) continue
      if (typeof value === 'number' || typeof value === 'string') {
        // 内层标量必须"键名像 id"才收，避免统计值撞号（见 AUGMENT_ID_KEY_RE）
        if (!AUGMENT_ID_KEY_RE.test(key)) continue
        const idLike = pickAugmentIdLike(value, known)
        if (idLike) out.add(idLike)
        continue
      }
      collectAugmentIds(value, known, out, depth + 1)
    }
  }
}

export function extractDetectedAugmentIds(player: unknown, known: Set<string>): string[] {
  const out = new Set<string>()
  if (player && typeof player === 'object') {
    for (const [key, value] of Object.entries(player as Record<string, unknown>)) {
      if (!AUGMENT_FIELD_RE.test(key) || AUGMENT_CANDIDATE_RE.test(key)) continue
      collectAugmentIds(value, known, out, 0)
    }
  }
  return [...out]
}

export function parseLiveClientPayload(raw: unknown, knownAugmentIds?: Set<string>): LiveGameSummary {
  const payload = (raw ?? {}) as RawLivePayload
  const mode = String(payload.gameData?.gameMode ?? '')
  const gameTime = Number(payload.gameData?.gameTime ?? 0)
  const isKiwi = mode === 'KIWI'
  const players = Array.isArray(payload.allPlayers) ? payload.allPlayers : []
  const me = matchActivePlayer(payload.activePlayer, players)
  const ownedItemIds = extractItemIds(me?.items)
  const enemies = extractEnemies(me, players)
  const allies = extractAllies(me, players)
  const myScores = {
    kills: Number(me?.scores?.kills ?? 0),
    deaths: Number(me?.scores?.deaths ?? 0),
    assists: Number(me?.scores?.assists ?? 0)
  }
  const gameResult = extractGameResult(payload.events)
  const activeLevel = Number(payload.activePlayer?.level ?? me?.level ?? 1)

  const detectedAugmentKeys: string[] = []
  if (me?.summonerSpells) {
    for (const sp of [me.summonerSpells.summonerSpellOne, me.summonerSpells.summonerSpellTwo]) {
      const rawName = sp?.rawDisplayName ?? ''
      if (rawName.includes('Augment_ARAM_')) {
        detectedAugmentKeys.push(rawName)
      }
    }
  }
  // 只看【本人】的字段：activePlayer 与 allPlayers 里的自己，队友/对手的 augment 不在范围内
  const detectedAugmentIds: string[] = []
  if (knownAugmentIds && knownAugmentIds.size > 0) {
    const merged = new Set<string>([
      ...extractDetectedAugmentIds(payload.activePlayer, knownAugmentIds),
      ...extractDetectedAugmentIds(me, knownAugmentIds)
    ])
    detectedAugmentIds.push(...merged)
  }

  if (!isKiwi) {
    return {
      connected: true,
      state: 'not_kiwi',
      playerMatched: Boolean(me),
      mode,
      isKiwi: false,
      gameTime,
      activeHeroName: me?.championName ?? '',
      activeRawHeroName: cleanRawChampionName(me?.rawChampionName),
      activeLevel,
      currentGold: Number(payload.activePlayer?.currentGold ?? 0),
      isDead: Boolean(me?.isDead ?? false),
      respawnTimer: Number(me?.respawnTimer ?? 0),
      ownedItemIds,
      enemies,
      playerCount: players.length,
      detectedAugmentKeys,
      detectedAugmentIds,
      lastError: null,
      errorMessage: `当前模式为 ${mode || '未知'}（非 KIWI 海克斯大乱斗，静默待机）`
    }
  }

  if (!me) {
    return {
      connected: true,
      state: 'player_unknown',
      playerMatched: false,
      mode,
      isKiwi: true,
      gameTime,
      activeHeroName: '',
      activeRawHeroName: '',
      activeLevel: 1,
      currentGold: Number(payload.activePlayer?.currentGold ?? 0),
      isDead: false,
      respawnTimer: 0,
      ownedItemIds: [],
      enemies: [],
      playerCount: players.length,
      detectedAugmentKeys: [],
      detectedAugmentIds: [],
      lastError: null,
      errorMessage: '已连接 KIWI 对局，但未匹配到当前玩家身份'
    }
  }

  return {
    connected: true,
    state: 'in_kiwi',
    playerMatched: true,
    mode,
    isKiwi: true,
    gameTime,
    activeHeroName: me.championName ?? '',
    activeRawHeroName: cleanRawChampionName(me.rawChampionName),
    activeLevel,
    currentGold: Number(payload.activePlayer?.currentGold ?? 0),
    isDead: Boolean(me.isDead ?? false),
    respawnTimer: Number(me.respawnTimer ?? 0),
    ownedItemIds,
    enemies,
    allies,
    myScores,
    gameResult,
    playerCount: players.length,
    detectedAugmentKeys,
    detectedAugmentIds,
    lastError: null,
    errorMessage: ''
  }
}

export function classifyLiveClientError(err: unknown): LiveGameSummary {
  const msg = err instanceof Error ? err.message : String(err)
  const isCert = /CERT|SSL|TLS|UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH_ZERO/i.test(msg)
  const code: FailureCode = isCert ? 'TLS_CERT_ERROR' : 'LIVE_API_UNREACHABLE'
  return {
    connected: false,
    state: isCert ? 'error' : 'disconnected',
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
    lastError: code,
    errorMessage: isCert ? '2999 TLS 证书校验异常' : '未检测到进行中的本地对局 (2999)'
  }
}

export async function pollLiveClient2999(knownAugmentIds?: Set<string>): Promise<LiveGameSummary> {
  try {
    const res = await requestLoopbackJson(2999, '/liveclientdata/allgamedata', undefined, 800)
    return parseLiveClientPayload(res.data, knownAugmentIds)
  } catch (err) {
    return classifyLiveClientError(err)
  }
}

export async function getLcuAuthState(): Promise<
  | { ok: true; port: number; authHeader: string }
  | { ok: false; elevationBlocked: boolean; error: string }
> {
  const creds = await discoverLcuCreds()
  if (!creds) {
    return {
      ok: false,
      elevationBlocked: lastProbeElevationBlocked,
      error: lastProbeElevationBlocked
        ? '英雄联盟客户端正以管理员权限运行：请右键「以管理员身份运行」重启本助手，即可同步云端战绩并查看任意玩家主页。'
        : '未检测到运行中的英雄联盟客户端，请先登录 LoL 大厅。'
    }
  }
  return {
    ok: true,
    port: creds.port,
    authHeader: 'Basic ' + Buffer.from(`riot:${creds.token}`).toString('base64')
  }
}
