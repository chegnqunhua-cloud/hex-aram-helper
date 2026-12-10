import type {
  BundleData,
  BundleItem,
  CounterAlert,
  EnemyDamageRead,
  LiveEnemyPlayer,
  LiveGameSummary,
  RuleGate,
  SelectedAugmentRef,
  ShopAdvicePayload,
  ShopComponentOption,
  ShopItemPlan
} from './types.ts'
import {
  readEnemyDamage,
  tierResistTag,
  type LocalDamageSample
} from './damageProfile.ts'
import { wilsonLower } from './statsMath.ts'
import { deriveArchetypeOptions } from './buildArchetypes.ts'

/** 推荐最少样本局数：低于此值的装备不进入推荐（避免小样本噪声刷屏） */
const MIN_RECOMMEND_GAMES = 300
/** 同一英雄连续 N 次推荐同一件装备后，若存在次优候选则让位 */
const FATIGUE_SESSION_LIMIT = 3
/** 对照组最少样本：低于此值不认为 lift 可信 */
const MIN_CONTROL_GAMES = 5000
/** lift 收缩强度：样本越少越向 0 收缩，避免 300 局的小组刷榜首 */
const LIFT_SHRINK_GAMES = 2000
/** 推翻定位门控所需的本方证据：整组样本局数与超出幅度（百分点小数） */
const OVERRIDE_MIN_GAMES = 5000
const OVERRIDE_MIN_EDGE = 0.01
/**
 * 放宽档：当"定位不符"是**唯一**拦路门时，样本与幅度之间可以互换。
 *
 * 定位判定本身是概念推断（三分类），不是硬约束；赛娜（射手+辅助）的真实出装是
 * 电刃 + 花晓之剑 + 月石，混了物理/法系/辅助三种流派，三分类无论如何都会有一件判"不符"。
 * 这类英雄的三套核心装全部只卡在 school 上，胜率却高出基准 7~11pp，用 5000 局门槛
 * 等于永远不给推荐。放宽到 2000 局 + 5pp：n=2000、p=基线+5pp 时 Wilson 下界仍在基线
 * 之上约 2.8pp，统计上站得住，同时不会让 300~1000 局的小样本噪声混进来。
 */
const OVERRIDE_RELAXED_MIN_GAMES = 2000
const OVERRIDE_RELAXED_MIN_EDGE = 0.05

/**
 * 本方证据是否足以推翻"定位不符"。
 * 选品（pickCoreBuild）与门控文案（evaluateItemGates）必须共用这一处判定：
 * 两处各写一遍阈值，就会出现"推荐了这套装、但门控写着定位不符"的自相矛盾。
 */
function evidenceOverridesArchetype(ev: { games: number; wins: number; baseline: number }): boolean {
  if (ev.games <= 0) return false
  const edge = ev.wins / ev.games - ev.baseline
  return (
    (ev.games >= OVERRIDE_MIN_GAMES && edge >= OVERRIDE_MIN_EDGE) ||
    (ev.games >= OVERRIDE_RELAXED_MIN_GAMES && edge >= OVERRIDE_RELAXED_MIN_EDGE)
  )
}
/** 对位改写核心装的前提：已有几件成型装（太早改会毁掉第一件成型的节奏） */
const TIER_REWRITE_MIN_COMPLETED = 2
/** 成型装的判定门槛（与"低价功能装"区分） */
const COMPLETED_ITEM_GOLD = 2000
/**
 * 改写的触发阈值比展示阈值（0.6/0.4）更严：HexBox 自曝对位相关性只有 0.26，
 * 所以只在敌方伤害明显一边倒时才动核心装，其余情况只提示不改写。
 */
const TIER_REWRITE_MAGIC_SHARE = 0.65
const TIER_REWRITE_PHYS_SHARE = 0.35

/**
 * 推荐质量自证用的极简计数：展示次数 / 对位改写次数。
 * 改写率 = counterRewriteCount / adviceShown，这是 HexBox 唯一公开的效果指标，我们也照此衡量。
 */
let adviceShownCount = 0
let counterRewriteCount = 0
/** 上一次已计入"展示"的买装会话 id（同一会话每秒轮询不再重复计数） */
let lastCountedSession: string | null = null
/** 当前会话的对位改写是否已计数（同一会话最多 +1） */
let sessionRewriteCounted = false

export function getAdvisorMetrics(): {
  adviceShown: number
  counterRewriteCount: number
  rewriteRate: number | null
} {
  return {
    adviceShown: adviceShownCount,
    counterRewriteCount,
    rewriteRate: adviceShownCount > 0 ? counterRewriteCount / adviceShownCount : null
  }
}

/**
 * 相对 lift：选了该装备的对局胜率 − 同组对照（没选该装备）胜率。
 * 对照组样本不足或缺失时返回 undefined，调用方必须退回绝对胜率口径，
 * 不能把"没有对照"当成"没有增益"。
 */
function liftFromControl(
  games: number,
  wins: number,
  ctrlGames?: number,
  ctrlWins?: number
): { lift: number; controlWinRate: number } | undefined {
  if (!ctrlGames || ctrlGames < MIN_CONTROL_GAMES || games <= 0) return undefined
  const controlWinRate = (ctrlWins ?? 0) / ctrlGames
  return { lift: wins / games - controlWinRate, controlWinRate }
}

function resolveEnemyHeroId(bundle: BundleData, rawChampionName: string, championName: string): string | null {
  const cleanRaw = rawChampionName.trim().replace(/^game_character_displayname_/i, '').toLowerCase()
  const cleanName = championName.trim()
  const cleanNameLower = cleanName.toLowerCase()
  if (cleanRaw) {
    for (const [hid, hero] of Object.entries(bundle.heroes)) {
      if ((hero.en ?? '').toLowerCase() === cleanRaw) return hid
    }
  }
  if (cleanNameLower) {
    for (const [hid, hero] of Object.entries(bundle.heroes)) {
      if ((hero.en ?? '').toLowerCase() === cleanNameLower || hero.n === cleanName || hero.t === cleanName) return hid
    }
  }
  return null
}

const TEAR_EQUIV: Record<string, string> = {
  '3040': '3003', // 炽天使 -> 大天使
  '3042': '3004', // 魔切 -> 魔宗
  '3121': '3119' // 末日寒冬 -> 凛冬之临
}

function canonicalItemId(id: string): string {
  return TEAR_EQUIV[id] ?? id
}

function buildInventoryMap(ownedItemIds: string[]): Map<string, number> {
  const map = new Map<string, number>()
  for (const raw of ownedItemIds) {
    const id = canonicalItemId(raw)
    map.set(id, (map.get(id) ?? 0) + 1)
  }
  return map
}

function hasItem(ownedSet: Set<string>, itemId: string): boolean {
  return ownedSet.has(canonicalItemId(itemId))
}

function consumeOwnedComponents(
  bundle: BundleData,
  itemId: string,
  inv: Map<string, number>,
  depth = 0
): { credit: number; matched: string[] } {
  if (depth > 5) return { credit: 0, matched: [] }
  const cid = canonicalItemId(itemId)
  const item = bundle.items[itemId] ?? bundle.items[cid]
  if (!item) return { credit: 0, matched: [] }

  const cnt = inv.get(cid) ?? 0
  if (cnt > 0) {
    inv.set(cid, cnt - 1)
    return { credit: item.g, matched: [item.n] }
  }

  let credit = 0
  const matched: string[] = []
  for (const childId of item.f ?? []) {
    const sub = consumeOwnedComponents(bundle, childId, inv, depth + 1)
    credit += sub.credit
    matched.push(...sub.matched)
  }
  return { credit, matched }
}

function collectAffordableComponents(
  bundle: BundleData,
  targetId: string,
  ownedItemIds: string[],
  currentGold: number
): ShopComponentOption[] {
  const target = bundle.items[targetId]
  if (!target || !target.f || target.f.length === 0) return []

  // First simulate which direct children are already satisfied by current inventory
  const inv = buildInventoryMap(ownedItemIds)
  const missingChildren: string[] = []
  for (const childId of target.f) {
    const cid = canonicalItemId(childId)
    const cnt = inv.get(cid) ?? 0
    if (cnt > 0) {
      inv.set(cid, cnt - 1)
    } else {
      missingChildren.push(childId)
    }
  }

  const candidates = new Map<string, ShopComponentOption>()
  const inspect = (compId: string, depth: number): void => {
    if (depth > 2) return
    const item = bundle.items[compId]
    if (!item || item.g <= 0) return
    const tempInv = new Map(inv)
    const { credit } = consumeOwnedComponents(bundle, compId, tempInv)
    const rem = Math.max(0, item.g - credit)
    if (rem > 0 && rem <= currentGold) {
      const existing = candidates.get(compId)
      if (!existing || rem < existing.remainingCost) {
        candidates.set(compId, {
          id: compId,
          name: item.n,
          remainingCost: rem,
          canBuyNow: true
        })
      }
      return
    }
    if (rem > currentGold && item.f && item.f.length > 0) {
      for (const grandChild of item.f) {
        inspect(grandChild, depth + 1)
      }
    }
  }

  for (const childId of missingChildren) {
    inspect(childId, 0)
  }

  return Array.from(candidates.values())
    .sort((a, b) => b.remainingCost - a.remainingCost)
    .slice(0, 3)
}

export function computeItemPurchasePlan(
  bundle: BundleData,
  itemId: string,
  ownedItemIds: string[],
  currentGold: number,
  source: ShopItemPlan['source'],
  reason?: string
): ShopItemPlan | null {
  const item = bundle.items[itemId]
  if (!item) return null
  const inv = buildInventoryMap(ownedItemIds)
  const { credit, matched } = consumeOwnedComponents(bundle, itemId, inv)
  const remainingCost = Math.max(0, item.g - credit)
  const canBuyNow = currentGold >= remainingCost
  const goldShort = Math.max(0, remainingCost - Math.floor(currentGold))
  const affordableComponents = canBuyNow
    ? []
    : collectAffordableComponents(bundle, itemId, ownedItemIds, currentGold)

  return {
    id: itemId,
    name: item.n,
    totalCost: item.g,
    remainingCost,
    canBuyNow,
    goldShort,
    ownedComponents: matched,
    affordableComponents,
    source,
    reason
  }
}

type HeroArchetype = 'ap' | 'ad' | 'tank'

/**
 * 纯防御混装：同时提供护甲 + 魔抗 + 生命，且没有任何输出向标签。
 * 典型如「班德尔音管」「基克的聚合」「钢铁烈阳之匣」。
 * 这类装备对坦/辅是核心，但对脆皮输出位属于定位错配，不作为推荐。
 */
function isHybridDefenseItem(item: BundleItem): boolean {
  const t = item.t ?? []
  const hasBothResists = t.includes('arm') && t.includes('mr')
  const damageOriented =
    t.includes('crit') || t.includes('arpen') || t.includes('mpen') || t.includes('ls')
  return hasBothResists && t.includes('hp') && !damageOriented
}

function isDisallowedForArchetype(item: BundleItem, archetype: HeroArchetype): boolean {
  return (archetype === 'ad' || archetype === 'ap') && isHybridDefenseItem(item)
}

/**
 * 无规则表时的 id 兜底：22xxxx 是强化直接授予、77xxxx 是老版本重复项，两者都不可购买。
 * （仅靠前缀，不依赖任何外部数据，因此规则表缺失时也能生效。）
 */
function isBlockedIdFallback(itemId: string): boolean {
  return itemId.startsWith('22') || itemId.startsWith('77')
}

const SCHOOL_LABEL: Record<string, string> = {
  ad: '物理',
  ap: '法系',
  tank: '防御',
  support: '辅助',
  neutral: '通用'
}

const ARCHETYPE_LABEL: Record<HeroArchetype, string> = {
  ap: '法系输出位',
  ad: '物理输出位',
  tank: '前排'
}

interface RuleVerdict {
  ok: boolean
  gates: RuleGate[]
}

/**
 * 已选强化带来的装备互斥视图。
 *
 * 与"定位门控"是两件事：定位是**推断**（可以拿本方样本推翻），强化是**机制**
 * （转了伤害类型就是转了，样本再多也不能把护甲穿透变回有效），所以 block 永远不给 override。
 */
interface AugmentConflictView {
  /** 硬禁：收益整段归零 */
  block: Set<string>
  /** 沉底：仍有残余价值，排到同类最后而不是删掉 */
  demote: Set<string>
  /** 伤害类型转到哪一侧；两侧同时存在时互相抵消，置空回到原逻辑 */
  damageType?: 'magic' | 'phys'
  /** 命中的强化名，用于门控文案 */
  names: string[]
}

function resolveAugmentConflicts(bundle: BundleData, augmentIds?: string[]): AugmentConflictView {
  const view: AugmentConflictView = { block: new Set(), demote: new Set(), names: [] }
  const table = bundle.item_rules?.augment_conflicts
  if (!table || !augmentIds || augmentIds.length === 0) return view
  const directions = new Set<'magic' | 'phys'>()
  for (const aid of augmentIds) {
    const rule = table[aid]
    if (!rule) continue
    view.names.push(bundle.augments[aid]?.n ?? aid)
    for (const id of rule.block ?? []) view.block.add(canonicalItemId(id))
    for (const id of rule.demote ?? []) view.demote.add(canonicalItemId(id))
    if (rule.damage_type) directions.add(rule.damage_type)
  }
  // 同时选了互为反向的两条（物理转魔法 + 魔法转物理）时，说不清谁覆盖谁：
  // 整组规则一起作废，而不是把两条的 block 合并——那样会把物穿和法穿全禁掉，比不处理更糟
  if (directions.size > 1) return { block: new Set(), demote: new Set(), names: [] }
  if (directions.size === 1) view.damageType = [...directions][0]
  return view
}

/**
 * 推荐门控：把"能不能推这件装"拆成可审计的几条闸门，而不是一个布尔判断。
 * 与商业竞品一致的做法——样本不足时闸门只"不判定"（skipped），不冒充"通过"。
 */
function evaluateItemGates(
  bundle: BundleData,
  itemId: string,
  archetype: HeroArchetype,
  heroTags: string[],
  sampleGames: number | undefined,
  opts?: {
    grantReason?: string
    ignoreSample?: boolean
    /** 本方证据：用于把"定位不符"降级为 overridden，而不是直接拦死 */
    ownEvidence?: { games: number; wins: number; baseline: number; label: string }
    /** 本局已选强化 id：用于伤害类型转换与强化互斥判定 */
    activeAugmentIds?: string[]
  }
): RuleVerdict {
  const gates: RuleGate[] = []
  // 强化直接指定（升级类）优先于一切常规门控
  if (opts?.grantReason) {
    gates.push({ id: 'grant', status: 'passed', reason: opts.grantReason })
    return { ok: true, gates }
  }

  const item = bundle.items[itemId]
  const rules = bundle.item_rules
  const name = item?.n ?? itemId
  const conflict = resolveAugmentConflicts(bundle, opts?.activeAugmentIds)
  if (!item) {
    return { ok: false, gates: [{ id: 'purchasable', status: 'failed', reason: '装备表里没有这件装' }] }
  }

  if (isBlockedIdFallback(itemId)) {
    return {
      ok: false,
      gates: [{ id: 'purchasable', status: 'failed', reason: `${name} 属于不可购买项（强化授予/老版重复）` }]
    }
  }

  if (!rules) {
    const ok = !isDisallowedForArchetype(item, archetype)
    return {
      ok,
      gates: [
        {
          id: 'school',
          status: ok ? 'passed' : 'failed',
          reason: ok ? '未加载规则表，按定位兜底放行' : `${name} 为纯防御混装，输出位不推荐`
        }
      ]
    }
  }

  if (rules.non_purchasable.includes(itemId)) {
    gates.push({ id: 'purchasable', status: 'failed', reason: `${name} 不可直接购买` })
  }

  // 强化互斥：穿透归零是机制事实，不是定位推断，所以这里不给 override 口子
  if (conflict.block.has(canonicalItemId(itemId))) {
    return {
      ok: false,
      gates: [
        {
          id: 'augment',
          status: 'failed',
          reason: `已选「${conflict.names.join('、')}」，${name} 的收益已整段归零`
        }
      ]
    }
  }

  const blocked = rules.archetype_block?.[archetype] ?? []
  const school = rules.school?.[itemId] ?? 'neutral'
  const itemTags = item.t ?? []
  /**
   * 伤害类型转了之后，原本"定位不符"的穿透装反而成立：物理英雄选了「物理转魔法」，
   * 法穿装此前会被 archetype_block.ad 一律拦下——这就是"选了转魔法却永远不推法系装"的成因。
   * 这里只放行**带对应穿透标签**的装，不整体翻转流派：攻击力/法强/暴击是否也跟着转
   * 未经证实，擅自翻转会把还能用的暴击装一起禁掉。
   */
  const pierceRescued =
    (conflict.damageType === 'magic' && itemTags.includes('mpen')) ||
    (conflict.damageType === 'phys' && itemTags.includes('arpen'))
  if (blocked.includes(itemId)) {
    const ev = opts?.ownEvidence
    if (pierceRescued) {
      const sideLabel = conflict.damageType === 'magic' ? '魔法' : '物理'
      const penLabel = conflict.damageType === 'magic' ? '法术穿透' : '护甲穿透'
      gates.push({
        id: 'school',
        status: 'overridden',
        reason: `已选「${conflict.names.join('、')}」，伤害已转为${sideLabel}，${name} 的${penLabel}仍然生效，按强化放行（原定位：${ARCHETYPE_LABEL[archetype]}）`
      })
    } else if (ev && evidenceOverridesArchetype(ev)) {
      // 第四态：定位不符，但本方统计明确说这条路更强 → 降级放行并写明证据。
      // 塞拉斯（Mage+Assassin）的 AD 核心装 20,474 局 56.7% 就是这样被硬规则误杀的。
      gates.push({
        id: 'school',
        status: 'overridden',
        reason: `${name} 属${SCHOOL_LABEL[school] ?? school}装，与${ARCHETYPE_LABEL[archetype]}定位不符；但本方样本 ${ev.games} 局 ${(ev.wins / ev.games * 100).toFixed(1)}% 高于${ev.label}，按证据放行`
      })
    } else {
      gates.push({
        id: 'school',
        status: 'failed',
        reason: `${name} 是${SCHOOL_LABEL[school] ?? school}装，与${ARCHETYPE_LABEL[archetype]}定位不符`
      })
    }
  } else {
    gates.push({ id: 'school', status: 'passed', reason: `${SCHOOL_LABEL[school] ?? school}装与${ARCHETYPE_LABEL[archetype]}适配` })
  }

  if ((rules.pure_defense ?? []).includes(itemId) && archetype !== 'tank' && !heroTags.includes('Tank')) {
    gates.push({ id: 'pure_defense', status: 'failed', reason: `${name} 为纯防御混装，输出位不推荐` })
  }

  if ((rules.support_only ?? []).includes(itemId) && !heroTags.includes('Support')) {
    gates.push({ id: 'support_only', status: 'failed', reason: `${name} 是辅助功能装，本英雄没有辅助定位` })
  }

  if (!opts?.ignoreSample) {
    if (sampleGames === undefined) {
      gates.push({ id: 'sample', status: 'skipped', reason: '本英雄无样本记录，按通用强度判定' })
    } else if (sampleGames < MIN_RECOMMEND_GAMES) {
      gates.push({ id: 'sample', status: 'failed', reason: `本英雄仅 ${sampleGames} 局样本，低于 ${MIN_RECOMMEND_GAMES} 局门槛` })
    } else {
      gates.push({ id: 'sample', status: 'passed', reason: `本英雄 ${sampleGames} 局样本` })
    }
  }

  return { ok: gates.every((g) => g.status !== 'failed'), gates }
}

/** 该英雄在某件装上的样本局数（没有记录返回 undefined） */
function heroItemGames(bundle: BundleData, heroId: string, itemId: string): number | undefined {
  let total: number | undefined
  for (const [iid, games] of bundle.hero_items[heroId] ?? []) {
    if (iid === itemId) {
      total = (total ?? 0) + games
    }
  }
  return total
}

interface FatigueEntry {
  sessionId: string
  /** 连续被推荐次数（按“买装面板会话”计，不按轮询次数） */
  streak: Map<string, number>
  /** 当前会话实际展示过的装备 */
  shown: Set<string>
}

const fatigueState = new Map<string, FatigueEntry>()

/** 重置推荐疲劳记录（新对局开始时调用） */
export function resetRecommendationFatigue(): void {
  fatigueState.clear()
  // 自证指标的"已计数会话"一并复位，避免跨局沿用旧会话 id 导致新局第一次展示不计数
  lastCountedSession = null
  sessionRewriteCounted = false
}

function resolveFatigue(heroId: string, sessionId?: string): (itemId: string) => boolean {
  if (!sessionId) return () => false
  let entry = fatigueState.get(heroId)
  if (!entry) {
    entry = { sessionId, streak: new Map(), shown: new Set() }
    fatigueState.set(heroId, entry)
  } else if (entry.sessionId !== sessionId) {
    // 上一会话结束：展示过的装备连续计数 +1，未展示的归零
    const nextStreak = new Map<string, number>()
    for (const id of entry.shown) {
      nextStreak.set(id, (entry.streak.get(id) ?? 0) + 1)
    }
    entry.streak = nextStreak
    entry.shown = new Set()
    entry.sessionId = sessionId
  }
  return (itemId: string) => (entry!.streak.get(canonicalItemId(itemId)) ?? 0) >= FATIGUE_SESSION_LIMIT
}

function markShown(heroId: string, sessionId: string | undefined, itemIds: string[]): void {
  if (!sessionId) return
  const entry = fatigueState.get(heroId)
  if (!entry || entry.sessionId !== sessionId) return
  for (const id of itemIds) {
    if (id) entry.shown.add(canonicalItemId(id))
  }
}

/** 给推荐结果附上“该英雄本人”的样本局数与胜率，便于界面标注可信度 */
function attachSample(bundle: BundleData, heroId: string, plan: ShopItemPlan): void {
  const cid = canonicalItemId(plan.id)
  for (const [iid, games, wins] of bundle.hero_items[heroId] ?? []) {
    if (canonicalItemId(iid) === cid && games > 0) {
      plan.sampleGames = games
      plan.sampleWinRate = wins / games
      return
    }
  }
}

/**
 * 定位推断：标签能决定的（纯射手 / 纯法师）优先用标签，因为数据里混杂打法流（例如"法系艾希"）会把
 * 射手带偏；标签本身模糊的（射手+法师、纯刺客、战士/坦克）则按**该英雄实际出装的流派权重**决定，
 * 这样「萨科」「卡特琳娜」这类法系刺客、以及「提莫」这类法系射手不会再被当成物理位。
 *
 * 标签优先这条被实测验证过，别顺手"优化"掉：把艾希交回数据判定（她 93% 的购买是法系装）后，
 * 推荐胜率从 47.2% 掉到 42.3%；弗拉基米尔则直接变成无推荐。购买量 ≠ 最优解。
 *
 * 导出是为了让回归测试直接断言定位，而不是从门控文案里反读（同 pickCoreBuild）。
 */
export function inferHeroArchetype(bundle: BundleData, heroId: string): HeroArchetype {
  const hero = bundle.heroes[heroId]
  const tags = hero?.tags ?? []
  const isMarksman = tags.includes('Marksman')
  const isMage = tags.includes('Mage')

  if (isMarksman && !isMage) return 'ad'
  // 纯法师（不带刺客标签）按标签定；带刺客标签的法师在实际对局里可能是 AD 打法（如卡特琳娜），交数据判断
  if (isMage && !isMarksman && !tags.includes('Assassin')) return 'ap'

  const dataHint = inferArchetypeFromStats(bundle, heroId)
  if (dataHint) return dataHint

  const topItems = (bundle.hero_items[heroId] ?? []).slice(0, 6)
  let adScore = 0
  let apScore = 0
  let tankScore = 0

  if (isMarksman || (tags.includes('Assassin') && !isMage)) adScore += 2
  if (tags.includes('Fighter')) adScore += 1
  if (isMage) apScore += 2.5
  if (tags.includes('Support')) apScore += 1
  if (tags.includes('Tank')) tankScore += 2

  for (const [iid] of topItems) {
    const t = bundle.items[iid]?.t ?? []
    if (t.includes('mpen')) apScore += 1.5
    if (t.includes('arpen') || t.includes('crit') || t.includes('as') || t.includes('ls')) adScore += 1
    if ((t.includes('arm') || t.includes('mr')) && t.includes('hp')) tankScore += 1
  }

  if (tankScore >= adScore && tankScore >= apScore && tags.includes('Tank')) return 'tank'
  if (apScore >= adScore) return 'ap'
  return 'ad'
}

/**
 * 按该英雄**已发布的全部**装备样本判定位；规则表缺失或样本为零时返回 null（交由标签兜底）。
 *
 * 不能截前 8 条：`hero_items` 由管线按 Wilson 下界降序排好、取前 10 发布（build_bundle.py），
 * 在这个已排序列表上再截一刀，等于专门丢掉排在末尾的大样本装备——大样本的下界被收敛压到
 * 约 0.515，105 局胜率 55% 的小样本下界反而能到 0.562，于是"买得最多的那件"必然垫底。
 * 实测 173 个英雄里 42 个（24.3%）的最常买装备正好落在第 9/10 位：贾克斯的死亡之舞
 * （62.8 万局）、蒙多的振奋盔甲（92.2 万局）都是这样被丢掉的，前者因此被判成法系位、
 * 三套核心装全部拦死，最后退化成推 AP 通用装。
 */
function inferArchetypeFromStats(bundle: BundleData, heroId: string): HeroArchetype | null {
  const rules = bundle.item_rules
  if (!rules) return null
  const weight: Record<'ad' | 'ap' | 'tank', number> = { ad: 0, ap: 0, tank: 0 }
  for (const [iid, games] of (bundle.hero_items[heroId] ?? [])) {
    const school = rules.school[iid]
    if (school === 'ad' || school === 'ap' || school === 'tank') weight[school] += games
  }
  const total = weight.ad + weight.ap + weight.tank
  if (total <= 0) return null

  const ranked = (Object.entries(weight) as Array<['ad' | 'ap' | 'tank', number]>).sort((a, b) => b[1] - a[1])
  const top = ranked[0]
  if (top[1] / total < 0.4) return null // 三种流派都不占优，交回标签判断
  const tags = bundle.heroes[heroId]?.tags ?? []
  if (top[0] === 'tank' && !tags.includes('Tank') && !tags.includes('Fighter')) return 'ad'
  return top[0]
}

function itemMatchesArchetype(item: BundleItem, archetype: HeroArchetype): boolean {
  const t = item.t ?? []
  if (archetype === 'tank') {
    return t.includes('hp') || t.includes('arm') || t.includes('mr')
  }
  if (archetype === 'ap') {
    return !t.includes('arpen') && !t.includes('crit') && !t.includes('ls')
  }
  return !t.includes('mpen')
}

function fallbackArchetypeScore(item: BundleItem, tag: string, archetype: HeroArchetype): number {
  let score = itemMatchesArchetype(item, archetype) ? 100 : 0
  const t = item.t ?? []

  if (archetype === 'ap' && (tag === 'arm' || tag === 'mr')) {
    if (!t.includes('hp') && !t.includes('ah') && !t.includes('as') && !t.includes('ls')) {
      score += 50
    } else if (t.includes('arm') && t.includes('mr') && t.includes('hp')) {
      score -= 30
    } else if (t.includes('hp')) {
      score -= 15
    }
  } else if (archetype === 'ad' && (tag === 'arm' || tag === 'mr')) {
    if (t.includes('arm') && t.includes('mr') && t.includes('hp')) {
      score -= 30
    } else if (t.includes('ls') || t.includes('as') || (t.includes('ah') && !t.includes('hp') && item.g >= 2800)) {
      score += 50
    } else if (!t.includes('hp') && !t.includes('ah') && !t.includes('ls') && !t.includes('as') && item.g >= 3000) {
      score -= 20
    } else if (item.g < 2500 && t.includes('arm') && t.includes('mr')) {
      score -= 30
    }
  } else if (archetype === 'tank' && (tag === 'arm' || tag === 'mr')) {
    if (t.includes('hp') && item.g >= 2450) {
      score += 30
    }
  } else if (tag === 'gw') {
    if (archetype === 'ad') {
      if (t.includes('arpen') || t.includes('crit')) score += 60
      else if (t.includes('ah') && !t.includes('arm')) score += 30
      else if (t.includes('arm')) score -= 30
    } else if (archetype === 'ap') {
      if (t.includes('ah') && !t.includes('arm')) score += 60
      else if (t.includes('arm')) score -= 30
    } else if (archetype === 'tank') {
      if (t.includes('arm') && t.includes('hp')) score += 60
    }
  }

  return score
}

function findBestItemByTag(
  bundle: BundleData,
  heroId: string,
  tag: string,
  archetype: HeroArchetype,
  ownedSet: Set<string>,
  isFatigued: (itemId: string) => boolean = () => false,
  activeAugmentIds?: string[]
): string | null {
  const heroTags = bundle.heroes[heroId]?.tags ?? []
  // 1. Prefer hero's own proven high-winrate items containing the tag
  const heroItems = (bundle.hero_items[heroId] ?? [])
    .filter(([iid, games]) => {
      if (games < MIN_RECOMMEND_GAMES || hasItem(ownedSet, iid)) return false
      const it = bundle.items[iid]
      if (!it || it.g < 2000 || !it.t.includes(tag)) return false
      return evaluateItemGates(bundle, iid, archetype, heroTags, games, { activeAugmentIds }).ok
    })
    .map(([iid, games, wins]) => ({ iid, score: wilsonLower(wins, games) }))
    .sort((a, b) => b.score - a.score)

  if (heroItems.length > 0) {
    const fresh = heroItems.find((x) => !isFatigued(x.iid))
    return (fresh ?? heroItems[0]).iid
  }

  // 2. Fallback to standard completed items (22xxxx 强化授予 / 77xxxx 老版重复项由门控排除)
  const fallback = Object.entries(bundle.items)
    .filter(
      ([iid, it]) =>
        it.g >= 2000 &&
        !hasItem(ownedSet, iid) &&
        it.t.includes(tag) &&
        evaluateItemGates(bundle, iid, archetype, heroTags, undefined, { activeAugmentIds }).ok &&
        // 破盾装（巨蛇之牙）也带 arpen，但它只克护盾，价格又最低，会在“穿甲”请求里
        // 因为按价格升序排序而常年排第一。这里把它排除，除非请求的就是破盾。
        !(it.t.includes('sb') && tag !== 'sb')
    )
    .sort((a, b) => {
      const scoreDiff =
        fallbackArchetypeScore(b[1], tag, archetype) - fallbackArchetypeScore(a[1], tag, archetype)
      if (scoreDiff !== 0) return scoreDiff
      return a[1].g - b[1].g
    })

  if (fallback.length === 0) return null
  const freshFallback = fallback.find(([iid]) => !isFatigued(iid))
  return (freshFallback ?? fallback[0])[0]
}

function findQuickTagComponent(
  bundle: BundleData,
  parentItemId: string,
  tag: string,
  ownedItemIds: string[],
  currentGold: number
): ShopItemPlan | null {
  const parent = bundle.items[parentItemId]
  if (!parent) return null
  const ownedSet = new Set(ownedItemIds.map(canonicalItemId))
  for (const cid of parent.f ?? []) {
    const child = bundle.items[cid]
    if (child && child.g > 0 && child.g <= 1300 && child.t.includes(tag) && !hasItem(ownedSet, cid)) {
      return computeItemPurchasePlan(bundle, cid, ownedItemIds, currentGold, 'counter', '先出低价功能小件')
    }
  }
  return null
}

function playerAlreadyHasTag(bundle: BundleData, ownedItemIds: string[], tag: string): boolean {
  for (const id of ownedItemIds) {
    const it = bundle.items[id] ?? bundle.items[canonicalItemId(id)]
    if (it && it.t.includes(tag)) return true
  }
  return false
}

/** 该英雄自身的高样本出装里，是否真有带此标签的成型装（用于校验穿透类型选得对不对） */
function heroSupportsTag(bundle: BundleData, heroId: string, tag: string): boolean {
  return (bundle.hero_items[heroId] ?? []).some(([iid, games]) => {
    if (games < MIN_RECOMMEND_GAMES) return false
    const it = bundle.items[iid]
    return Boolean(it && it.g >= 2000 && it.t.includes(tag))
  })
}

/**
 * 对位三档 → 改写核心装的第 3 个槽位（P1-5）。
 *
 * 只在三个条件同时成立时才改：
 *  1. 已经有 2 件成型装（早期改抗性会毁掉第一件成型的节奏）；
 *  2. 该英雄自己的高样本出装里确实有这种抗性装（否则就是"艾希堆魔抗"式的外行建议）；
 *  3. 候选必须是成型装、未拥有、且没被推荐疲劳压制。
 * 均衡（0.4–0.6）只提示不改写——HexBox 自曝对位相关性仅 0.26，过度改写不如少改。
 */
function planDamageTierRewrite(
  bundle: BundleData,
  heroId: string,
  archetype: HeroArchetype,
  coreIds: string[],
  ownedItemIds: string[],
  read: EnemyDamageRead | null,
  ownedSet: Set<string>,
  isFatigued: (id: string) => boolean,
  activeAugmentIds?: string[]
): { ids: string[]; note?: string; rewrite?: EnemyDamageRead['rewrite'] } {
  if (!read || read.tier === 'mixed') return { ids: coreIds }
  const lopsided =
    read.magicShare >= TIER_REWRITE_MAGIC_SHARE || read.magicShare <= TIER_REWRITE_PHYS_SHARE
  if (!lopsided) return { ids: coreIds }
  const tag = tierResistTag(read.tier)
  if (!tag) return { ids: coreIds }

  const completedOwned = ownedItemIds.filter(
    (id) => (bundle.items[canonicalItemId(id)]?.g ?? 0) >= COMPLETED_ITEM_GOLD
  )
  if (completedOwned.length < TIER_REWRITE_MIN_COMPLETED) return { ids: coreIds }
  // 同类抗性装已有一件就停手，否则每买一件都会再推下一件，变成"只堆魔抗"的死循环
  if (playerAlreadyHasTag(bundle, ownedItemIds, tag)) return { ids: coreIds }

  const pending = coreIds.filter((id) => {
    const cid = canonicalItemId(id)
    if (hasItem(ownedSet, cid)) return false
    const it = bundle.items[cid]
    return !(it && it.t.includes('boots'))
  })
  if (pending.length < 1) return { ids: coreIds }

  // 已成型 2 件时，"下一件"就是第 3 个槽位
  const slotItemId = pending[0] ?? null
  if (slotItemId) {
    const slotItem = bundle.items[canonicalItemId(slotItemId)]
    if (slotItem && slotItem.t.includes(tag)) return { ids: coreIds }
  }

  const best = findBestItemByTag(bundle, heroId, tag, archetype, ownedSet, isFatigued, activeAugmentIds)
  if (!best) return { ids: coreIds }
  const bestItem = bundle.items[best]
  if (!bestItem || bestItem.g < COMPLETED_ITEM_GOLD || hasItem(ownedSet, best)) return { ids: coreIds }
  if (slotItemId && canonicalItemId(slotItemId) === canonicalItemId(best)) return { ids: coreIds }

  // 安全阀：要么该英雄自己的高样本出装里就有这种抗性装，要么候选与本英雄流派同源
  // （安妮→女妖面纱这类 AP 抗性装可以，艾希→深渊面具这种坦克装不行）。
  const candidateSchool = bundle.item_rules?.school[best]
  const schoolOk = candidateSchool === archetype || candidateSchool === 'neutral'
  if (!heroSupportsTag(bundle, heroId, tag) && !schoolOk) return { ids: coreIds }

  const ids = [...coreIds]
  if (slotItemId) {
    const at = ids.indexOf(slotItemId)
    if (at >= 0) ids[at] = best
    else ids.push(best)
  } else {
    ids.push(best)
  }

  const isMagic = read.tier === 'magic'
  const pct = Math.round((isMagic ? read.magicShare : read.physShare) * 100)
  const sourceNote =
    read.source === 'lcu_damage'
      ? `·本地实测（该英雄最多 ${read.sampleGames} 局）`
      : read.source === 'partial_lcu_damage'
        ? `·部分本地实测（${read.measuredCount}/${read.perEnemy.length} 人，最多 ${read.sampleGames} 局）`
        : '·估算'
  const replacedName = slotItemId ? bundle.items[canonicalItemId(slotItemId)]?.n ?? slotItemId : ''
  const note = replacedName
    ? `对位微调：敌方${isMagic ? '法伤' : '物伤'} ${pct}%${sourceNote}，下一件改用「${bestItem.n}」替代「${replacedName}」`
    : `对位微调：敌方${isMagic ? '法伤' : '物伤'} ${pct}%${sourceNote}，补一件「${bestItem.n}」`

  return {
    ids,
    note,
    rewrite: { toId: best, toName: bestItem.n, fromName: replacedName }
  }
}

function evaluateCounterAlerts(
  bundle: BundleData,
  heroId: string,
  ownedItemIds: string[],
  currentGold: number,
  enemies: LiveEnemyPlayer[],
  isFatigued: (itemId: string) => boolean = () => false,
  activeAugmentIds?: string[]
): CounterAlert[] {
  if (enemies.length === 0) return []
  const ownedSet = new Set(ownedItemIds.map(canonicalItemId))
  const archetype = inferHeroArchetype(bundle, heroId)
  const conflict = resolveAugmentConflicts(bundle, activeAugmentIds)

  let healItemCount = 0
  let apEnemies = 0
  let adEnemies = 0
  let tankEnemies = 0
  let enemyArmorItems = 0
  let supportEnemies = 0

  for (const enemy of enemies) {
    const eid = resolveEnemyHeroId(bundle, enemy.rawChampionName, enemy.championName)
    const tags = eid ? bundle.heroes[eid]?.tags ?? [] : []
    let enemyHasApItem = false
    let enemyHasPhysicalCommit = false
    let enemyTankItem = false

    for (const iid of enemy.itemIds) {
      const it = bundle.items[iid]
      if (!it) continue
      if (it.t.includes('ls') || it.t.includes('sv')) healItemCount += 1
      if (it.t.includes('mpen')) enemyHasApItem = true
      // 只有暴击/穿甲才算“明确转物理”。不能看 `as`：纳什之牙、三相之力、黄昏与黎明、
      // 海克斯注力刚壁、班德尔音管、破败都带 `as`，法系/坦克/辅助出这些装会被误算成物理位，
      // 导致全法阵容也报“物理威胁”并推护甲。
      if (it.t.includes('crit') || it.t.includes('arpen')) enemyHasPhysicalCommit = true
      if (it.g >= 2000 && it.t.includes('arm')) {
        enemyArmorItems += 1
        enemyTankItem = true
      }
    }

    // 定位以英雄本身为准，装备只作为“英雄本体定位模糊时的佐证”。
    const isMage = tags.includes('Mage')
    const isPhysicalProfile =
      (tags.includes('Marksman') || tags.includes('Assassin') || tags.includes('Fighter')) && !isMage

    if (isMage || (enemyHasApItem && !isPhysicalProfile)) apEnemies += 1
    if (isPhysicalProfile || (enemyHasPhysicalCommit && !isMage && !tags.includes('Support'))) {
      adEnemies += 1
    }
    if (tags.includes('Tank') || enemyTankItem) tankEnemies += 1
    if (tags.includes('Support')) supportEnemies += 1
  }

  const alerts: CounterAlert[] = []

  // 1. Heavy healing / lifesteal -> Grievous Wounds (gw)
  if ((healItemCount >= 2 || (healItemCount >= 1 && supportEnemies >= 1)) && !playerAlreadyHasTag(bundle, ownedItemIds, 'gw')) {
    const gwId = findBestItemByTag(bundle, heroId, 'gw', archetype, ownedSet, isFatigued, activeAugmentIds)
    const plan = gwId ? computeItemPurchasePlan(bundle, gwId, ownedItemIds, currentGold, 'counter', '压制敌方吸血/回复') : null
    if (plan) {
      alerts.push({
        kind: 'healing',
        severity: healItemCount >= 3 ? 'high' : 'medium',
        title: '敌方高回血/吸血',
        detail: `敌方已出 ${healItemCount} 件吸血回复装`,
        primaryItem: plan,
        quickComponent: findQuickTagComponent(bundle, gwId!, 'gw', ownedItemIds, currentGold)
      })
    }
  }

  // 2. Heavy AP -> Magic Resist (mr)
  if (apEnemies >= 3 && !playerAlreadyHasTag(bundle, ownedItemIds, 'mr')) {
    const mrId = findBestItemByTag(bundle, heroId, 'mr', archetype, ownedSet, isFatigued, activeAugmentIds)
    const plan = mrId ? computeItemPurchasePlan(bundle, mrId, ownedItemIds, currentGold, 'counter', '对抗敌方多法系爆发') : null
    if (plan) {
      alerts.push({
        kind: 'heavy_ap',
        severity: apEnemies >= 4 ? 'high' : 'medium',
        title: `敌方 ${apEnemies} 法系威胁`,
        detail: '建议补魔抗防瞬间蒸发',
        primaryItem: plan
      })
    }
  }

  // 3. Heavy AD -> Armor (arm)
  if (adEnemies >= 3 && !playerAlreadyHasTag(bundle, ownedItemIds, 'arm')) {
    const armId = findBestItemByTag(bundle, heroId, 'arm', archetype, ownedSet, isFatigued, activeAugmentIds)
    const plan = armId ? computeItemPurchasePlan(bundle, armId, ownedItemIds, currentGold, 'counter', '对抗敌方多物理输出') : null
    if (plan) {
      alerts.push({
        kind: 'heavy_ad',
        severity: adEnemies >= 4 ? 'high' : 'medium',
        title: `敌方 ${adEnemies} 物理威胁`,
        detail: '建议补护甲提升容错',
        primaryItem: plan
      })
    }
  }

  // 4. Heavy tanks / armor stack -> mpen (AP) or arpen (AD)
  if ((tankEnemies >= 2 || enemyArmorItems >= 3) && archetype !== 'tank') {
    // 定位推断只作为首选；若英雄自身数据不支持该穿透类型，就换用它能打的另一种，
    // 避免给法系英雄推穿甲装（阿狸/菲兹这类定位容易被标签噪声带偏）。
    // 伤害类型被强化改写时穿透必须跟着改写：转了魔法还去推穿甲，推的就是一件归零的装。
    // 这种情况下也不再退回"英雄数据支持的另一种穿透"——数据不支持才是正常的。
    const preferred =
      conflict.damageType === 'magic'
        ? 'mpen'
        : conflict.damageType === 'phys'
          ? 'arpen'
          : archetype === 'ap'
            ? 'mpen'
            : 'arpen'
    const alternative = preferred === 'mpen' ? 'arpen' : 'mpen'
    const penTag = conflict.damageType
      ? preferred
      : heroSupportsTag(bundle, heroId, preferred)
        ? preferred
        : heroSupportsTag(bundle, heroId, alternative)
          ? alternative
          : preferred
    const isMagicPen = penTag === 'mpen'
    if (!playerAlreadyHasTag(bundle, ownedItemIds, penTag)) {
      const penId = findBestItemByTag(bundle, heroId, penTag, archetype, ownedSet, isFatigued, activeAugmentIds)
      const plan = penId
        ? computeItemPurchasePlan(
            bundle,
            penId,
            ownedItemIds,
            currentGold,
            'counter',
            isMagicPen ? '打穿敌方前排魔抗' : '打穿敌方高护甲前排'
          )
        : null
      if (plan) {
        alerts.push({
          kind: 'heavy_tank',
          severity: tankEnemies >= 3 || enemyArmorItems >= 4 ? 'high' : 'medium',
          title: `敌方前排偏肉 (${tankEnemies}坦)`,
          detail: isMagicPen ? '尽早补法穿打得动前排' : '尽早补穿甲切前排',
          primaryItem: plan
        })
      }
    }
  }

  // 5. Heavy shields (AD / Assassin) -> Shield Break (sb)
  if (supportEnemies >= 2 && archetype === 'ad' && !playerAlreadyHasTag(bundle, ownedItemIds, 'sb')) {
    const sbId = findBestItemByTag(bundle, heroId, 'sb', archetype, ownedSet, isFatigued, activeAugmentIds)
    const plan = sbId ? computeItemPurchasePlan(bundle, sbId, ownedItemIds, currentGold, 'counter', '克制敌方双盾辅助') : null
    if (plan) {
      alerts.push({
        kind: 'heavy_shield',
        severity: 'medium',
        title: `敌方 ${supportEnemies} 辅助多护盾`,
        detail: '物理位可补破盾装',
        primaryItem: plan
      })
    }
  }

  alerts.sort((a, b) => (a.severity === 'high' ? 0 : 1) - (b.severity === 'high' ? 0 : 1))
  return alerts.slice(0, 2)
}

interface FallbackTarget {
  id: string
  source: 'popular' | 'core'
  reason?: string
  hasSample: boolean
}

/**
 * 兜底候选：常规门控把候选全拦光时用。
 * 顺序是「本方小样本实测」→「流派通用基线」，绝不返回空列表假装没建议。
 * 导出仅为单测直接验证降级路径（真实 bundle 的 core_builds 覆盖全英雄，
 * 走不到 fallback，只有缺规则表/缺样本时才会命中）。
 */
export function pickFallbackTargets(
  bundle: BundleData,
  heroId: string,
  archetype: HeroArchetype,
  heroTags: string[],
  ownedSet: Set<string>,
  ownedHasBoots: boolean,
  seen: Set<string>,
  activeAugmentIds?: string[]
): FallbackTarget[] {
  const out: FallbackTarget[] = []
  const usable = (iid: string): boolean => {
    const it = bundle.items[iid]
    if (!it || it.g < 2000) return false
    const cid = canonicalItemId(iid)
    if (seen.has(cid) || hasItem(ownedSet, cid)) return false
    if (ownedHasBoots && it.t.includes('boots')) return false
    return true
  }

  const own = (bundle.hero_items[heroId] ?? [])
    .filter(([iid, games]) => games >= 50 && usable(iid))
    .filter(([iid]) =>
      evaluateItemGates(bundle, iid, archetype, heroTags, undefined, { ignoreSample: true, activeAugmentIds }).ok
    )
  for (const [iid] of own) {
    if (out.length >= 3) break
    out.push({ id: iid, source: 'popular', reason: '本方小样本实测（已放宽样本门槛）', hasSample: true })
  }
  if (out.length >= 3) return out

  const school = bundle.item_rules?.school ?? {}
  // 规则表缺失/为空时 school 是空对象，`s` 恒为 undefined → 下面的流派判断会把所有装备滤掉，
  // 于是"降级兜底"实际返回空列表（等于没有兜底）。所以先判断规则表是否真的存在。
  const hasSchoolRules = Object.keys(school).length > 0
  const blocked = new Set(bundle.item_rules?.archetype_block?.[archetype] ?? [])
  // 强化归零是机制事实，兜底路径同样不能绕过。上面「本方小样本实测」那一支已经过 evaluateItemGates，
  // 但通用基线这一支只查了 archetype_block —— 于是选了「物理转魔法」又会把物穿装当通用装推出来
  // （多米尼克 3400 全局使用量很高，正好能挤进前 3）。
  const augmentBlock = resolveAugmentConflicts(bundle, activeAugmentIds).block
  // 通用基线按"该流派全局使用量"排，而不是按价格——按价格会把 3400 的神话装
  // 塞给任何英雄（给阿木木推无尽之刃就是这么来的）。
  const wantSchool = archetype === 'ap' ? 'ap' : archetype === 'ad' ? 'ad' : 'tank'
  const globalUsage = new Map<string, number>()
  for (const rows of Object.values(bundle.hero_items)) {
    for (const [iid, games] of rows) globalUsage.set(iid, (globalUsage.get(iid) ?? 0) + games)
  }
  const generic = Object.keys(bundle.items)
    .filter((iid) => usable(iid) && !isBlockedIdFallback(iid))
    .filter((iid) => {
      const it = bundle.items[iid]
      if (it.t.includes('boots') || it.t.includes('consumable')) return false
      if (!it.t.some((t) => ['ad', 'ap', 'crit', 'arpen', 'mpen', 'hp', 'arm', 'mr'].includes(t))) return false
      if (blocked.has(iid)) return false
      if (augmentBlock.has(canonicalItemId(iid))) return false
      const s = school[iid]
      if (s === 'support' && !heroTags.includes('Support')) return false
      // 流派必须对得上；中立装（纯功能/纯属性）才允许兜底混入。
      // 只有规则表真实存在时才按流派过滤 —— 否则 `s !== wantSchool` 恒真，一个都不剩。
      if (hasSchoolRules && s !== wantSchool && s !== 'neutral') return false
      return true
    })
    .sort((a, b) => {
      // 同流派优先；neutral 只在同流派装不够时才补位
      const rank = (iid: string): number => (school[iid] === wantSchool ? 0 : 1)
      return rank(a) - rank(b) || (globalUsage.get(b) ?? 0) - (globalUsage.get(a) ?? 0)
    })
  for (const iid of generic) {
    if (out.length >= 3) break
    out.push({ id: iid, source: 'core', reason: '流派通用装（非本方实测）', hasSample: false })
  }
  return out
}

export interface CoreBuildEntry {
  ids: string[]
  games: number
  wins: number
  pickRate: number
  strictOk: boolean
  overridden: boolean
  /** 该套里含被强化"沉底"的装备：不删，只在同等条件下让位 */
  demoted?: boolean
  gateList: RuleGate[]
  /** 该套胜率的 Wilson 下界：选品用它而不是点估计，避免把 1000 局的高胜率小众套推到第一 */
  wilsonLower: number
}

export interface CoreBuildPick {
  coreEntries: CoreBuildEntry[]
  chosenEntry?: CoreBuildEntry
  chosenCore: string[]
  baselineWR: number
  baselineLabel: string
  coreOwnEvidence?: { games: number; wins: number; baseline: number; label: string }
}

/**
 * 选核心装（从 buildShopAdvice 抽出，便于直接回归）。
 *
 * 排序口径修正：以前是"列表里第一套通过门控的就用"。上游列表近似按点估计胜率排，
 * 于是 1000–4000 局的冷门套只要胜率点估计高一点就会被推到第一（166/173 的推荐套选率中位数只有 5.1%）。
 * 现在改为：先按"已拥有装备的重合度"（延续玩家已走的方向），再按 Wilson 下界、
 * 最后按样本量。下界口径会自然把"小样本高胜率"和"大样本略低"拉开差距。
 */
export function pickCoreBuild(
  bundle: BundleData,
  heroId: string,
  ownedItemIds: string[],
  activeAugmentIds?: string[]
): CoreBuildPick {
  const hero = bundle.heroes[heroId]
  const coreList = bundle.core_builds[heroId] ?? []
  if (!hero || coreList.length === 0) {
    return { coreEntries: [], chosenCore: [], baselineWR: 0, baselineLabel: '无数据' }
  }
  const archetype = inferHeroArchetype(bundle, heroId)
  const heroTags = hero.tags ?? []
  const ownedSet = new Set(ownedItemIds.map(canonicalItemId))
  const heroWR = hero.g > 0 ? hero.w / hero.g : 0
  const conflict = resolveAugmentConflicts(bundle, activeAugmentIds)

  const coreEntries: CoreBuildEntry[] = coreList.map(([ids, games, wins, pickBps]) => {
    const verdicts = ids.map((id) =>
      evaluateItemGates(bundle, id, archetype, heroTags, heroItemGames(bundle, heroId, id), {
        activeAugmentIds
      })
    )
    return {
      ids,
      games,
      wins,
      pickRate: (pickBps ?? 0) / 10000,
      strictOk: ids.length > 0 && verdicts.every((v) => v.ok),
      overridden: false,
      demoted: ids.some((id) => conflict.demote.has(canonicalItemId(id))),
      gateList: verdicts.flatMap((v) => v.gates),
      wilsonLower: wilsonLower(wins, games)
    }
  })

  const bestPassingWR = coreEntries
    .filter((e) => e.strictOk && e.games > 0)
    .reduce((m, e) => Math.max(m, e.wins / e.games), -1)
  const baselineWR = Math.max(heroWR, bestPassingWR)
  const baselineLabel =
    bestPassingWR >= 0
      ? `合规套 ${(bestPassingWR * 100).toFixed(1)}%`
      : `英雄整体 ${(heroWR * 100).toFixed(1)}%`

  for (const e of coreEntries) {
    if (e.strictOk || e.games <= 0) continue
    const otherFailures = e.gateList.filter((g) => g.status === 'failed' && g.id !== 'school')
    if (otherFailures.length > 0) continue
    // 两档门槛：常规（5000 局 + 1pp）与"只有定位不符"的放宽档（2000 局 + 5pp）。
    if (evidenceOverridesArchetype({ games: e.games, wins: e.wins, baseline: baselineWR })) {
      e.overridden = true
    }
  }

  const overlap = (ids: string[]): number => ids.filter((id) => hasItem(ownedSet, id)).length
  const passing = coreEntries.filter((e) => e.strictOk || e.overridden)
  const ranked = [...passing].sort(
    (a, b) =>
      // 命中"沉底"的强化互斥时排在最后：不删，但让没被削弱的整套优先
      Number(a.demoted ?? false) - Number(b.demoted ?? false) ||
      overlap(b.ids) - overlap(a.ids) ||
      b.wilsonLower - a.wilsonLower ||
      b.games - a.games
  )
  const chosenEntry = ranked[0]
  const coreOwnEvidence = chosenEntry?.overridden
    ? { games: chosenEntry.games, wins: chosenEntry.wins, baseline: baselineWR, label: baselineLabel }
    : undefined
  return { coreEntries, chosenEntry, chosenCore: chosenEntry?.ids ?? [], baselineWR, baselineLabel, coreOwnEvidence }
}

export function shouldAutoShowShopStrip(live: LiveGameSummary): 'dead' | 'opening' | null {
  if (live.state !== 'in_kiwi' || !live.playerMatched) return null
  if (live.isDead) return 'dead'
  if (live.gameTime > 0 && live.gameTime <= 65 && live.currentGold >= 950 && live.ownedItemIds.length === 0) {
    return 'opening'
  }
  return null
}

export function buildShopAdvice(
  bundle: BundleData,
  heroId: string,
  opts: {
    currentGold: number
    isDead: boolean
    respawnTimer: number
    gameTime: number
    ownedItemIds: string[]
    enemies: LiveEnemyPlayer[]
    selectedAugmentIds?: string[]
    trigger: 'dead' | 'opening' | 'manual'
    isSimulation?: boolean
    /** 买装面板会话标识（同一会话内不重复累计疲劳，新会话才 +1） */
    recommendationSessionId?: string
    /** 本地对局沉淀的真实伤害画像（见 damageProfile.deriveLocalDamageProfiles） */
    localDamage?: Record<string, LocalDamageSample>
  }
): ShopAdvicePayload | null {
  const hero = bundle.heroes[heroId]
  if (!hero) return null

  const ownedSet = new Set(opts.ownedItemIds.map(canonicalItemId))
  const ownedHasBoots = opts.ownedItemIds.some((id) => Boolean(bundle.items[id]?.t.includes('boots')))
  const archetype = inferHeroArchetype(bundle, heroId)
  const isFatigued = resolveFatigue(heroId, opts.recommendationSessionId)

  const selectedAugments: SelectedAugmentRef[] = []
  const seenAugIds = new Set<string>()
  for (const aid of opts.selectedAugmentIds ?? []) {
    if (!aid || seenAugIds.has(aid)) continue
    const aug = bundle.augments[aid]
    if (!aug) continue
    seenAugIds.add(aid)
    selectedAugments.push({ id: aid, name: aug.n, rarity: aug.r, round: 1 })
  }

  // 强化互斥视图：每次推荐只解析一次，选品、门控、排序共用同一次结果
  const activeAugmentIds = selectedAugments.map((a) => a.id)
  const augmentConflict = resolveAugmentConflicts(bundle, activeAugmentIds)
  const isDemoted = (id: string): boolean => augmentConflict.demote.has(canonicalItemId(id))

  // 优先级 0：「升级：X」「任务：X」类强化 → 直接指定目标装备，不看样本、不过定位门控
  const heroTags = hero.tags ?? []
  const grantedTargets: Array<{ id: string; reason: string }> = []
  for (const aug of selectedAugments) {
    for (const gid of bundle.item_rules?.grants?.[aug.id] ?? []) {
      // 22xxxx 是强化"直接给予"的装备，不需要买，也不该进买装推荐
      if (isBlockedIdFallback(gid) || !bundle.items[gid]) continue
      if (hasItem(ownedSet, gid)) continue
      if (ownedHasBoots && bundle.items[gid].t.includes('boots')) continue
      if (grantedTargets.some((g) => canonicalItemId(g.id) === canonicalItemId(gid))) continue
      grantedTargets.push({ id: gid, reason: `由「${aug.name}」指定 · 必须做出` })
    }
  }

  // Collect augment-synergy items from hero_augment_items[heroId][augId]
  // 排序口径：优先用相对 lift（对照同组未选该装的对局），没有对照才退回绝对胜率。
  // 绝对胜率会把"强强化带来的高底噪"算成装备的功劳，跨强化合并时系统性偏袒强强化。
  interface SynergyHit {
    id: string
    score: number
    augName: string
    games: number
    wins: number
    lift?: number
    controlWinRate?: number
  }
  const synergyBestByCid = new Map<string, SynergyHit>()
  const heroAugItems = bundle.hero_augment_items[heroId] ?? {}
  for (const aug of selectedAugments) {
    for (const [iid, games, wins, ctrlGames, ctrlWins] of heroAugItems[aug.id] ?? []) {
      if (games < MIN_RECOMMEND_GAMES) continue
      const it = bundle.items[iid]
      if (!it || it.g < 2000) continue
      if (!evaluateItemGates(bundle, iid, archetype, heroTags, games, { activeAugmentIds }).ok) continue
      const cid = canonicalItemId(iid)
      if (hasItem(ownedSet, cid)) continue
      if (ownedHasBoots && it.t.includes('boots')) continue
      const lc = liftFromControl(games, wins, ctrlGames, ctrlWins)
      const shrunk = lc ? lc.lift * (games / (games + LIFT_SHRINK_GAMES)) : undefined
      const score = shrunk === undefined ? wilsonLower(wins, games) : 0.5 + shrunk
      const prev = synergyBestByCid.get(cid)
      if (!prev || score > prev.score) {
        synergyBestByCid.set(cid, {
          id: iid,
          score,
          augName: aug.name,
          games,
          wins,
          lift: lc?.lift,
          controlWinRate: lc?.controlWinRate
        })
      }
    }
  }
  const topSynergy = Array.from(synergyBestByCid.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)

  // Pick core build: 逐个候选过门控，与英雄定位冲突的组合整组跳过（而不是硬用第一条）。
  // 但如果这套"冲突"的组合本方样本明确更强（见 evidenceOverridesArchetype 的两档门槛），
  // 降级为 overridden 保留它——否则会像塞拉斯那样，把 20,474 局 56.7% 的 AD 核心装换成
  // 9,067 局 52.7% 的 AP 套；也会像赛娜那样，三套核心装全卡在"法系装"上而永远没有推荐。
  const { coreEntries, chosenEntry, chosenCore, baselineWR, baselineLabel, coreOwnEvidence } =
    pickCoreBuild(bundle, heroId, opts.ownedItemIds, activeAugmentIds)

  // 敌方伤害三档 → 可能改写核心装第 3 件（估算是常态，本地实测样本够才会掺真值）
  const notes: string[] = []
  const damageRead = readEnemyDamage(bundle, opts.enemies, opts.localDamage)
  const tierPlan = planDamageTierRewrite(
    bundle,
    heroId,
    archetype,
    chosenCore,
    opts.ownedItemIds,
    damageRead,
    ownedSet,
    isFatigued,
    activeAugmentIds
  )
  const coreForPlan = tierPlan.ids
  if (damageRead && tierPlan.rewrite) {
    damageRead.rewrite = tierPlan.rewrite
  }
  if (tierPlan.note) notes.push(tierPlan.note)

  interface TargetRef {
    id: string
    source: 'augment' | 'core' | 'popular'
    reason?: string
    granted?: boolean
    synergy?: { games: number; wins: number; lift?: number; controlWinRate?: number }
    pickRate?: number
    ownEvidence?: { games: number; wins: number; baseline: number; label: string }
  }
  const targetIds: TargetRef[] = []
  const seen = new Set<string>()
  for (const g of grantedTargets) {
    const cid = canonicalItemId(g.id)
    if (seen.has(cid)) continue
    seen.add(cid)
    targetIds.push({ id: g.id, source: 'augment', reason: g.reason, granted: true })
  }
  for (const syn of topSynergy) {
    const cid = canonicalItemId(syn.id)
    if (seen.has(cid)) continue
    seen.add(cid)
    const liftText = syn.lift === undefined ? '' : ` · 比不选高 ${(syn.lift * 100).toFixed(1)}pp`
    targetIds.push({
      id: syn.id,
      source: 'augment',
      reason: `海克斯联动 · 适配「${syn.augName}」${liftText}`,
      synergy: { games: syn.games, wins: syn.wins, lift: syn.lift, controlWinRate: syn.controlWinRate }
    })
  }
  let corePickAssigned = false
  // 被强化"沉底"的装备排到核心装末尾：不是删掉，而是把没被削弱的先推出去
  const coreOrdered = [
    ...coreForPlan.filter((id) => !isDemoted(id)),
    ...coreForPlan.filter((id) => isDemoted(id))
  ]
  for (const id of coreOrdered) {
    const cid = canonicalItemId(id)
    if (seen.has(cid) || hasItem(ownedSet, cid) || !bundle.items[id]) continue
    if (ownedHasBoots && bundle.items[id].t.includes('boots')) continue
    seen.add(cid)
    // 选择率是整套的，只挂在第一件上，避免三件重复同一条信息
    targetIds.push({
      id,
      source: 'core',
      pickRate: corePickAssigned ? undefined : chosenEntry?.pickRate,
      ownEvidence: coreOwnEvidence
    })
    corePickAssigned = true
  }
  // Popular fill: only well-sampled, gated items; fatigued ones go last
  const popularRows = (bundle.hero_items[heroId] ?? []).filter(([id, games]) => {
    if (games < MIN_RECOMMEND_GAMES) return false
    const it = bundle.items[id]
    if (!it || it.g < 2000) return false
    if (!evaluateItemGates(bundle, id, archetype, heroTags, games, { activeAugmentIds }).ok) return false
    const cid = canonicalItemId(id)
    if (seen.has(cid) || hasItem(ownedSet, cid)) return false
    if (ownedHasBoots && it.t.includes('boots')) return false
    return true
  })
  const popularOrdered = [
    ...popularRows.filter(([id]) => !isDemoted(id) && !isFatigued(id)),
    ...popularRows.filter(([id]) => !isDemoted(id) && isFatigued(id)),
    ...popularRows.filter(([id]) => isDemoted(id) && !isFatigued(id)),
    ...popularRows.filter(([id]) => isDemoted(id) && isFatigued(id))
  ]
  for (const [id] of popularOrdered) {
    if (targetIds.length >= 3) break
    const cid = canonicalItemId(id)
    if (seen.has(cid)) continue
    seen.add(cid)
    targetIds.push({ id, source: 'popular' })
  }

  const coreTargets: ShopItemPlan[] = []
  for (const t of targetIds.slice(0, 3)) {
    const plan = computeItemPurchasePlan(bundle, t.id, opts.ownedItemIds, opts.currentGold, t.source, t.reason)
    if (!plan) continue
    attachSample(bundle, heroId, plan)
    // 联动来源的样本是「本英雄 + 本强化」口径，比 hero_items 的全局口径更贴题，覆盖回去
    if (t.synergy) {
      plan.sampleGames = t.synergy.games
      plan.sampleWinRate = t.synergy.games > 0 ? t.synergy.wins / t.synergy.games : undefined
      plan.sampleLift = t.synergy.lift
      plan.controlWinRate = t.synergy.controlWinRate
    }
    if (t.pickRate !== undefined) plan.pickRate = t.pickRate
    const gateOpts = {
      activeAugmentIds,
      ...(t.granted
        ? { grantReason: t.reason ?? '由已选强化直接指定' }
        : t.ownEvidence
          ? { ownEvidence: t.ownEvidence }
          : {})
    }
    plan.gates = evaluateItemGates(
      bundle,
      t.id,
      archetype,
      heroTags,
      heroItemGames(bundle, heroId, t.id),
      gateOpts
    ).gates
    coreTargets.push(plan)
  }

  // 空结果兜底：门控把候选全拦光时不能静默返回 0 条，要逐级降级并说明原因。
  if (coreTargets.length === 0) {
    const relaxed = pickFallbackTargets(
      bundle,
      heroId,
      archetype,
      heroTags,
      ownedSet,
      ownedHasBoots,
      seen,
      activeAugmentIds
    )
    for (const t of relaxed.slice(0, 3)) {
      const plan = computeItemPurchasePlan(bundle, t.id, opts.ownedItemIds, opts.currentGold, t.source, t.reason)
      if (!plan) continue
      attachSample(bundle, heroId, plan)
      plan.gates = evaluateItemGates(
        bundle,
        t.id,
        archetype,
        heroTags,
        heroItemGames(bundle, heroId, t.id),
        { ignoreSample: !t.hasSample, activeAugmentIds }
      ).gates
      coreTargets.push(plan)
    }
    notes.push(
      relaxed.length === 0
        ? '暂无可用出装统计，也未找到符合本定位的通用装，请手动判断'
        : relaxed.some((t) => !t.hasSample)
          ? '本英雄该位置样本不足，已回退到流派通用装（非本方实测），请谨慎采用'
          : '常规候选均被规则门控拦下，已放宽样本门槛给出本方实测次优解'
    )
  }

  const counterAlerts = evaluateCounterAlerts(
    bundle,
    heroId,
    opts.ownedItemIds,
    opts.currentGold,
    opts.enemies,
    isFatigued,
    activeAugmentIds
  )
  for (const alert of counterAlerts) {
    attachSample(bundle, heroId, alert.primaryItem)
    if (alert.quickComponent) attachSample(bundle, heroId, alert.quickComponent)
    const sample = heroItemGames(bundle, heroId, alert.primaryItem.id)
    alert.primaryItem.gates = evaluateItemGates(bundle, alert.primaryItem.id, archetype, heroTags, sample, {
      activeAugmentIds
    }).gates
  }

  markShown(heroId, opts.recommendationSessionId, [
    ...coreTargets.map((p) => p.id),
    ...counterAlerts.map((a) => a.primaryItem.id)
  ])

  const ownedItems = opts.ownedItemIds
    .map((id) => ({ id, name: bundle.items[id]?.n ?? bundle.items[canonicalItemId(id)]?.n ?? '' }))
    .filter((x) => Boolean(x.name))

  // 流派对比卡：与本次推荐**互不影响**（不看金币、不看已拥有、不看强化），
  // 纯粹是「这个英雄有哪几条被数据支持的路」，留给 P0 只读展示。
  const archetypeOptions = deriveArchetypeOptions(bundle, heroId)

  // 展示口径：一次"买装条真的推到用户面前"只算 1 次。
  // `runPollTick` 在对局内每秒调用一次本函数，以前无条件 `+1` → 20 分钟一局虚增 1200+ 次，
  // rewriteRate 的分母实际变成"满两件套后的存活秒数"，指标失真。
  // 现在按 recommendationSessionId 去重；没有会话 id（买装条并未显示）与模拟推荐都不计入自证指标。
  if (!opts.isSimulation && opts.recommendationSessionId) {
    if (opts.recommendationSessionId !== lastCountedSession) {
      lastCountedSession = opts.recommendationSessionId
      sessionRewriteCounted = false
      adviceShownCount += 1
    }
    if (damageRead?.rewrite && !sessionRewriteCounted) {
      sessionRewriteCounted = true
      counterRewriteCount += 1
    }
  }

  return {
    visible: true,
    isSimulation: Boolean(opts.isSimulation),
    trigger: opts.trigger,
    heroId,
    heroEn: hero.en,
    heroName: hero.n,
    currentGold: Math.floor(opts.currentGold),
    isDead: opts.isDead,
    respawnTimer: Math.max(0, Math.round(opts.respawnTimer)),
    gameTime: Math.max(0, Math.round(opts.gameTime)),
    ownedItems,
    selectedAugments,
    coreTargets,
    counterAlerts,
    ...(damageRead ? { damageRead } : {}),
    // 只读对比卡：算它不影响上面任何选品逻辑（不传 activeAugmentIds，也不看已拥有装备）
    ...(archetypeOptions.length > 0 ? { archetypeOptions } : {}),
    ...(notes.length > 0 ? { notes } : {})
  }
}
