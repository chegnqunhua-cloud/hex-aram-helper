export type FailureCode =
  | 'NON_INTERACTIVE_SESSION'
  | 'GAME_WINDOW_NOT_FOUND'
  | 'EXCLUSIVE_FULLSCREEN'
  | 'PROFILE_MISMATCH'
  | 'MULTI_MONITOR_DPI_WARN'
  | 'CAPTURE_DRIVER_FALLBACK'
  | 'TLS_CERT_ERROR'
  | 'LIVE_API_UNREACHABLE'
  | 'NOT_KIWI_MODE'
  | 'ANCHOR_NOT_CARD_SCREEN'
  | 'FRAME_DUPLICATE_SKIP'
  | 'OCR_EMPTY_TEXT'
  | 'ALIAS_UNMATCHED'
  | 'PARTIAL_SLOTS_HIT'
  | 'SIDECAR_TIMEOUT_OR_CRASH'
  | 'BUDGET_EXHAUSTED'

export type SampleTier = 'insufficient' | 'low' | 'medium' | 'high'
export type RerollAdvice = '先刷博上限' | '保底别换' | '保底也烂·换' | '已刷新' | '未识别'
export type CardVerdict = '首推' | '可选' | '避坑' | '数据不足'

export interface BundleAugment {
  n: string
  r: 0 | 1 | 2 // 0=silver, 1=gold, 2=prismatic
  c: 0 | 1 // patch_changed
}

export interface HeroBalanceModifiers {
  d?: number // dmg_dealt multiplier (e.g. 0.85 -> -15%)
  t?: number // dmg_taken multiplier (e.g. 1.10 -> +10% taken = nerf)
  h?: number // healing multiplier
  s?: number // shielding multiplier
  ah?: number // ability_haste flat delta (e.g. -20)
  ten?: number // tenacity multiplier
  as?: number // attack_speed multiplier
  er?: number // energy_regen multiplier
}

export interface BundleHero {
  en: string // DDragon ASCII internal ID (e.g. 'Ahri', 'MonkeyKing')
  n: string
  t: string
  tags: string[]
  g: number
  w: number
  rk: number
  b: number // fused baseline win rate in basis points (0..10000)
  es: [number, number, number] // E[single] per rarity in basis points
  bal?: HeroBalanceModifiers
}

// [games, wins, fused_wr_bps, flags_bitmask]
// flags: bit0(1)=patch_changed/fdr_confirmed, bit1(2)=insufficient(<100), bit2(4)=low(100..249)
export type HeroAugmentTuple = [number, number, number, number]

/**
 * 强化 × 装备的一行：
 * [itemId, games, wins, ctrlGames?, ctrlWins?]
 * 后两位是同一「英雄 + 强化」组内未选该装备的对照组（全组共享同一个值）。
 * 有了对照才能算 lift——"选了这件装的对局比没选的赢得多多少"，
 * 而不是拿绝对胜率假装成"该强化的联动加成"。
 */
export type HeroAugmentItemTuple = [string, number, number, number?, number?]

/**
 * 核心出装一套：[ids, games, wins, pickBps?]
 * pickBps 是该套在"本人全部有出装记录的局"里的选择率，万分比整数（1249 = 12.49%）。
 */
export type CoreBuildTuple = [string[], number, number, number?]

export interface BundleItem {
  n: string
  g: number
  f: string[]
  t: string[]
}

export interface BundleQueue {
  n: string
  m: string
  s: 0 | 1
}

export interface BundleData {
  schema_version: number
  patch: string
  prior_patch: string | null
  dd_version: string
  generated_at: string
  /**
   * 数据截止时间（ISO，带时区）：这批统计"打到哪天为止"，来自上游 meta.json 的 snapshot_at。
   * 与 `generated_at`（产物构建时刻）不是一回事——CI 每次空缓存重下，generated_at 恒为当天，
   * 拿它算"N 天前"会让陈旧告警永远不亮。旧包没有这个字段，读取时回落到 generated_at。
   */
  data_cutoff?: string
  fdr_confirmed_mutations: number
  augments: Record<string, BundleAugment>
  heroes: Record<string, BundleHero>
  hero_augments: Record<string, Record<string, HeroAugmentTuple>>
  core_builds: Record<string, CoreBuildTuple[]>
  hero_items: Record<string, Array<[string, number, number]>>
  hero_augment_items: Record<string, Record<string, HeroAugmentItemTuple[]>>
  hero_spells: Record<string, Array<[string, number, number]>>
  /** 六维伤害画像 [phys, magic, burst, cc, heal, front]（0–100），由管线按出装份额+标签钳制估算 */
  hero_damage_profile?: Record<string, DamageProfileTuple>
  /** 画像来源口径：item_share_clamped_v1 = 估算；客户端有本地实测时会改成 lcu_damage */
  damage_profile_source?: string
  items: Record<string, BundleItem>
  queues: Record<string, BundleQueue>
  /** 声明式装备规则表（由 bundleLoader 附加；缺失或 Patch 不匹配时为 undefined，推荐退回旧启发式） */
  item_rules?: ItemRules
}

/** 六维伤害画像：物理占比、魔法占比，以及爆发/控制/回复/前排倾向（后四项是粗启发式） */
export type DamageProfileTuple = [number, number, number, number, number, number]

export type DamageTierKind = 'magic' | 'phys' | 'mixed'

/**
 * 敌方阵容的伤害读数：magicShare 是 5 人加权后的魔法伤害占比。
 * tier 用 HexBox 的 0.6/0.4 阈值：≥0.6 法伤为主、≤0.4 物理为主、其余均衡。
 */
export interface EnemyDamageRead {
  magicShare: number
  physShare: number
  tier: DamageTierKind
  /**
   * item_share_clamped = 纯估算（随包画像）；partial_lcu_damage = 部分敌人掺了本地实测；
   * lcu_damage = 五名敌人都掺了本地实测
   */
  source: 'lcu_damage' | 'partial_lcu_damage' | 'item_share_clamped'
  /** 五名敌人里有几人掺了本地实测（0 表示纯估算） */
  measuredCount: number
  /** 参与实测的敌人中最少的样本局数（无实测时为 0） */
  measuredMinGames: number
  /** 参与实测的本地对局数（0 表示纯估算） */
  sampleGames: number
  perEnemy: Array<{
    heroId: string | null
    name: string
    magic: number
    weight: number
    source: 'lcu_damage' | 'item_share_clamped'
  }>
  /** 已按对位改写核心装时的替换结果 */
  rewrite?: { toId: string; toName: string; fromName: string }
}

export type ItemSchool = 'ad' | 'ap' | 'tank' | 'support' | 'neutral'

/**
 * 声明式装备规则表（`snapshots/item_rules.json`，由 data-pipeline/build_item_rules.py 产出）。
 * 存在意义：把"某英雄不能推某件装""某强化直接授予某件装"从代码 if 变成带版本号的数据。
 */
export interface ItemRules {
  schema_version: number
  rules_version: string
  patch: string
  generated_at: string
  /** 老版/重复 id → 正版 id */
  id_alias: Record<string, string>
  /** 强化直接授予、不可购买的装备（22xxxx / 77xxxx） */
  non_purchasable: string[]
  /** 装备流派（按内置属性判定，不看稀疏标签） */
  school: Record<string, ItemSchool>
  /** 纯防御混装（护甲+魔抗+生命且零输出） */
  pure_defense: string[]
  /** 辅助功能装：仅对有 Support 标签的英雄推荐 */
  support_only: string[]
  /** 定位禁推：archetype → 不得推荐的装备 id 列表 */
  archetype_block: Record<string, string[]>
  /** 强化 id → 授予/升级目标装备 id */
  grants: Record<string, string[]>
  /** 强化 id → 与装备的互斥规则（选了该强化后，哪些装归零/沉底、伤害类型转到哪边） */
  augment_conflicts?: Record<string, AugmentConflictRule>
  stats?: Record<string, unknown>
}

/**
 * 强化 ↔ 装备互斥规则（人工策展，`rules/item_rules_curated.json`）。
 *
 * 只描述"转的是伤害类型，不是数值来源"：`damage_type` 决定哪一侧穿透生效，
 * 因此 1205（物理转魔法）会放行法穿装、1205 的 block 只收物穿装。
 *
 * 【机制前提·已确认 2026-12-10】攻击力/法强/暴击不随伤害类型转换，所以这里**不做**
 * 整体流派翻转。直接后果：选了转魔法但核心套里本来就没有物穿装时，推荐几乎不变——
 * 这是预期行为。回归用例「不跟转：……」把这个前提钉死了，改之前先看那条断言。
 */
export interface AugmentConflictRule {
  /** 伤害类型转换方向：magic=物理转魔法（法穿生效），phys=魔法转物理（物穿生效） */
  damage_type?: 'magic' | 'phys'
  /** 硬禁推：穿透收益整段归零，不可被本方样本推翻 */
  block?: string[]
  /** 沉底：仍有残余价值（生命/技能急速/破盾），排到同类最后而非删除 */
  demote?: string[]
  note?: string
}

export interface ManifestData {
  schema_version: number
  min_client_version: string
  latest_client_version: string
  /** 可选：客户端安装包/Releases 下载链接（仅允许 https://） */
  client_download_url?: string
  /** 可选：数据截止日期（YYYY-MM-DD） */
  data_cutoff?: string
  /** 可选：远端清单生成时间（ISO 字符串） */
  generated_at?: string
  default_patch: string
  aliases: { file: string; sha256: string; bytes: number }
  item_rules?: { file: string; sha256: string; bytes: number; rules_version: string; patch: string }
  patches: Record<
    string,
    {
      bundle: string
      sha256: string
      bytes: number
      bands?: string
      bands_sha256?: string
      bands_bytes?: number
    }
  >
}

export interface UpdateConfig {
  manifestUrl: string
}

export type UpdateCheckStatus =
  | 'up_to_date'
  | 'data_updated'
  | 'client_update_available'
  | 'client_required'
  | 'not_configured'
  | 'error'

export interface UpdateCheckResult {
  ok: boolean
  status: UpdateCheckStatus
  checkedAt: string
  message: string
  currentClientVersion: string
  latestClientVersion?: string
  minClientVersion?: string
  clientUpdateAvailable: boolean
  clientIncompatible: boolean
  clientDownloadUrl?: string | null
  currentPatch: string
  remotePatch?: string
  remoteDataCutoff?: string
  dataUpdated: boolean
  dataBlockedByClientVersion: boolean
  rulesUpdated?: boolean
}

export type HexTier = '夯' | '顶级' | '人上人' | 'NPC' | '拉完了' | '样本过少'

export interface AugmentSlotEval {
  slotIndex: number
  augmentId: string
  name: string
  rarity: 0 | 1 | 2
  games: number
  wins: number
  fusedWinRate: number // 0..1
  deltaWinRate: number // -1..1 relative to hero baseline
  wilsonLower: number // 0..1
  rarityRank: number // 1-based rank among champion's augments of same rarity
  rarityTotal: number
  sampleTier: SampleTier
  patchChanged: boolean
  rerollAdvice: RerollAdvice
  verdict: CardVerdict
  /** 0–100 归一化分数（池内分位映射；样本 <100 或未识别时为 null） */
  hexScore: number | null
  /** 五档语义：夯 / 顶级 / 人上人 / NPC / 拉完了 / 样本过少 */
  hexTier: HexTier
  reason: string
  isBest: boolean
  ambiguousOptions?: Array<{
    id: string
    name: string
    verdict: CardVerdict
    deltaWinRate: number
    games: number
  }>
}

export interface LiveEnemyPlayer {
  rawChampionName: string
  championName: string
  playerName?: string
  level: number
  kills?: number
  deaths?: number
  assists?: number
  itemIds: string[]
}

export interface LiveAllyPlayer {
  rawChampionName: string
  championName: string
  playerName?: string
  level: number
  kills: number
  deaths: number
  assists: number
  itemIds: string[]
}

export interface UiSettings {
  overlayOpacity: number
  overlayScale: number
  theme?: 'light' | 'dark'
}

export interface SelectedAugmentRef {
  id: string
  name: string
  rarity: 0 | 1 | 2
  round: number
}

export interface ShopComponentOption {
  id: string
  name: string
  remainingCost: number
  canBuyNow: boolean
}

export interface ShopItemPlan {
  id: string
  name: string
  totalCost: number
  remainingCost: number
  canBuyNow: boolean
  goldShort: number
  ownedComponents: string[]
  affordableComponents: ShopComponentOption[]
  source: 'augment' | 'core' | 'popular' | 'counter'
  reason?: string
  /** 该英雄本人样本局数（仅当该装备出现在英雄自身统计数据中） */
  sampleGames?: number
  /** 该英雄本人样本胜率 0–1（与 sampleGames 同时出现） */
  sampleWinRate?: number
  /** 相对 lift：本人样本胜率 − 对照组胜率（仅强化联动来源有；正数=真的比不选强） */
  sampleLift?: number
  /** 对照组胜率 0–1（与 sampleLift 同时出现） */
  controlWinRate?: number
  /** 核心出装的选择率 0–1（仅核心装来源有） */
  pickRate?: number
  /** 门控明细：passed=通过、failed=被拦下、skipped=样本不足未作判定、overridden=与定位冲突但有本方证据 */
  gates?: RuleGate[]
}

export interface RuleGate {
  id: 'sample' | 'purchasable' | 'school' | 'pure_defense' | 'support_only' | 'grant' | 'augment'
  status: 'passed' | 'failed' | 'skipped' | 'overridden'
  reason: string
}

export interface CounterAlert {
  kind: 'healing' | 'heavy_ap' | 'heavy_ad' | 'heavy_tank' | 'heavy_shield'
  severity: 'high' | 'medium'
  title: string
  detail: string
  primaryItem: ShopItemPlan
  quickComponent?: ShopItemPlan | null
}

export interface ShopAdvicePayload {
  visible: boolean
  isSimulation: boolean
  trigger: 'dead' | 'opening' | 'manual'
  heroId: string
  heroEn: string
  heroName: string
  currentGold: number
  isDead: boolean
  respawnTimer: number
  gameTime: number
  ownedItems: Array<{ id: string; name: string }>
  selectedAugments: SelectedAugmentRef[]
  coreTargets: ShopItemPlan[]
  counterAlerts: CounterAlert[]
  /** 敌方伤害三档读数（含是否已按对位改写核心装） */
  damageRead?: EnemyDamageRead
  /**
   * 流派对比卡（P0 只读）。数据只有一边时数组长度为 1——**不要**为了凑成"对比"补一条空卡。
   * 来源固定为成套路线（`core_builds`），与 `hero_items` 是两套口径，见 buildArchetypes.ts。
   */
  archetypeOptions?: ArchetypeOption[]
  /** 降级/兜底说明：门控拦光时告诉用户为什么，以及这次推荐是否放宽了某条闸门 */
  notes?: string[]
}

/** 流派对比卡的分类键；与推荐门控用的 `HeroArchetype`（env 里只有 ap/ad/tank）不是同一个概念 */
export type ArchetypeKey = 'ad' | 'ap' | 'tank' | 'support'

export interface ArchetypeOption {
  key: ArchetypeKey
  label: string
  games: number
  wins: number
  winRate: number
  /** 与该英雄总体胜率之差（小数，可为负）；英雄总场次为 0 时缺省 */
  deltaVsHero?: number
  /** 聚合胜率的 Wilson 95% 下界，排序用 */
  wilsonLower: number
  /** 归到这一侧的全部路线（上游每英雄最多 3 套，互不重叠） */
  builds: Array<{ ids: string[]; names: string[]; games: number; wins: number; winRate: number }>
  /** 局数最多的那套，前端画图标用 */
  representative: { ids: string[]; names: string[] }
  /** 样本偏少（<2000 局）——照常显示，但要标出来 */
  lowSample: boolean
}

export interface BalanceBadge {
  label: string
  tone: 'buff' | 'nerf'
}

export interface ChampSelectSessionSummary {
  active: boolean
  myChampionId: string | null
  mySpellIds: [number, number]
  myTeamHeroIds: string[]
  benchHeroIds: string[]
  rerollsRemaining: number
}

export interface ChampSelectHeroEval {
  id: string
  en: string
  name: string
  title: string
  tags: string[]
  winRate: number
  rank: number
  tier: 'S+' | 'S' | 'A' | 'B' | 'C'
  games: number
  balanceBadges: BalanceBadge[]
  balanceVerdict: '加强' | '削弱' | '调整' | '原版'
  compFitTag: string | null
  /** 补位理由（可能多条，如「补前排·补控制」） */
  fitReasons?: string[]
  /** 硬门：队伍缺前排且该英雄不是前排，候补排序置底 */
  hardGate?: boolean
  recommendedSpellPair: string | null
  recommendedSpellText: string | null
  spellsMatched: boolean
}

export interface TeamCompAnalysis {
  apCount: number
  adCount: number
  /** 只有 Tank 标签的人数（仅用于展示，判定一律用 frontCount） */
  tankCount: number
  /**
   * 前排人数（Tank + Fighter），与 `heroDims` / `isHeroFrontline` / 五维 `front` 同一口径。
   * 三处必须一致：以前 `tankCount` 只数 Tank，导致"队里已有 2 个战士、文案说结构均衡、
   * 候补席却把法师射手刺客全部置底"的自相矛盾。
   */
  frontCount: number
  supportCount: number
  avgWinRate: number
  warnings: string[]
  summary: string
  /** 五维缺口（前排/控制/持续输出/爆发/续航）：为空表示结构完整 */
  gaps: string[]
  /** 溢出维度（法系/物理/前排堆叠超过上限） */
  overloads: string[]
}

export interface ChampSelectAdvicePayload {
  visible: boolean
  isSimulation: boolean
  queueName: string
  rerollsRemaining: number
  myHero: ChampSelectHeroEval | null
  myTeam: ChampSelectHeroEval[]
  benchRanked: ChampSelectHeroEval[]
  teamAnalysis: TeamCompAnalysis
}

export interface OverlayPayload {
  visible: boolean
  viewMode?: 'augments' | 'shop' | 'champ_select'
  minimalMode: boolean
  isSimulation: boolean
  heroId: string
  heroEn?: string
  heroName: string
  heroTitle: string
  slotCount: 3 | 4
  round: number
  slots: AugmentSlotEval[]
  selectedAugmentIds?: string[]
  uiOpacity?: number
  uiScale?: number
  shop?: ShopAdvicePayload | null
  champSelect?: ChampSelectAdvicePayload | null
}

export type LiveGameState = 'disconnected' | 'in_kiwi' | 'not_kiwi' | 'player_unknown' | 'error'

export interface LiveGameSummary {
  connected: boolean
  state: LiveGameState
  playerMatched: boolean
  mode: string
  isKiwi: boolean
  gameTime: number
  activeHeroName: string
  activeRawHeroName: string
  activeLevel: number
  currentGold: number
  isDead: boolean
  respawnTimer: number
  ownedItemIds: string[]
  enemies: LiveEnemyPlayer[]
  allies?: LiveAllyPlayer[]
  myScores?: { kills: number; deaths: number; assists: number }
  gameResult?: 'win' | 'loss' | 'unknown'
  playerCount: number
  /** 从召唤师技能槽里捞到的原始强化键（`Augment_ARAM_*`），仅作诊断，映射不到 id */
  detectedAugmentKeys: string[]
  /**
   * 局内直读到的已选强化 id（只收命中 `bundle.augments` 的 3–5 位数字）。
   * 来源是 allgamedata 里任何键名含 augment 的容器，所以字段改名也能捞到；
   * 队友/对手的 augment 不在扫描范围内（只扫 activePlayer 与本人）。
   */
  detectedAugmentIds: string[]
  lastError: FailureCode | null
  errorMessage: string
}

/**
 * 伤害字段体检结果（P0-3）：只回答"LCU 到底给不给伤害分项"，
 * 用来决定本地实测画像这条路能不能走，不做任何猜测。
 */
export interface DamageFieldProbe {
  ok: boolean
  gameId?: number
  error?: string
  /** 该局 stats 的键名（排序后），用于确认接口版本 */
  keys: string[]
  hasPhysical: boolean
  hasMagic: boolean
  /** 命中时的样例值，确认不是"字段在但全 0" */
  physicalSample?: number
  magicSample?: number
  totalSample?: number
}

export interface LcuSummary {
  connected: boolean
  phase: string
  queueId: number | null
  queueName: string
  isKiwiQueue: boolean
  champSelect: ChampSelectSessionSummary | null
  /** 当前进行中对局的 gameId（来自 gameflow session；大厅/结算后为空） */
  activeGameId?: number | null
  elevationBlocked?: boolean
  lastError: string | null
}

export interface OcrWorkerStatus {
  ready: boolean
  pythonPath: string
  restarts: number
  lastCode: FailureCode | null
  lastMessage: string
  lastElapsedMs: number | null
  augmentCount: number
  profileCount: number
}

export interface CalibrationProfile {
  key: string
  aspect_ratio: string
  ui_scale: number
  slot_count: 3 | 4
  calibrated: boolean
  anchor_rect: [number, number, number, number]
  title_rects: Array<[number, number, number, number]>
  icon_rects: Array<[number, number, number, number]>
  phash_threshold?: number
}

export interface FreezeCapturePayload {
  source: string
  code: FailureCode | null
  message: string
  width: number
  height: number
  aspect_ratio: string
  image_data_url: string
  profiles: CalibrationProfile[]
}

export interface AppDiagnostics {
  clientVersion: string
  bundlePatch: string
  priorPatch: string | null
  bundleGeneratedAt?: string
  /** 数据截止日期（YYYY-MM-DD） */
  dataCutoff?: string
  /** 当前激活数据包来源：hot_cache=热更新缓存 / bundled=随包内置 */
  snapshotSource?: 'hot_cache' | 'bundled'
  bundleVerified: boolean
  bundleSizeBytes: number
  heroCount: number
  augmentCount: number
  /** 装备规则表版本（缺失时为 null） */
  rulesVersion: string | null
  /** 规则表加载状态：ok / missing / patch_mismatch / sha_mismatch / read_error */
  rulesState: string
  /** 更新源 Manifest URL */
  updateManifestUrl?: string
  /** 最近一次检查更新结果 */
  lastUpdateCheck?: UpdateCheckResult | null
  /** 推荐质量自证：展示次数与对位改写次数（改写率 = counterRewriteCount / adviceShown） */
  advisorMetrics?: { adviceShown: number; counterRewriteCount: number; rewriteRate: number | null }
  hotkeyConflicts: string[]
  activeHeroId: string | null
  selectedAugments: SelectedAugmentRef[]
  recentAugments: SelectedAugmentRef[]
  uiSettings: UiSettings
  shopAdvice: ShopAdvicePayload | null
  champSelectAdvice: ChampSelectAdvicePayload | null
  lcu: LcuSummary
  live: LiveGameSummary
  ocr: OcrWorkerStatus
  lastUpdatedAt: string
}

export interface CatalogHeroRow {
  id: string
  en: string
  name: string
  title: string
  tags: string[]
  games: number
  winRate: number
  rank: number
  balance?: HeroBalanceModifiers
}

export interface AugmentCatalogRow {
  id: string
  name: string
  rarity: 0 | 1 | 2
  patchChanged: boolean
  games: number
  avgWinRate: number
  wilsonLower: number
  heroCount: number
  /** 0–100 分（同稀有度池内分位折算；样本 <100 时为 null） */
  hexScore: number | null
  hexTier: HexTier
}

export interface HeroCatalogSummary {
  id: string
  en: string
  name: string
  title: string
  tags: string[]
  games: number
  winRate: number
  rank: number
  balance?: HeroBalanceModifiers
  topAugments: Array<{ id: string; name: string; rarity: 0 | 1 | 2; delta: number; games: number }>
  topSpells: Array<{ pair: string; games: number; winRate: number }>
  coreBuilds: Array<{ items: Array<{ id: string; name: string }>; games: number; winRate: number }>
  topItems: Array<{ id: string; name: string; gold: number; games: number; winRate: number }>
}

export interface MatchRoundOffer {
  id: string
  name: string
  rarity: 0 | 1 | 2
  verdict: CardVerdict
  deltaWinRate: number
  isBest: boolean
}

export interface MatchRoundSnapshot {
  round: number
  offered: MatchRoundOffer[]
  pickedId?: string | null
  pickedName?: string | null
  /**
   * 影子策略（纯 Wilson 排序）的首推 id，与实际推荐（lift 加权）同时记录，
   * 用真实 pickedId 检验"lift 加权是否真的更准"。旧记录没有这个字段，属正常。
   */
  altBestId?: string | null
}

export interface MatchPlayerDigest {
  heroId: string | null
  en: string
  name: string
  puuid?: string
  playerName?: string
  kills: number
  deaths: number
  assists: number
  damageDealt?: number
  /** LCU 战绩里的伤害分项（部分接口只给 totalDamageDealtToChampions，缺失时不猜测） */
  physDamage?: number
  magicDamage?: number
  win?: boolean
  teamId?: number
  itemIds: string[]
  augmentIds?: string[]
}

export interface MatchRecord {
  id: string
  gameId?: number
  source?: 'live2999' | 'lcu_cloud' | 'merged'
  startedAt: number
  endedAt: number
  durationSec: number
  patch: string
  heroId: string
  heroEn: string
  heroName: string
  heroTitle: string
  result: 'win' | 'loss' | 'unknown'
  kills: number
  deaths: number
  assists: number
  damageDealt?: number
  /** 伤害分项：有则可用于「本地实测」伤害画像，缺失就不掺，退回随包估算 */
  physDamageDealt?: number
  magicDamageDealt?: number
  level: number
  finalGold: number
  unspentHighGoldDeaths: number
  finalItemIds: string[]
  finalItemNames: string[]
  allies: MatchPlayerDigest[]
  enemies: MatchPlayerDigest[]
  rounds: MatchRoundSnapshot[]
  selectedAugments: SelectedAugmentRef[]
  counterMissed: string[]
  /** 由 enrich 计算、不落库：每次读取时重算，口径随代码更新 */
  recommendation?: MatchRecommendationStats
  perfScore?: number
  isMvp?: boolean
  damageShare?: number
  killParticipation?: number
  teamSide?: 'blue' | 'red'
  aiReview?: string
  isSample?: boolean
}

/**
 * 推荐命中率（P2-10）：只用局内已有的 rounds 与 pickedId，不新增任何埋点。
 * 分母是"用户真的做了选择的轮次"，没选的轮次不进命中率（否则会把"没看浮窗"算成推荐失败）。
 */
export interface MatchRecommendationStats {
  /** 有推荐记录的轮次数 */
  rounds: number
  /** 用户确实选了其中一张的轮次数（命中率分母） */
  roundsWithPick: number
  /** 首推被选中的轮次数 */
  top1Hits: number
  /** 首推命中率 = top1Hits / roundsWithPick */
  top1Rate: number | null
  /** 被判"避坑"却仍被选中的轮次数（越低越好） */
  avoidPicked: number
  /** 选了"可选"档的轮次数 */
  optionalPicked: number
  /** 同一张卡被重复首推的次数（第二次及以后，推荐疲劳信号） */
  repeatedTop1: number
  /** 有选择的轮次占比（覆盖率，反映用户是否在看推荐） */
  coverage: number | null
  /** 影子对照：两套首推（lift 加权 vs 纯增量）一致的轮次 / 可比轮次 */
  shadowAgrees: number
  shadowSamples: number
}

export interface MatchHistorySummary {
  totalMatches: number
  wins: number
  losses: number
  unknowns: number
  winRate: number | null
  avgKills: number
  avgDeaths: number
  avgAssists: number
  avgScore: number | null
  recentDeltaScore: number | null
  winStreak: number
  blueGames: number
  redGames: number
  avgDamageShare: number | null
  avgKillParticipation: number | null
  heroStats: Array<{
    heroId: string
    en: string
    name: string
    games: number
    wins: number
    losses: number
    winRate: number | null
    avgKda: string
  }>
  augmentStats: Array<{
    id: string
    name: string
    rarity: 0 | 1 | 2
    picks: number
    wins: number
    losses: number
    winRate: number | null
  }>
  followedBestRate: number | null
  /** 推荐命中率汇总（与 followedBestRate 同口径，另含覆盖度与疲劳信号） */
  recommendation: {
    rounds: number
    roundsWithPick: number
    top1Rate: number | null
    avoidPicked: number
    repeatedTop1: number
    coverage: number | null
    shadowAgrees: number
    shadowSamples: number
  }
  offlineTips: string[]
}

export interface AiCoachConfig {
  apiBaseUrl: string
  apiKey: string
  model: string
}

export interface HistoryOverviewPayload {
  records: MatchRecord[]
  summary: MatchHistorySummary
  maxRetained: number
}

export interface RankedTierSummary {
  queueLabel: string
  tierCn: string
  division: string
  lp: number
  wins: number
  losses: number
  unranked: boolean
}

export interface CloudMatchListItem {
  gameId: number
  gameCreation: number
  durationSec: number
  queueId: number
  queueName: string
  isKiwi: boolean
  heroId: string
  heroEn: string
  heroName: string
  win: boolean
  kills: number
  deaths: number
  assists: number
  level: number
  itemIds: string[]
  damageDealt: number
  /** 伤害分项（接口不给时为 undefined） */
  physDamage?: number
  magicDamage?: number
  augmentIds: string[]
}

export interface CloudGameDetail {
  gameId: number
  gameCreation: number
  durationSec: number
  queueId: number
  queueName: string
  isKiwi: boolean
  team100Win: boolean
  team100: MatchPlayerDigest[]
  team200: MatchPlayerDigest[]
}

export interface PlayerProfilePayload {
  ok: boolean
  error?: string
  puuid: string
  displayName: string
  gameName: string
  tagLine: string
  summonerLevel: number
  profileIconId: number
  soloRank: RankedTierSummary
  flexRank: RankedTierSummary
  privacyHidden: boolean
  recentMatches: CloudMatchListItem[]
  summary: {
    total: number
    wins: number
    losses: number
    winRate: number | null
    avgKda: string
    kiwiTotal: number
    kiwiWinRate: number | null
  }
}

export interface CloudSyncResult {
  ok: boolean
  importedCount: number
  mergedCount: number
  scannedCount: number
  message: string
  overview?: HistoryOverviewPayload
}
