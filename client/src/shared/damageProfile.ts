import type {
  BundleData,
  DamageProfileTuple,
  DamageTierKind,
  EnemyDamageRead,
  LiveEnemyPlayer,
  MatchRecord
} from './types.ts'

/**
 * 六维伤害画像与"敌方伤害三档"读数。
 *
 * 为什么要单独一层：随包画像只能从出装份额 + 标签先验估算（`item_share_clamped_v1`），
 * 而真实伤害分项在 LCU 战绩里。本地对局攒够样本后就用实测值覆盖估算，并如实标 `lcu_damage`，
 * 避免把估算当实测（艾希被 55% 的残疫/帝国指令局算成 100% 魔法，就是"只看出装"的锅）。
 */

const TAG_MAGIC_PRIOR: Array<[string, number]> = [
  ['Mage', 0.88],
  ['Marksman', 0.1],
  ['Assassin', 0.25],
  ['Tank', 0.3],
  ['Fighter', 0.18],
  ['Support', 0.62]
]

/**
 * 收缩先验强度 k：n 局时实测权重 = n/(n+k)，k 局时权重 0.5。
 *
 * 曾经用硬阈值（≥12 局才掺，否则完全不掺），但真实日志是 18 局覆盖 18 个英雄、
 * 单英雄最多 1 局 —— 硬阈值等于永久关闭该功能。改成连续收缩后 1 局就有 1/9 的权重，
 * 弱证据自然弱推动，不会像硬阈值那样"要么 0 要么满权重"。
 */
export const LOCAL_BLEND_PRIOR_GAMES = 8
/** 「本地实测」这个说法的门槛：五个敌人每个人都有 ≥N 局样本才敢这么写 */
export const LOCAL_MEASURED_MIN_GAMES = 8
/** 三档阈值，照 HexBox 的 0.6 / 0.4 */
export const MAGIC_HEAVY_SHARE = 0.6
export const PHYS_HEAVY_SHARE = 0.4

function priorMagicShare(tags: string[]): number {
  // 与管线 `_prior_magic_share` 同口径：烬/卡莎这类 DDragon 同时给 Marksman+Mage 的英雄给中性先验，
  // 否则随包画像缺失、退回本函数时会把他们按 Mage 算成 88% 魔法（艾希/烬被算成法伤正是要修的坑）。
  if (tags.includes('Marksman') && tags.includes('Mage')) return 0.45
  for (const [tag, share] of TAG_MAGIC_PRIOR) {
    if (tags.includes(tag)) return share
  }
  return 0.4
}

/** 随包画像缺失时的运行时兜底：只用标签先验（比返回 0.5 更接近真相，也明确是估算） */
export function heroMagicShare(bundle: BundleData, heroId: string): number {
  const profile = bundle.hero_damage_profile?.[heroId]
  if (profile && Number.isFinite(profile[1])) return Math.max(0, Math.min(1, profile[1] / 100))
  const tags = bundle.heroes[heroId]?.tags ?? []
  return priorMagicShare(tags)
}

export function heroDamageProfile(bundle: BundleData, heroId: string): DamageProfileTuple | null {
  return bundle.hero_damage_profile?.[heroId] ?? null
}

/** 敌方英雄名 → 英雄 id（与 buildAdvisor 的解析同口径；独立一份避免循环依赖） */
export function resolveEnemyHeroId(
  bundle: BundleData,
  rawChampionName: string,
  championName: string
): string | null {
  const cleanRaw = (rawChampionName ?? '').trim().replace(/^game_character_displayname_/i, '').toLowerCase()
  if (cleanRaw) {
    for (const [hid, hero] of Object.entries(bundle.heroes)) {
      if ((hero.en ?? '').toLowerCase() === cleanRaw) return hid
    }
  }
  const cleanName = (championName ?? '').trim().toLowerCase()
  if (cleanName) {
    for (const [hid, hero] of Object.entries(bundle.heroes)) {
      if ((hero.en ?? '').toLowerCase() === cleanName || hero.n.toLowerCase() === cleanName) return hid
    }
  }
  return null
}

export interface LocalDamageSample {
  games: number
  magicShare: number
}

function addSample(
  acc: Map<string, { magic: number; total: number; games: number }>,
  heroId: string | null | undefined,
  phys: number | undefined,
  magic: number | undefined
): void {
  if (!heroId || !Number.isFinite(phys) || !Number.isFinite(magic)) return
  const p = Math.max(0, phys ?? 0)
  const m = Math.max(0, magic ?? 0)
  if (p + m <= 0) return
  const cur = acc.get(heroId) ?? { magic: 0, total: 0, games: 0 }
  cur.magic += m
  cur.total += m + p
  cur.games += 1
  acc.set(heroId, cur)
}

/**
 * 从本地对局记录沉淀"每个英雄实际打出的魔法伤害占比"。
 * 只统计同时有 physics/magic 分项的对局；老记录（只有 totalDamage）自然不计入。
 */
export function deriveLocalDamageProfiles(records: MatchRecord[]): Record<string, LocalDamageSample> {
  const acc = new Map<string, { magic: number; total: number; games: number }>()
  for (const rec of records) {
    if (rec.isSample) continue
    addSample(acc, rec.heroId, rec.physDamageDealt, rec.magicDamageDealt)
    for (const p of [...(rec.allies ?? []), ...(rec.enemies ?? [])]) {
      addSample(acc, p.heroId, p.physDamage, p.magicDamage)
    }
  }
  const out: Record<string, LocalDamageSample> = {}
  for (const [hid, cur] of acc) {
    if (cur.total <= 0) continue
    out[hid] = { games: cur.games, magicShare: cur.magic / cur.total }
  }
  return out
}

function tierOf(magicShare: number): DamageTierKind {
  if (magicShare >= MAGIC_HEAVY_SHARE) return 'magic'
  if (magicShare <= PHYS_HEAVY_SHARE) return 'phys'
  return 'mixed'
}

/** 三档对应的抗性标签；均衡不参与改写（只提示不改装） */
export function tierResistTag(tier: DamageTierKind): 'mr' | 'arm' | null {
  if (tier === 'magic') return 'mr'
  if (tier === 'phys') return 'arm'
  return null
}

/**
 * 敌方 5 人加权 → 魔法伤害占比。
 * 权重 = 1 + 击杀参与的一半（上限 1.5）：喂起来的法师比 0/8 的法师更该被针对。
 */
export function readEnemyDamage(
  bundle: BundleData,
  enemies: LiveEnemyPlayer[],
  localProfiles?: Record<string, LocalDamageSample>
): EnemyDamageRead | null {
  if (enemies.length === 0) return null

  const perEnemy: EnemyDamageRead['perEnemy'] = []
  let magicWeighted = 0
  let weightSum = 0
  let measuredCount = 0
  let sampleGames = 0
  let measuredMinGames = Number.POSITIVE_INFINITY

  for (const enemy of enemies) {
    const hid = resolveEnemyHeroId(bundle, enemy.rawChampionName, enemy.championName)
    const baseMagic = hid ? heroMagicShare(bundle, hid) : 0.5
    let magic = baseMagic
    let enemySource: 'lcu_damage' | 'item_share_clamped' = 'item_share_clamped'
    const local = hid ? localProfiles?.[hid] : undefined
    if (local && local.games > 0) {
      const weight = local.games / (local.games + LOCAL_BLEND_PRIOR_GAMES)
      magic = weight * local.magicShare + (1 - weight) * baseMagic
      enemySource = 'lcu_damage'
      measuredCount += 1
      measuredMinGames = Math.min(measuredMinGames, local.games)
      sampleGames = Math.max(sampleGames, local.games)
    }
    const ka = Math.max(0, enemy.kills ?? 0) + Math.max(0, enemy.assists ?? 0) * 0.5
    const weight = 1 + Math.min(0.5, ka / 20)
    magicWeighted += magic * weight
    weightSum += weight
    perEnemy.push({
      heroId: hid,
      name: enemy.championName || bundle.heroes[hid ?? '']?.n || '未知英雄',
      magic,
      weight,
      source: enemySource
    })
  }

  const magicShare = weightSum > 0 ? magicWeighted / weightSum : 0.5
  // 只有全员都有「≥LOCAL_MEASURED_MIN_GAMES 局」的实测才敢说"本地实测"；
  // 只测了 1/5 人、或每人只有 1 局时标 lcu_damage 都是夸大（文案会写成"本地实测"）。
  const allMeasured = measuredCount === enemies.length && measuredMinGames >= LOCAL_MEASURED_MIN_GAMES
  const source: EnemyDamageRead['source'] =
    measuredCount === 0 ? 'item_share_clamped' : allMeasured ? 'lcu_damage' : 'partial_lcu_damage'
  return {
    magicShare,
    physShare: 1 - magicShare,
    tier: tierOf(magicShare),
    source,
    measuredCount,
    measuredMinGames: measuredCount > 0 ? measuredMinGames : 0,
    sampleGames,
    perEnemy: perEnemy.sort((a, b) => b.magic * b.weight - a.magic * a.weight)
  }
}

export function formatDamageTier(read: EnemyDamageRead): string {
  const pct = Math.round(read.magicShare * 100)
  if (read.tier === 'magic') return `敌方法伤为主 ${pct}%`
  if (read.tier === 'phys') return `敌方物伤为主 ${100 - pct}%`
  return `敌人物法均衡 ${pct}% 法伤`
}
