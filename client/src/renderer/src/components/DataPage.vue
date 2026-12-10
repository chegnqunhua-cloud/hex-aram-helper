<script setup lang="ts">
import { computed, ref } from 'vue'
import { championIconUrl, championSplashUrl, itemIconUrl, spellIconUrl } from '../../../shared/assetUrls'
import { formatBalanceBadges } from '../../../shared/champSelectAdvisor'
import type {
  AppDiagnostics,
  AugmentCatalogRow,
  CatalogHeroRow,
  HeroCatalogSummary
} from '../../../shared/types'
import { ROLE_FILTERS, SPELL_NAME_MAP, TAG_CN_MAP, formatPct, rarityClass, rarityLabel, splitSpellPair } from '../utils/format'

const props = defineProps<{
  diag: AppDiagnostics | null
  catalog: CatalogHeroRow[]
  augmentCatalog: AugmentCatalogRow[]
  selectedHeroId: string
  heroDetail: HeroCatalogSummary | null
  detailOpen: boolean
  brokenImgs: Record<string, boolean>
}>()

const emit = defineEmits<{
  (e: 'selectHero', heroId: string): void
  (e: 'closeHeroDetail'): void
  (e: 'simulateOverlay', slotCount: 3 | 4, heroId: string): void
  (e: 'simulateShop', heroId: string): void
  (e: 'imgBroken', key: string): void
}>()

const HEX_TIER_CLASS: Record<string, string> = {
  夯: 't-s',
  顶级: 't-a',
  人上人: 't-b',
  NPC: 't-c',
  拉完了: 't-d',
  样本过少: 't-n'
}

function hexTierClass(tier: string): string {
  return HEX_TIER_CLASS[tier] ?? 't-n'
}

const subTab = ref<'heroes' | 'augments'>('heroes')
const query = ref('')
const roleFilter = ref('ALL')
const heroSort = ref<'winRate' | 'games' | 'rank'>('winRate')
const rarityFilter = ref<'all' | 0 | 1 | 2>('all')
const augSort = ref<'wilson' | 'winRate' | 'games'>('wilson')

const topHero = computed<CatalogHeroRow | null>(() => {
  if (props.catalog.length === 0) return null
  return [...props.catalog].sort((a, b) => b.winRate - a.winRate)[0] ?? props.catalog[0]
})

const totalAppearances = computed(() => {
  return props.catalog.reduce((acc, h) => acc + Math.max(0, h.games || 0), 0)
})

// 与 shared/buildAdvisor.ts 的 MIN_RECOMMEND_GAMES 一致（该常量未导出，此处同步维护）
const RECOMMEND_SAMPLE_GAMES = 300
const coveredHeroes = computed(() => props.catalog.filter((h) => h.games >= RECOMMEND_SAMPLE_GAMES).length)

const filteredHeroes = computed(() => {
  const q = query.value.trim().toLowerCase()
  const list = props.catalog.filter((h) => {
    if (roleFilter.value !== 'ALL' && !h.tags.includes(roleFilter.value)) return false
    if (!q) return true
    return (
      h.name.toLowerCase().includes(q) ||
      h.title.toLowerCase().includes(q) ||
      h.en.toLowerCase().includes(q) ||
      h.id === q
    )
  })
  return [...list].sort((a, b) => {
    if (heroSort.value === 'games') return b.games - a.games
    if (heroSort.value === 'rank') return a.rank - b.rank
    return b.winRate - a.winRate
  })
})

const filteredAugments = computed(() => {
  const q = query.value.trim().toLowerCase()
  const list = props.augmentCatalog.filter((a) => {
    if (rarityFilter.value !== 'all' && a.rarity !== rarityFilter.value) return false
    if (!q) return true
    return a.name.toLowerCase().includes(q) || a.id === q
  })
  return [...list].sort((a, b) => {
    if (augSort.value === 'games') return b.games - a.games
    if (augSort.value === 'winRate') return b.avgWinRate - a.avgWinRate
    return b.wilsonLower - a.wilsonLower
  })
})

const detailBalance = computed(() => formatBalanceBadges(props.heroDetail?.balance))

const bundleDateText = computed(() => {
  const iso = props.diag?.bundleGeneratedAt
  if (!iso) return ''
  return iso.slice(0, 10)
})
</script>

<template>
  <div class="dt-wrap">
    <!-- Hero Detail Sub-View -->
    <template v-if="detailOpen && heroDetail">
      <div class="dt-detail-top">
        <button class="ed-btn" @click="emit('closeHeroDetail')">← 返回数据榜单</button>
        <div class="dt-detail-actions">
          <button class="ed-btn sm" @click="emit('simulateOverlay', 3, heroDetail.id)">预览 3 卡推荐</button>
          <button class="ed-btn sm" @click="emit('simulateOverlay', 4, heroDetail.id)">预览 4 卡推荐</button>
          <button class="ed-btn sm primary" @click="emit('simulateShop', heroDetail.id)">预览阵亡买装条</button>
        </div>
      </div>

      <section class="ed-card dt-hero-banner">
        <div class="dt-banner-info">
          <div class="dt-banner-head">
            <img
              v-if="heroDetail.en && !brokenImgs['h:' + heroDetail.en]"
              class="dt-detail-avatar"
              :src="championIconUrl(heroDetail.en)"
              :alt="heroDetail.name"
              @error="emit('imgBroken', 'h:' + heroDetail.en)"
            />
            <div>
              <div class="dt-detail-title">
                <strong>{{ heroDetail.name }}</strong>
                <span class="dt-detail-sub">{{ heroDetail.title }}</span>
              </div>
              <div class="dt-detail-tags">
                <span v-for="t in heroDetail.tags" :key="t" class="ed-tag muted">{{ TAG_CN_MAP[t] || t }}</span>
                <span
                  v-for="(b, idx) in detailBalance.badges"
                  :key="idx"
                  class="ed-tag"
                  :class="b.tone === 'buff' ? 'pine' : 'red'"
                >
                  {{ b.label }}
                </span>
                <span v-if="detailBalance.badges.length === 0" class="ed-tag muted">官方无额外乱斗倍率修正</span>
              </div>
            </div>
          </div>

          <div class="dt-banner-nums">
            <div>
              <div class="serif-num dt-big-stat">{{ (heroDetail.winRate * 100).toFixed(1) }}%</div>
              <div class="dt-stat-lbl">当前版本胜率</div>
            </div>
            <div>
              <div class="serif-num dt-big-stat">#{{ heroDetail.rank }}</div>
              <div class="dt-stat-lbl">乱斗胜率排名</div>
            </div>
            <div>
              <div class="serif-num dt-big-stat">{{ heroDetail.games.toLocaleString() }}</div>
              <div class="dt-stat-lbl">统计对局样本</div>
            </div>
          </div>
        </div>

        <div class="ed-splash-box dt-banner-splash">
          <img
            v-if="heroDetail.en && !brokenImgs['sp:' + heroDetail.en]"
            class="ed-splash-img"
            :src="championSplashUrl(heroDetail.en)"
            :alt="heroDetail.name"
            @error="emit('imgBroken', 'sp:' + heroDetail.en)"
          />
          <div class="ed-splash-mask" />
        </div>
      </section>

      <div class="dt-detail-grid">
        <!-- Core Builds + Spells -->
        <section class="ed-card dt-panel">
          <div class="dt-panel-title">推荐核心三件套 & 召唤师技能</div>
          <div class="dt-core-list">
            <div v-for="(cb, idx) in heroDetail.coreBuilds" :key="idx" class="dt-core-row">
              <div class="dt-core-icons">
                <template v-for="(it, i2) in cb.items" :key="it.id + '_' + i2">
                  <img
                    v-if="!brokenImgs['i:' + it.id]"
                    class="dt-item-lg"
                    :src="itemIconUrl(it.id)"
                    :alt="it.name"
                    :title="it.name"
                    @error="emit('imgBroken', 'i:' + it.id)"
                  />
                  <span v-else class="dt-item-fallback">{{ it.name }}</span>
                  <span v-if="i2 < cb.items.length - 1" class="dt-arrow">›</span>
                </template>
              </div>
              <div class="dt-core-names">{{ cb.items.map((x) => x.name).join(' → ') }}</div>
              <div class="dt-core-stat serif-num">{{ (cb.winRate * 100).toFixed(1) }}%</div>
            </div>
            <div v-if="heroDetail.coreBuilds.length === 0" class="dt-empty-sm">暂无核心出装组合统计</div>
          </div>

          <div class="dt-subhead">热门召唤师技能</div>
          <div class="dt-spell-row">
            <div v-for="sp in heroDetail.topSpells" :key="sp.pair" class="ed-card-soft dt-spell-pill">
              <div class="dt-spell-icons">
                <img
                  v-for="sid in splitSpellPair(sp.pair)"
                  :key="sid"
                  class="ed-item-ico"
                  :src="spellIconUrl(sid)"
                  :alt="SPELL_NAME_MAP[sid] || sid"
                />
              </div>
              <span>{{ splitSpellPair(sp.pair).map((s) => SPELL_NAME_MAP[s] || s).join(' + ') }}</span>
              <strong class="serif-num">{{ (sp.winRate * 100).toFixed(1) }}%</strong>
            </div>
          </div>
        </section>

        <!-- Top Augments -->
        <section class="ed-card dt-panel">
          <div class="dt-panel-title">强势海克斯 Top 8（相对英雄基准胜率）</div>
          <div class="dt-aug-list">
            <div v-for="(aug, idx) in heroDetail.topAugments" :key="aug.id" class="dt-aug-row">
              <span class="dt-aug-idx mono-num">0{{ idx + 1 }}</span>
              <span class="ed-tag" :class="rarityClass(aug.rarity)">{{ rarityLabel(aug.rarity) }}</span>
              <span class="dt-aug-name">{{ aug.name }}</span>
              <span class="dt-aug-games">{{ aug.games.toLocaleString() }} 场</span>
              <span class="serif-num dt-aug-delta" :class="aug.delta >= 0 ? 'pine' : 'red'">
                {{ aug.delta >= 0 ? '+' : '' }}{{ (aug.delta * 100).toFixed(1) }}%
              </span>
            </div>
            <div v-if="heroDetail.topAugments.length === 0" class="dt-empty-sm">暂无海克斯样本统计</div>
          </div>
        </section>
      </div>

      <!-- Popular Single Items -->
      <section class="ed-card dt-panel">
        <div class="dt-panel-title">高胜率单件备选</div>
        <div class="dt-items-grid">
          <div v-for="it in heroDetail.topItems" :key="it.id" class="ed-card-soft dt-item-card">
            <img
              v-if="!brokenImgs['i:' + it.id]"
              class="dt-item-lg"
              :src="itemIconUrl(it.id)"
              :alt="it.name"
              @error="emit('imgBroken', 'i:' + it.id)"
            />
            <div class="dt-item-info">
              <div class="dt-item-name">{{ it.name }}</div>
              <div class="dt-item-meta">{{ it.gold }}G · {{ it.games.toLocaleString() }} 场</div>
            </div>
            <div class="serif-num dt-item-wr">{{ (it.winRate * 100).toFixed(1) }}%</div>
          </div>
        </div>
      </section>
    </template>

    <!-- Main Editorial Data Catalog View -->
    <template v-else>
      <section class="ed-card dt-header-card">
        <div class="dt-header-left">
          <div class="ed-page-head">
            <h1 class="ed-page-title">英雄与海克斯数据</h1>
            <span class="ed-page-meta">
              PATCH {{ diag?.bundlePatch || '—' }} · 离线本地统计{{ bundleDateText ? ` · 生成于 ${bundleDateText}` : '' }}
            </span>
          </div>

          <div class="dt-summary-strip">
            <div v-if="topHero">
              <div class="dt-metric-lbl">本期第一 · {{ topHero.name }}</div>
              <div class="serif-num dt-top-wr">{{ (topHero.winRate * 100).toFixed(1) }}%</div>
            </div>
            <div>
              <div class="serif-num dt-head-num">{{ diag?.heroCount ?? catalog.length }}</div>
              <div class="dt-metric-lbl">收录英雄</div>
            </div>
            <div>
              <div class="serif-num dt-head-num">{{ diag?.augmentCount ?? augmentCatalog.length }}</div>
              <div class="dt-metric-lbl">活跃海克斯</div>
            </div>
            <div>
              <div class="serif-num dt-head-num">{{ totalAppearances.toLocaleString() }}</div>
              <div class="dt-metric-lbl">英雄登场样本</div>
            </div>
            <div>
              <div class="serif-num dt-head-num">{{ coveredHeroes }}/{{ catalog.length }}</div>
              <div class="dt-metric-lbl" :title="`达 ${RECOMMEND_SAMPLE_GAMES} 局推荐样本门槛的英雄数 / 收录英雄数`">推荐覆盖</div>
            </div>
          </div>
        </div>

        <div v-if="topHero" class="ed-splash-box dt-header-splash">
          <img
            v-if="!brokenImgs['sp:' + topHero.en]"
            class="ed-splash-img"
            :src="championSplashUrl(topHero.en)"
            :alt="topHero.name"
            @error="emit('imgBroken', 'sp:' + topHero.en)"
          />
          <div class="ed-splash-mask" />
        </div>
      </section>

      <!-- Filter & Sub-tab Controls -->
      <div class="dt-controls">
        <div class="ed-seg">
          <button class="ed-seg-btn" :class="{ active: subTab === 'heroes' }" @click="subTab = 'heroes'">英雄强度</button>
          <button class="ed-seg-btn" :class="{ active: subTab === 'augments' }" @click="subTab = 'augments'">海克斯价值</button>
        </div>

        <input
          v-model="query"
          class="ed-input dt-search"
          type="text"
          :placeholder="subTab === 'heroes' ? '检索英雄名称 / 称号 / 英文' : '检索海克斯强化名称 / ID'"
        />

        <template v-if="subTab === 'heroes'">
          <div class="dt-pill-group">
            <button
              v-for="rf in ROLE_FILTERS"
              :key="rf.key"
              class="dt-filter-pill"
              :class="{ active: roleFilter === rf.key }"
              @click="roleFilter = rf.key"
            >
              {{ rf.label }}
            </button>
          </div>
          <select v-model="heroSort" class="ed-select">
            <option value="winRate">排序: 胜率</option>
            <option value="games">排序: 场次</option>
            <option value="rank">排序: 排名</option>
          </select>
        </template>

        <template v-else>
          <div class="dt-pill-group">
            <button class="dt-filter-pill" :class="{ active: rarityFilter === 'all' }" @click="rarityFilter = 'all'">全部</button>
            <button class="dt-filter-pill" :class="{ active: rarityFilter === 2 }" @click="rarityFilter = 2">棱彩</button>
            <button class="dt-filter-pill" :class="{ active: rarityFilter === 1 }" @click="rarityFilter = 1">黄金</button>
            <button class="dt-filter-pill" :class="{ active: rarityFilter === 0 }" @click="rarityFilter = 0">白银</button>
          </div>
          <select v-model="augSort" class="ed-select">
            <option value="wilson">排序: 综合强度</option>
            <option value="winRate">排序: 均胜率</option>
            <option value="games">排序: 选用样本</option>
          </select>
        </template>
      </div>

      <!-- Hero Strength Table -->
      <section v-if="subTab === 'heroes'" class="ed-card dt-table-card">
        <div class="ed-table-head dt-hero-cols">
          <span>排名</span>
          <span>英雄</span>
          <span>乱斗平衡修正</span>
          <span>胜率</span>
          <span class="txt-right">场次</span>
          <span />
        </div>
        <div
          v-for="(h, idx) in filteredHeroes"
          :key="h.id"
          class="ed-table-row clickable dt-hero-cols"
          :class="{ zebra: idx % 2 === 1 }"
          @click="emit('selectHero', h.id)"
        >
          <span class="mono-num dt-rank">{{ String(idx + 1).padStart(2, '0') }}</span>
          <div class="dt-hero-cell">
            <img
              v-if="h.en && !brokenImgs['h:' + h.en]"
              class="ed-avatar-sm"
              :src="championIconUrl(h.en)"
              :alt="h.name"
              @error="emit('imgBroken', 'h:' + h.en)"
            />
            <div>
              <span class="dt-hero-title">{{ h.title }}</span>
              <span class="dt-hero-name">{{ h.name }}</span>
            </div>
          </div>
          <div class="dt-bal-cell">
            <template v-if="formatBalanceBadges(h.balance).badges.length > 0">
              <span
                v-for="(b, bIdx) in formatBalanceBadges(h.balance).badges.slice(0, 3)"
                :key="bIdx"
                class="ed-tag"
                :class="b.tone === 'buff' ? 'pine' : 'red'"
              >
                {{ b.label }}
              </span>
            </template>
            <span v-else class="dt-bal-none">原版无修正</span>
          </div>
          <div class="dt-wr-cell">
            <span class="serif-num dt-wr-text">{{ (h.winRate * 100).toFixed(1) }}%</span>
            <div class="ed-bar-track">
              <div class="ed-bar-fill" :style="{ width: `${Math.min(100, Math.max(8, h.winRate * 100))}%` }" />
            </div>
          </div>
          <div class="mono-num txt-right dt-games">{{ h.games.toLocaleString() }}</div>
          <div class="txt-right dt-chev">›</div>
        </div>
      </section>

      <!-- Augment Value Table -->
      <section v-else class="ed-card dt-table-card">
        <div class="ed-table-head dt-aug-cols">
          <span>排名</span>
          <span>海克斯强化</span>
          <span>等级与版本</span>
          <span>综合均胜率</span>
          <span class="txt-right">适用英雄</span>
          <span class="txt-right">样本场次</span>
        </div>
        <div
          v-for="(a, idx) in filteredAugments"
          :key="a.id"
          class="ed-table-row dt-aug-cols"
          :class="{ zebra: idx % 2 === 1 }"
        >
          <span class="mono-num dt-rank">{{ String(idx + 1).padStart(2, '0') }}</span>
          <div class="dt-aug-title-cell">
            <strong>{{ a.name }}</strong>
            <span
              v-if="a.hexScore !== null"
              class="dt-hex"
              :class="hexTierClass(a.hexTier)"
              :title="`同稀有度池内分位折算的 0–100 分 · ${a.hexTier}`"
            >{{ a.hexScore }}<em>{{ a.hexTier }}</em></span>
            <span class="dt-aug-id">#{{ a.id }}</span>
          </div>
          <div class="dt-bal-cell">
            <span class="ed-tag" :class="rarityClass(a.rarity)">{{ rarityLabel(a.rarity) }}</span>
            <span v-if="a.patchChanged" class="ed-tag gold">本版改动</span>
          </div>
          <div class="dt-wr-cell">
            <span class="serif-num dt-wr-text" :class="a.avgWinRate >= 0.515 ? 'pine' : a.avgWinRate < 0.485 ? 'red' : ''">
              {{ formatPct(a.avgWinRate, 1) }}
            </span>
            <div class="ed-bar-track">
              <div class="ed-bar-fill" :style="{ width: `${Math.min(100, Math.max(8, a.avgWinRate * 100))}%` }" />
            </div>
          </div>
          <div class="mono-num txt-right">{{ a.heroCount }} 英雄</div>
          <div class="mono-num txt-right dt-games">{{ a.games.toLocaleString() }}</div>
        </div>
      </section>

      <!-- 数据口径常驻卡：口径不藏在 tooltip 里，随表格一起可见 -->
      <section class="ed-card dt-method-card">
        <div class="dt-method-head">
          <strong>数据口径与评分说明</strong>
          <span class="ed-page-meta">离线快照 · 非实时统计</span>
        </div>
        <div class="dt-method-grid">
          <div class="dt-method-col">
            <div class="dt-method-row">
              <span class="dt-method-k">版本</span>
              <span class="dt-method-v">PATCH {{ diag?.bundlePatch || '—' }}<template v-if="diag?.priorPatch">（对比 {{ diag.priorPatch }}）</template></span>
            </div>
            <div class="dt-method-row">
              <span class="dt-method-k">数据源</span>
              <span class="dt-method-v">czgreat/aramhex-data 胜率样本 · DDragon / CommunityDragon 元数据，本地聚合后随包分发</span>
            </div>
            <div class="dt-method-row">
              <span class="dt-method-k">本地生成</span>
              <span class="dt-method-v">{{ bundleDateText || '未记录' }} · SHA-256 {{ diag?.bundleVerified ? '校验通过' : '未通过' }}</span>
            </div>
            <div class="dt-method-row">
              <span class="dt-method-k">样本分母</span>
              <span class="dt-method-v">英雄登场 {{ totalAppearances.toLocaleString() }} 场次合计（{{ catalog.length }} 个英雄求和，非去重对局数）</span>
            </div>
            <div class="dt-method-row">
              <span class="dt-method-k">推荐覆盖</span>
              <span class="dt-method-v">{{ coveredHeroes }}/{{ catalog.length }} 英雄达 {{ RECOMMEND_SAMPLE_GAMES }} 局样本门槛</span>
            </div>
          </div>
          <div class="dt-method-col">
            <div class="dt-method-row dt-method-stack">
              <span class="dt-method-k">0–100 评分怎么来的</span>
              <span class="dt-method-v">同稀有度池内按 Wilson 下界排名取分位 → 标准正态分位 probit → 50 + 18z，裁剪到 5–99。样本 &lt;100 局不出分。因此分数是「池内相对位置」，不是绝对胜率。</span>
            </div>
            <div class="dt-method-row dt-method-stack">
              <span class="dt-method-k">档位阈值</span>
              <span class="dt-method-v">≥85 夯 · 73–84 顶级 · 63–72 人上人 · 48–62 NPC · &lt;48 拉完了</span>
            </div>
            <div class="dt-method-row dt-method-stack">
              <span class="dt-method-k">两套样本门槛</span>
              <span class="dt-method-v">卡片档位 100 / 250 / 1000 局（不足 / 低 / 中 / 高）；出装推荐 300 局、lift 收缩 2000 局、对照组与门控改写 5000 局。用途不同，同一张卡可能同时显示「样本低」与「推荐可用」。</span>
            </div>
          </div>
        </div>
        <div class="dt-method-foot">
          上游统计采集窗口未随 bundle 记录；「本地生成」是随包快照的构建时间，不是统计日期。本页数值全部来自本地文件，不联网刷新。
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.dt-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.dt-header-card {
  display: grid;
  grid-template-columns: 1.7fr 1fr;
  min-height: 122px;
}

.dt-header-left {
  padding: 16px 22px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
}

.dt-summary-strip {
  display: flex;
  align-items: flex-end;
  gap: 30px;
  flex-wrap: wrap;
}

.dt-top-wr {
  font-size: 32px;
  font-weight: 700;
  line-height: 1;
}

.dt-head-num {
  font-size: 20px;
  font-weight: 700;
  line-height: 1.1;
}

.dt-metric-lbl {
  font-size: 11px;
  color: var(--ink-muted);
  margin-top: 2px;
}

.dt-header-splash {
  min-height: 122px;
}

.dt-controls {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.dt-search {
  width: 210px;
}

.dt-pill-group {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.dt-filter-pill {
  padding: 4px 10px;
  border-radius: 99px;
  border: 1px solid var(--border-hair);
  background: var(--bg-card);
  color: var(--ink-secondary);
  font-size: 11.5px;
  cursor: pointer;
}

.dt-filter-pill.active {
  background: var(--accent-ink-btn);
  color: var(--accent-ink-btn-text);
  border-color: var(--accent-ink-btn);
}

.dt-table-card {
  overflow: hidden;
}

/* 数据口径常驻卡：两栏、1px 描边、无阴影，与 HexBox 的数据页脚同一层级 */
.dt-method-card {
  padding: 12px 16px;
}

.dt-method-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.dt-method-head strong {
  font-size: 13px;
  color: var(--ink-primary);
}

.dt-method-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 8px 22px;
}

.dt-method-col {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.dt-method-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  line-height: 1.55;
}

.dt-method-stack {
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
}

.dt-method-k {
  flex: 0 0 76px;
  color: var(--ink-muted);
  white-space: nowrap;
}

.dt-method-stack .dt-method-k {
  flex: none;
  color: var(--ink-primary);
  font-weight: 600;
}

.dt-method-v {
  color: var(--ink-secondary);
}

.dt-method-foot {
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid var(--border-hair);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--ink-muted);
}

.dt-hero-cols {
  grid-template-columns: 52px minmax(180px, 1.3fr) minmax(160px, 1.2fr) 160px 100px 28px;
}

.dt-aug-cols {
  grid-template-columns: 52px minmax(180px, 1.3fr) 140px 160px 96px 110px;
}

.dt-hex {
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
  padding: 0 5px;
  border-radius: 3px;
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.dt-hex em {
  font-style: normal;
  font-weight: 500;
  opacity: 0.85;
}

.dt-hex.t-s { border: 1px solid var(--accent-gold-line); color: var(--accent-gold); }
.dt-hex.t-a { border: 1px dashed var(--accent-gold-line); color: var(--accent-gold); }
.dt-hex.t-b { border: 1px solid var(--accent-pine-line); color: var(--accent-pine); }
.dt-hex.t-c { border: 1px solid var(--accent-silver-line); color: var(--accent-silver); }
.dt-hex.t-d { border: 1px solid var(--accent-red-line); color: var(--accent-red); }
.dt-hex.t-n { border: 1px solid var(--accent-silver-line); color: var(--accent-silver); }

.dt-rank {
  color: var(--ink-muted);
  font-size: 12px;
}

.dt-hero-cell {
  display: flex;
  align-items: center;
  gap: 10px;
}

.dt-hero-title {
  font-weight: 600;
  margin-right: 6px;
}

.dt-hero-name {
  font-size: 11.5px;
  color: var(--ink-muted);
}

.dt-bal-cell {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.dt-bal-none {
  font-size: 11px;
  color: var(--ink-muted);
}

.dt-wr-cell {
  display: flex;
  align-items: center;
  gap: 10px;
}

.dt-wr-text {
  font-size: 14px;
  font-weight: 700;
  min-width: 44px;
}

.dt-wr-text.pine {
  color: var(--accent-pine);
}

.dt-wr-text.red {
  color: var(--accent-red);
}

.dt-games {
  font-size: 12px;
  color: var(--ink-secondary);
}

.dt-chev {
  color: var(--ink-muted);
  font-size: 16px;
}

.txt-right {
  text-align: right;
}

.dt-aug-title-cell {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.dt-aug-id {
  font-size: 11px;
  color: var(--ink-muted);
}

/* Detail Sub-View */
.dt-detail-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.dt-detail-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.dt-hero-banner {
  display: grid;
  grid-template-columns: 1.5fr 1fr;
  min-height: 158px;
}

.dt-banner-info {
  padding: 18px 22px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 14px;
}

.dt-banner-head {
  display: flex;
  align-items: center;
  gap: 12px;
}

.dt-detail-avatar {
  width: 52px;
  height: 52px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  object-fit: cover;
}

.dt-detail-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 18px;
}

.dt-detail-sub {
  font-size: 13px;
  color: var(--ink-muted);
}

.dt-detail-tags {
  margin-top: 5px;
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
}

.dt-banner-nums {
  display: flex;
  gap: 34px;
}

.dt-big-stat {
  font-size: 24px;
  font-weight: 700;
}

.dt-stat-lbl {
  font-size: 11px;
  color: var(--ink-muted);
}

.dt-detail-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}

.dt-panel {
  padding: 16px 18px;
}

.dt-panel-title {
  font-size: 13.5px;
  font-weight: 700;
  margin-bottom: 12px;
}

.dt-core-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dt-core-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 6px;
  background: var(--bg-card-soft);
  border: 1px solid var(--border-hair);
}

.dt-core-icons {
  display: flex;
  align-items: center;
  gap: 4px;
}

.dt-item-lg {
  width: 30px;
  height: 30px;
  border-radius: 5px;
  border: 1px solid var(--border-hair);
  object-fit: cover;
}

.dt-item-fallback {
  font-size: 11px;
  padding: 2px 6px;
  background: var(--bg-card);
  border-radius: 4px;
}

.dt-arrow {
  color: var(--ink-muted);
}

.dt-core-names {
  flex: 1;
  font-size: 11.5px;
  color: var(--ink-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dt-core-stat {
  font-size: 14px;
  font-weight: 700;
  color: var(--accent-pine);
}

.dt-subhead {
  margin: 14px 0 8px;
  font-size: 12px;
  color: var(--ink-muted);
  font-weight: 600;
}

.dt-spell-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.dt-spell-pill {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 10px;
  font-size: 12px;
}

.dt-spell-icons {
  display: flex;
  gap: 3px;
}

.dt-aug-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dt-aug-row {
  display: grid;
  grid-template-columns: 28px 46px 1fr 78px 60px;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-hair);
}

.dt-aug-row:last-child {
  border-bottom: none;
}

.dt-aug-idx {
  font-size: 11.5px;
  color: var(--ink-muted);
}

.dt-aug-name {
  font-weight: 500;
}

.dt-aug-games {
  font-size: 11px;
  color: var(--ink-muted);
  text-align: right;
}

.dt-aug-delta {
  text-align: right;
  font-weight: 700;
}

.dt-aug-delta.pine {
  color: var(--accent-pine);
}

.dt-aug-delta.red {
  color: var(--accent-red);
}

.dt-items-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 8px;
}

.dt-item-card {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
}

.dt-item-info {
  flex: 1;
  min-width: 0;
}

.dt-item-name {
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dt-item-meta {
  font-size: 11px;
  color: var(--ink-muted);
}

.dt-item-wr {
  font-weight: 700;
  color: var(--accent-pine);
}

.dt-empty-sm {
  padding: 16px;
  text-align: center;
  font-size: 12px;
  color: var(--ink-muted);
}
</style>
