<script setup lang="ts">
import { computed } from 'vue'
import { championIconUrl, itemIconUrl, spellIconUrl } from '../../../shared/assetUrls'
import { formatGateChip, formatGateTooltip, gateRows } from '../../../shared/gateText'
import { formatPickChip, formatSampleChip } from '../../../shared/planText'
import { formatDamageTier } from '../../../shared/damageProfile'
import type { AppDiagnostics, CatalogHeroRow } from '../../../shared/types'
import { SPELL_NAME_MAP, formatDurationMmSs, formatKdaRatio, splitSpellPair } from '../utils/format'

function fmtSample(plan: { sampleGames?: number; sampleWinRate?: number; sampleLift?: number; controlWinRate?: number }): string {
  return formatSampleChip(plan.sampleGames, plan.sampleWinRate, plan.sampleLift, plan.controlWinRate)
}

const props = defineProps<{
  diag: AppDiagnostics | null
  catalog: CatalogHeroRow[]
  brokenImgs: Record<string, boolean>
}>()

const emit = defineEmits<{
  (e: 'manualRecognize'): void
  (e: 'toggleAugment', augmentId: string, round: number): void
  (e: 'clearAugments'): void
  (e: 'simulateOverlay', slotCount: 3 | 4): void
  (e: 'simulateShop'): void
  (e: 'simulateChampSelect'): void
  (e: 'inspectPlayerName', name: string): void
  (e: 'imgBroken', key: string): void
}>()

const heroByCnOrEn = computed(() => {
  const byName = new Map<string, CatalogHeroRow>()
  const byEn = new Map<string, CatalogHeroRow>()
  for (const h of props.catalog) {
    byName.set(h.name, h)
    byEn.set(h.en.toLowerCase(), h)
  }
  return { byName, byEn }
})

function findHeroEn(rawChamp: string, dispName: string): string {
  const cleanRaw = rawChamp.trim().replace(/^game_character_displayname_/i, '').toLowerCase()
  return (
    heroByCnOrEn.value.byEn.get(cleanRaw)?.en ||
    heroByCnOrEn.value.byName.get(dispName)?.en ||
    heroByCnOrEn.value.byEn.get(dispName.toLowerCase())?.en ||
    ''
  )
}

const isChampSelect = computed(() => Boolean(props.diag?.champSelectAdvice?.visible))
const isInKiwi = computed(() => props.diag?.live?.state === 'in_kiwi')

const availableQuickAugments = computed(() => {
  const picked = new Set((props.diag?.selectedAugments ?? []).map((a) => a.id))
  return (props.diag?.recentAugments ?? []).filter((a) => !picked.has(a.id)).slice(0, 6)
})
</script>

<template>
  <div class="lm-wrap">
    <!-- Page head -->
    <div class="ed-page-head">
      <h1 class="ed-page-title">对局</h1>
      <span class="ed-page-meta">
        PATCH {{ diag?.bundlePatch || '—' }} · 实时面板 · 识卡 F8 / 浮窗 F7
      </span>
    </div>

    <!-- Top Status Ribbon -->
    <div class="lm-topbar">
      <div class="lm-status-row">
        <span class="ed-tag" :class="isInKiwi || isChampSelect ? 'pine' : 'muted'">
          {{ isChampSelect ? '选人阶段 · 海克斯大乱斗' : isInKiwi ? '对局进行中 · KIWI 2999' : '待命中 · 等待进入海克斯大乱斗' }}
        </span>
        <span v-if="diag?.live?.state === 'in_kiwi'" class="lm-live-meta mono-num">
          {{ diag.live.activeHeroName }} Lv.{{ diag.live.activeLevel }} ·
          {{ Math.round(diag.live.currentGold) }}G ·
          {{ formatDurationMmSs(diag.live.gameTime) }}
        </span>
      </div>

      <div class="lm-actions">
        <button class="ed-btn sm" @click="emit('manualRecognize')">↻ 立即识卡 (F8)</button>
        <button class="ed-btn sm" @click="emit('simulateChampSelect')">预览选人窗</button>
        <button class="ed-btn sm" @click="emit('simulateShop')">预览买装条</button>
      </div>
    </div>

    <!-- MODE A: Live ChampSelect 5 Allies + Bench -->
    <template v-if="isChampSelect && diag?.champSelectAdvice">
      <section class="ed-card lm-comp-bar">
        <div class="lm-comp-summary">
          <strong>{{ diag.champSelectAdvice.queueName }}</strong>
          <span>{{ diag.champSelectAdvice.teamAnalysis.summary }}</span>
          <span class="ed-tag muted">均胜率 {{ (diag.champSelectAdvice.teamAnalysis.avgWinRate * 100).toFixed(1) }}%</span>
          <span class="ed-tag muted">剩余重随 {{ diag.champSelectAdvice.rerollsRemaining }}</span>
        </div>
        <div v-if="diag.champSelectAdvice.teamAnalysis.warnings.length > 0" class="lm-comp-warns">
          <span v-for="(w, i) in diag.champSelectAdvice.teamAnalysis.warnings" :key="i" class="ed-tag red">{{ w }}</span>
        </div>
      </section>

      <section class="ed-card lm-board">
        <div class="lm-team-bar pine" />
        <div class="lm-team-label">
          <span class="ed-dot ok" />
          <strong>己方阵容（共 {{ diag.champSelectAdvice.myTeam.length }} 人）</strong>
        </div>
        <div class="lm-five-grid">
          <div
            v-for="hero in diag.champSelectAdvice.myTeam"
            :key="hero.id"
            class="ed-card-soft lm-hero-card"
            :class="{ mine: diag.champSelectAdvice.myHero?.id === hero.id }"
          >
            <div class="lm-hc-top">
              <img class="ed-avatar-sm" :src="championIconUrl(hero.en)" :alt="hero.name" />
              <div>
                <div class="lm-hc-name">
                  <strong>{{ hero.name }}</strong>
                  <span class="ed-tag gold">{{ hero.tier }}</span>
                </div>
                <div class="lm-hc-sub">排名 #{{ hero.rank }} · 胜率 {{ (hero.winRate * 100).toFixed(1) }}%</div>
              </div>
            </div>
            <div class="lm-hc-badges">
              <span
                v-for="(b, idx) in hero.balanceBadges.slice(0, 2)"
                :key="idx"
                class="ed-tag"
                :class="b.tone === 'buff' ? 'pine' : 'red'"
              >
                {{ b.label }}
              </span>
              <span v-if="hero.balanceBadges.length === 0" class="ed-tag muted">原版平衡</span>
            </div>
            <div v-if="hero.recommendedSpellPair" class="lm-hc-spells">
              <span>推荐双召：</span>
              <img v-for="sid in splitSpellPair(hero.recommendedSpellPair)" :key="sid" class="ed-item-ico" :src="spellIconUrl(sid)" :alt="SPELL_NAME_MAP[sid] || sid" />
            </div>
          </div>
        </div>

        <template v-if="diag.champSelectAdvice.benchRanked.length > 0">
          <div class="lm-team-label bench">
            <span class="ed-dot warn" />
            <strong>候补席强力推荐（按版本胜率与阵容补位排序）</strong>
          </div>
          <div class="lm-bench-grid">
            <div
              v-for="b in diag.champSelectAdvice.benchRanked.slice(0, 5)"
              :key="b.id"
              class="ed-card-soft lm-bench-card"
              :class="{ 'is-gated': b.hardGate }"
              :title="b.hardGate ? '队伍缺前排，非前排英雄已置底' : (b.fitReasons?.join(' · ') ?? '')"
            >
              <img class="ed-avatar-sm" :src="championIconUrl(b.en)" :alt="b.name" />
              <div class="lm-bc-info">
                <div><strong>{{ b.name }}</strong> <span class="ed-tag gold">{{ b.tier }}</span></div>
                <div class="lm-hc-sub">
                  {{ (b.winRate * 100).toFixed(1) }}% {{ b.compFitTag ? `· ${b.compFitTag}` : '' }}
                  <span v-if="b.hardGate" class="ed-tag red">缺前排·置底</span>
                </div>
              </div>
            </div>
          </div>
        </template>
      </section>
    </template>

    <!-- MODE B: Live In-Game 2999 (5 Allies Top + 5 Enemies Bottom) -->
    <template v-else-if="isInKiwi && diag?.live">
      <section class="ed-card lm-board">
        <div class="lm-team-bar pine" />
        <div class="lm-team-label">
          <span class="ed-dot ok" />
          <strong>己方小队（{{ diag.live.allies?.length || 1 }} 人）</strong>
        </div>

        <div class="lm-five-grid">
          <div
            v-for="(p, idx) in diag.live.allies ?? []"
            :key="'al' + idx"
            class="ed-card-soft lm-hero-card"
          >
            <div class="lm-hc-top">
              <img
                v-if="findHeroEn(p.rawChampionName, p.championName)"
                class="ed-avatar-sm"
                :src="championIconUrl(findHeroEn(p.rawChampionName, p.championName))"
                :alt="p.championName"
              />
              <div v-else class="ed-avatar-sm" />
              <div class="lm-hc-id">
                <button
                  class="lm-player-btn"
                  :disabled="!p.playerName || !diag.lcu.connected"
                  :title="diag.lcu.connected ? '点击去战绩页查 Ta 的主页' : '连接 LCU 后可点击查他人'"
                  @click="p.playerName && emit('inspectPlayerName', p.playerName)"
                >
                  {{ p.playerName || p.championName }}
                </button>
                <div class="lm-hc-sub">{{ p.championName }} · Lv.{{ p.level }}</div>
              </div>
            </div>

            <div class="lm-live-kda mono-num">
              <span>{{ p.kills }}/{{ p.deaths }}/{{ p.assists }}</span>
              <span class="lm-kda-ratio">KDA {{ formatKdaRatio(p.kills, p.deaths, p.assists) }}</span>
            </div>

            <div class="lm-live-items">
              <img v-for="(iid, i2) in p.itemIds.slice(0, 6)" :key="iid + '_' + i2" class="ed-item-ico" :src="itemIconUrl(iid)" :alt="iid" />
            </div>
          </div>
        </div>

        <div class="lm-team-bar red" />
        <div class="lm-team-label">
          <span class="ed-dot err" />
          <strong>敌方阵容（{{ diag.live.enemies.length }} 人 · 用于实时克制判断）</strong>
        </div>

        <div class="lm-five-grid">
          <div v-for="(e, idx) in diag.live.enemies" :key="'en' + idx" class="ed-card-soft lm-hero-card">
            <div class="lm-hc-top">
              <img
                v-if="findHeroEn(e.rawChampionName, e.championName)"
                class="ed-avatar-sm"
                :src="championIconUrl(findHeroEn(e.rawChampionName, e.championName))"
                :alt="e.championName"
              />
              <div v-else class="ed-avatar-sm" />
              <div class="lm-hc-id">
                <button
                  class="lm-player-btn"
                  :disabled="!e.playerName || !diag.lcu.connected"
                  @click="e.playerName && emit('inspectPlayerName', e.playerName)"
                >
                  {{ e.playerName || e.championName }}
                </button>
                <div class="lm-hc-sub">{{ e.championName }} · Lv.{{ e.level }}</div>
              </div>
            </div>

            <div class="lm-live-kda mono-num">
              <span>{{ e.kills ?? 0 }}/{{ e.deaths ?? 0 }}/{{ e.assists ?? 0 }}</span>
              <span class="lm-kda-ratio">KDA {{ formatKdaRatio(e.kills ?? 0, e.deaths ?? 0, e.assists ?? 0) }}</span>
            </div>

            <div class="lm-live-items">
              <img v-for="(iid, i2) in e.itemIds.slice(0, 6)" :key="iid + '_' + i2" class="ed-item-ico" :src="itemIconUrl(iid)" :alt="iid" />
            </div>
          </div>
        </div>
      </section>

      <!-- Live Augment Synergy + Real-Time Shop Advice -->
      <div class="lm-bottom-grid">
        <section class="ed-card lm-panel">
          <div class="lm-panel-head">
            <strong>已选海克斯联动（点击切换以重算下一件出装）</strong>
            <button v-if="diag.selectedAugments.length > 0" class="ed-btn sm" @click="emit('clearAugments')">清空</button>
          </div>
          <div class="lm-aug-pills">
            <button
              v-for="sa in diag.selectedAugments"
              :key="sa.id"
              class="ed-btn sm pine"
              @click="emit('toggleAugment', sa.id, sa.round)"
            >
              ✓ {{ sa.name }}
            </button>
            <button
              v-for="ra in availableQuickAugments"
              :key="ra.id"
              class="ed-btn sm"
              @click="emit('toggleAugment', ra.id, ra.round)"
            >
              + {{ ra.name }}
            </button>
            <span v-if="diag.selectedAugments.length === 0 && availableQuickAugments.length === 0" class="lm-muted-tip">
              选卡识别后将自动出现在此处供联动标记。
            </span>
          </div>
        </section>

        <section v-if="diag.shopAdvice" class="ed-card lm-panel">
          <div class="lm-panel-head">
            <strong>实时买装与对策建议</strong>
            <span class="mono-num">当前金币 {{ Math.round(diag.shopAdvice.currentGold) }}G</span>
          </div>
          <div v-if="diag.shopAdvice.damageRead" class="lm-dmg-read">
            <span class="ed-tag" :class="diag.shopAdvice.damageRead.tier === 'mixed' ? 'muted' : 'red'">
              {{ formatDamageTier(diag.shopAdvice.damageRead) }}
            </span>
            <span class="ed-tag muted">
              {{
                diag.shopAdvice.damageRead.source === 'lcu_damage'
                  ? `本地实测 · 最少 ${diag.shopAdvice.damageRead.measuredMinGames} 局`
                  : diag.shopAdvice.damageRead.source === 'partial_lcu_damage'
                    ? `部分实测 ${diag.shopAdvice.damageRead.measuredCount}/${diag.shopAdvice.damageRead.perEnemy.length} 人 · 最多 ${diag.shopAdvice.damageRead.sampleGames} 局`
                    : '按出装估算'
              }}
            </span>
            <span v-if="diag.shopAdvice.damageRead.rewrite" class="ed-tag red">
              下一件改推 → {{ diag.shopAdvice.damageRead.rewrite.toName }}
            </span>
          </div>
          <div class="lm-shop-list">
            <div v-for="t in diag.shopAdvice.coreTargets" :key="t.id" class="lm-shop-row">
              <img class="ed-item-ico" :src="itemIconUrl(t.id)" :alt="t.name" />
              <div class="lm-sr-name">
                <strong>{{ t.name }}</strong>
                <span v-if="t.sampleGames" class="ed-tag muted">{{ fmtSample(t) }}</span>
                <span v-if="formatPickChip(t.pickRate)" class="ed-tag muted">{{ formatPickChip(t.pickRate) }}</span>
                <span v-if="t.gates?.length" class="ed-tag muted">{{ formatGateChip(t.gates) }}</span>
                <span v-if="t.reason" class="ed-tag" :class="t.source === 'augment' ? 'gold' : 'muted'">{{ t.reason }}</span>
              </div>
              <span class="ed-tag" :class="t.canBuyNow ? 'pine' : 'muted'">
                {{ t.canBuyNow ? `可买 (${t.remainingCost}G)` : `差 ${t.goldShort}G` }}
              </span>
            </div>
            <div v-for="al in diag.shopAdvice.counterAlerts" :key="al.kind" class="lm-shop-row alert">
              <img class="ed-item-ico" :src="itemIconUrl(al.primaryItem.id)" :alt="al.primaryItem.name" />
              <div class="lm-sr-name">
                <strong class="txt-red">{{ al.title }}</strong>
                <span>建议：{{ al.primaryItem.name }}</span>
                <span v-if="al.primaryItem.sampleGames" class="ed-tag muted">
                  {{ fmtSample(al.primaryItem) }}
                </span>
                <span v-if="al.primaryItem.gates?.length" class="ed-tag muted" :title="formatGateTooltip(al.primaryItem.gates)">
                  {{ formatGateChip(al.primaryItem.gates) }}
                </span>
              </div>
              <span class="ed-tag red">{{ al.primaryItem.canBuyNow ? '现在可买' : `差 ${al.primaryItem.goldShort}G` }}</span>
            </div>
          </div>
          <div v-if="diag.shopAdvice.notes?.length" class="lm-note">
            {{ diag.shopAdvice.notes.join('；') }}
          </div>
          <details v-if="diag.shopAdvice.coreTargets.length > 0" class="lm-gate-detail">
            <summary>为什么是这几件（门控明细）</summary>
            <table>
              <thead>
                <tr><th>装备</th><th>要求</th><th>状态</th><th>依据</th></tr>
              </thead>
              <tbody>
                <template v-for="t in diag.shopAdvice.coreTargets" :key="t.id">
                  <tr v-for="(r, i) in gateRows(t.gates)" :key="t.id + '-' + i">
                    <td>{{ i === 0 ? t.name : '' }}</td>
                    <td>{{ r.requirement }}</td>
                    <td :class="'g-' + r.status">{{ r.mark }} {{ r.state }}</td>
                    <td>{{ r.reason }}</td>
                  </tr>
                </template>
              </tbody>
            </table>
          </details>
        </section>
      </div>
    </template>

    <!-- MODE C: Waiting State -->
    <template v-else>
      <section class="ed-card lm-idle-card">
        <div class="lm-idle-title">正在等待海克斯大乱斗选人或开局信号</div>
        <div class="lm-idle-sub">
          <span>LCU 客户端：{{ diag?.lcu?.connected ? `已连接 (${diag.lcu.phase})` : diag?.lcu?.elevationBlocked ? '检测到高权限客户端' : '未连接' }}</span>
          <span>·</span>
          <span>2999 实时端口：{{ diag?.live?.errorMessage || '等待进入对局' }}</span>
        </div>
        <div class="lm-idle-actions">
          <button class="ed-btn sm" @click="emit('simulateOverlay', 3)">预览 3 卡浮窗</button>
          <button class="ed-btn sm" @click="emit('simulateOverlay', 4)">预览 4 卡浮窗</button>
          <button class="ed-btn sm" @click="emit('simulateShop')">预览阵亡买装条</button>
          <button class="ed-btn sm primary" @click="emit('simulateChampSelect')">预览选人辅助窗</button>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.lm-wrap {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.lm-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.lm-status-row,
.lm-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.lm-live-meta {
  font-size: 12px;
  color: var(--ink-secondary);
}

.lm-comp-bar {
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.lm-comp-summary {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.lm-comp-warns {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.lm-board {
  padding: 12px 16px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.lm-team-bar {
  height: 2px;
  border-radius: 2px;
  background: var(--accent-pine);
  opacity: 0.55;
}

.lm-team-bar.red {
  margin-top: 8px;
  background: var(--accent-red);
}

.lm-team-label {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
}

.lm-team-label.bench {
  margin-top: 8px;
}

.lm-five-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 10px;
}

.lm-hero-card {
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.lm-hero-card.mine {
  border-color: var(--accent-pine);
}

.lm-hc-top {
  display: flex;
  align-items: center;
  gap: 8px;
}

.lm-hc-id {
  flex: 1;
  min-width: 0;
}

.lm-hc-name {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12.5px;
}

.lm-hc-sub {
  font-size: 11px;
  color: var(--ink-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.lm-player-btn {
  border: none;
  background: transparent;
  padding: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-primary);
  text-align: left;
  cursor: pointer;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.lm-player-btn:hover:not(:disabled) {
  color: var(--accent-pine);
  text-decoration: underline;
}

.lm-player-btn:disabled {
  cursor: default;
}

.lm-hc-badges,
.lm-hc-spells,
.lm-live-items {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--ink-muted);
}

.lm-live-kda {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
}

.lm-kda-ratio {
  font-weight: 400;
  color: var(--ink-muted);
}

.lm-bench-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 10px;
}

.lm-bench-card.is-gated {
  opacity: 0.55;
}

.lm-bench-card {
  padding: 8px 10px;
  display: flex;
  align-items: center;
  gap: 8px;
}

.lm-bottom-grid {
  display: grid;
  grid-template-columns: 1fr 1.2fr;
  gap: 12px;
}

.lm-panel {
  padding: 14px 16px;
}

.lm-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
  font-size: 13px;
}

.lm-aug-pills {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.lm-muted-tip {
  font-size: 12px;
  color: var(--ink-muted);
}

.lm-dmg-read {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 6px 0 10px;
}

.lm-shop-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.lm-note {
  margin: 8px 0 0;
  padding: 7px 10px;
  border-left: 2px solid var(--accent-gold);
  background: var(--accent-gold-soft);
  border-radius: 4px;
  color: var(--ink-primary);
  font-size: 12px;
  line-height: 1.5;
}

.lm-gate-detail {
  margin-top: 10px;
  font-size: 12px;
}

.lm-gate-detail summary {
  cursor: pointer;
  color: var(--ink-secondary);
  user-select: none;
}

.lm-gate-detail table {
  width: 100%;
  margin-top: 6px;
  border-collapse: collapse;
}

.lm-gate-detail th,
.lm-gate-detail td {
  padding: 4px 8px;
  text-align: left;
  border-bottom: 1px solid var(--border-hair);
  vertical-align: top;
}

.lm-gate-detail th {
  color: var(--ink-muted);
  font-weight: 500;
}

.lm-gate-detail .g-passed { color: var(--accent-pine); }
.lm-gate-detail .g-skipped { color: var(--ink-muted); }
.lm-gate-detail .g-failed { color: var(--accent-red); }
.lm-gate-detail .g-overridden { color: var(--accent-gold); }

.lm-shop-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--bg-card-soft);
}

.lm-sr-name {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

.txt-red {
  color: var(--accent-red);
}

.lm-idle-card {
  padding: 46px 24px;
  text-align: center;
}

.lm-idle-title {
  font-size: 15px;
  font-weight: 700;
}

.lm-idle-sub {
  margin-top: 6px;
  display: flex;
  justify-content: center;
  gap: 8px;
  font-size: 12px;
  color: var(--ink-muted);
  flex-wrap: wrap;
}

.lm-idle-actions {
  margin-top: 16px;
  display: flex;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
}
</style>
