import {
  buildMatchRecordFromCloudDetail,
  parseLcuGameDetail,
  parseLcuMatchList,
  parseRankedStats
} from '../shared/lcuHistoryParser'
import type {
  BundleData,
  CloudGameDetail,
  CloudMatchListItem,
  MatchRecord,
  PlayerProfilePayload
} from '../shared/types'
import { getLcuAuthState, requestLoopbackJson } from './localClient'

interface RawSummoner {
  puuid?: string
  displayName?: string
  gameName?: string
  tagLine?: string
  summonerLevel?: number
  profileIconId?: number
}

function emptyRank(queueLabel: string) {
  return { queueLabel, tierCn: '未定级', division: '', lp: 0, wins: 0, losses: 0, unranked: true }
}

function failProfile(error: string): PlayerProfilePayload {
  return {
    ok: false,
    error,
    puuid: '',
    displayName: '',
    gameName: '',
    tagLine: '',
    summonerLevel: 0,
    profileIconId: 0,
    soloRank: emptyRank('单双排'),
    flexRank: emptyRank('灵活组排'),
    privacyHidden: false,
    recentMatches: [],
    summary: {
      total: 0,
      wins: 0,
      losses: 0,
      winRate: null,
      avgKda: '0.0/0.0/0.0',
      kiwiTotal: 0,
      kiwiWinRate: null
    }
  }
}

async function resolveSummoner(
  port: number,
  authHeader: string,
  query: { puuid?: string; name?: string }
): Promise<RawSummoner | null> {
  const puuid = query.puuid?.trim()
  if (puuid) {
    try {
      const res = await requestLoopbackJson(
        port,
        `/lol-summoner/v2/summoners/puuid/${encodeURIComponent(puuid)}`,
        authHeader,
        2500
      )
      return (res.data as RawSummoner) ?? null
    } catch {
      return null
    }
  }

  const rawName = (query.name ?? '').trim()
  if (!rawName) {
    try {
      const res = await requestLoopbackJson(port, '/lol-summoner/v1/current-summoner', authHeader, 2500)
      return (res.data as RawSummoner) ?? null
    } catch {
      return null
    }
  }

  if (rawName.includes('#')) {
    const hashIdx = rawName.indexOf('#')
    const gameName = rawName.slice(0, hashIdx).trim()
    const tagLine = rawName.slice(hashIdx + 1).trim()
    if (gameName && tagLine) {
      try {
        const aliasRes = await requestLoopbackJson(
          port,
          `/lol-summoner/v1/alias/lookup?gameName=${encodeURIComponent(gameName)}&tagLine=${encodeURIComponent(tagLine)}`,
          authHeader,
          2500
        )
        const aliasData = aliasRes.data as { puuid?: string }
        if (aliasData?.puuid) {
          const sumRes = await requestLoopbackJson(
            port,
            `/lol-summoner/v2/summoners/puuid/${encodeURIComponent(aliasData.puuid)}`,
            authHeader,
            2500
          )
          return (sumRes.data as RawSummoner) ?? null
        }
      } catch {
        // fallback to legacy summoner name lookup
      }
    }
  }

  const baseName = rawName.includes('#') ? rawName.split('#')[0].trim() : rawName
  try {
    const res = await requestLoopbackJson(
      port,
      `/lol-summoner/v1/summoners?name=${encodeURIComponent(baseName)}`,
      authHeader,
      2500
    )
    return (res.data as RawSummoner) ?? null
  } catch {
    return null
  }
}

export async function fetchPlayerProfileLcu(
  query: { puuid?: string; name?: string },
  bundle: BundleData
): Promise<PlayerProfilePayload> {
  const authState = await getLcuAuthState()
  if (!authState.ok) {
    return failProfile(authState.error)
  }

  const summoner = await resolveSummoner(authState.port, authState.authHeader, query)
  if (!summoner?.puuid) {
    return failProfile(`未找到召唤师：${query.name || query.puuid || '当前账号'}（请确认处于同一大区或输入完整 游戏名#标签）`)
  }

  const puuid = summoner.puuid
  const gameName = (summoner.gameName ?? '').trim()
  const tagLine = (summoner.tagLine ?? '').trim()
  const displayName = gameName && tagLine ? `${gameName}#${tagLine}` : (summoner.displayName ?? gameName) || '未知玩家'

  const [rankedRes, matchRes] = await Promise.allSettled([
    requestLoopbackJson(
      authState.port,
      `/lol-ranked/v1/ranked-stats/${encodeURIComponent(puuid)}`,
      authState.authHeader,
      3500
    ),
    requestLoopbackJson(
      authState.port,
      `/lol-match-history/v1/products/lol/${encodeURIComponent(puuid)}/matches?begIndex=0&endIndex=29`,
      authState.authHeader,
      4500
    )
  ])

  const ranks =
    rankedRes.status === 'fulfilled'
      ? parseRankedStats(rankedRes.value.data)
      : { soloRank: emptyRank('单双排'), flexRank: emptyRank('灵活组排') }

  let privacyHidden = false
  let recentMatches: CloudMatchListItem[] = []
  if (matchRes.status === 'fulfilled') {
    recentMatches = parseLcuMatchList(matchRes.value.data, puuid, bundle)
    if (recentMatches.length === 0) {
      privacyHidden = true
    }
  } else {
    privacyHidden = true
  }

  const total = recentMatches.length
  const wins = recentMatches.filter((m) => m.win).length
  const losses = total - wins
  const sumK = recentMatches.reduce((acc, m) => acc + m.kills, 0)
  const sumD = recentMatches.reduce((acc, m) => acc + m.deaths, 0)
  const sumA = recentMatches.reduce((acc, m) => acc + m.assists, 0)
  const kiwiMatches = recentMatches.filter((m) => m.isKiwi)
  const kiwiWins = kiwiMatches.filter((m) => m.win).length

  return {
    ok: true,
    puuid,
    displayName,
    gameName,
    tagLine,
    summonerLevel: Number(summoner.summonerLevel ?? 0) || 0,
    profileIconId: Number(summoner.profileIconId ?? 0) || 0,
    soloRank: ranks.soloRank,
    flexRank: ranks.flexRank,
    privacyHidden,
    recentMatches,
    summary: {
      total,
      wins,
      losses,
      winRate: total > 0 ? wins / total : null,
      avgKda: total > 0 ? `${(sumK / total).toFixed(1)}/${(sumD / total).toFixed(1)}/${(sumA / total).toFixed(1)}` : '0.0/0.0/0.0',
      kiwiTotal: kiwiMatches.length,
      kiwiWinRate: kiwiMatches.length > 0 ? kiwiWins / kiwiMatches.length : null
    }
  }
}

export async function fetchCloudGameDetailLcu(
  gameId: number,
  bundle: BundleData
): Promise<{ ok: boolean; detail?: CloudGameDetail; error?: string }> {
  const authState = await getLcuAuthState()
  if (!authState.ok) {
    return { ok: false, error: authState.error }
  }
  try {
    const res = await requestLoopbackJson(
      authState.port,
      `/lol-match-history/v1/games/${gameId}`,
      authState.authHeader,
      4500
    )
    const detail = parseLcuGameDetail(res.data, bundle)
    if (!detail) {
      return { ok: false, error: '对局详情数据为空或格式不兼容' }
    }
    return { ok: true, detail }
  } catch (err) {
    return {
      ok: false,
      error: `读取对局详情失败：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

export async function fetchSelfCloudKiwiMatchesLcu(
  bundle: BundleData,
  maxPages = 3,
  maxDetails = 18
): Promise<{ ok: boolean; scannedCount: number; records: MatchRecord[]; error?: string }> {
  const authState = await getLcuAuthState()
  if (!authState.ok) {
    return { ok: false, scannedCount: 0, records: [], error: authState.error }
  }

  const me = await resolveSummoner(authState.port, authState.authHeader, {})
  if (!me?.puuid) {
    return { ok: false, scannedCount: 0, records: [], error: '未能从 LCU 读取当前登录召唤师信息' }
  }
  const myPuuid = me.puuid

  const kiwiListItems: CloudMatchListItem[] = []
  let scannedCount = 0
  const pageSize = 20

  for (let page = 0; page < maxPages; page++) {
    const beg = page * pageSize
    const end = beg + pageSize - 1
    try {
      const res = await requestLoopbackJson(
        authState.port,
        `/lol-match-history/v1/products/lol/${encodeURIComponent(myPuuid)}/matches?begIndex=${beg}&endIndex=${end}`,
        authState.authHeader,
        4500
      )
      const list = parseLcuMatchList(res.data, myPuuid, bundle)
      if (list.length === 0) break
      scannedCount += list.length
      for (const item of list) {
        if (item.isKiwi && !kiwiListItems.some((x) => x.gameId === item.gameId)) {
          kiwiListItems.push(item)
        }
      }
      if (list.length < pageSize || kiwiListItems.length >= maxDetails) break
    } catch {
      break
    }
  }

  const targets = kiwiListItems.slice(0, maxDetails)
  const records: MatchRecord[] = []

  // Fetch full 10-player details gently in batches of 3
  for (let i = 0; i < targets.length; i += 3) {
    const chunk = targets.slice(i, i + 3)
    const settled = await Promise.allSettled(
      chunk.map((item) =>
        requestLoopbackJson(
          authState.port,
          `/lol-match-history/v1/games/${item.gameId}`,
          authState.authHeader,
          4500
        )
      )
    )
    for (const s of settled) {
      if (s.status !== 'fulfilled') continue
      const detail = parseLcuGameDetail(s.value.data, bundle)
      if (!detail) continue
      const rec = buildMatchRecordFromCloudDetail(detail, myPuuid, bundle)
      if (rec) records.push(rec)
    }
  }

  return { ok: true, scannedCount, records }
}
