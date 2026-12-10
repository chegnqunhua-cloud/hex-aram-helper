import type {
  ArchetypeKey,
  ArchetypeOption,
  BundleData,
  CoreBuildTuple,
  ItemSchool
} from './types.ts'
import { wilsonLower } from './statsMath.ts'

/**
 * 流派对比（P0：只读展示，不参与推荐选品）。
 *
 * 口径只有一条——**成套路线**（`bundle.core_builds`，上游 note：「三件套优先取前 5% 玩家的路线，
 * 前 5% 没有达标路线的英雄用全体」）。绝不掺 `hero_items`（全体玩家常出装前 10 件）：
 * 两套口径对同一个英雄可以给出**相反**结论——艾希的路线口径是「物理 48.2% > 法系 42.2%」，
 * 而装备口径是「法系 > 物理」（她 93% 的购买是法系装）。把两种数字并排放进同一张卡，
 * 用户会当成同一件事来比大小。装备口径留给后续的敌方阵容驱动推荐，另开字段、另标来源。
 *
 * 另一个必须写进 UI 的事实：路线只覆盖该英雄 0.3%~1.4% 的对局（要正好凑齐三件成装），
 * 所以绝对胜率不能和英雄总胜率横向比"高了多少"，只能看**同一批路线之间的差**。
 * 上游自己的「命运之武器」也是这个口径（显示胜率及与该英雄总体胜率之差）。
 */

export const ARCHETYPE_KEY_LABEL: Record<ArchetypeKey, string> = {
  ad: '物理流',
  ap: '法系流',
  tank: '坦克流',
  support: '辅助流'
}

/** 单流派低于此局数只挂「样本偏少」，不隐藏——给一条带标注的也比给空白强 */
const LOW_SAMPLE_GAMES = 2000

/** 键里带规则表版本：bundle 换了新包但对象被复用时会立刻失效，不至于返回上一版的流派 */
const cache = new WeakMap<BundleData, Map<string, ArchetypeOption[]>>()

/**
 * 该英雄有数据支撑的流派，按「更稳」排序（Wilson 下界降序）。
 * 数据只有一边时**只返回一条**——调用方不要再补一条空的占位卡。
 */
export function deriveArchetypeOptions(bundle: BundleData, heroId: string): ArchetypeOption[] {
  const rules = bundle.item_rules
  // 规则表缺失时直接返回空且**不缓存**：bundleLoader 是加载完再挂 item_rules 的，
  // 把"此刻没有规则"缓存下来，等规则挂上也不会再算。
  if (!rules) return []

  const key = `${rules.rules_version}|${heroId}`
  let perHero = cache.get(bundle)
  if (!perHero) {
    perHero = new Map()
    cache.set(bundle, perHero)
  }
  const hit = perHero.get(key)
  if (hit) return hit

  const options = computeArchetypeOptions(bundle, heroId)
  perHero.set(key, options)
  return options
}

function computeArchetypeOptions(bundle: BundleData, heroId: string): ArchetypeOption[] {
  const rules = bundle.item_rules
  const builds = bundle.core_builds[heroId] ?? []
  if (!rules || builds.length === 0) return []

  const hero = bundle.heroes[heroId]
  const baseline = hero && hero.g > 0 ? hero.w / hero.g : undefined

  const grouped = new Map<ArchetypeKey, { games: number; wins: number; builds: ArchetypeOption['builds'] }>()
  for (const tuple of builds) {
    const entry = readBuild(bundle, tuple)
    if (!entry) continue
    const key = classifyBuild(bundle, entry.ids, rules.school)
    // 两条路都判不出流派就整套不计入：宁可这一侧少一条，也不把它塞进随机一侧
    if (!key) continue
    const bucket = grouped.get(key) ?? { games: 0, wins: 0, builds: [] }
    // 上游每英雄最多 3 套且互相不重叠（一局只可能命中一套），所以直接相加不会重复计数
    bucket.games += entry.games
    bucket.wins += entry.wins
    bucket.builds.push(entry)
    grouped.set(key, bucket)
  }

  const options: ArchetypeOption[] = []
  for (const [key, bucket] of grouped) {
    if (bucket.games <= 0) continue
    // 代表装取局数最多的那套：它最能代表「这个流派大家实际怎么出」
    const representative = [...bucket.builds].sort((a, b) => b.games - a.games)[0]
    options.push({
      key,
      label: ARCHETYPE_KEY_LABEL[key],
      games: bucket.games,
      wins: bucket.wins,
      winRate: bucket.wins / bucket.games,
      ...(baseline === undefined ? {} : { deltaVsHero: bucket.wins / bucket.games - baseline }),
      wilsonLower: wilsonLower(bucket.wins, bucket.games),
      builds: bucket.builds,
      representative: { ids: representative.ids, names: representative.names },
      lowSample: bucket.games < LOW_SAMPLE_GAMES
    })
  }

  options.sort(
    (a, b) => b.wilsonLower - a.wilsonLower || b.games - a.games || a.key.localeCompare(b.key)
  )
  return options
}

function readBuild(
  bundle: BundleData,
  tuple: CoreBuildTuple
): { ids: string[]; names: string[]; games: number; wins: number; winRate: number } | null {
  const [ids, games, wins] = tuple
  if (!ids || ids.length === 0 || !Number.isFinite(games) || games <= 0) return null
  const known = ids.filter((id) => Boolean(bundle.items[id]))
  if (known.length !== ids.length) return null
  return {
    ids: known,
    names: known.map((id) => bundle.items[id]?.n ?? id),
    games,
    wins: Number.isFinite(wins) ? wins : 0,
    winRate: (Number.isFinite(wins) ? wins : 0) / games
  }
}

/**
 * 三件成装 → 流派。先按 `item_rules.school` 多数票（这是管线按 DDragon 属性算好的，别在客户端重算），
 * 平票时才退回装备标签里的伤害属性。
 *
 * 平票这条分支不是洁癖：艾希第三套「残疫 + 帝国指令 + 公理圆弧」在 school 里是 ap/support/ad 各一件，
 * 只按多数票会判不出流派，于是 22069 局（她全部路线样本的 29%）被整条丢掉，
 * 法系那一侧的场次和胜率都会明显偏低。标签兜底把它判回法系，才对得上"这套就是法系消耗流"。
 */
function classifyBuild(
  bundle: BundleData,
  ids: string[],
  school: Record<string, ItemSchool>
): ArchetypeKey | null {
  const votes = new Map<ArchetypeKey, number>()
  for (const id of ids) {
    const s = school[id]
    if (!s || s === 'neutral') continue
    votes.set(s, (votes.get(s) ?? 0) + 1)
  }

  let best: ArchetypeKey | null = null
  let bestVotes = 0
  let tied = false
  for (const [k, v] of votes) {
    if (v > bestVotes) {
      best = k
      bestVotes = v
      tied = false
    } else if (v === bestVotes) {
      tied = true
    }
  }
  if (best && !tied) return best

  let phys = 0
  let magic = 0
  for (const id of ids) {
    const tags = bundle.items[id]?.t ?? []
    if (tags.includes('ad') || tags.includes('crit') || tags.includes('arpen')) phys += 1
    if (tags.includes('ap') || tags.includes('mpen')) magic += 1
  }
  if (phys > magic) return 'ad'
  if (magic > phys) return 'ap'
  return null
}
