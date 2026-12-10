import type {
  BundleData,
  CloudGameDetail,
  CloudMatchListItem,
  MatchPlayerDigest,
  MatchRecord,
  RankedTierSummary,
  SelectedAugmentRef
} from './types.ts'

const TIER_CN_MAP: Record<string, string> = {
  IRON: '坚韧黑铁',
  BRONZE: '英勇黄铜',
  SILVER: '不屈白银',
  GOLD: '荣耀黄金',
  PLATINUM: '华贵铂金',
  EMERALD: '流光翡翠',
  DIAMOND: '璀璨钻石',
  MASTER: '超凡大师',
  GRANDMASTER: '傲世宗师',
  CHALLENGER: '最强王者'
}

const APEX_TIERS = new Set(['MASTER', 'GRANDMASTER', 'CHALLENGER'])

function buildUnranked(queueLabel: string): RankedTierSummary {
  return {
    queueLabel,
    tierCn: '未定级',
    division: '',
    lp: 0,
    wins: 0,
    losses: 0,
    unranked: true
  }
}

function formatSingleQueueRank(queueLabel: string, rawEntry?: Record<string, unknown>): RankedTierSummary {
  if (!rawEntry) return buildUnranked(queueLabel)
  const tierRaw = String(rawEntry.tier ?? '').trim().toUpperCase()
  if (!tierRaw || tierRaw === 'NONE' || tierRaw === 'UNRANKED') {
    return buildUnranked(queueLabel)
  }
  const tierCn = TIER_CN_MAP[tierRaw] ?? tierRaw
  const divisionRaw = String(rawEntry.division ?? '').trim()
  const division = APEX_TIERS.has(tierRaw) || divisionRaw === 'NA' ? '' : divisionRaw
  return {
    queueLabel,
    tierCn,
    division,
    lp: Math.max(0, Number(rawEntry.leaguePoints ?? 0) || 0),
    wins: Math.max(0, Number(rawEntry.wins ?? 0) || 0),
    losses: Math.max(0, Number(rawEntry.losses ?? 0) || 0),
    unranked: false
  }
}

export function parseRankedStats(raw: unknown): {
  soloRank: RankedTierSummary
  flexRank: RankedTierSummary
} {
  const data = (raw ?? {}) as {
    queueMap?: Record<string, Record<string, unknown>>
    queues?: Array<Record<string, unknown>>
  }
  const soloEntry =
    data.queueMap?.['RANKED_SOLO_5x5'] ??
    data.queues?.find((q) => q?.queueType === 'RANKED_SOLO_5x5')
  const flexEntry =
    data.queueMap?.['RANKED_FLEX_SR'] ??
    data.queues?.find((q) => q?.queueType === 'RANKED_FLEX_SR')

  return {
    soloRank: formatSingleQueueRank('单双排', soloEntry),
    flexRank: formatSingleQueueRank('灵活组排', flexEntry)
  }
}

export function extractParticipantItems(stats: Record<string, unknown>): string[] {
  const out: string[] = []
  for (let i = 0; i <= 5; i++) {
    const val = Number(stats[`item${i}`] ?? 0)
    if (Number.isFinite(val) && val > 0) {
      out.push(String(Math.round(val)))
    }
  }
  return out
}

export function extractParticipantAugments(stats: Record<string, unknown>, bundle: BundleData): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (let i = 1; i <= 6; i++) {
    const val = Number(stats[`playerAugment${i}`] ?? 0)
    if (!Number.isFinite(val) || val <= 0) continue
    const id = String(Math.round(val))
    if (bundle.augments[id] && !seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

interface RawIdentity {
  participantId?: number
  player?: {
    puuid?: string
    summonerName?: string
    gameName?: string
    tagLine?: string
  }
}

interface RawParticipant {
  participantId?: number
  teamId?: number
  championId?: number
  stats?: Record<string, unknown>
}

interface RawGame {
  gameId?: number
  gameCreation?: number
  gameDuration?: number
  queueId?: number
  gameMode?: string
  participants?: RawParticipant[]
  participantIdentities?: RawIdentity[]
  teams?: Array<{ teamId?: number; win?: string | boolean }>
}

function classifyQueue(queueId: number, gameMode: string, bundle: BundleData): { queueName: string; isKiwi: boolean } {
  const mapped = bundle.queues[String(queueId)]
  const isKiwi = mapped?.s === 1 || gameMode === 'KIWI'
  const queueName = mapped?.n ?? (isKiwi ? '海克斯大乱斗' : queueId === 450 ? '极地大乱斗' : queueId === 420 ? '单双排位' : `模式#${queueId}`)
  return { queueName, isKiwi }
}

function formatIdentityPlayerName(idEntry?: RawIdentity): string {
  const p = idEntry?.player
  if (!p) return ''
  const gn = (p.gameName ?? '').trim()
  const tl = (p.tagLine ?? '').trim()
  if (gn && tl) return `${gn}#${tl}`
  if (gn) return gn
  return (p.summonerName ?? '').trim()
}

/**
 * 伤害分项：LCU 的 stats 里是否带 physical/magicDamageDealtToChampions 取决于接口版本，
 * 缺失时返回 undefined（不猜测、不填 0），调用方据此决定是否把该局算进"实测画像"。
 */
function splitDamage(stats: Record<string, unknown>): { phys?: number; magic?: number } {
  const phys = Number(stats.physicalDamageDealtToChampions)
  const magic = Number(stats.magicDamageDealtToChampions)
  const ok = (v: number): boolean => Number.isFinite(v) && v >= 0
  return {
    ...(ok(phys) ? { phys } : {}),
    ...(ok(magic) ? { magic } : {})
  }
}

export function parseLcuMatchList(
  raw: unknown,
  targetPuuid: string,
  bundle: BundleData
): CloudMatchListItem[] {
  const obj = (raw ?? {}) as { games?: RawGame[] | { games?: RawGame[] } }
  const gamesArr: RawGame[] = Array.isArray(obj.games)
    ? obj.games
    : Array.isArray(obj.games?.games)
      ? obj.games.games
      : []

  const items: CloudMatchListItem[] = []
  for (const g of gamesArr) {
    const gameId = Number(g.gameId ?? 0)
    if (!Number.isFinite(gameId) || gameId <= 0) continue

    const participants = Array.isArray(g.participants) ? g.participants : []
    const identities = Array.isArray(g.participantIdentities) ? g.participantIdentities : []
    if (participants.length === 0) continue

    let myParticipant = participants[0]
    if (targetPuuid && identities.length > 0) {
      const matchedId = identities.find((idEntry) => idEntry.player?.puuid === targetPuuid)
      if (matchedId?.participantId !== undefined) {
        const found = participants.find((p) => p.participantId === matchedId.participantId)
        if (found) myParticipant = found
      }
    }

    const stats = (myParticipant.stats ?? {}) as Record<string, unknown>
    const heroId = String(Number(myParticipant.championId ?? 0) || '')
    const hero = heroId ? bundle.heroes[heroId] : undefined
    const queueId = Number(g.queueId ?? 0) || 0
    const { queueName, isKiwi } = classifyQueue(queueId, String(g.gameMode ?? ''), bundle)

    items.push({
      gameId,
      gameCreation: Number(g.gameCreation ?? 0) || 0,
      durationSec: Math.max(0, Math.round(Number(g.gameDuration ?? 0) || 0)),
      queueId,
      queueName,
      isKiwi,
      heroId,
      heroEn: hero?.en ?? '',
      heroName: hero?.n ?? (heroId ? `英雄#${heroId}` : '未知英雄'),
      win: Boolean(stats.win),
      kills: Number(stats.kills ?? 0) || 0,
      deaths: Number(stats.deaths ?? 0) || 0,
      assists: Number(stats.assists ?? 0) || 0,
      level: Number(stats.champLevel ?? 1) || 1,
      itemIds: extractParticipantItems(stats),
      damageDealt: Number(stats.totalDamageDealtToChampions ?? 0) || 0,
      ...(() => {
        const split = splitDamage(stats)
        return {
          ...(split.phys !== undefined ? { physDamage: split.phys } : {}),
          ...(split.magic !== undefined ? { magicDamage: split.magic } : {})
        }
      })(),
      augmentIds: extractParticipantAugments(stats, bundle)
    })
  }

  return items.sort((a, b) => b.gameCreation - a.gameCreation)
}

export function parseLcuGameDetail(raw: unknown, bundle: BundleData): CloudGameDetail | null {
  if (!raw || typeof raw !== 'object') return null
  const g = raw as RawGame
  const gameId = Number(g.gameId ?? 0)
  if (!Number.isFinite(gameId) || gameId <= 0) return null

  const participants = Array.isArray(g.participants) ? g.participants : []
  const identities = Array.isArray(g.participantIdentities) ? g.participantIdentities : []
  const idByPid = new Map<number, RawIdentity>()
  for (const idEntry of identities) {
    if (typeof idEntry.participantId === 'number') {
      idByPid.set(idEntry.participantId, idEntry)
    }
  }

  const team100: MatchPlayerDigest[] = []
  const team200: MatchPlayerDigest[] = []

  for (const p of participants) {
    const pid = Number(p.participantId ?? -1)
    const idEntry = idByPid.get(pid)
    const stats = (p.stats ?? {}) as Record<string, unknown>
    const heroIdNum = Number(p.championId ?? 0)
    const heroId = heroIdNum > 0 ? String(heroIdNum) : null
    const hero = heroId ? bundle.heroes[heroId] : undefined
    const teamId = Number(p.teamId ?? 100)
    const digest: MatchPlayerDigest = {
      heroId,
      en: hero?.en ?? '',
      name: hero?.n ?? (heroId ? `英雄#${heroId}` : '未知英雄'),
      puuid: idEntry?.player?.puuid,
      playerName: formatIdentityPlayerName(idEntry),
      kills: Number(stats.kills ?? 0) || 0,
      deaths: Number(stats.deaths ?? 0) || 0,
      assists: Number(stats.assists ?? 0) || 0,
      damageDealt: Number(stats.totalDamageDealtToChampions ?? 0) || 0,
      ...(() => {
        const split = splitDamage(stats)
        return {
          ...(split.phys !== undefined ? { physDamage: split.phys } : {}),
          ...(split.magic !== undefined ? { magicDamage: split.magic } : {})
        }
      })(),
      win: Boolean(stats.win),
      teamId,
      itemIds: extractParticipantItems(stats),
      augmentIds: extractParticipantAugments(stats, bundle)
    }
    if (teamId === 200) team200.push(digest)
    else team100.push(digest)
  }

  const t100Raw = (Array.isArray(g.teams) ? g.teams : []).find((t) => t.teamId === 100)
  const team100Win =
    t100Raw !== undefined
      ? String(t100Raw.win).toLowerCase() === 'win' || t100Raw.win === true
      : Boolean(team100[0]?.win)

  const queueId = Number(g.queueId ?? 0) || 0
  const { queueName, isKiwi } = classifyQueue(queueId, String(g.gameMode ?? ''), bundle)

  return {
    gameId,
    gameCreation: Number(g.gameCreation ?? 0) || 0,
    durationSec: Math.max(0, Math.round(Number(g.gameDuration ?? 0) || 0)),
    queueId,
    queueName,
    isKiwi,
    team100Win,
    team100,
    team200
  }
}

export function buildMatchRecordFromCloudDetail(
  detail: CloudGameDetail,
  myPuuid: string,
  bundle: BundleData
): MatchRecord | null {
  const in100 = detail.team100.find((p) => p.puuid === myPuuid)
  const in200 = detail.team200.find((p) => p.puuid === myPuuid)
  const me = in100 ?? in200
  if (!me || !me.heroId) return null

  const allies = in100 ? detail.team100 : detail.team200
  const enemies = in100 ? detail.team200 : detail.team100
  const hero = bundle.heroes[me.heroId]
  const startedAt = detail.gameCreation > 0 ? detail.gameCreation : Date.now() - detail.durationSec * 1000
  const endedAt = startedAt + detail.durationSec * 1000
  const finalItemNames = me.itemIds.map((id) => bundle.items[id]?.n ?? '').filter(Boolean)

  const selectedAugments: SelectedAugmentRef[] = (me.augmentIds ?? [])
    .map((aid, idx) => {
      const aug = bundle.augments[aid]
      if (!aug) return null
      return { id: aid, name: aug.n, rarity: aug.r, round: idx + 1 }
    })
    .filter((x): x is SelectedAugmentRef => x !== null)

  return {
    id: `lcu_${detail.gameId}`,
    gameId: detail.gameId,
    source: 'lcu_cloud',
    startedAt,
    endedAt,
    durationSec: detail.durationSec,
    patch: bundle.patch,
    heroId: me.heroId,
    heroEn: me.en || hero?.en || '',
    heroName: me.name || hero?.n || '未知英雄',
    heroTitle: hero?.t ?? '',
    result: me.win ? 'win' : 'loss',
    kills: me.kills,
    deaths: me.deaths,
    assists: me.assists,
    damageDealt: me.damageDealt,
    ...(me.physDamage !== undefined ? { physDamageDealt: me.physDamage } : {}),
    ...(me.magicDamage !== undefined ? { magicDamageDealt: me.magicDamage } : {}),
    level: 18,
    finalGold: 0,
    unspentHighGoldDeaths: 0,
    finalItemIds: me.itemIds,
    finalItemNames,
    allies,
    enemies,
    rounds: [],
    selectedAugments,
    counterMissed: []
  }
}
