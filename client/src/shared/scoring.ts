import type {
  AugmentCatalogRow,
  AugmentSlotEval,
  BundleData,
  CardVerdict,
  HeroCatalogSummary,
  HexTier,
  RerollAdvice,
  SampleTier
} from './types.ts'

export function wilsonLowerBoundFromRate(rate: number, games: number, z = 1.96): number {
  if (games <= 0) return 0
  const p = Math.max(0, Math.min(1, rate))
  const z2 = z * z
  const denom = 1 + z2 / games
  const center = p + z2 / (2 * games)
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * games)) / games)
  return Math.max(0, (center - margin) / denom)
}

export function wilsonLowerBound(wins: number, games: number, z = 1.96): number {
  if (games <= 0) return 0
  return wilsonLowerBoundFromRate(wins / games, games, z)
}

export function sampleTier(games: number): SampleTier {
  if (games < 100) return 'insufficient'
  if (games < 250) return 'low'
  if (games < 1000) return 'medium'
  return 'high'
}

/**
 * 0–100 归一化分数（P1-7）：把"池内分位"映射成一把所有稀有度通用的尺子。
 *
 * 为什么不用绝对 delta：不同稀有度池的底噪不同，棱彩池整体胜率天然更高，
 * 直接比 delta 会让用户以为"棱彩永远强于银色"。先转池内分位再转 z，再线性映射到 50±18z。
 */
export function hexScoreFromRank(rank: number, total: number, games: number): number | null {
  if (games < 100 || rank <= 0 || total <= 0) return null
  // rank 1 是该稀有度池内最强；用中位秩修正避免 p=1 时 probit 发散
  const p = Math.max(1e-6, Math.min(1 - 1e-6, 1 - (rank - 0.5) / total))
  const z = probit(p)
  return Math.max(5, Math.min(99, Math.round(50 + 18 * z)))
}

/** 标准正态分位函数（Acklam 近似，误差 < 1e-9，够用于分数映射） */
function probit(p: number): number {
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239]
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1]
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783]
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416]
  const plow = 0.02425
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p))
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  }
  if (p > 1 - plow) {
    const q = Math.sqrt(-2 * Math.log(1 - p))
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  }
  const q = p - 0.5
  const r = q * q
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
}

export function hexTierOf(score: number | null): HexTier {
  if (score === null) return '样本过少'
  if (score < 48) return '拉完了'
  if (score < 63) return 'NPC'
  if (score < 73) return '人上人'
  if (score < 85) return '顶级'
  return '夯'
}

export function formatPctDelta(delta: number): string {
  const val = (delta * 100).toFixed(1)
  return delta >= 0 ? `+${val}%` : `${val}%`
}

function buildRarityRanks(
  bundle: BundleData,
  heroId: string,
  rarity: 0 | 1 | 2
): Map<string, number> {
  const map = bundle.hero_augments[heroId] ?? {}
  const candidates: Array<{ id: string; sortKey: number }> = []
  for (const [aid, tuple] of Object.entries(map)) {
    const aug = bundle.augments[aid]
    if (!aug || aug.r !== rarity) continue
    const [games, , fusedWrBps] = tuple
    if (games < 100) continue
    candidates.push({ id: aid, sortKey: wilsonLowerBoundFromRate(fusedWrBps / 10000, games) })
  }
  candidates.sort((a, b) => b.sortKey - a.sortKey)
  const ranks = new Map<string, number>()
  candidates.forEach((c, idx) => ranks.set(c.id, idx + 1))
  return ranks
}

function deriveVerdict(tier: SampleTier, delta: number, isBest: boolean): CardVerdict {
  if (tier === 'insufficient') return '数据不足'
  if (isBest && delta >= 0.005) return '首推'
  if (delta <= -0.02) return '避坑'
  if (delta >= 0.01) return '首推'
  return '可选'
}

function buildShortReason(
  verdict: CardVerdict,
  tier: SampleTier,
  delta: number,
  rank: number,
  total: number,
  patchChanged: boolean,
  reroll: RerollAdvice
): string {
  if (tier === 'insufficient') {
    return patchChanged ? '本版改动·样本不足百场' : '样本不足百场·谨慎参考'
  }
  const deltaText = formatPctDelta(delta)
  const rankText = rank > 0 ? `同级${rank}/${total}` : ''
  const changedText = patchChanged ? '·本版改动' : ''
  if (verdict === '避坑') {
    return `低于基准${deltaText}${changedText}·${reroll}`
  }
  if (tier === 'low') {
    return `低样本 ${deltaText} ${rankText}${changedText}`
  }
  return `${rankText} ${deltaText}${changedText}`.trim()
}

export function resolveHeroIdFromLive(
  bundle: BundleData,
  rawChampionName: string,
  championName: string
): string | null {
  const cleanRaw = rawChampionName.trim().replace(/^game_character_displayname_/i, '').toLowerCase()
  const cleanName = championName.trim()
  const cleanNameLower = cleanName.toLowerCase()

  if (cleanRaw) {
    for (const [hid, hero] of Object.entries(bundle.heroes)) {
      if ((hero.en ?? '').toLowerCase() === cleanRaw) {
        return hid
      }
    }
  }
  if (cleanNameLower) {
    for (const [hid, hero] of Object.entries(bundle.heroes)) {
      if ((hero.en ?? '').toLowerCase() === cleanNameLower || hero.n === cleanName || hero.t === cleanName) {
        return hid
      }
    }
  }
  return null
}

export function evaluateAugmentSlots(
  bundle: BundleData,
  heroId: string,
  offeredAugmentIds: string[],
  rerolledFlags: boolean[],
  rerollMargin = 0.005,
  ambiguousIdsList?: Array<string[] | null | undefined>
): AugmentSlotEval[] {
  const hero = bundle.heroes[heroId]
  if (!hero || offeredAugmentIds.length === 0) return []

  const heroBaseWr = hero.b / 10000
  const heroAugMap = bundle.hero_augments[heroId] ?? {}
  const rankCache = new Map<0 | 1 | 2, Map<string, number>>()

  const rawItems = offeredAugmentIds.map((aid, idx) => {
    const aug = aid ? bundle.augments[aid] : undefined
    const isUnrecognized = !aid || !aug
    const tuple = aid ? heroAugMap[aid] : undefined
    const rarity: 0 | 1 | 2 = aug ? aug.r : 0
    if (!rankCache.has(rarity)) {
      rankCache.set(rarity, buildRarityRanks(bundle, heroId, rarity))
    }
    const ranks = rankCache.get(rarity)!

    const games = tuple ? tuple[0] : 0
    const wins = tuple ? tuple[1] : 0
    const fusedWr = tuple ? tuple[2] / 10000 : heroBaseWr
    const flags = tuple ? tuple[3] : 0
    const tier = isUnrecognized ? 'insufficient' : sampleTier(games)
    const patchChanged = (flags & 1) !== 0 || (aug?.c ?? 0) === 1
    const lb = wilsonLowerBoundFromRate(fusedWr, games)
    const delta = fusedWr - heroBaseWr
    const rank = ranks.get(aid) ?? 0
    const poolMean = (hero.es[rarity] ?? hero.b) / 10000

    return {
      slotIndex: idx,
      augmentId: aid,
      isUnrecognized,
      name: aug ? aug.n : aid ? `强化 #${aid}` : '未识别',
      rarity,
      games,
      wins,
      fusedWinRate: fusedWr,
      deltaWinRate: delta,
      wilsonLower: lb,
      rarityRank: rank,
      rarityTotal: ranks.size,
      sampleTier: tier,
      patchChanged,
      poolMean,
      rerolled: Boolean(rerolledFlags[idx]),
      sortScore: isUnrecognized || tier === 'insufficient' ? -1 : lb
    }
  })

  let bestIdx = -1
  for (let i = 0; i < rawItems.length; i++) {
    if (rawItems[i].isUnrecognized) continue
    if (bestIdx === -1 || rawItems[i].sortScore > rawItems[bestIdx].sortScore) {
      bestIdx = i
    }
  }
  const othersAllRerolled =
    bestIdx !== -1 &&
    rawItems.every((item, i) => i === bestIdx || (!item.isUnrecognized && item.rerolled))

  return rawItems.map((item, idx) => {
    const isBest = idx === bestIdx && item.sampleTier !== 'insufficient'
    let rerollAdvice: RerollAdvice
    if (item.isUnrecognized) {
      rerollAdvice = '未识别'
    } else if (item.rerolled) {
      rerollAdvice = '已刷新'
    } else if (bestIdx !== -1 && idx !== bestIdx) {
      rerollAdvice = '先刷博上限'
    } else if (othersAllRerolled && item.fusedWinRate < item.poolMean - rerollMargin) {
      rerollAdvice = '保底也烂·换'
    } else {
      rerollAdvice = '保底别换'
    }

    const verdict = deriveVerdict(item.sampleTier, item.deltaWinRate, isBest)

    let resolvedName = item.name
    let resolvedRarity = item.rarity
    let resolvedReason: string
    let ambiguousOptions: AugmentSlotEval['ambiguousOptions']

    const rawAmbig = item.isUnrecognized ? (ambiguousIdsList?.[idx] ?? []).filter((id) => Boolean(bundle.augments[id])) : []
    if (item.isUnrecognized && rawAmbig.length >= 2) {
      ambiguousOptions = rawAmbig.map((candId) => {
        const candAug = bundle.augments[candId]
        const candTuple = heroAugMap[candId]
        const candGames = candTuple ? candTuple[0] : 0
        const candWr = candTuple ? candTuple[2] / 10000 : heroBaseWr
        const candTier = sampleTier(candGames)
        const candDelta = candWr - heroBaseWr
        const candVerdict = deriveVerdict(candTier, candDelta, false)
        return {
          id: candId,
          name: candAug.n,
          verdict: candVerdict,
          deltaWinRate: candDelta,
          games: candGames
        }
      })
      resolvedName = `${bundle.augments[rawAmbig[0]].n}（重名对比）`
      resolvedRarity = bundle.augments[rawAmbig[0]].r
      resolvedReason = ambiguousOptions
        .map((opt) => {
          const sign = opt.deltaWinRate >= 0 ? '+' : ''
          return `「${opt.name}」${opt.verdict} (${sign}${(opt.deltaWinRate * 100).toFixed(1)}%)`
        })
        .join(' ｜ ')
    } else if (item.isUnrecognized) {
      resolvedReason = '该槽位暂未命中，可点顶栏「↻ 重扫」或按 F8 重试'
    } else {
      resolvedReason = buildShortReason(
        verdict,
        item.sampleTier,
        item.deltaWinRate,
        item.rarityRank,
        item.rarityTotal,
        item.patchChanged,
        rerollAdvice
      )
    }

    return {
      slotIndex: item.slotIndex,
      augmentId: item.augmentId,
      name: resolvedName,
      rarity: resolvedRarity,
      games: item.games,
      wins: item.wins,
      fusedWinRate: item.fusedWinRate,
      deltaWinRate: item.deltaWinRate,
      wilsonLower: item.wilsonLower,
      rarityRank: item.rarityRank,
      rarityTotal: item.rarityTotal,
      sampleTier: item.sampleTier,
      patchChanged: item.patchChanged,
      rerollAdvice,
      verdict,
      hexScore: hexScoreFromRank(item.rarityRank, item.rarityTotal, item.games),
      hexTier: hexTierOf(hexScoreFromRank(item.rarityRank, item.rarityTotal, item.games)),
      reason: resolvedReason,
      isBest,
      ...(ambiguousOptions ? { ambiguousOptions } : {})
    }
  })
}

export function getHeroCatalogSummary(bundle: BundleData, heroId: string): HeroCatalogSummary | null {
  const hero = bundle.heroes[heroId]
  if (!hero) return null

  const augEntries = Object.entries(bundle.hero_augments[heroId] ?? {})
    .filter(([, tuple]) => tuple[0] >= 100)
    .map(([aid, tuple]) => {
      const aug = bundle.augments[aid]
      return {
        id: aid,
        name: aug?.n ?? aid,
        rarity: (aug?.r ?? 0) as 0 | 1 | 2,
        delta: (tuple[2] - hero.b) / 10000,
        games: tuple[0],
        lb: wilsonLowerBoundFromRate(tuple[2] / 10000, tuple[0])
      }
    })
    .sort((a, b) => b.lb - a.lb)
    .slice(0, 8)
    .map(({ id, name, rarity, delta, games }) => ({ id, name, rarity, delta, games }))

  const spells = (bundle.hero_spells[heroId] ?? []).slice(0, 3).map(([pair, games, wins]) => ({
    pair,
    games,
    winRate: games > 0 ? wins / games : 0
  }))

  const builds = (bundle.core_builds[heroId] ?? []).slice(0, 3).map(([ids, games, wins]) => ({
    items: ids.map((iid) => ({ id: iid, name: bundle.items[iid]?.n ?? iid })),
    games,
    winRate: games > 0 ? wins / games : 0
  }))

  const topItems = (bundle.hero_items[heroId] ?? []).slice(0, 8).map(([iid, games, wins]) => ({
    id: iid,
    name: bundle.items[iid]?.n ?? iid,
    gold: bundle.items[iid]?.g ?? 0,
    games,
    winRate: games > 0 ? wins / games : 0
  }))

  return {
    id: heroId,
    en: hero.en,
    name: hero.n,
    title: hero.t,
    tags: hero.tags,
    games: hero.g,
    winRate: hero.g > 0 ? hero.w / hero.g : 0,
    rank: hero.rk,
    balance: hero.bal,
    topAugments: augEntries,
    topSpells: spells,
    coreBuilds: builds,
    topItems
  }
}

export function pickDistinctSimIds(pool: ReadonlyArray<{ aid: string }>, slotCount: 3 | 4): string[] {
  if (pool.length === 0) return []
  if (pool.length <= slotCount) {
    return pool.map((x) => x.aid)
  }
  const picked: string[] = []
  const seen = new Set<string>()
  const candidateIndices =
    slotCount === 3
      ? [0, Math.floor(pool.length / 2), pool.length - 1]
      : [0, Math.max(1, Math.floor(pool.length / 3)), Math.max(2, Math.floor((pool.length * 2) / 3)), pool.length - 1]

  for (const idx of candidateIndices) {
    const aid = pool[idx]?.aid
    if (aid && !seen.has(aid)) {
      seen.add(aid)
      picked.push(aid)
    }
  }
  for (const item of pool) {
    if (picked.length >= slotCount) break
    if (!seen.has(item.aid)) {
      seen.add(item.aid)
      picked.push(item.aid)
    }
  }
  return picked
}

export function getAugmentCatalogIndex(bundle: BundleData): AugmentCatalogRow[] {
  const stats = new Map<string, { games: number; wins: number; heroCount: number }>()
  for (const augMap of Object.values(bundle.hero_augments)) {
    for (const [aid, tuple] of Object.entries(augMap)) {
      const [g, w] = tuple
      if (g <= 0) continue
      const prev = stats.get(aid) ?? { games: 0, wins: 0, heroCount: 0 }
      prev.games += g
      prev.wins += w
      if (g >= 30) prev.heroCount += 1
      stats.set(aid, prev)
    }
  }

  const rows = Object.entries(bundle.augments).map(([id, aug]) => {
    const agg = stats.get(id) ?? { games: 0, wins: 0, heroCount: 0 }
    const avgWinRate = agg.games > 0 ? agg.wins / agg.games : 0.5
    const lb = wilsonLowerBound(agg.wins, agg.games)
    return {
      id,
      name: aug.n,
      rarity: aug.r,
      patchChanged: aug.c === 1,
      games: agg.games,
      avgWinRate,
      wilsonLower: lb,
      heroCount: agg.heroCount
    }
  })

  // 图鉴同样用 0–100 分与五档语义（P1-7），但池子是"同一稀有度全强化"而不是"单英雄卡池"：
  // 分组算池内分位，才能让棱彩和银色的"夯"表达同一个含义（池内第 1 梯队）。
  const groups = new Map<number, typeof rows>()
  for (const row of rows) {
    const g = groups.get(row.rarity) ?? []
    g.push(row)
    groups.set(row.rarity, g)
  }
  const byRarityRank = new Map<string, number>()
  for (const group of groups.values()) {
    const sorted = [...group].sort((a, b) => b.wilsonLower - a.wilsonLower || b.games - a.games)
    sorted.forEach((row, i) => byRarityRank.set(row.id, i + 1))
  }
  const withScore = rows.map((row) => {
    const rank = byRarityRank.get(row.id) ?? 0
    const total = groups.get(row.rarity)?.length ?? 0
    const score = hexScoreFromRank(rank, total, row.games)
    return { ...row, hexScore: score, hexTier: hexTierOf(score) }
  })

  return withScore.sort(
    (a, b) => b.wilsonLower - a.wilsonLower || b.avgWinRate - a.avgWinRate || b.games - a.games
  )
}
