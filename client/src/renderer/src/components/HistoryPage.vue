<script setup lang="ts">
import { computed, ref } from 'vue'
import { championIconUrl, championSplashUrl, itemIconUrl } from '../../../shared/assetUrls'
import type {
  AppDiagnostics,
  CloudGameDetail,
  HistoryOverviewPayload,
  MatchPlayerDigest,
  MatchRecord,
  PlayerProfilePayload
} from '../../../shared/types'
import {
  formatDurationMmSs,
  formatKdaRatio,
  formatPct,
  formatRankText,
  formatRelativeDate,
  rarityClass,
  rarityLabel
} from '../utils/format'

const props = defineProps<{
  diag: AppDiagnostics | null
  history: HistoryOverviewPayload | null
  selfProfile: PlayerProfilePayload | null
  selectedMatchId: string | null
  profileStack: PlayerProfilePayload[]
  activeCloudDetail: CloudGameDetail | null
  syncBusy: boolean
  aiBusy: boolean
  profileBusy: boolean
  detailBusy: boolean
  macroAiReport: string
  brokenImgs: Record<string, boolean>
}>()

const emit = defineEmits<{
  (e: 'selectMatch', matchId: string): void
  (e: 'toggleResult', match: MatchRecord, explicit?: MatchRecord['result']): void
  (e: 'deleteMatch', matchId: string): void
  (e: 'seedSample'): void
  (e: 'syncCloud'): void
  (e: 'copyPrompt', scope: 'single' | 'recent', matchId?: string): void
  (e: 'runAiReview', scope: 'single' | 'recent', matchId?: string): void
  (e: 'searchPlayer', name: string): void
  (e: 'openDigestPlayer', player: MatchPlayerDigest): void
  (e: 'popProfile'): void
  (e: 'clearProfileStack'): void
  (e: 'openCloudGame', gameId: number): void
  (e: 'openAiSettings'): void
  (e: 'imgBroken', key: string): void
}>()

const searchQuery = ref('')
const resultFilter = ref<'all' | 'win' | 'loss'>('all')
const heroFilter = ref('')
const profileModeFilter = ref<'all' | 'kiwi'>('all')

const summary = computed(() => props.history?.summary ?? null)
const records = computed(() => props.history?.records ?? [])

const heroFilterOptions = computed(() => {
  const seen = new Map<string, string>()
  for (const r of records.value) {
    if (!seen.has(r.heroId)) seen.set(r.heroId, r.heroName)
  }
  return Array.from(seen.entries()).map(([id, name]) => ({ id, name }))
})

const filteredRecords = computed(() => {
  return records.value.filter((r) => {
    if (resultFilter.value !== 'all' && r.result !== resultFilter.value) return false
    if (heroFilter.value && r.heroId !== heroFilter.value) return false
    return true
  })
})

const currentProfile = computed<PlayerProfilePayload | null>(() => {
  return props.profileStack.length > 0 ? props.profileStack[props.profileStack.length - 1] : null
})

const filteredProfileMatches = computed(() => {
  if (!currentProfile.value) return []
  return profileModeFilter.value === 'kiwi'
    ? currentProfile.value.recentMatches.filter((m) => m.isKiwi)
    : currentProfile.value.recentMatches
})

const headerHeroEn = computed(() => {
  return summary.value?.heroStats?.[0]?.en || records.value[0]?.heroEn || 'Corki'
})

const avgKdaRatio = computed(() => {
  const s = summary.value
  if (!s || s.totalMatches === 0) return '--'
  return formatKdaRatio(s.avgKills, s.avgDeaths, s.avgAssists)
})

function submitSearch(): void {
  const q = searchQuery.value.trim()
  if (!q) return
  emit('searchPlayer', q)
}
</script>

<template>
  <div class="hs-wrap">
    <!-- Top Editorial Summary Header -->
    <section class="ed-card hs-banner">
      <div class="hs-banner-left">
        <div>
          <h1 class="ed-page-title">本期战绩</h1>
          <div class="hs-subtitle ed-page-meta">
            <span>{{ selfProfile?.ok ? selfProfile.displayName : '本地战绩账本' }}</span>
            <span>·</span>
            <span>Patch {{ diag?.bundlePatch || '—' }}</span>
            <span>·</span>
            <span>海克斯大乱斗 {{ summary?.totalMatches ?? 0 }} 场</span>
          </div>
        </div>

        <div class="hs-top-nums">
          <div>
            <div class="hs-lbl">对局均分</div>
            <div class="serif-num hs-num">{{ summary?.avgScore !== null && summary?.avgScore !== undefined ? summary.avgScore.toFixed(1) : '--' }}</div>
          </div>
          <div>
            <div class="hs-lbl">胜负</div>
            <div class="serif-num hs-num">{{ summary?.wins ?? 0 }} / {{ summary?.losses ?? 0 }}</div>
          </div>
          <div>
            <div class="hs-lbl">胜率</div>
            <div class="serif-num hs-num">{{ summary && summary.winRate !== null ? Math.round(summary.winRate * 100) + '%' : '--' }}</div>
          </div>
          <div>
            <div class="hs-lbl">均 KDA</div>
            <div class="serif-num hs-num">{{ avgKdaRatio }}</div>
          </div>
        </div>
      </div>

      <div class="ed-splash-box hs-banner-splash">
        <img
          v-if="!brokenImgs['hsp:' + headerHeroEn]"
          class="ed-splash-img"
          :src="championSplashUrl(headerHeroEn)"
          alt="常用英雄"
          @error="emit('imgBroken', 'hsp:' + headerHeroEn)"
        />
        <div class="ed-splash-mask" />
      </div>
    </section>

    <!-- Player & Sync Action Row -->
    <div class="hs-action-bar">
      <div class="hs-action-left">
        <template v-if="currentProfile">
          <button v-if="profileStack.length > 1" class="ed-btn sm" @click="emit('popProfile')">← 上一位</button>
          <button class="ed-btn sm primary" @click="emit('clearProfileStack')">← 返回我的战绩</button>
          <span class="ed-tag gold">当前探查：{{ currentProfile.displayName }}</span>
        </template>
        <template v-else>
          <span class="ed-card hs-me-pill">
            <span class="ed-dot" :class="diag?.lcu?.connected ? 'ok' : 'warn'" />
            <strong>{{ selfProfile?.ok ? selfProfile.displayName : '本机自动记录 + 云端合并' }}</strong>
            <span class="hs-me-meta">最多保留 {{ history?.maxRetained ?? 2000 }} 局</span>
          </span>
        </template>
      </div>

      <div class="hs-action-right">
        <div class="hs-search-box">
          <input
            v-model="searchQuery"
            class="ed-input hs-search-input"
            type="text"
            placeholder="查同区玩家: 游戏名#标签"
            @keyup.enter="submitSearch"
          />
          <button class="ed-btn sm" :disabled="profileBusy" @click="submitSearch">
            {{ profileBusy ? '查询中…' : '查询' }}
          </button>
        </div>

        <button class="ed-btn sm" :disabled="syncBusy" @click="emit('syncCloud')">
          {{ syncBusy ? '同步中…' : '☁ 同步云端' }}
        </button>
        <button class="ed-btn sm" :disabled="records.length === 0" @click="emit('copyPrompt', 'recent')">
          📋 复制宏观 Prompt
        </button>
        <button class="ed-btn sm primary" :disabled="aiBusy || records.length === 0" @click="emit('runAiReview', 'recent')">
          {{ aiBusy ? 'AI 分析中…' : '✦ AI 复盘近期' }}
        </button>
        <button class="ed-btn sm" @click="emit('openAiSettings')">⚙ AI 设置</button>
      </div>
    </div>

    <!-- Macro AI Report Box -->
    <section v-if="macroAiReport" class="ed-card hs-ai-box">
      <div class="hs-ai-head">
        <strong>✦ AI 近期个人打法诊断（已自动脱敏 · 仅含英雄/海克斯/装备）</strong>
      </div>
      <div class="hs-ai-body">{{ macroAiReport }}</div>
    </section>

    <!-- VIEW A: Recursive Player Profile Explorer -->
    <template v-if="currentProfile">
      <section class="ed-card hs-profile-card">
        <div class="hs-profile-top">
          <div>
            <div class="hs-profile-name">
              <strong>{{ currentProfile.displayName }}</strong>
              <span class="ed-tag muted">Lv.{{ currentProfile.summonerLevel || '-' }}</span>
              <span v-if="currentProfile.privacyHidden" class="ed-tag red">对方已设置战绩不公开</span>
            </div>
            <div class="hs-profile-ranks">
              <span class="ed-tag muted">单双排：{{ formatRankText(currentProfile.soloRank) }}</span>
              <span class="ed-tag muted">灵活组排：{{ formatRankText(currentProfile.flexRank) }}</span>
              <span class="ed-tag pine">近期胜率：{{ formatPct(currentProfile.summary.winRate) }} · KDA {{ currentProfile.summary.avgKda }}</span>
              <span class="ed-tag gold">海克斯大乱斗：{{ currentProfile.summary.kiwiTotal }} 场 ({{ formatPct(currentProfile.summary.kiwiWinRate) }})</span>
            </div>
          </div>

          <div class="ed-seg">
            <button class="ed-seg-btn" :class="{ active: profileModeFilter === 'all' }" @click="profileModeFilter = 'all'">
              全部 ({{ currentProfile.recentMatches.length }})
            </button>
            <button class="ed-seg-btn" :class="{ active: profileModeFilter === 'kiwi' }" @click="profileModeFilter = 'kiwi'">
              仅海克斯 ({{ currentProfile.recentMatches.filter((m) => m.isKiwi).length }})
            </button>
          </div>
        </div>

        <div v-if="filteredProfileMatches.length === 0" class="hs-empty">
          {{ currentProfile.privacyHidden ? '该召唤师隐藏了近期战绩，仅可查看排位段位。' : '暂无可展示的近期战绩。' }}
        </div>

        <div v-else class="hs-prof-list">
          <div v-for="(pm, idx) in filteredProfileMatches" :key="pm.gameId" class="hs-prof-item">
            <div
              class="ed-table-row clickable hs-match-cols"
              :class="{ zebra: idx % 2 === 1 }"
              @click="emit('openCloudGame', pm.gameId)"
            >
              <div class="hs-hero-cell">
                <img
                  v-if="pm.heroEn && !brokenImgs['h:' + pm.heroEn]"
                  class="ed-avatar-sm"
                  :src="championIconUrl(pm.heroEn)"
                  :alt="pm.heroName"
                  @error="emit('imgBroken', 'h:' + pm.heroEn)"
                />
                <div>
                  <div class="hs-hero-top">
                    <strong>{{ pm.heroName }}</strong>
                    <span class="ed-tag" :class="pm.win ? 'win' : 'loss'">{{ pm.win ? '胜' : '负' }}</span>
                    <span class="ed-tag muted">{{ pm.queueName }}</span>
                  </div>
                  <div class="hs-hero-meta">{{ formatRelativeDate(pm.gameCreation) }} · {{ formatDurationMmSs(pm.durationSec) }}</div>
                </div>
              </div>
              <div class="mono-num">{{ pm.kills }} / {{ pm.deaths }} / {{ pm.assists }}</div>
              <div class="mono-num hs-dmg">{{ pm.damageDealt.toLocaleString() }} 伤</div>
              <div class="hs-items-row">
                <img
                  v-for="(iid, idx) in pm.itemIds.slice(0, 6)"
                  :key="iid + '_' + idx"
                  class="ed-item-ico"
                  :src="itemIconUrl(iid)"
                  :alt="iid"
                />
              </div>
              <div class="hs-chev">{{ detailBusy && activeCloudDetail?.gameId === pm.gameId ? '…' : '▾' }}</div>
            </div>

            <!-- Cloud 10-player detail -->
            <div v-if="activeCloudDetail && activeCloudDetail.gameId === pm.gameId" class="hs-expanded">
              <div class="hs-teams-grid">
                <div class="hs-team-col">
                  <div class="hs-team-title" :class="activeCloudDetail.team100Win ? 'txt-pine' : 'txt-red'">
                    蓝方（{{ activeCloudDetail.team100Win ? '胜利' : '失败' }}）
                  </div>
                  <div v-for="(p, idx) in activeCloudDetail.team100" :key="'b' + idx" class="hs-player-row">
                    <img v-if="p.en" class="ed-avatar-sm" :src="championIconUrl(p.en)" :alt="p.name" />
                    <div class="hs-p-info">
                      <button
                        class="hs-p-link"
                        :disabled="!p.puuid && !p.playerName"
                        @click="emit('openDigestPlayer', p)"
                      >
                        {{ p.playerName || p.name }}
                      </button>
                      <span class="hs-p-hero">{{ p.name }} · {{ p.kills }}/{{ p.deaths }}/{{ p.assists }} · {{ (p.damageDealt ?? 0).toLocaleString() }}</span>
                    </div>
                    <div class="hs-p-items">
                      <img v-for="(iid, i2) in p.itemIds.slice(0, 6)" :key="iid + '_' + i2" class="ed-item-ico" :src="itemIconUrl(iid)" :alt="iid" />
                    </div>
                  </div>
                </div>

                <div class="hs-team-col">
                  <div class="hs-team-title" :class="!activeCloudDetail.team100Win ? 'txt-pine' : 'txt-red'">
                    红方（{{ !activeCloudDetail.team100Win ? '胜利' : '失败' }}）
                  </div>
                  <div v-for="(p, idx) in activeCloudDetail.team200" :key="'r' + idx" class="hs-player-row">
                    <img v-if="p.en" class="ed-avatar-sm" :src="championIconUrl(p.en)" :alt="p.name" />
                    <div class="hs-p-info">
                      <button
                        class="hs-p-link"
                        :disabled="!p.puuid && !p.playerName"
                        @click="emit('openDigestPlayer', p)"
                      >
                        {{ p.playerName || p.name }}
                      </button>
                      <span class="hs-p-hero">{{ p.name }} · {{ p.kills }}/{{ p.deaths }}/{{ p.assists }} · {{ (p.damageDealt ?? 0).toLocaleString() }}</span>
                    </div>
                    <div class="hs-p-items">
                      <img v-for="(iid, i2) in p.itemIds.slice(0, 6)" :key="iid + '_' + i2" class="ed-item-ico" :src="itemIconUrl(iid)" :alt="iid" />
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </template>

    <!-- VIEW B: Own Local + Cloud Merged Match Ledger -->
    <div v-else class="hs-body-grid">
      <!-- Left Narrow Stats Column -->
      <aside class="hs-side-col">
        <div class="ed-card hs-stat-card">
          <div class="hs-side-label">{{ selfProfile?.ok && !selfProfile.soloRank.unranked ? '当前单双排位' : '个人战绩摘要' }}</div>
          <div class="serif-num hs-side-big">
            {{ selfProfile?.ok && !selfProfile.soloRank.unranked ? `${selfProfile.soloRank.tierCn} ${selfProfile.soloRank.division}` : (summary?.avgScore?.toFixed(1) ?? '--') }}
          </div>
          <div class="hs-side-sub">
            {{ selfProfile?.ok && !selfProfile.soloRank.unranked ? `${selfProfile.soloRank.lp} LP` : '近期平均表现分 (0-100)' }}
          </div>

          <div class="hs-mini-grid">
            <div>
              <div class="serif-num hs-mini-val">{{ avgKdaRatio }}</div>
              <div class="hs-mini-lbl">均 KDA</div>
            </div>
            <div>
              <div class="serif-num hs-mini-val">{{ formatPct(summary?.avgKillParticipation, 0) }}</div>
              <div class="hs-mini-lbl">参团率</div>
            </div>
            <div>
              <div class="serif-num hs-mini-val">{{ formatPct(summary?.avgDamageShare, 0) }}</div>
              <div class="hs-mini-lbl">伤害占比</div>
            </div>
            <div>
              <div class="serif-num hs-mini-val">{{ formatPct(summary?.followedBestRate, 0) }}</div>
              <div class="hs-mini-lbl">遵循首推</div>
            </div>
          </div>

          <div class="hs-wl-block">
            <div class="hs-wl-row">
              <span>胜负</span>
              <strong>{{ summary?.wins ?? 0 }}胜 {{ summary?.losses ?? 0 }}负</strong>
            </div>
            <div v-if="summary && summary.winStreak !== 0" class="hs-wl-row">
              <span>当前连胜/败</span>
              <strong :class="summary.winStreak > 0 ? 'txt-pine' : 'txt-red'">
                {{ Math.abs(summary.winStreak) }}{{ summary.winStreak > 0 ? ' 连胜' : ' 连败' }}
              </strong>
            </div>
            <div v-if="summary && (summary.blueGames + summary.redGames) > 0" class="hs-wl-row">
              <span>阵营分布</span>
              <span>蓝方 {{ summary.blueGames }} · 红方 {{ summary.redGames }}</span>
            </div>
          </div>

          <div class="hs-side-subhead">英雄使用</div>
          <div class="hs-hero-mini-list">
            <div v-for="hs in (summary?.heroStats ?? []).slice(0, 4)" :key="hs.heroId" class="hs-hero-mini-row">
              <img v-if="hs.en" class="ed-item-ico" :src="championIconUrl(hs.en)" :alt="hs.name" />
              <span class="hs-hm-name">{{ hs.name }}</span>
              <span class="hs-hm-wr">{{ hs.winRate !== null ? Math.round(hs.winRate * 100) + '%' : '-' }}</span>
            </div>
          </div>

          <template v-if="summary && summary.offlineTips.length > 0">
            <div class="hs-side-subhead">本地诊断结论</div>
            <ul class="hs-tips-list">
              <li v-for="(tip, idx) in summary.offlineTips.slice(0, 3)" :key="idx">{{ tip }}</li>
            </ul>
          </template>
        </div>
      </aside>

      <!-- Right Tabular Match List -->
      <section class="ed-card hs-list-card">
        <div class="hs-list-filters">
          <div class="ed-seg">
            <button class="ed-seg-btn" :class="{ active: resultFilter === 'all' }" @click="resultFilter = 'all'">全部</button>
            <button class="ed-seg-btn" :class="{ active: resultFilter === 'win' }" @click="resultFilter = 'win'">胜利</button>
            <button class="ed-seg-btn" :class="{ active: resultFilter === 'loss' }" @click="resultFilter = 'loss'">失败</button>
          </div>

          <select v-model="heroFilter" class="ed-select">
            <option value="">英雄: 全部</option>
            <option v-for="opt in heroFilterOptions" :key="opt.id" :value="opt.id">{{ opt.name }}</option>
          </select>

          <button class="ed-btn sm" @click="emit('seedSample')">+ 生成示例复盘</button>
        </div>

        <div class="ed-table-head hs-table-cols">
          <span>英雄 / 对局</span>
          <span>KDA</span>
          <span>评分</span>
          <span>伤害</span>
          <span>装备</span>
          <span />
        </div>

        <div v-if="filteredRecords.length === 0" class="hs-empty">
          暂无对局记录，可点击上方「☁ 同步云端」或「+ 生成示例复盘」。
        </div>

        <div v-for="(m, idx) in filteredRecords" :key="m.id" class="hs-row-group">
          <div
            class="ed-table-row clickable hs-table-cols"
            :class="{ selected: selectedMatchId === m.id, zebra: idx % 2 === 1 }"
            @click="emit('selectMatch', selectedMatchId === m.id ? '' : m.id)"
          >
            <div class="hs-hero-cell">
              <img
                v-if="m.heroEn && !brokenImgs['h:' + m.heroEn]"
                class="ed-avatar-sm"
                :src="championIconUrl(m.heroEn)"
                :alt="m.heroName"
                @error="emit('imgBroken', 'h:' + m.heroEn)"
              />
              <div>
                <div class="hs-hero-top">
                  <strong>{{ m.heroName }}</strong>
                  <span v-if="m.isMvp" class="ed-tag mvp">MVP</span>
                  <span
                    class="ed-tag"
                    :class="m.result === 'win' ? 'win' : m.result === 'loss' ? 'loss' : 'muted'"
                  >
                    {{ m.result === 'win' ? '胜' : m.result === 'loss' ? '负' : '待标' }}
                  </span>
                </div>
                <div class="hs-hero-meta">
                  {{ formatRelativeDate(m.startedAt) }} · 时长 {{ formatDurationMmSs(m.durationSec) }}
                  <span v-if="m.counterMissed.length > 0" class="hs-miss-flag">· 漏对策装</span>
                </div>
              </div>
            </div>

            <div class="mono-num">{{ m.kills }}/{{ m.deaths }}/{{ m.assists }}</div>
            <div class="serif-num hs-score">{{ (m.perfScore ?? 50).toFixed(1) }}</div>
            <div class="mono-num hs-dmg">
              {{ m.damageShare ? `${Math.round(m.damageShare * 100)}%` : m.damageDealt ? m.damageDealt.toLocaleString() : '-' }}
            </div>
            <div class="hs-items-row">
              <img
                v-for="(iid, idx) in m.finalItemIds.slice(0, 6)"
                :key="iid + '_' + idx"
                class="ed-item-ico"
                :src="itemIconUrl(iid)"
                :alt="iid"
              />
            </div>
            <div class="hs-chev">{{ selectedMatchId === m.id ? '▴' : '▾' }}</div>
          </div>

          <!-- Expanded Single-Match Detail Drawer -->
          <div v-if="selectedMatchId === m.id" class="hs-expanded">
            <div class="hs-exp-toolbar">
              <div class="hs-exp-tags">
                <button class="ed-btn sm pine" @click="emit('toggleResult', m, 'win')">标为胜</button>
                <button class="ed-btn sm danger" @click="emit('toggleResult', m, 'loss')">标为负</button>
                <span v-if="m.unspentHighGoldDeaths > 0" class="ed-tag gold">携带 ≥2500G 阵亡 {{ m.unspentHighGoldDeaths }} 次</span>
              </div>
              <div class="hs-exp-actions">
                <button class="ed-btn sm" @click="emit('copyPrompt', 'single', m.id)">📋 复制本局 Prompt</button>
                <button class="ed-btn sm primary" :disabled="aiBusy" @click="emit('runAiReview', 'single', m.id)">
                  {{ aiBusy ? '分析中…' : '✦ AI 深度复盘' }}
                </button>
                <button class="ed-btn sm danger" @click="emit('deleteMatch', m.id)">删除</button>
              </div>
            </div>

            <div v-if="m.counterMissed.length > 0" class="hs-miss-box">
              <strong>规则体检漏补对策装：</strong>{{ m.counterMissed.join('；') }}
            </div>

            <!-- Augment Replay -->
            <div v-if="m.rounds.length > 0 || m.selectedAugments.length > 0" class="hs-rounds-box">
              <div class="hs-subhead">海克斯选卡复盘</div>
              <div v-if="m.rounds.length > 0" class="hs-rec-summary">
                <span class="ed-tag muted">{{ m.rounds.length }} 轮推荐</span>
                <span v-if="m.recommendation && m.recommendation.roundsWithPick > 0" class="ed-tag gold">
                  首推命中 {{ m.recommendation.top1Hits }}/{{ m.recommendation.roundsWithPick }}
                </span>
                <span v-else class="ed-tag muted">尚无选卡记录（不会算成推荐失败）</span>
                <span v-if="m.recommendation && m.recommendation.avoidPicked > 0" class="ed-tag red">
                  踩避坑 {{ m.recommendation.avoidPicked }}
                </span>
              </div>
              <div v-if="m.rounds.length > 0" class="hs-rounds-list">
                <div v-for="rd in m.rounds" :key="rd.round" class="hs-round-line">
                  <span class="ed-tag muted">第 {{ rd.round }} 轮</span>
                  <div class="hs-offers">
                    <span
                      v-for="(o, oIdx) in rd.offered"
                      :key="o.id + '_' + oIdx"
                      class="hs-offer-pill"
                      :class="{ picked: o.id && o.id === rd.pickedId, best: o.isBest }"
                    >
                      <span class="ed-tag" :class="rarityClass(o.rarity)">{{ rarityLabel(o.rarity) }}</span>
                      <span>{{ o.name }}</span>
                      <span class="mono-num">{{ o.deltaWinRate >= 0 ? '+' : '' }}{{ (o.deltaWinRate * 100).toFixed(1) }}%</span>
                      <strong v-if="o.id && o.id === rd.pickedId">✓已选</strong>
                    </span>
                  </div>
                </div>
              </div>
              <div v-else class="hs-picked-tags">
                <span v-for="sa in m.selectedAugments" :key="sa.id" class="ed-tag" :class="rarityClass(sa.rarity)">
                  {{ sa.name }}
                </span>
              </div>
            </div>

            <!-- 10-Player Split Board -->
            <div v-if="m.allies.length > 0 || m.enemies.length > 0" class="hs-teams-grid">
              <div class="hs-team-col">
                <div class="hs-team-title txt-pine">己方阵容（点击玩家名可探查主页）</div>
                <div v-for="(p, idx) in m.allies" :key="'ma' + idx" class="hs-player-row">
                  <img v-if="p.en" class="ed-avatar-sm" :src="championIconUrl(p.en)" :alt="p.name" />
                  <div class="hs-p-info">
                    <button
                      class="hs-p-link"
                      :disabled="!p.puuid && !p.playerName"
                      @click="emit('openDigestPlayer', p)"
                    >
                      {{ p.playerName || p.name }}
                    </button>
                    <span class="hs-p-hero">{{ p.name }} · {{ p.kills }}/{{ p.deaths }}/{{ p.assists }}</span>
                  </div>
                  <div class="hs-p-items">
                    <img v-for="(iid, i2) in p.itemIds.slice(0, 6)" :key="iid + '_' + i2" class="ed-item-ico" :src="itemIconUrl(iid)" :alt="iid" />
                  </div>
                </div>
              </div>

              <div class="hs-team-col">
                <div class="hs-team-title txt-red">敌方阵容（点击玩家名可探查主页）</div>
                <div v-for="(p, idx) in m.enemies" :key="'me' + idx" class="hs-player-row">
                  <img v-if="p.en" class="ed-avatar-sm" :src="championIconUrl(p.en)" :alt="p.name" />
                  <div class="hs-p-info">
                    <button
                      class="hs-p-link"
                      :disabled="!p.puuid && !p.playerName"
                      @click="emit('openDigestPlayer', p)"
                    >
                      {{ p.playerName || p.name }}
                    </button>
                    <span class="hs-p-hero">{{ p.name }} · {{ p.kills }}/{{ p.deaths }}/{{ p.assists }}</span>
                  </div>
                  <div class="hs-p-items">
                    <img v-for="(iid, i2) in p.itemIds.slice(0, 6)" :key="iid + '_' + i2" class="ed-item-ico" :src="itemIconUrl(iid)" :alt="iid" />
                  </div>
                </div>
              </div>
            </div>

            <div v-if="m.aiReview" class="hs-ai-single">
              <div class="hs-subhead">✦ AI 教练复盘笔记</div>
              <div class="hs-ai-body">{{ m.aiReview }}</div>
            </div>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.hs-wrap {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.hs-banner {
  display: grid;
  grid-template-columns: 2.2fr 1fr;
  min-height: 92px;
}

.hs-banner-left {
  padding: 14px 20px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  flex-wrap: wrap;
}

.hs-subtitle {
  margin-top: 3px;
  display: flex;
  gap: 6px;
}

.hs-top-nums {
  display: flex;
  gap: 28px;
  align-items: baseline;
}

.hs-lbl {
  font-size: 11px;
  color: var(--ink-muted);
}

.hs-num {
  font-size: 24px;
  font-weight: 700;
}

.hs-banner-splash {
  min-height: 92px;
}

.hs-action-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.hs-action-left,
.hs-action-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.hs-me-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 11px;
  font-size: 12px;
}

.hs-me-meta {
  color: var(--ink-muted);
  font-size: 11px;
}

.hs-search-box {
  display: flex;
  align-items: center;
  gap: 4px;
}

.hs-search-input {
  width: 185px;
}

.hs-ai-box {
  padding: 12px 16px;
}

.hs-ai-head {
  font-size: 12.5px;
  margin-bottom: 6px;
  color: var(--accent-pine);
}

.hs-ai-body {
  white-space: pre-wrap;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--ink-primary);
}

.hs-body-grid {
  display: grid;
  grid-template-columns: 232px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}

.hs-stat-card {
  padding: 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.hs-side-label {
  font-size: 11.5px;
  color: var(--ink-muted);
}

.hs-side-big {
  font-size: 28px;
  font-weight: 700;
  line-height: 1.1;
}

.hs-side-sub {
  font-size: 11px;
  color: var(--ink-muted);
  margin-top: -8px;
}

.hs-mini-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 8px;
  padding: 10px 0;
  border-top: 1px solid var(--border-hair);
  border-bottom: 1px solid var(--border-hair);
}

.hs-mini-val {
  font-size: 16px;
  font-weight: 700;
}

.hs-mini-lbl {
  font-size: 11px;
  color: var(--ink-muted);
}

.hs-wl-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}

.hs-wl-row {
  display: flex;
  justify-content: space-between;
  color: var(--ink-secondary);
}

.hs-side-subhead {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-muted);
  padding-top: 6px;
  border-top: 1px solid var(--border-hair);
}

.hs-hero-mini-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hs-hero-mini-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.hs-hm-name {
  flex: 1;
}

.hs-hm-wr {
  font-weight: 600;
  color: var(--ink-secondary);
}

.hs-tips-list {
  margin: 0;
  padding-left: 15px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 11.5px;
  color: var(--ink-secondary);
}

.hs-list-card {
  overflow: hidden;
}

.hs-list-filters {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border-hair);
  flex-wrap: wrap;
}

.hs-table-cols {
  grid-template-columns: minmax(190px, 1.35fr) 92px 62px 72px minmax(150px, 1fr) 24px;
}

.hs-match-cols {
  grid-template-columns: minmax(200px, 1.4fr) 100px 96px minmax(150px, 1fr) 24px;
}

.hs-row-group {
  border-bottom: 1px solid var(--border-hair);
}

.hs-row-group:last-child {
  border-bottom: none;
}

.ed-table-row.selected {
  background: var(--bg-card-soft);
}

.hs-hero-cell {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.hs-hero-top {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.hs-hero-meta {
  font-size: 11px;
  color: var(--ink-muted);
}

.hs-miss-flag {
  color: var(--accent-red);
}

.hs-score {
  font-size: 15px;
  font-weight: 700;
}

.hs-dmg {
  font-size: 12px;
  color: var(--ink-secondary);
}

.hs-items-row {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-wrap: wrap;
}

.hs-chev {
  text-align: right;
  color: var(--ink-muted);
}

.hs-empty {
  padding: 28px 16px;
  text-align: center;
  font-size: 12.5px;
  color: var(--ink-muted);
}

.hs-expanded {
  padding: 12px 16px 16px;
  background: var(--bg-card-soft);
  border-top: 1px solid var(--border-hair);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.hs-exp-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.hs-exp-tags,
.hs-exp-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.hs-miss-box {
  padding: 8px 10px;
  border-radius: 6px;
  border-left: 2px solid var(--accent-red);
  background: var(--accent-red-soft);
  color: var(--ink-primary);
  font-size: 12px;
}

.hs-subhead {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-secondary);
  margin-bottom: 6px;
}

.hs-rec-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 6px 0 8px;
}

.hs-rounds-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hs-round-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.hs-offers {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.hs-offer-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 5px;
  border: 1px solid var(--border-hair);
  background: var(--bg-card);
  font-size: 11.5px;
}

.hs-offer-pill.picked {
  border-color: var(--accent-pine);
  background: var(--accent-pine-soft);
}

.hs-picked-tags {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.hs-teams-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}

.hs-team-col {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hs-team-title {
  font-size: 12px;
  font-weight: 700;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--border-hair);
}

.txt-pine {
  color: var(--accent-pine);
}

.txt-red {
  color: var(--accent-red);
}

.hs-player-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--bg-card);
  border: 1px solid var(--border-hair);
}

.hs-p-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.hs-p-link {
  border: none;
  background: transparent;
  padding: 0;
  text-align: left;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-primary);
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hs-p-link:hover:not(:disabled) {
  color: var(--accent-pine);
  text-decoration: underline;
}

.hs-p-link:disabled {
  cursor: default;
}

.hs-p-hero {
  font-size: 11px;
  color: var(--ink-muted);
}

.hs-p-items {
  display: flex;
  gap: 2px;
}

.hs-ai-single {
  padding: 10px 12px;
  border-radius: 6px;
  background: var(--bg-card);
  border: 1px solid var(--border-hair);
}

/* Profile View */
.hs-profile-card {
  overflow: hidden;
}

.hs-profile-top {
  padding: 14px 16px;
  border-bottom: 1px solid var(--border-hair);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.hs-profile-name {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
}

.hs-profile-ranks {
  margin-top: 6px;
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
</style>
