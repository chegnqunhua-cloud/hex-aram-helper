import type {
  BundleData,
  MatchHistorySummary,
  MatchPlayerDigest,
  MatchRecommendationStats,
  MatchRecord,
  MatchRoundSnapshot
} from './types.ts'

function playerHasItemTag(bundle: BundleData, itemIds: string[], tag: string): boolean {
  for (const id of itemIds) {
    const it = bundle.items[id]
    if (it && it.t.includes(tag)) return true
  }
  return false
}

export function diagnoseMatchCounters(
  bundle: BundleData,
  _heroId: string,
  finalItemIds: string[],
  enemies: MatchPlayerDigest[]
): string[] {
  if (enemies.length === 0) return []
  let healItems = 0
  let supportEnemies = 0
  let apEnemies = 0
  let adEnemies = 0

  for (const enemy of enemies) {
    const tags = enemy.heroId ? bundle.heroes[enemy.heroId]?.tags ?? [] : []
    let hasAp = false
    let hasAd = false
    for (const iid of enemy.itemIds) {
      const it = bundle.items[iid]
      if (!it) continue
      if (it.t.includes('ls') || it.t.includes('sv')) healItems += 1
      if (it.t.includes('mpen')) hasAp = true
      // 只有暴击/穿甲才算"明确转物理"——口径必须与 buildAdvisor.ts 的对位判定一致。
      // 不能看 `as`：纳什之牙、三相之力、黄昏与黎明、班德尔音管、破败都带 `as`，
      // 法系/坦克/辅助出这些装会被误算成物理位，导致"局内不报物理威胁、赛后却怪没出护甲"。
      if (it.t.includes('crit') || it.t.includes('arpen')) hasAd = true
    }
    if (tags.includes('Support')) supportEnemies += 1
    if (tags.includes('Mage') || hasAp) apEnemies += 1
    if (
      tags.includes('Marksman') ||
      tags.includes('Assassin') ||
      (tags.includes('Fighter') && !tags.includes('Mage')) ||
      // 装备只是佐证：法系/辅助出暴击装不等于物理位（与局内 !isMage && !Support 同规则）
      (hasAd && !tags.includes('Mage') && !tags.includes('Support'))
    ) {
      adEnemies += 1
    }
  }

  const missed: string[] = []
  if ((healItems >= 2 || (healItems >= 1 && supportEnemies >= 1)) && !playerHasItemTag(bundle, finalItemIds, 'gw')) {
    missed.push('敌方高吸血/回复，本局未补重伤装')
  }
  if (apEnemies >= 3 && !playerHasItemTag(bundle, finalItemIds, 'mr')) {
    missed.push(`敌方 ${apEnemies} 名法系威胁，本局未补魔抗装`)
  }
  if (adEnemies >= 3 && !playerHasItemTag(bundle, finalItemIds, 'arm')) {
    missed.push(`敌方 ${adEnemies} 名物理威胁，本局未补护甲装`)
  }
  return missed
}

export function computeMatchPerformanceScore(opts: {
  kills: number
  deaths: number
  assists: number
  result?: 'win' | 'loss' | 'unknown'
  damageShare?: number | null
  killParticipation?: number | null
}): number {
  const kills = Math.max(0, opts.kills || 0)
  const deaths = Math.max(0, opts.deaths || 0)
  const assists = Math.max(0, opts.assists || 0)
  const kdaRatio = (kills + assists * 0.72) / Math.max(1, deaths)
  const base = 48
  const winBonus = opts.result === 'win' ? 11 : opts.result === 'loss' ? -5 : 2
  const kdaPoints = Math.min(26, kdaRatio * 5.2)
  const kpPoints =
    typeof opts.killParticipation === 'number'
      ? Math.min(10, Math.max(0, (opts.killParticipation - 0.35) * 22))
      : Math.min(8, Math.max(0, (kills + assists) * 0.25))
  const dmgPoints =
    typeof opts.damageShare === 'number'
      ? Math.min(9, Math.max(0, (opts.damageShare - 0.12) * 38))
      : 0
  const deathPenalty = Math.max(0, deaths - 9) * 0.9
  const raw = base + winBonus + kdaPoints + kpPoints + dmgPoints - deathPenalty
  return Math.round(Math.max(30, Math.min(99.9, raw)) * 10) / 10
}

/**
 * 推荐命中率（P2-10）。只用已有 rounds + pickedId，零新增埋点。
 *
 * 三个口径要分清：
 *  - `rounds`：有推荐记录的轮次（分母的"上限"）；
 *  - `roundsWithPick`：用户真的选了其中一张的轮次（**命中率的真正分母**）——
 *    没选的轮次多半是没看浮窗，算成"推荐失败"是把自己的锅甩给算法；
 *  - `coverage`：前者/后者，用来区分"推荐不准"和"根本没人看"。
 */
export function computeRecommendationStats(
  rounds: MatchRoundSnapshot[] | undefined
): MatchRecommendationStats {
  const list = rounds ?? []
  let roundsWithPick = 0
  let top1Hits = 0
  let avoidPicked = 0
  let optionalPicked = 0
  let repeatedTop1 = 0
  let shadowAgrees = 0
  let shadowSamples = 0
  const top1Seen = new Map<string, number>()

  for (const rd of list) {
    const best = rd.offered.find((o) => o.isBest) ?? rd.offered.find((o) => o.verdict === '首推')
    if (best) {
      const seen = (top1Seen.get(best.id) ?? 0) + 1
      top1Seen.set(best.id, seen)
      // 同一张卡在不同轮被反复首推：要么是"这张真的强"，要么是候选池没更新（疲劳）
      if (seen > 1) repeatedTop1 += 1
    }
    // 影子对照：两套排序都在才算可比（旧记录没有 altBestId）
    if (best && rd.altBestId) {
      shadowSamples += 1
      if (rd.altBestId === best.id) shadowAgrees += 1
    }
    const pickedId = rd.pickedId
    if (!pickedId) continue
    const hit = rd.offered.find((o) => o.id === pickedId)
    // 选择了推荐池之外的卡（或识别到池外 id）：不进分母，否则口径失真
    if (!hit) continue
    roundsWithPick += 1
    if (hit.isBest || hit.verdict === '首推') top1Hits += 1
    else if (hit.verdict === '避坑') avoidPicked += 1
    else if (hit.verdict === '可选') optionalPicked += 1
  }

  return {
    rounds: list.length,
    roundsWithPick,
    top1Hits,
    top1Rate: roundsWithPick > 0 ? top1Hits / roundsWithPick : null,
    avoidPicked,
    optionalPicked,
    repeatedTop1,
    coverage: list.length > 0 ? roundsWithPick / list.length : null,
    shadowAgrees,
    shadowSamples
  }
}

export function enrichMatchRecordMetrics(record: MatchRecord): MatchRecord {
  const allies = record.allies ?? []
  const teamKills = allies.reduce((acc, a) => acc + Math.max(0, a.kills || 0), 0)
  const teamDmg = allies.reduce((acc, a) => acc + Math.max(0, a.damageDealt || 0), 0)

  const killParticipation =
    typeof record.killParticipation === 'number'
      ? record.killParticipation
      : teamKills > 0
        ? Math.round(Math.min(1, (record.kills + record.assists) / teamKills) * 1000) / 1000
        : undefined

  const damageShare =
    typeof record.damageShare === 'number'
      ? record.damageShare
      : record.damageDealt && record.damageDealt > 0 && teamDmg > 0
        ? Math.round(Math.min(1, record.damageDealt / teamDmg) * 1000) / 1000
        : undefined

  let teamSide: 'blue' | 'red' | undefined = record.teamSide
  if (!teamSide && allies.length > 0) {
    const tid = allies.find((a) => a.teamId === 100 || a.teamId === 200)?.teamId
    if (tid === 100) teamSide = 'blue'
    else if (tid === 200) teamSide = 'red'
  }

  const recommendation =
    record.recommendation ?? computeRecommendationStats(record.rounds)

  const perfScore =
    typeof record.perfScore === 'number'
      ? record.perfScore
      : computeMatchPerformanceScore({
          kills: record.kills,
          deaths: record.deaths,
          assists: record.assists,
          result: record.result,
          damageShare,
          killParticipation
        })

  let isMvp: boolean
  if (typeof record.isMvp === 'boolean') {
    isMvp = record.isMvp
  } else if (record.result === 'win' && allies.length >= 2) {
    let maxAllyScore = perfScore
    for (const a of allies) {
      const aKp = teamKills > 0 ? Math.min(1, (a.kills + a.assists) / teamKills) : undefined
      const aDmg = a.damageDealt && a.damageDealt > 0 && teamDmg > 0 ? Math.min(1, a.damageDealt / teamDmg) : undefined
      const s = computeMatchPerformanceScore({
        kills: a.kills,
        deaths: a.deaths,
        assists: a.assists,
        result: 'win',
        damageShare: aDmg,
        killParticipation: aKp
      })
      if (s > maxAllyScore) maxAllyScore = s
    }
    isMvp = perfScore >= maxAllyScore - 0.05
  } else {
    isMvp = record.result === 'win' && perfScore >= 76
  }

  return {
    ...record,
    killParticipation,
    damageShare,
    teamSide,
    perfScore,
    isMvp,
    recommendation
  }
}

export function summarizeMatchHistory(records: MatchRecord[]): MatchHistorySummary {
  const enriched = records.map(enrichMatchRecordMetrics)
  const recRows = enriched.map((r) => r.recommendation ?? computeRecommendationStats(r.rounds))
  const recRounds = recRows.reduce((acc, r) => acc + r.rounds, 0)
  const recPicked = recRows.reduce((acc, r) => acc + r.roundsWithPick, 0)
  const recTop1 = recRows.reduce((acc, r) => acc + r.top1Hits, 0)
  const recAvoid = recRows.reduce((acc, r) => acc + r.avoidPicked, 0)
  const recRepeat = recRows.reduce((acc, r) => acc + r.repeatedTop1, 0)
  const recShadowAgree = recRows.reduce((acc, r) => acc + r.shadowAgrees, 0)
  const recShadowSamples = recRows.reduce((acc, r) => acc + r.shadowSamples, 0)
  const totalMatches = enriched.length
  let wins = 0
  let losses = 0
  let unknowns = 0
  let sumK = 0
  let sumD = 0
  let sumA = 0
  let sumScore = 0
  let sumDmgShare = 0
  let dmgShareCount = 0
  let sumKp = 0
  let kpCount = 0
  let blueGames = 0
  let redGames = 0
  let unspentDeathMatches = 0
  let missedCounterMatches = 0

  const heroAgg = new Map<
    string,
    { heroId: string; en: string; name: string; games: number; wins: number; losses: number; k: number; d: number; a: number }
  >()
  const augAgg = new Map<
    string,
    { id: string; name: string; rarity: 0 | 1 | 2; picks: number; wins: number; losses: number }
  >()

  for (const r of enriched) {
    if (r.result === 'win') wins += 1
    else if (r.result === 'loss') losses += 1
    else unknowns += 1

    sumK += r.kills
    sumD += r.deaths
    sumA += r.assists
    sumScore += r.perfScore ?? 50
    if (typeof r.damageShare === 'number') {
      sumDmgShare += r.damageShare
      dmgShareCount += 1
    }
    if (typeof r.killParticipation === 'number') {
      sumKp += r.killParticipation
      kpCount += 1
    }
    if (r.teamSide === 'blue') blueGames += 1
    else if (r.teamSide === 'red') redGames += 1
    if (r.unspentHighGoldDeaths > 0) unspentDeathMatches += 1
    if (r.counterMissed.length > 0) missedCounterMatches += 1

    const hPrev = heroAgg.get(r.heroId) ?? {
      heroId: r.heroId,
      en: r.heroEn,
      name: r.heroName,
      games: 0,
      wins: 0,
      losses: 0,
      k: 0,
      d: 0,
      a: 0
    }
    hPrev.games += 1
    if (r.result === 'win') hPrev.wins += 1
    else if (r.result === 'loss') hPrev.losses += 1
    hPrev.k += r.kills
    hPrev.d += r.deaths
    hPrev.a += r.assists
    heroAgg.set(r.heroId, hPrev)

    // Collect picked augments from selectedAugments and round pickedId (deduplicated per match)
    const matchAugs = new Map<string, { id: string; name: string; rarity: 0 | 1 | 2 }>()
    for (const sa of r.selectedAugments) {
      matchAugs.set(sa.id, { id: sa.id, name: sa.name, rarity: sa.rarity })
    }
    for (const rd of r.rounds) {
      if (!rd.pickedId) continue
      const matchedOffer = rd.offered.find((o) => o.id === rd.pickedId)
      if (matchedOffer && !matchAugs.has(rd.pickedId)) {
        matchAugs.set(rd.pickedId, { id: rd.pickedId, name: matchedOffer.name, rarity: matchedOffer.rarity })
      }
    }

    for (const aug of matchAugs.values()) {
      const aPrev = augAgg.get(aug.id) ?? {
        id: aug.id,
        name: aug.name,
        rarity: aug.rarity,
        picks: 0,
        wins: 0,
        losses: 0
      }
      aPrev.picks += 1
      if (r.result === 'win') aPrev.wins += 1
      else if (r.result === 'loss') aPrev.losses += 1
      augAgg.set(aug.id, aPrev)
    }
  }

  const decided = wins + losses
  const winRate = decided > 0 ? wins / decided : null
  const avgKills = totalMatches > 0 ? sumK / totalMatches : 0
  const avgDeaths = totalMatches > 0 ? sumD / totalMatches : 0
  const avgAssists = totalMatches > 0 ? sumA / totalMatches : 0
  const avgScore = totalMatches > 0 ? Math.round((sumScore / totalMatches) * 10) / 10 : null
  const avgDamageShare = dmgShareCount > 0 ? sumDmgShare / dmgShareCount : null
  const avgKillParticipation = kpCount > 0 ? sumKp / kpCount : null

  let recentDeltaScore: number | null = null
  if (enriched.length >= 4) {
    const windowSize = Math.min(15, Math.floor(enriched.length / 2))
    const recentSlice = enriched.slice(0, windowSize)
    const prevSlice = enriched.slice(windowSize, windowSize * 2)
    if (recentSlice.length > 0 && prevSlice.length > 0) {
      const rAvg = recentSlice.reduce((acc, x) => acc + (x.perfScore ?? 50), 0) / recentSlice.length
      const pAvg = prevSlice.reduce((acc, x) => acc + (x.perfScore ?? 50), 0) / prevSlice.length
      recentDeltaScore = Math.round((rAvg - pAvg) * 10) / 10
    }
  }

  let winStreak = 0
  for (const r of enriched) {
    if (r.result === 'unknown') continue
    if (winStreak === 0) {
      winStreak = r.result === 'win' ? 1 : -1
    } else if (winStreak > 0 && r.result === 'win') {
      winStreak += 1
    } else if (winStreak < 0 && r.result === 'loss') {
      winStreak -= 1
    } else {
      break
    }
  }

  const heroStats = Array.from(heroAgg.values())
    .map((h) => {
      const dec = h.wins + h.losses
      return {
        heroId: h.heroId,
        en: h.en,
        name: h.name,
        games: h.games,
        wins: h.wins,
        losses: h.losses,
        winRate: dec > 0 ? h.wins / dec : null,
        avgKda: `${(h.k / h.games).toFixed(1)}/${(h.d / h.games).toFixed(1)}/${(h.a / h.games).toFixed(1)}`
      }
    })
    .sort((a, b) => b.games - a.games || (b.winRate ?? -1) - (a.winRate ?? -1))

  const augmentStats = Array.from(augAgg.values())
    .map((a) => {
      const dec = a.wins + a.losses
      return {
        id: a.id,
        name: a.name,
        rarity: a.rarity,
        picks: a.picks,
        wins: a.wins,
        losses: a.losses,
        winRate: dec > 0 ? a.wins / dec : null
      }
    })
    .sort((a, b) => b.picks - a.picks || (b.winRate ?? -1) - (a.winRate ?? -1))

  // 首推命中率只有一份真理源：与 recommendation.top1Rate 同口径（分母=真的做了选择的轮次）
  const followedBestRate = recPicked > 0 ? recTop1 / recPicked : null

  const offlineTips: string[] = []
  if (totalMatches === 0) {
    offlineTips.push('打完任意一局海克斯大乱斗后将自动生成结构化战绩，支持无限局本地累计与复盘。')
  } else {
    if (decided > 0 && winRate !== null) {
      offlineTips.push(`已统计 ${decided} 场明确胜负对局：总胜率 ${(winRate * 100).toFixed(1)}%（场均 ${avgKills.toFixed(1)}/${avgDeaths.toFixed(1)}/${avgAssists.toFixed(1)}）。`)
    } else {
      offlineTips.push(`已记录 ${totalMatches} 场对局（点击列表中的「待标」可手动补充胜负，用于计算个人英雄与海克斯胜率）。`)
    }
    if (missedCounterMatches > 0) {
      offlineTips.push(`有 ${missedCounterMatches}/${totalMatches} 局存在「漏补克制装（重伤/魔抗/护甲）」提示，阵亡买装条亮起红色预警时优先补过渡小件。`)
    }
    if (unspentDeathMatches > 0) {
      offlineTips.push(`有 ${unspentDeathMatches} 局出现过「携带 ≥2500G 阵亡」情况，注意利用买装条提前规划大件。`)
    }
    if (followedBestRate !== null) {
      offlineTips.push(`海克斯已标选卡中遵循助手首推比例为 ${(followedBestRate * 100).toFixed(0)}%。`)
    }
    if (avgDeaths >= 11) {
      offlineTips.push(`当前场均阵亡 ${avgDeaths.toFixed(1)} 次偏高，多注意残血时配合买装条节奏换防装。`)
    }
  }

  return {
    totalMatches,
    wins,
    losses,
    unknowns,
    winRate,
    avgKills,
    avgDeaths,
    avgAssists,
    avgScore,
    recentDeltaScore,
    winStreak,
    blueGames,
    redGames,
    avgDamageShare,
    avgKillParticipation,
    heroStats,
    augmentStats,
    followedBestRate,
    recommendation: {
      rounds: recRounds,
      roundsWithPick: recPicked,
      top1Rate: followedBestRate,
      avoidPicked: recAvoid,
      repeatedTop1: recRepeat,
      coverage: recRounds > 0 ? recPicked / recRounds : null,
      shadowAgrees: recShadowAgree,
      shadowSamples: recShadowSamples
    },
    offlineTips: offlineTips.slice(0, 5)
  }
}

function fmtMinSec(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = Math.max(0, Math.round(sec % 60))
  return `${m}分${s.toString().padStart(2, '0')}秒`
}

function fmtResultLabel(res: MatchRecord['result']): string {
  if (res === 'win') return '胜利'
  if (res === 'loss') return '失败'
  return '胜负未标'
}

export function buildSingleMatchPrompt(record: MatchRecord, bundle: BundleData): string {
  const hero = bundle.heroes[record.heroId]
  const baseWr = hero && hero.g > 0 ? ((hero.w / hero.g) * 100).toFixed(1) : '未知'
  const lines: string[] = [
    '你是一位精通《英雄联盟》海克斯大乱斗（ARAM: Mayhem）的资深数据分析教练。请基于以下真实客观数据对这一局做深度复盘（重点分析：1.海克斯选卡与流派协同；2.出装与对策漏洞；3.本局胜负关键点与下局可落地改进建议）：',
    '',
    `## 基础战况（Patch ${record.patch}）`,
    `- 我方英雄：${record.heroName}（${record.heroTitle}，全服均胜 ${baseWr}%）`,
    `- 胜负结果：${fmtResultLabel(record.result)} ｜ 时长：${fmtMinSec(record.durationSec)} ｜ 等级：Lv.${record.level}`,
    `- 个人数据：${record.kills}/${record.deaths}/${record.assists} ｜ 结束余钱：${record.finalGold}G ｜ 怀揣≥2500G阵亡次数：${record.unspentHighGoldDeaths}`,
    `- 最终装备：${record.finalItemNames.length > 0 ? record.finalItemNames.join(' + ') : '暂无记录'}`,
    `- 规则体检：${record.counterMissed.length > 0 ? record.counterMissed.join('；') : '未发现明显克制出装漏洞'}`,
    '',
    '## 海克斯刷卡与选择记录'
  ]

  if (record.rounds.length === 0 && record.selectedAugments.length === 0) {
    lines.push('- 本局未捕获到海克斯选卡记录')
  } else if (record.rounds.length > 0) {
    for (const rd of record.rounds) {
      const offersText = rd.offered
        .map((o) => {
          const delta = `${o.deltaWinRate >= 0 ? '+' : ''}${(o.deltaWinRate * 100).toFixed(1)}%`
          const tags = [o.isBest ? '★首推' : '', o.id && o.id === rd.pickedId ? '✓已选' : ''].filter(Boolean).join('/')
          return `${o.name}(${o.verdict},${delta}${tags ? `,${tags}` : ''})`
        })
        .join(' | ')
      lines.push(`- 第 ${rd.round} 轮：${offersText}${rd.pickedName ? ` → 实际选中：${rd.pickedName}` : ''}`)
    }
  } else {
    lines.push(`- 本局标记已选海克斯：${record.selectedAugments.map((a) => a.name).join('、')}`)
  }

  lines.push('', '## 双方十人阵容（不含任何玩家隐私ID）')
  lines.push(
    `- 己方：${record.allies.map((a) => `${a.name}(${a.kills}/${a.deaths}/${a.assists})`).join('、') || '暂无'}`
  )
  lines.push(
    `- 敌方：${record.enemies
      .map((e) => {
        const items = e.itemIds
          .map((iid) => bundle.items[iid]?.n ?? '')
          .filter(Boolean)
          .slice(0, 4)
          .join('/')
        return `${e.name}(${e.kills}/${e.deaths}/${e.assists}${items ? `·${items}` : ''})`
      })
      .join('、') || '暂无'}`
  )
  lines.push('', '请分条直接输出干货建议，避免空泛套话。')
  return lines.join('\n')
}

export function buildHistoryReviewPrompt(
  records: MatchRecord[],
  summary: MatchHistorySummary,
  maxRecent = 25
): string {
  const recent = records.slice(0, Math.min(50, Math.max(1, maxRecent)))
  const lines: string[] = [
    '你是一位精通《英雄联盟》海克斯大乱斗（ARAM: Mayhem）的个人数据分析教练。请结合以下全历史聚合数据与近期对局流水，给我一份深度个人打法诊断（1.英雄池取舍 2.海克斯流派偏好与盲区 3.出装对策习惯 4.下阶段 3 条具体上分行动建议）：',
    '',
    '## 全历史总览',
    `- 累计记录：${summary.totalMatches} 局（${summary.wins} 胜 ${summary.losses} 负 ${summary.unknowns} 未标）`,
    `- 已知胜负总胜率：${summary.winRate !== null ? `${(summary.winRate * 100).toFixed(1)}%` : '待补充胜负'} ｜ 场均 KDA：${summary.avgKills.toFixed(1)}/${summary.avgDeaths.toFixed(1)}/${summary.avgAssists.toFixed(1)}`,
    `- 遵循助手首推海克斯比例：${summary.followedBestRate !== null ? `${(summary.followedBestRate * 100).toFixed(1)}%` : '暂无标记样本'}`,
    '',
    '## 常玩英雄表现 Top 8',
    ...summary.heroStats.slice(0, 8).map(
      (h) =>
        `- ${h.name}：${h.games} 局 (${h.wins}胜${h.losses}负, 胜率 ${h.winRate !== null ? `${(h.winRate * 100).toFixed(1)}%` : '未标'}, 均KDA ${h.avgKda})`
    ),
    '',
    '## 常用海克斯表现 Top 10',
    ...summary.augmentStats.slice(0, 10).map(
      (a) =>
        `- ${a.name}：拿过 ${a.picks} 次 (${a.wins}胜${a.losses}负, 胜率 ${a.winRate !== null ? `${(a.winRate * 100).toFixed(1)}%` : '未标'})`
    ),
    '',
    `## 最近 ${recent.length} 局摘要`,
    ...recent.map((r) => {
      const augs = r.selectedAugments.map((a) => a.name).join('/') || '未标海克斯'
      const miss = r.counterMissed.length > 0 ? ` | 漏补:${r.counterMissed.join(';')}` : ''
      return `- [${fmtResultLabel(r.result)}] ${r.heroName} ${r.kills}/${r.deaths}/${r.assists} (${fmtMinSec(r.durationSec)}) | 选卡:${augs} | 装:${r.finalItemNames.slice(0, 4).join('+') || '-'}${miss}`
    }),
    '',
    '请直切要点，给出带数据依据的分析与可执行改进计划。'
  ]
  return lines.join('\n')
}
