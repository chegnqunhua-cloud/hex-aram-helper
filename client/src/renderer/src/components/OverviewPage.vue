<script setup lang="ts">
import { computed } from 'vue'
import { championIconUrl, championSplashUrl } from '../../../shared/assetUrls'
import type {
  AppDiagnostics,
  CatalogHeroRow,
  HistoryOverviewPayload,
  PlayerProfilePayload
} from '../../../shared/types'
import { formatDurationMmSs, formatPct, formatRankText } from '../utils/format'

const props = defineProps<{
  diag: AppDiagnostics | null
  history: HistoryOverviewPayload | null
  selfProfile: PlayerProfilePayload | null
  catalog: CatalogHeroRow[]
  syncBusy: boolean
  brokenImgs: Record<string, boolean>
}>()

/** 数据新鲜度：用 bundle.generated_at（= 源数据 mtime，不是构建时间）算天数 */
const staleness = computed(() => {
  const iso = props.diag?.bundleGeneratedAt
  if (!iso) return null
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return null
  const days = Math.floor((Date.now() - t) / 86_400_000)
  if (days <= 0) return null
  return {
    text: `数据 ${days} 天前（${props.diag?.bundlePatch ?? '-'}）`,
    tone: days >= 14 ? 'red' : days >= 7 ? 'gold' : '',
    dot: days >= 7 ? 'warn' : 'ok'
  }
})

/** 推荐命中率：必须先有"真的做了选择"的轮次，否则不显示百分比 */
const recStats = computed(() => props.history?.summary?.recommendation ?? null)
const recLabel = computed(() => {
  const r = recStats.value
  if (!r || r.rounds === 0) return null
  if (r.roundsWithPick === 0) return { text: `推荐 ${r.rounds} 轮 · 尚无选卡记录`, tone: 'muted' }
  if (r.top1Rate === null) return null
  return {
    text: `首推命中 ${Math.round(r.top1Rate * 100)}%（${r.roundsWithPick}/${r.rounds} 轮）`,
    tone: 'gold'
  }
})


const emit = defineEmits<{
  (e: 'refresh'): void
  (e: 'syncCloud'): void
  (e: 'seedSample'): void
  (e: 'openMatch', matchId: string): void
  (e: 'openHero', heroId: string): void
  (e: 'navigate', page: 'overview' | 'data' | 'history' | 'live' | 'settings'): void
  (e: 'imgBroken', key: string): void
}>()

const summary = computed(() => props.history?.summary ?? null)

const recent10 = computed(() => (props.history?.records ?? []).slice(0, 10))

const topHeroes = computed(() => (summary.value?.heroStats ?? []).slice(0, 5))

const splashHero = computed(() => {
  const fav = summary.value?.heroStats?.[0]
  if (fav && fav.en) return { en: fav.en, name: fav.name }
  const first = props.catalog[0]
  if (first) return { en: first.en, name: first.name }
  return { en: 'Yasuo', name: '疾风剑豪' }
})

const displayName = computed(() => {
  if (props.selfProfile?.ok && props.selfProfile.displayName) {
    return props.selfProfile.displayName
  }
  return '本地战绩账本'
})

const hasRealRank = computed(() => {
  return Boolean(props.selfProfile?.ok && !props.selfProfile.soloRank.unranked)
})

const avgKdaText = computed(() => {
  const s = summary.value
  if (!s || s.totalMatches === 0) return '--'
  return ((s.avgKills + s.avgAssists) / Math.max(1, s.avgDeaths)).toFixed(2)
})

const winRateText = computed(() => {
  const s = summary.value
  if (!s || s.winRate === null) return '--'
  return `${Math.round(s.winRate * 100)}%`
})

const avgScoreText = computed(() => {
  const s = summary.value
  if (!s || s.avgScore === null) return '--'
  return s.avgScore.toFixed(1)
})

const streakText = computed(() => {
  const streak = summary.value?.winStreak ?? 0
  if (streak >= 2) return `${streak} 连胜`
  if (streak <= -2) return `${Math.abs(streak)} 连败`
  return ''
})
</script>

<template>
  <div class="ov-wrap">
    <!-- Page head -->
    <div class="ed-page-head">
      <h1 class="ed-page-title">总览</h1>
      <span class="ed-page-meta">
        PATCH {{ diag?.bundlePatch || '—' }} · 本地战绩账本 · 已收录 {{ summary?.totalMatches ?? 0 }} 场
      </span>
    </div>

    <!-- Top toolbar strip -->
    <div class="ov-topbar">
      <div class="ov-top-actions">
        <button class="ed-btn" :disabled="syncBusy" @click="emit('syncCloud')">
          <span>☁</span>
          <span>{{ syncBusy ? '云端同步中…' : '同步云端战绩' }}</span>
        </button>
        <button class="ed-btn" @click="emit('refresh')">
          <span>↻</span>
          <span>刷新状态</span>
        </button>
      </div>

      <div v-if="staleness" class="ov-hint-pill" :class="staleness.tone">
        <span class="ed-dot" :class="staleness.dot" />
        <span>{{ staleness.text }}</span>
      </div>
      <div v-if="diag?.lcu && !diag.lcu.connected && diag.lcu.elevationBlocked" class="ov-hint-pill">
        <span class="ed-dot warn" />
        <span>客户端以管理员运行：右键管理员启动助手可解锁云端同步与选人窗</span>
      </div>
      <div v-else-if="diag?.live?.state === 'in_kiwi'" class="ov-hint-pill pine">
        <span class="ed-dot ok" />
        <span>海克斯大乱斗进行中 · {{ diag.live.activeHeroName || '对局内' }}</span>
        <button class="ed-btn sm pine" @click="emit('navigate', 'live')">进入对局面板</button>
      </div>
    </div>

    <!-- Main Editorial Hero Overview Card -->
    <section class="ed-card ov-hero-card">
      <div class="ov-hero-left">
        <div class="ov-identity">
          <div class="ov-name">{{ displayName }}</div>
          <div class="ov-subline">
            <span v-if="diag?.lcu?.connected">客户端已连接</span>
            <span v-else>离线档案</span>
            <span>·</span>
            <span>Patch {{ diag?.bundlePatch || '—' }}</span>
            <span>·</span>
            <span>已收录 {{ summary?.totalMatches ?? 0 }} 场海克斯大乱斗</span>
          </div>
        </div>

        <div class="ov-primary-nums">
          <div class="ov-num-block">
            <div class="ov-num-label">{{ hasRealRank ? '单双排段位' : '近局胜率' }}</div>
            <div v-if="hasRealRank && selfProfile" class="ov-rank-display">
              <div class="serif-num ov-big-text">{{ selfProfile.soloRank.tierCn }} {{ selfProfile.soloRank.division }}</div>
              <div class="ov-num-sub">
                {{ selfProfile.soloRank.lp }} LP · {{ selfProfile.soloRank.wins }}胜 {{ selfProfile.soloRank.losses }}负
              </div>
            </div>
            <div v-else>
              <div class="serif-num ov-big-num">{{ winRateText }}</div>
              <div class="ov-num-sub">
                <template v-if="selfProfile?.ok && selfProfile.flexRank && !selfProfile.flexRank.unranked">
                  灵活组排 · {{ formatRankText(selfProfile.flexRank) }}
                </template>
                <template v-else-if="summary && summary.wins + summary.losses > 0">
                  {{ summary.wins }} 胜 {{ summary.losses }} 负
                </template>
                <template v-else>本地战绩待补充</template>
              </div>
            </div>
          </div>

          <div class="ov-num-block">
            <div class="ov-num-label">近期表现分</div>
            <div class="serif-num ov-big-num">{{ avgScoreText }}</div>
            <div class="ov-num-sub">
              <span
                v-if="summary && summary.recentDeltaScore !== null"
                :class="summary.recentDeltaScore >= 0 ? 'txt-pine' : 'txt-red'"
              >
                {{ summary.recentDeltaScore >= 0 ? '▲' : '▼' }}
                {{ Math.abs(summary.recentDeltaScore).toFixed(1) }} 近期趋势
              </span>
              <span v-else>基于 KDA · 参团 · 伤占比</span>
            </div>
          </div>
        </div>

        <div class="ov-metrics-row">
          <div class="ov-metric">
            <div class="serif-num ov-metric-val">{{ winRateText }}</div>
            <div class="ov-metric-lbl">
              胜率 · {{ summary?.wins ?? 0 }}胜 {{ summary?.losses ?? 0 }}负
            </div>
          </div>
          <div class="ov-metric">
            <div class="serif-num ov-metric-val">{{ avgKdaText }}</div>
            <div class="ov-metric-lbl">
              平均 KDA ({{ summary ? `${summary.avgKills.toFixed(1)}/${summary.avgDeaths.toFixed(1)}/${summary.avgAssists.toFixed(1)}` : '-' }})
            </div>
          </div>
          <div class="ov-metric">
            <div class="serif-num ov-metric-val">{{ formatPct(summary?.avgDamageShare, 0) }}</div>
            <div class="ov-metric-lbl">平均伤害占比</div>
          </div>
          <div class="ov-metric">
            <div class="serif-num ov-metric-val">{{ formatPct(summary?.avgKillParticipation, 0) }}</div>
            <div class="ov-metric-lbl">平均参团率</div>
          </div>
        </div>

        <div class="ov-hero-foot">
          <div class="ov-tags">
            <span v-if="streakText" class="ed-tag" :class="(summary?.winStreak ?? 0) > 0 ? 'win' : 'loss'">
              {{ streakText }}
            </span>
            <span v-if="recLabel" class="ed-tag" :class="recLabel.tone">{{ recLabel.text }}</span>
            <span v-if="recStats && recStats.repeatedTop1 > 0" class="ed-tag muted">
              重复首推 {{ recStats.repeatedTop1 }} 次
            </span>
            <span
              v-if="recStats && recStats.shadowSamples > 0"
              class="ed-tag muted"
              :title="`主推（lift 加权）与影子（纯增量）首推一致的轮次：${recStats.shadowAgrees}/${recStats.shadowSamples}`"
            >
              影子一致 {{ recStats.shadowAgrees }}/{{ recStats.shadowSamples }}
            </span>
            <span class="ed-tag muted">本地保留上限 {{ history?.maxRetained ?? 2000 }} 局</span>
          </div>
          <div class="ov-foot-btns">
            <button class="ed-btn sm" @click="emit('navigate', 'history')">查看详细战绩 →</button>
          </div>
        </div>
      </div>

      <div class="ed-splash-box ov-hero-splash">
        <img
          v-if="!brokenImgs['ov:' + splashHero.en]"
          class="ed-splash-img"
          :src="championSplashUrl(splashHero.en)"
          :alt="splashHero.name"
          @error="emit('imgBroken', 'ov:' + splashHero.en)"
        />
        <div class="ed-splash-mask" />
        <div class="ov-splash-caption">
          <span>{{ summary?.heroStats?.length ? '最常用' : '本期榜首' }}</span>
          <strong>{{ splashHero.name }}</strong>
        </div>
      </div>
    </section>

    <!-- Quick Action Strip -->
    <div class="ed-card-soft ov-strip">
      <div class="ov-strip-text">
        <strong>纯本地决策 + AI 教练复盘</strong>
        <span>游戏内按 F7 显隐浮窗 / F8 识别海克斯卡面；对局结束自动写入本地账本，支持复制 Prompt 或直连 DeepSeek / OpenAI / Gemini 分析。</span>
      </div>
      <div class="ov-strip-btns">
        <button class="ed-btn sm" @click="emit('navigate', 'data')">浏览 173 英雄数据</button>
        <button class="ed-btn sm primary" @click="emit('navigate', 'settings')">局内面板预览</button>
      </div>
    </div>

    <!-- Bottom 2 Columns: Recent 10 + Top Heroes -->
    <div class="ov-bottom-grid">
      <section class="ov-recent-sec">
        <div class="ov-sec-head">
          <div class="ov-sec-title">最近 {{ Math.max(recent10.length, 10) }} 场</div>
          <button class="ov-link-btn" @click="emit('navigate', 'history')">每一场的复盘在「战绩」页 →</button>
        </div>

        <div v-if="recent10.length > 0" class="ov-recent-strip">
          <button
            v-for="m in recent10"
            :key="m.id"
            class="ov-match-tile"
            :class="m.result"
            :title="`${m.heroName} ${m.kills}/${m.deaths}/${m.assists} · ${formatDurationMmSs(m.durationSec)}`"
            @click="emit('openMatch', m.id)"
          >
            <div class="ov-tile-img-wrap">
              <img
                v-if="m.heroEn && !brokenImgs['h:' + m.heroEn]"
                :src="championIconUrl(m.heroEn)"
                :alt="m.heroName"
                @error="emit('imgBroken', 'h:' + m.heroEn)"
              />
              <div v-else class="ov-tile-fallback">{{ m.heroName.slice(0, 2) }}</div>
              <span v-if="m.isMvp" class="ov-mvp-ribbon">MVP</span>
              <span class="ov-res-bar" :class="m.result" />
            </div>
            <div class="serif-num ov-tile-score">{{ (m.perfScore ?? 50).toFixed(1) }}</div>
            <div class="ov-tile-kda mono-num">{{ m.kills }}/{{ m.deaths }}/{{ m.assists }}</div>
          </button>
        </div>

        <div v-else class="ed-card ov-empty-recent">
          <div class="ov-empty-title">暂无近期海克斯大乱斗记录</div>
          <div class="ov-empty-sub">打开软件打完一局会自动记录；如果客户端已开，可点下方同步云端近期对局。</div>
          <div class="ov-empty-actions">
            <button class="ed-btn sm primary" :disabled="syncBusy" @click="emit('syncCloud')">☁ 同步云端战绩</button>
            <button class="ed-btn sm" @click="emit('seedSample')">生成示例复盘</button>
          </div>
        </div>
      </section>

      <section class="ov-fav-sec">
        <div class="ov-sec-head">
          <div class="ov-sec-title">拿手英雄</div>
          <span class="ov-sec-sub">累计 {{ summary?.totalMatches ?? 0 }} 场</span>
        </div>

        <div class="ed-card ov-fav-list">
          <template v-if="topHeroes.length > 0">
            <div
              v-for="h in topHeroes"
              :key="h.heroId"
              class="ov-fav-row"
              @click="emit('openHero', h.heroId)"
            >
              <img
                v-if="h.en && !brokenImgs['h:' + h.en]"
                class="ed-avatar-sm"
                :src="championIconUrl(h.en)"
                :alt="h.name"
                @error="emit('imgBroken', 'h:' + h.en)"
              />
              <div v-else class="ed-avatar-sm" />
              <div class="ov-fav-info">
                <div class="ov-fav-name">{{ h.name }}</div>
                <div class="ov-fav-meta">{{ h.games }} 场 · {{ h.wins }}胜 {{ h.losses }}负 · KDA {{ h.avgKda }}</div>
              </div>
              <div class="ov-fav-wr">
                <span class="ov-wr-lbl">胜率</span>
                <span class="serif-num ov-wr-val">{{ h.winRate !== null ? Math.round(h.winRate * 100) + '%' : '--' }}</span>
                <div class="ed-bar-track ov-mini-bar">
                  <div class="ed-bar-fill" :style="{ width: `${Math.round((h.winRate ?? 0) * 100)}%` }" />
                </div>
              </div>
            </div>
          </template>
          <div v-else class="ov-fav-empty">完成任意对局后将自动统计拿手英雄</div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.ov-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.ov-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.ov-top-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ov-hint-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--border-hair);
  background: var(--bg-card);
  font-size: 11.5px;
  color: var(--ink-secondary);
}

.ov-hint-pill.pine {
  border-color: var(--accent-pine-line);
  color: var(--accent-pine);
}

.ov-hero-card {
  display: grid;
  grid-template-columns: 1.5fr 1fr;
  min-height: 274px;
}

.ov-hero-left {
  padding: 20px 24px 18px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 14px;
}

.ov-name {
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.01em;
}

.ov-subline {
  margin-top: 3px;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--ink-muted);
}

.ov-primary-nums {
  display: flex;
  align-items: flex-end;
  gap: 42px;
  flex-wrap: wrap;
}

.ov-num-label {
  font-size: 11.5px;
  color: var(--ink-muted);
  margin-bottom: 2px;
}

.ov-big-num {
  font-size: 40px;
  font-weight: 700;
  line-height: 1.04;
  color: var(--ink-primary);
}

.ov-big-text {
  font-size: 26px;
  font-weight: 700;
  line-height: 1.18;
  color: var(--ink-primary);
}

.ov-num-sub {
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--ink-secondary);
}

.txt-pine {
  color: var(--accent-pine);
  font-weight: 600;
}

.txt-red {
  color: var(--accent-red);
  font-weight: 600;
}

.ov-metrics-row {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  padding-top: 10px;
  border-top: 1px solid var(--border-hair);
}

.ov-metric-val {
  font-size: 19px;
  font-weight: 700;
  color: var(--ink-primary);
}

.ov-metric-lbl {
  font-size: 11px;
  color: var(--ink-muted);
  margin-top: 2px;
}

.ov-hero-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.ov-tags {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.ov-hero-splash {
  min-height: 260px;
}

.ov-splash-caption {
  position: absolute;
  right: 14px;
  bottom: 10px;
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 11.5px;
  color: var(--ink-secondary);
  background: var(--bg-card);
  border: 1px solid var(--border-hair);
  padding: 2px 8px;
  border-radius: 4px;
  opacity: 0.9;
}

.ov-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
}

.ov-strip-text {
  display: flex;
  align-items: baseline;
  gap: 10px;
  font-size: 12px;
  color: var(--ink-secondary);
  flex-wrap: wrap;
}

.ov-strip-text strong {
  color: var(--ink-primary);
}

.ov-strip-btns {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.ov-bottom-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.85fr) minmax(240px, 1fr);
  gap: 16px;
  align-items: start;
}

.ov-sec-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 8px;
}

.ov-sec-title {
  font-size: 14px;
  font-weight: 700;
}

.ov-sec-sub {
  font-size: 11.5px;
  color: var(--ink-muted);
}

.ov-link-btn {
  border: none;
  background: transparent;
  padding: 0;
  font-size: 11.5px;
  color: var(--ink-muted);
  cursor: pointer;
}

.ov-link-btn:hover {
  color: var(--ink-primary);
}

.ov-recent-strip {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(66px, 1fr));
  gap: 8px;
}

.ov-match-tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 0 0 6px;
  border-radius: 7px;
  border: 1px solid var(--border-hair);
  background: var(--bg-card);
  cursor: pointer;
  overflow: hidden;
  transition: transform 0.12s ease, border-color 0.12s ease;
}

.ov-match-tile:hover {
  transform: translateY(-2px);
  border-color: var(--border-strong);
}

.ov-tile-img-wrap {
  position: relative;
  width: 100%;
  aspect-ratio: 1 / 1;
  background: var(--bg-card-soft);
}

.ov-tile-img-wrap img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.ov-tile-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  color: var(--ink-muted);
}

.ov-mvp-ribbon {
  position: absolute;
  right: 3px;
  bottom: 5px;
  font-size: 9px;
  font-weight: 700;
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--accent-gold);
  color: var(--accent-ink-btn-text);
}

.ov-res-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 3px;
  background: var(--ink-muted);
}

.ov-res-bar.win {
  background: var(--accent-pine);
}

.ov-res-bar.loss {
  background: var(--accent-red);
}

.ov-tile-score {
  margin-top: 5px;
  font-size: 13px;
  font-weight: 700;
}

.ov-tile-kda {
  font-size: 10px;
  color: var(--ink-muted);
}

.ov-empty-recent {
  padding: 24px 18px;
  text-align: center;
}

.ov-empty-title {
  font-size: 13.5px;
  font-weight: 600;
}

.ov-empty-sub {
  margin-top: 4px;
  font-size: 12px;
  color: var(--ink-muted);
}

.ov-empty-actions {
  margin-top: 12px;
  display: flex;
  justify-content: center;
  gap: 8px;
}

.ov-fav-list {
  overflow: hidden;
}

.ov-fav-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--border-hair);
  cursor: pointer;
}

.ov-fav-row:last-child {
  border-bottom: none;
}

.ov-fav-row:hover {
  background: var(--bg-hover);
}

.ov-fav-info {
  flex: 1;
  min-width: 0;
}

.ov-fav-name {
  font-size: 12.5px;
  font-weight: 600;
}

.ov-fav-meta {
  font-size: 11px;
  color: var(--ink-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ov-fav-wr {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
}

.ov-wr-lbl {
  font-size: 10px;
  color: var(--ink-muted);
}

.ov-wr-val {
  font-size: 13px;
  font-weight: 700;
}

.ov-mini-bar {
  width: 48px;
}

.ov-fav-empty {
  padding: 28px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--ink-muted);
}
</style>
