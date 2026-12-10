import type {
  BalanceBadge,
  BundleData,
  ChampSelectAdvicePayload,
  ChampSelectHeroEval,
  ChampSelectSessionSummary,
  HeroBalanceModifiers,
  TeamCompAnalysis
} from './types.ts'

const SPELL_NAMES: Record<string, string> = {
  '1': '净化',
  '3': '虚弱',
  '4': '闪现',
  '6': '疾跑',
  '7': '治疗',
  '11': '惩戒',
  '13': '清晰术',
  '14': '点燃',
  '21': '屏障',
  '32': '雪球'
}

function fmtSignedPct(multiplier: number): string {
  const delta = Math.round((multiplier - 1) * 100)
  return delta >= 0 ? `+${delta}%` : `${delta}%`
}

export function formatBalanceBadges(bal?: HeroBalanceModifiers): {
  badges: BalanceBadge[]
  verdict: ChampSelectHeroEval['balanceVerdict']
} {
  if (!bal) return { badges: [], verdict: '原版' }
  const badges: BalanceBadge[] = []
  let buffCount = 0
  let nerfCount = 0

  if (typeof bal.d === 'number' && Math.abs(bal.d - 1) >= 0.005) {
    const isBuff = bal.d > 1
    badges.push({ label: `伤害 ${fmtSignedPct(bal.d)}`, tone: isBuff ? 'buff' : 'nerf' })
    if (isBuff) buffCount += 1
    else nerfCount += 1
  }
  if (typeof bal.t === 'number' && Math.abs(bal.t - 1) >= 0.005) {
    // Lower dmg_taken (< 1.0) is a buff; higher dmg_taken (> 1.0) is a nerf
    const isBuff = bal.t < 1
    badges.push({ label: `承伤 ${fmtSignedPct(bal.t)}`, tone: isBuff ? 'buff' : 'nerf' })
    if (isBuff) buffCount += 1
    else nerfCount += 1
  }
  if (typeof bal.h === 'number' && Math.abs(bal.h - 1) >= 0.005) {
    const isBuff = bal.h > 1
    badges.push({ label: `治疗 ${fmtSignedPct(bal.h)}`, tone: isBuff ? 'buff' : 'nerf' })
    if (isBuff) buffCount += 1
    else nerfCount += 1
  }
  if (typeof bal.s === 'number' && Math.abs(bal.s - 1) >= 0.005) {
    const isBuff = bal.s > 1
    badges.push({ label: `护盾 ${fmtSignedPct(bal.s)}`, tone: isBuff ? 'buff' : 'nerf' })
    if (isBuff) buffCount += 1
    else nerfCount += 1
  }
  if (typeof bal.ah === 'number' && bal.ah !== 0) {
    const isBuff = bal.ah > 0
    badges.push({ label: `急速 ${bal.ah > 0 ? `+${bal.ah}` : bal.ah}`, tone: isBuff ? 'buff' : 'nerf' })
    if (isBuff) buffCount += 1
    else nerfCount += 1
  }
  if (typeof bal.ten === 'number' && Math.abs(bal.ten - 1) >= 0.005) {
    const isBuff = bal.ten > 1
    badges.push({ label: `韧性 ${fmtSignedPct(bal.ten)}`, tone: isBuff ? 'buff' : 'nerf' })
    if (isBuff) buffCount += 1
    else nerfCount += 1
  }
  if (typeof bal.as === 'number' && Math.abs(bal.as - 1) >= 0.005) {
    const isBuff = bal.as > 1
    const pct = ((bal.as - 1) * 100).toFixed(1).replace(/\.0$/, '')
    badges.push({ label: `攻速 ${bal.as > 1 ? `+${pct}%` : `${pct}%`}`, tone: isBuff ? 'buff' : 'nerf' })
    if (isBuff) buffCount += 1
    else nerfCount += 1
  }
  if (typeof bal.er === 'number' && Math.abs(bal.er - 1) >= 0.005) {
    const isBuff = bal.er > 1
    badges.push({ label: `能量 ${fmtSignedPct(bal.er)}`, tone: isBuff ? 'buff' : 'nerf' })
    if (isBuff) buffCount += 1
    else nerfCount += 1
  }

  let verdict: ChampSelectHeroEval['balanceVerdict'] = '原版'
  if (buffCount > 0 && nerfCount === 0) verdict = '加强'
  else if (nerfCount > 0 && buffCount === 0) verdict = '削弱'
  else if (buffCount > 0 && nerfCount > 0) verdict = '调整'

  return { badges, verdict }
}

function tierFromRank(rank: number, total: number): ChampSelectHeroEval['tier'] {
  if (rank <= 0 || total <= 0) return 'B'
  const pct = rank / total
  if (pct <= 0.1) return 'S+'
  if (pct <= 0.25) return 'S'
  if (pct <= 0.55) return 'A'
  if (pct <= 0.8) return 'B'
  return 'C'
}

function formatSpellPairText(pair: string): string {
  return pair
    .split('+')
    .map((id) => SPELL_NAMES[id.trim()] ?? `技能#${id.trim()}`)
    .join(' + ')
}

function spellsEqual(mySpells: [number, number], recPair: string | null): boolean {
  if (!recPair) return false
  const recSet = recPair
    .split('+')
    .map((x) => Number(x.trim()))
    .filter((n) => n > 0)
    .sort((a, b) => a - b)
  const mySet = mySpells.filter((n) => n > 0).sort((a, b) => a - b)
  if (recSet.length !== 2 || mySet.length !== 2) return false
  return recSet[0] === mySet[0] && recSet[1] === mySet[1]
}

function isHeroAp(tags: string[]): boolean {
  return tags.includes('Mage') || (tags.includes('Support') && !tags.includes('Tank'))
}

function isHeroAd(tags: string[]): boolean {
  return tags.includes('Marksman') || tags.includes('Assassin') || (tags.includes('Fighter') && !tags.includes('Mage'))
}

function isHeroFrontline(tags: string[]): boolean {
  return tags.includes('Tank') || tags.includes('Fighter')
}

/** 五维补位标签：用英雄标签判断，够用且可解释（不做伪精确的技能级判定） */
export type CompDim = 'front' | 'cc' | 'dps' | 'burst' | 'sustain'

const DIM_LABEL: Record<CompDim, string> = {
  front: '前排',
  cc: '控制',
  dps: '持续输出',
  burst: '爆发',
  sustain: '续航'
}

function heroDims(tags: string[]): CompDim[] {
  const dims: CompDim[] = []
  if (tags.includes('Tank')) dims.push('front')
  else if (tags.includes('Fighter')) dims.push('front')
  if (tags.includes('Tank') || tags.includes('Support')) dims.push('cc')
  if (tags.includes('Marksman') || tags.includes('Fighter')) dims.push('dps')
  if (tags.includes('Assassin') || tags.includes('Mage')) dims.push('burst')
  if (tags.includes('Support') || tags.includes('Tank')) dims.push('sustain')
  return dims
}

/** 上限：一个维度超过这个人数就开始惩罚，而不是继续加同质英雄 */
const DIM_CAP: Record<'ap' | 'ad' | 'front', number> = { ap: 3, ad: 3, front: 3 }
/** 补一个缺口的分值（比旧的 0.018 常数更保守：分给多个缺口而不是全押前排） */
const GAP_FILL_BONUS = 0.007
/** 溢出每多一人扣的分 */
const OVERLOAD_PENALTY = 0.01
/**
 * 前排硬门的代价封顶：队伍没前排时若"最优非前排"比"最优前排"高出这个数以上，
 * 就只提示缺前排、不再把核心强行沉底（实测这种局面占 11%，最大代价 7.9pp）。
 */
const FRONT_GATE_MAX_COST = 0.03

function analyzeTeamComp(bundle: BundleData, teamHeroIds: string[]): TeamCompAnalysis {
  let apCount = 0
  let adCount = 0
  let tankCount = 0
  let frontCount = 0
  let supportCount = 0
  let wrSum = 0
  let wrCnt = 0

  for (const hid of teamHeroIds) {
    const h = bundle.heroes[hid]
    if (!h) continue
    if (isHeroAp(h.tags)) apCount += 1
    if (isHeroAd(h.tags)) adCount += 1
    if (h.tags.includes('Tank')) tankCount += 1
    // 前排口径必须与 heroDims/isHeroFrontline 一致（Tank + Fighter），
    // 否则 "战士算前排" 与 "tankCount 只数坦克" 会各说各话。
    if (isHeroFrontline(h.tags)) frontCount += 1
    if (h.tags.includes('Support')) supportCount += 1
    if (h.g > 0) {
      wrSum += h.b / 10000
      wrCnt += 1
    }
  }

  // 五维覆盖：只统计 >=3 人的阵容（单双排不该报"缺前排"）
  const dimCount = new Map<CompDim, number>()
  for (const hid of teamHeroIds) {
    const h = bundle.heroes[hid]
    if (!h) continue
    for (const dim of heroDims(h.tags)) {
      dimCount.set(dim, (dimCount.get(dim) ?? 0) + 1)
    }
  }

  const gaps: string[] = []
  const overloads: string[] = []
  const warnings: string[] = []
  if (teamHeroIds.length >= 3) {
    for (const [dim, label] of Object.entries(DIM_LABEL) as Array<[CompDim, string]>) {
      if ((dimCount.get(dim) ?? 0) === 0) {
        gaps.push(label)
        warnings.push(`缺${label}`)
      }
    }
    if (apCount > DIM_CAP.ap) {
      overloads.push(`法系 ${apCount} 人溢出`)
      warnings.push(`法系偏多 ${apCount} 人，易被堆魔抗`)
    }
    if (adCount > DIM_CAP.ad) {
      overloads.push(`物理 ${adCount} 人溢出`)
      warnings.push(`物理偏多 ${adCount} 人，易被堆护甲`)
    }
    if (frontCount > DIM_CAP.front) {
      overloads.push(`前排 ${frontCount} 人溢出`)
      warnings.push(`前排堆叠 ${frontCount} 人，输出不足`)
    }
  }

  const avgWinRate = wrCnt > 0 ? wrSum / wrCnt : 0.5
  const summary =
    gaps.length > 0
      ? `补位优先：${gaps.slice(0, 3).join(' / ')}`
      : overloads.length > 0
        ? overloads.slice(0, 2).join(' · ')
        : '物法与前排结构均衡'
  return { apCount, adCount, tankCount, frontCount, supportCount, avgWinRate, warnings, summary, gaps, overloads }
}

function evalHeroCard(
  bundle: BundleData,
  heroId: string,
  totalHeroes: number,
  mySpells?: [number, number],
  compFitTag: string | null = null
): ChampSelectHeroEval | null {
  const h = bundle.heroes[heroId]
  if (!h) return null
  const { badges, verdict } = formatBalanceBadges(h.bal)
  const topSpell = bundle.hero_spells[heroId]?.[0]?.[0] ?? null
  return {
    id: heroId,
    en: h.en,
    name: h.n,
    title: h.t,
    tags: h.tags,
    winRate: h.b / 10000,
    rank: h.rk,
    tier: tierFromRank(h.rk, totalHeroes),
    games: h.g,
    balanceBadges: badges,
    balanceVerdict: verdict,
    compFitTag,
    recommendedSpellPair: topSpell,
    recommendedSpellText: topSpell ? formatSpellPairText(topSpell) : null,
    spellsMatched: mySpells ? spellsEqual(mySpells, topSpell) : false
  }
}

export function buildChampSelectAdvice(
  bundle: BundleData,
  session: ChampSelectSessionSummary,
  queueName: string,
  isSimulation = false
): ChampSelectAdvicePayload {
  const totalHeroes = Object.keys(bundle.heroes).length
  const teamAnalysis = analyzeTeamComp(bundle, session.myTeamHeroIds)

  const myHero = session.myChampionId
    ? evalHeroCard(bundle, session.myChampionId, totalHeroes, session.mySpellIds)
    : null

  const myTeam = session.myTeamHeroIds
    .map((id) => evalHeroCard(bundle, id, totalHeroes))
    .filter((x): x is ChampSelectHeroEval => x !== null)

  // 前排是否真的缺：用与 hardGate / 五维 front 同一口径（Tank + Fighter），
  // 而不是"有没有纯坦克"。否则 2 个战士在场时文案说"结构均衡"、候补席却仍按缺前排处理。
  // 门槛也要与 analyzeTeamComp 一致（<3 人时不判缺口），否则 1–2 人自定义房会出现
  // "文案说均衡、候补席却按缺前排一刀切沉底"。
  const hasEnoughTeam = session.myTeamHeroIds.length >= 3
  const needFront = hasEnoughTeam && teamAnalysis.frontCount === 0

  // 硬门代价评估：候补席里最优前排 vs 最优非前排的胜率差。
  // 若差得太多（>FRONT_GATE_MAX_COST），说明"补结构"要用 3pp 以上的真实胜率去换，不值。
  const benchWr = (id: string): number => {
    const h = bundle.heroes[id]
    return h && h.g > 0 ? h.b / 10000 : 0
  }
  const benchFront = session.benchHeroIds.filter((id) => {
    const h = bundle.heroes[id]
    return h ? isHeroFrontline(h.tags) : false
  })
  const bestFrontWr = benchFront.reduce((m, id) => Math.max(m, benchWr(id)), 0)
  const bestNonFrontWr = session.benchHeroIds
    .filter((id) => {
      const h = bundle.heroes[id]
      return h ? !isHeroFrontline(h.tags) : false
    })
    .reduce((m, id) => Math.max(m, benchWr(id)), 0)
  const frontGateRelaxed =
    needFront && benchFront.length > 0 && bestNonFrontWr - bestFrontWr > FRONT_GATE_MAX_COST
  if (frontGateRelaxed) {
    teamAnalysis.warnings.push(
      `缺前排，但最优前排比候补核心低 ${((bestNonFrontWr - bestFrontWr) * 100).toFixed(1)}pp，按胜率优先不再沉底`
    )
  }
  const needAp = teamAnalysis.apCount === 0
  const needAd = teamAnalysis.adCount === 0

  const benchWithScore = session.benchHeroIds
    .map((id) => {
      const h = bundle.heroes[id]
      if (!h) return null
      const dims = heroDims(h.tags)
      const fitReasons: string[] = []
      let bonus = 0

      // 缺口：每补一个五维缺口算一份，最多两份（避免"全能"英雄被无脑顶到第一）
      let filled = 0
      for (const gapLabel of teamAnalysis.gaps) {
        const dim = (Object.entries(DIM_LABEL) as Array<[CompDim, string]>).find(([, l]) => l === gapLabel)?.[0]
        if (dim && dims.includes(dim) && filled < 2) {
          fitReasons.push(`补${gapLabel}`)
          filled += 1
        }
      }
      if (filled > 0) bonus += filled * GAP_FILL_BONUS
      // 物法缺口沿用原来的语义（标签判定，不与五维重复计分）
      if (needAp && isHeroAp(h.tags) && !fitReasons.includes('补法伤')) bonus += 0.004
      if (needAd && isHeroAd(h.tags) && !fitReasons.includes('补物理')) bonus += 0.004

      // 溢出：往已经堆满的维度再加人，扣分
      let overloadPenalty = 0
      if (teamAnalysis.overloads.some((o) => o.startsWith('法系')) && isHeroAp(h.tags)) {
        overloadPenalty += OVERLOAD_PENALTY
      }
      if (teamAnalysis.overloads.some((o) => o.startsWith('物理')) && isHeroAd(h.tags)) {
        overloadPenalty += OVERLOAD_PENALTY
      }
      if (teamAnalysis.overloads.some((o) => o.startsWith('前排')) && isHeroFrontline(h.tags)) {
        overloadPenalty += OVERLOAD_PENALTY
      }

      // 硬门：队伍一个前排都没有时，非前排英雄一律置底（不是"少加分"，而是直接排到后面）
      const hardGate = needFront && !isHeroFrontline(h.tags) && !frontGateRelaxed
      const compFitTag = fitReasons.length > 0 ? fitReasons.slice(0, 2).join('·') : null
      const card = evalHeroCard(bundle, id, totalHeroes, undefined, compFitTag)
      if (!card) return null
      card.fitReasons = fitReasons
      card.hardGate = hardGate
      const sortKey = hardGate ? -1 + card.winRate * 0.1 : card.winRate + bonus - overloadPenalty
      return { card, sortKey }
    })
    .filter((x): x is { card: ChampSelectHeroEval; sortKey: number } => x !== null)
    .sort((a, b) => b.sortKey - a.sortKey)

  return {
    visible: true,
    isSimulation,
    queueName: queueName || '海克斯大乱斗',
    rerollsRemaining: session.rerollsRemaining,
    myHero,
    myTeam,
    benchRanked: benchWithScore.map((x) => x.card),
    teamAnalysis
  }
}
