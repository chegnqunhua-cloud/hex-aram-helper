<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { championIconUrl, itemIconUrl, spellIconUrl } from '../../shared/assetUrls'
import { formatGateChip, formatGateTooltip } from '../../shared/gateText'
import { formatPickChip, formatSampleChip } from '../../shared/planText'
import { formatDamageTier } from '../../shared/damageProfile'
import type { ArchetypeOption, EnemyDamageRead, OverlayPayload, RerollAdvice } from '../../shared/types'

const payload = ref<OverlayPayload | null>(null)

/** 判定文案 → CSS 类名：文案若调整，样式不应失效 */
const VERDICT_CLASS: Record<string, string> = {
  首推: 'v-best',
  可选: 'v-optional',
  避坑: 'v-avoid',
  数据不足: 'v-na'
}

function verdictClass(verdict: string): string {
  return VERDICT_CLASS[verdict] ?? 'v-na'
}

/** 伤害读数的数据来源说明（浮层空间小，只在 tooltip 里讲清是估算还是实测） */
function damageSourceHint(read: EnemyDamageRead): string {
  if (read.source === 'lcu_damage') return `五人都有本地实测样本（最少 ${read.measuredMinGames} 局）`
  if (read.source === 'partial_lcu_damage')
    return `部分本地实测：${read.measuredCount}/${read.perEnemy.length} 人（最多 ${read.sampleGames} 局），其余按出装估算；样本越多实测权重越高`
  return '按随包出装画像估算（开始积累本地对局后自动掺入实测，1 局即有效但权重很低）'
}
const brokenImgs = ref<Record<string, boolean>>({})
let unsub: (() => void) | null = null

function markImgBroken(key: string): void {
  if (!brokenImgs.value[key]) {
    brokenImgs.value = { ...brokenImgs.value, [key]: true }
  }
}

function enterInteractive(): void {
  window.hexApi.setOverlayInteractive(true)
}

function leaveInteractive(): void {
  window.hexApi.setOverlayInteractive(false)
}

async function handleToggleMode(): Promise<void> {
  await window.hexApi.toggleMinimalOverlay()
}

async function handleClose(): Promise<void> {
  leaveInteractive()
  await window.hexApi.hideOverlay()
}

async function handleRescan(): Promise<void> {
  await window.hexApi.manualRecognize()
}

function isAugmentPicked(augId: string): boolean {
  return Boolean(augId && payload.value?.selectedAugmentIds?.includes(augId))
}

async function handleTogglePick(augId: string, round: number): Promise<void> {
  if (!augId || !payload.value) return
  if (payload.value.isSimulation) {
    const cur = payload.value.selectedAugmentIds ?? []
    const next = cur.includes(augId) ? cur.filter((x) => x !== augId) : [...cur, augId]
    payload.value = { ...payload.value, selectedAugmentIds: next }
    return
  }
  const updated = await window.hexApi.toggleSelectedAugment(augId, round)
  if (payload.value) {
    payload.value = { ...payload.value, selectedAugmentIds: updated.map((a) => a.id) }
  }
}

function parseSpellIds(pair: string | null): string[] {
  if (!pair) return []
  return pair
    .split('+')
    .map((id) => id.trim())
    .filter(Boolean)
}

function fmtPct(v: number, signed = false): string {
  const s = (v * 100).toFixed(1)
  return signed && v >= 0 ? `+${s}%` : `${s}%`
}

/** 场次：过万折成「万局」，浮层里 68220 这种五位数会挤掉胜率 */
function fmtGames(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1)} 万局`
  return `${Math.round(n).toLocaleString()} 局`
}

/** 与英雄总体胜率之差：百分点，不是百分比，所以写 pp */
function fmtPp(v: number): string {
  const s = (v * 100).toFixed(1)
  return v >= 0 ? `+${s}pp` : `${s}pp`
}

/**
 * 流派卡的 tooltip。必须写清口径：这张卡是「成套路线」（前 5% 玩家、正好凑齐三件），
 * 与「常出装」不是同一套数据——艾希两种口径给出的强弱方向是相反的。
 */
function archetypeHint(o: ArchetypeOption): string {
  const builds = o.builds
    .map((b) => `· ${b.names.join(' + ')}（${fmtGames(b.games)} ${fmtPct(b.winRate)}）`)
    .join('\n')
  const base = o.deltaVsHero === undefined ? '' : `\n相对英雄总体胜率 ${fmtPp(o.deltaVsHero)}`
  return `${o.label}：${fmtGames(o.games)} ${fmtPct(o.winRate)}${base}\n口径＝成套路线（前 5% 玩家的三件套，只统计正好凑齐这三件的对局），与「常出装」是两套数据，不能混着比。\n${builds}`
}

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

function fmtSample(plan: { sampleGames?: number; sampleWinRate?: number; sampleLift?: number; controlWinRate?: number }): string {
  return formatSampleChip(plan.sampleGames, plan.sampleWinRate, plan.sampleLift, plan.controlWinRate)
}

function rerollClass(advice: RerollAdvice): string {
  switch (advice) {
    case '保底别换':
      return 'keep'
    case '先刷博上限':
      return 'roll'
    case '保底也烂·换':
      return 'roll-bad'
    default:
      return 'muted'
  }
}

onMounted(async () => {
  payload.value = await window.hexApi.getCurrentOverlay()
  unsub = window.hexApi.onOverlayUpdate((next) => {
    payload.value = next
  })
})

onUnmounted(() => {
  unsub?.()
})
</script>

<template>
  <!-- 1. Champ Select Overlay -->
  <div
    v-if="payload && payload.visible && payload.viewMode === 'champ_select' && payload.champSelect"
    class="overlay-wrap"
    :style="{
      opacity: payload.uiOpacity ?? 0.96,
      transform: `scale(${payload.uiScale ?? 1})`,
      transformOrigin: 'top center'
    }"
  >
    <div class="overlay-bar-row">
      <div class="overlay-bar" @mouseenter="enterInteractive" @mouseleave="leaveInteractive">
        <span class="hero-pill">选人阶段 · {{ payload.champSelect.queueName }}</span>
        <span class="round-text">
          阵容均胜 {{ fmtPct(payload.champSelect.teamAnalysis.avgWinRate) }} · 剩余骰子 {{ payload.champSelect.rerollsRemaining }}
        </span>
        <em v-if="payload.isSimulation" class="sim-tag">模拟预览</em>
        <div class="bar-btns">
          <button class="mini-btn close" @click="handleClose">隐藏 (F7)</button>
        </div>
      </div>
    </div>

    <div class="cs-grid">
      <div v-if="payload.champSelect.myHero" class="shop-panel core-panel">
        <div class="card-accent gold-accent"></div>
        <div class="shop-panel-title">当前英雄 & 隐藏平衡倍率</div>
        <div class="cs-hero-head">
          <img
            v-if="!brokenImgs['ov_cs_me_' + payload.champSelect.myHero.en]"
            class="ov-avatar-lg"
            :src="championIconUrl(payload.champSelect.myHero.en)"
            :alt="payload.champSelect.myHero.name"
            @error="markImgBroken('ov_cs_me_' + payload.champSelect.myHero.en)"
          />
          <div class="cs-hero-info">
            <div class="cs-hero-line">
              <span class="tier-pill" :class="'t-' + payload.champSelect.myHero.tier.replace('+', 'p')">
                {{ payload.champSelect.myHero.tier }}
              </span>
              <span class="shop-item-name">{{ payload.champSelect.myHero.name }}</span>
              <span class="cs-wr">{{ fmtPct(payload.champSelect.myHero.winRate) }}</span>
              <span class="cs-rk">#{{ payload.champSelect.myHero.rank }}</span>
            </div>
            <div class="bal-row">
              <span
                v-for="b in payload.champSelect.myHero.balanceBadges"
                :key="b.label"
                class="bal-pill"
                :class="b.tone"
              >
                {{ b.label }}
              </span>
              <span v-if="payload.champSelect.myHero.balanceBadges.length === 0" class="bal-pill neutral">
                大乱斗原版（无暗改）
              </span>
            </div>
          </div>
        </div>
        <div v-if="payload.champSelect.myHero.recommendedSpellText" class="spell-row">
          <span class="comp-label">双召：</span>
          <div class="ov-spell-pair">
            <img
              v-for="sid in parseSpellIds(payload.champSelect.myHero.recommendedSpellPair)"
              :key="sid"
              v-show="!brokenImgs['ov_sp_' + sid]"
              class="ov-spell-icon"
              :src="spellIconUrl(sid)"
              alt=""
              @error="markImgBroken('ov_sp_' + sid)"
            />
          </div>
          <span class="spell-status" :class="{ ok: payload.champSelect.myHero.spellsMatched }">
            {{
              payload.champSelect.myHero.spellsMatched
                ? `✓ 已带推荐 (${payload.champSelect.myHero.recommendedSpellText})`
                : `推荐 ${payload.champSelect.myHero.recommendedSpellText}`
            }}
          </span>
        </div>
      </div>

      <div class="shop-panel">
        <div class="card-accent"></div>
        <div class="shop-panel-title">5 人阵容体检</div>
        <div class="comp-summary" :class="{ warn: payload.champSelect.teamAnalysis.warnings.length > 0 }">
          {{ payload.champSelect.teamAnalysis.summary }}
        </div>
        <div class="comp-counts">
          <span>AP {{ payload.champSelect.teamAnalysis.apCount }}</span>
          <span>AD {{ payload.champSelect.teamAnalysis.adCount }}</span>
          <!-- 展示口径必须与判定一致：硬门/五维都用 frontCount（Tank+Fighter），
               以前这里显示"坦克 N"，于是 2 个战士时界面写"坦克 0"却仍按缺前排处理。 -->
          <span>前排 {{ payload.champSelect.teamAnalysis.frontCount }}</span>
          <span>辅助 {{ payload.champSelect.teamAnalysis.supportCount }}</span>
        </div>
        <div class="team-chips">
          <span v-for="m in payload.champSelect.myTeam" :key="m.id" class="team-chip">
            <img
              v-if="!brokenImgs['ov_tm_' + m.en]"
              class="ov-avatar-xs"
              :src="championIconUrl(m.en)"
              alt=""
              @error="markImgBroken('ov_tm_' + m.en)"
            />
            {{ m.name }} <b>{{ fmtPct(m.winRate) }}</b>
          </span>
        </div>
      </div>

      <div class="shop-panel counter-panel">
        <div class="card-accent gold-accent"></div>
        <div class="shop-panel-title">候补席强力推荐（按胜率+阵容补位）</div>
        <div v-if="payload.champSelect.benchRanked.length === 0" class="muted-note">候补席暂无英雄</div>
        <div class="bench-list">
          <div v-for="bh in payload.champSelect.benchRanked.slice(0, 4)" :key="bh.id" class="bench-row">
            <img
              v-if="!brokenImgs['ov_bh_' + bh.en]"
              class="ov-avatar-sm"
              :src="championIconUrl(bh.en)"
              alt=""
              @error="markImgBroken('ov_bh_' + bh.en)"
            />
            <span class="tier-pill sm" :class="'t-' + bh.tier.replace('+', 'p')">{{ bh.tier }}</span>
            <span class="bench-name">{{ bh.name }}</span>
            <span v-if="bh.compFitTag" class="fit-pill">{{ bh.compFitTag }}</span>
            <span class="bench-wr">{{ fmtPct(bh.winRate) }}</span>
            <span
              v-if="bh.balanceBadges.length > 0"
              class="bal-pill sm"
              :class="bh.balanceBadges[0].tone"
            >
              {{ bh.balanceBadges[0].label }}
            </span>
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- 2. Death / Opening Shop Strip Overlay -->
  <div
    v-else-if="payload && payload.visible && payload.viewMode === 'shop' && payload.shop"
    class="overlay-wrap"
    :style="{
      opacity: payload.uiOpacity ?? 0.96,
      transform: `scale(${payload.uiScale ?? 1})`,
      transformOrigin: 'top center'
    }"
  >
    <div class="overlay-bar-row">
      <div class="overlay-bar shop-bar" @mouseenter="enterInteractive" @mouseleave="leaveInteractive">
        <img
          v-if="payload.shop.heroEn && !brokenImgs['ov_sh_h_' + payload.shop.heroEn]"
          class="bar-avatar"
          :src="championIconUrl(payload.shop.heroEn)"
          alt=""
          @error="markImgBroken('ov_sh_h_' + payload.shop.heroEn)"
        />
        <span class="hero-pill">{{ payload.shop.heroName }}</span>
        <span class="round-text">
          {{
            payload.shop.trigger === 'opening'
              ? '开局泉水买装'
              : payload.shop.isDead
                ? `阵亡买装 · 复活 ${payload.shop.respawnTimer}s`
                : '实时买装建议'
          }}
        </span>
        <span class="gold-pill">{{ payload.shop.currentGold.toLocaleString() }} G</span>
        <em v-if="payload.isSimulation" class="sim-tag">模拟预览</em>
        <div class="bar-btns">
          <button class="mini-btn close" @click="handleClose">隐藏 (F7)</button>
        </div>
      </div>
    </div>

    <div class="shop-grid" :class="{ single: payload.shop.counterAlerts.length === 0 }">
      <div class="shop-panel core-panel">
        <div class="card-accent gold-accent"></div>
        <div class="shop-panel-title">
          优先核心装（按当前金币与已有散件）
          <span
            v-if="payload.shop.damageRead"
            class="sample-chip"
            :title="damageSourceHint(payload.shop.damageRead)"
          >{{ formatDamageTier(payload.shop.damageRead) }}</span>
          <span v-if="payload.shop.selectedAugments.length > 0" class="shop-aug-hint">
            · 已联动 {{ payload.shop.selectedAugments.map((a) => a.name).join(' / ') }}
          </span>
        </div>
        <div v-if="payload.shop.notes?.length" class="shop-note">{{ payload.shop.notes.join('；') }}</div>
        <div class="shop-items-row">
          <div
            v-for="item in payload.shop.coreTargets.slice(0, 2)"
            :key="item.id"
            class="shop-item-box"
            :class="{ buyable: item.canBuyNow, synergy: item.source === 'augment' }"
          >
            <div class="shop-item-main">
              <img
                v-if="!brokenImgs['ov_it_' + item.id]"
                class="ov-item-lg"
                :src="itemIconUrl(item.id)"
                :alt="item.name"
                @error="markImgBroken('ov_it_' + item.id)"
              />
              <div class="shop-item-body">
                <div class="shop-item-head">
                  <div class="shop-name-wrap">
                    <span class="shop-item-name">{{ item.name }}</span>
                    <span v-if="item.sampleGames" class="sample-chip">{{ fmtSample(item) }}</span>
                    <span v-if="item.gates?.length" class="sample-chip" :title="formatGateTooltip(item.gates)">{{ formatGateChip(item.gates) }}</span>
                    <span v-if="formatPickChip(item.pickRate)" class="sample-chip">{{ formatPickChip(item.pickRate) }}</span>
                    <span v-if="item.source === 'augment'" class="synergy-pill">海克斯联动</span>
                  </div>
                  <span v-if="item.canBuyNow" class="buy-chip ok">✓ 可直接买 ({{ item.remainingCost }}G)</span>
                  <span v-else class="buy-chip short">还差 {{ item.goldShort }}G</span>
                </div>
                <div v-if="item.reason && item.source === 'augment'" class="synergy-reason">{{ item.reason }}</div>
                <div v-if="!item.canBuyNow && item.affordableComponents.length > 0" class="comp-row">
                  <span class="comp-label">先买小件：</span>
                  <span v-for="c in item.affordableComponents.slice(0, 2)" :key="c.id" class="comp-pill">
                    <img
                      v-if="!brokenImgs['ov_cp_' + c.id]"
                      class="ov-item-xs"
                      :src="itemIconUrl(c.id)"
                      alt=""
                      @error="markImgBroken('ov_cp_' + c.id)"
                    />
                    {{ c.name }} {{ c.remainingCost }}G
                  </span>
                </div>
                <div v-else-if="item.ownedComponents.length > 0" class="comp-row muted-note">
                  已有散件：{{ item.ownedComponents.slice(0, 3).join(' + ') }}
                </div>
                <div v-else class="comp-row muted-note">总价 {{ item.totalCost }}G</div>
              </div>
            </div>
          </div>
        </div>
        <!-- 流派对比（P0 只读）：数据只有一边时就只有一条，不补空卡凑"对比" -->
        <div v-if="payload.shop.archetypeOptions?.length" class="arch-row">
          <span class="arch-row-label">流派对比</span>
          <div
            v-for="(opt, i) in payload.shop.archetypeOptions"
            :key="opt.key"
            class="arch-chip"
            :class="{ best: i === 0, thin: opt.lowSample }"
            :title="archetypeHint(opt)"
          >
            <span class="arch-name">{{ opt.label }}</span>
            <span class="arch-wr">{{ fmtPct(opt.winRate) }}</span>
            <span class="arch-games">{{ fmtGames(opt.games) }}</span>
            <span
              v-if="opt.deltaVsHero !== undefined"
              class="arch-delta"
              :class="opt.deltaVsHero >= 0 ? 'up' : 'down'"
            >{{ fmtPp(opt.deltaVsHero) }}</span>
            <span v-if="opt.lowSample" class="arch-thin">样本少</span>
          </div>
        </div>
      </div>

      <div v-if="payload.shop.counterAlerts.length > 0" class="shop-panel counter-panel">
        <div class="card-accent red-accent"></div>
        <div class="shop-panel-title">敌方对策预警（动态标签匹配）</div>
        <div class="counter-list">
          <div v-for="al in payload.shop.counterAlerts" :key="al.kind" class="counter-row">
            <img
              v-if="!brokenImgs['ov_cnt_' + al.primaryItem.id]"
              class="ov-item-md"
              :src="itemIconUrl(al.primaryItem.id)"
              :alt="al.primaryItem.name"
              @error="markImgBroken('ov_cnt_' + al.primaryItem.id)"
            />
            <div class="counter-body">
              <div class="counter-head">
                <span class="threat-badge" :class="al.severity">{{ al.title }}</span>
                <span class="counter-item-name">→ {{ al.primaryItem.name }}</span>
                <span v-if="al.primaryItem.sampleGames" class="sample-chip">
                  {{ fmtSample(al.primaryItem) }}
                </span>
                <span v-if="al.primaryItem.gates?.length" class="sample-chip" :title="formatGateTooltip(al.primaryItem.gates)">
                  {{ formatGateChip(al.primaryItem.gates) }}
                </span>
                <span class="counter-cost" :class="{ ok: al.primaryItem.canBuyNow }">
                  {{ al.primaryItem.canBuyNow ? '✓ 够买' : `差${al.primaryItem.goldShort}G` }}
                </span>
              </div>
              <div v-if="al.quickComponent" class="comp-row">
                <span class="comp-label">低价过渡：</span>
                <span class="comp-pill" :class="{ ok: al.quickComponent.canBuyNow }">
                  <img
                    v-if="!brokenImgs['ov_qcp_' + al.quickComponent.id]"
                    class="ov-item-xs"
                    :src="itemIconUrl(al.quickComponent.id)"
                    alt=""
                    @error="markImgBroken('ov_qcp_' + al.quickComponent.id)"
                  />
                  {{ al.quickComponent.name }} {{ al.quickComponent.remainingCost }}G
                  {{ al.quickComponent.canBuyNow ? '✓' : '' }}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- 3. Augment Card Selection Overlay -->
  <div
    v-else-if="payload && payload.visible"
    class="overlay-wrap"
    :style="{
      opacity: payload.uiOpacity ?? 0.96,
      transform: `scale(${payload.uiScale ?? 1})`,
      transformOrigin: 'top center'
    }"
  >
    <div class="overlay-bar-row">
      <div class="overlay-bar" @mouseenter="enterInteractive" @mouseleave="leaveInteractive">
        <img
          v-if="payload.heroEn && !brokenImgs['ov_aug_h_' + payload.heroEn]"
          class="bar-avatar"
          :src="championIconUrl(payload.heroEn)"
          alt=""
          @error="markImgBroken('ov_aug_h_' + payload.heroEn)"
        />
        <span class="hero-pill">{{ payload.heroName }}</span>
        <span class="round-text">第 {{ payload.round }} 轮 · {{ payload.slotCount }} 卡</span>
        <em v-if="payload.isSimulation" class="sim-tag">模拟预览</em>
        <div class="bar-btns">
          <button class="mini-btn rescan" title="重新截取并识别当前选卡画面" @click="handleRescan">↻ 重扫</button>
          <button class="mini-btn" @click="handleToggleMode">
            {{ payload.minimalMode ? '展开详细 (F9)' : '切回极简 (F9)' }}
          </button>
          <button class="mini-btn close" @click="handleClose">隐藏 (F7)</button>
        </div>
      </div>
    </div>

    <div
      class="cards-grid"
      :class="{ four: payload.slotCount === 4 }"
      :style="{ gridTemplateColumns: `repeat(${payload.slotCount}, minmax(0, 1fr))` }"
    >
      <div
        v-for="slot in payload.slots"
        :key="slot.slotIndex"
        class="slot-card"
        :class="{
          best: slot.isBest,
          avoid: !slot.isBest && slot.verdict === '避坑',
          optional: !slot.isBest && slot.verdict === '可选'
        }"
      >
        <div class="card-accent"></div>

        <div class="slot-head">
          <span class="hex-rarity-badge" :class="'r' + slot.rarity">{{ ['银', '金', '棱彩'][slot.rarity] }}</span>
          <span class="slot-name">{{ slot.name }}</span>
          <span v-if="slot.patchChanged" class="chg-tag">本版改动</span>
        </div>

        <div class="badges-row">
          <span class="verdict" :class="verdictClass(slot.verdict)">
            <span v-if="slot.isBest" class="crown">★</span>{{ slot.verdict }}
          </span>
          <span
            v-if="slot.hexScore !== null"
            class="hex-score"
            :class="hexTierClass(slot.hexTier)"
            :title="`池内分位折算的 0–100 分 · ${slot.hexTier}`"
          >
            {{ slot.hexScore }}<em>{{ slot.hexTier }}</em>
          </span>
          <span class="reroll" :class="rerollClass(slot.rerollAdvice)">{{ slot.rerollAdvice }}</span>
          <span
            v-if="slot.sampleTier !== 'insufficient'"
            class="delta-chip"
            :class="{ pos: slot.deltaWinRate >= 0, neg: slot.deltaWinRate < 0 }"
          >
            {{ fmtPct(slot.deltaWinRate, true) }}
          </span>
        </div>

        <div class="reason">{{ slot.reason }}</div>

        <div v-if="!payload.minimalMode" class="detail-metrics">
          <span>胜率 <b>{{ fmtPct(slot.fusedWinRate) }}</b>（基准 {{ fmtPct(slot.deltaWinRate, true) }}）</span>
          <span>Wilson下界 <b>{{ fmtPct(slot.wilsonLower) }}</b> · 样本 {{ slot.games.toLocaleString() }}</span>
        </div>

        <div v-if="slot.augmentId" class="pick-row">
          <button
            class="pick-btn"
            :class="{ picked: isAugmentPicked(slot.augmentId) }"
            @mouseenter="enterInteractive"
            @mouseleave="leaveInteractive"
            @click="handleTogglePick(slot.augmentId, payload.round)"
          >
            {{ isAugmentPicked(slot.augmentId) ? '✓ 已选 · 出装已联动' : '+ 标记已选（动态改出装）' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style>
@keyframes hexFadeIn {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.overlay-wrap {
  width: 100%;
  padding: 2px 0 0;
  box-sizing: border-box;
  font-family: 'Microsoft YaHei UI', 'Microsoft YaHei', 'Segoe UI', sans-serif;
  color: #f6f3ea;
  user-select: none;
  -webkit-font-smoothing: antialiased;
  animation: hexFadeIn 0.16s ease-out;
}
.overlay-bar-row {
  display: flex;
  justify-content: center;
  margin-bottom: 8px;
}
.overlay-bar {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 5px 14px;
  background: linear-gradient(180deg, rgba(16, 23, 38, 0.96), rgba(9, 13, 22, 0.96));
  border: 1px solid rgba(200, 155, 60, 0.65);
  border-radius: 999px;
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.72);
  font-size: 13px;
}
.bar-avatar {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  object-fit: cover;
  border: 1px solid #d9a944;
}
.hero-pill {
  font-weight: 800;
  font-size: 14px;
  color: #f7d378;
  letter-spacing: 0.4px;
}
.round-text {
  color: #c8d6ea;
  font-weight: 600;
}
.sim-tag {
  font-style: normal;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(244, 198, 94, 0.18);
  border: 1px solid rgba(244, 198, 94, 0.55);
  color: #ffe08a;
  font-size: 11px;
  font-weight: 700;
}
.bar-btns {
  display: flex;
  gap: 6px;
  margin-left: 4px;
}
.mini-btn {
  padding: 3px 10px;
  font-size: 12px;
  font-weight: 600;
  border-radius: 999px;
  border: 1px solid rgba(114, 145, 189, 0.45);
  background: rgba(27, 39, 59, 0.92);
  color: #e9f1ff;
  cursor: pointer;
}
.mini-btn:hover {
  background: rgba(44, 65, 98, 0.96);
  border-color: #d9a944;
}
.mini-btn.rescan {
  border-color: rgba(200, 155, 60, 0.62);
  color: #ffe39c;
}
.mini-btn.rescan:hover {
  background: rgba(110, 80, 24, 0.72);
  border-color: #f4cc6a;
}
.mini-btn.close:hover {
  background: rgba(135, 38, 52, 0.92);
  border-color: #ff7e8d;
}
.cards-grid {
  display: grid;
  column-gap: 4.7%;
  row-gap: 10px;
}
.cards-grid.four {
  column-gap: 3.2%;
}
.slot-card {
  position: relative;
  overflow: hidden;
  background: linear-gradient(180deg, rgba(13, 20, 34, 0.96) 0%, rgba(8, 12, 20, 0.95) 100%);
  border: 1.5px solid rgba(92, 114, 148, 0.55);
  border-radius: 12px;
  padding: 12px 15px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.68);
}
.card-accent {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 3px;
  background: linear-gradient(90deg, #3c5478, #6385b8, #3c5478);
}
.slot-card.best {
  background: linear-gradient(180deg, rgba(24, 30, 44, 0.97) 0%, rgba(12, 16, 26, 0.96) 100%);
  border: 2px solid #eab949;
  box-shadow:
    0 0 24px rgba(234, 185, 73, 0.36),
    0 10px 24px rgba(0, 0, 0, 0.72);
}
.slot-card.best .card-accent {
  height: 4px;
  background: linear-gradient(90deg, #c89b3c 0%, #fff0a8 50%, #c89b3c 100%);
}
.slot-card.optional .card-accent {
  background: linear-gradient(90deg, #0b8a80, #0ac8b9, #0b8a80);
}
.slot-card.avoid {
  border-color: rgba(214, 72, 92, 0.72);
}
.slot-card.avoid .card-accent {
  background: linear-gradient(90deg, #8f2232, #ff6477, #8f2232);
}
.slot-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.slot-name {
  font-weight: 800;
  font-size: 19px;
  line-height: 1.2;
  color: #ffffff;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.75);
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hex-rarity-badge {
  font-size: 11px;
  font-weight: 900;
  width: 28px;
  height: 30px;
  clip-path: polygon(50% 0%, 100% 25%, 100% 75%, 50% 100%, 0% 75%, 0% 25%);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.r0 {
  background: linear-gradient(135deg, #43546b, #6f84a3);
  color: #f4f8ff;
}
.r1 {
  background: linear-gradient(135deg, #7e5a14, #d6a238);
  color: #fff5c8;
}
.r2 {
  background: linear-gradient(135deg, #6d2499, #cb58f0);
  color: #fff3ff;
}
.chg-tag {
  font-size: 11px;
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 5px;
  background: rgba(214, 88, 52, 0.28);
  border: 1px solid rgba(255, 138, 102, 0.65);
  color: #ffb89e;
  flex-shrink: 0;
}
.badges-row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: nowrap;
}
.hex-score {
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 3px;
  font-weight: 600;
  font-size: 11px;
  letter-spacing: 0.2px;
}

.hex-score em {
  font-style: normal;
  font-weight: 500;
  font-size: 10px;
  opacity: 0.85;
}

.hex-score.t-s { background: rgba(214, 96, 60, 0.18); color: #ff9d7a; }
.hex-score.t-a { background: rgba(196, 154, 52, 0.18); color: #ffd166; }
.hex-score.t-b { background: rgba(52, 120, 108, 0.16); color: #5fe0c8; }
.hex-score.t-c { background: rgba(120, 120, 120, 0.14); color: #b8c4d6; }
.hex-score.t-d { background: rgba(150, 60, 60, 0.12); color: #ff9aa2; }
.hex-score.t-n { background: rgba(120, 120, 120, 0.1); color: #9aa7ba; }

.verdict {
  font-size: 16px;
  font-weight: 800;
  line-height: 1.15;
  padding: 4px 12px;
  border-radius: 7px;
  letter-spacing: 0.5px;
  flex-shrink: 0;
}
.crown {
  margin-right: 4px;
  color: #ffe787;
}
.verdict.v-best {
  background: linear-gradient(135deg, #0d6e47, #17a368);
  border: 1px solid #4ef2ab;
  color: #ffffff;
}
.verdict.v-optional {
  background: linear-gradient(135deg, #164980, #236ec2);
  border: 1px solid #69b8ff;
  color: #eef7ff;
}
.verdict.v-avoid {
  background: linear-gradient(135deg, #871c2b, #bd2c40);
  border: 1px solid #ff7d8d;
  color: #fff0f2;
}
.verdict.v-na {
  background: #2c3648;
  border: 1px solid #53647f;
  color: #c8d5e8;
}
.reroll {
  font-size: 14px;
  font-weight: 700;
  padding: 4px 10px;
  border-radius: 7px;
  flex-shrink: 0;
}
.reroll.keep {
  background: rgba(234, 185, 73, 0.2);
  border: 1px solid rgba(242, 198, 92, 0.72);
  color: #ffe38f;
}
.reroll.roll {
  background: rgba(45, 168, 255, 0.2);
  border: 1px solid rgba(88, 196, 255, 0.68);
  color: #9be2ff;
}
.reroll.roll-bad {
  background: rgba(235, 68, 90, 0.24);
  border: 1px solid rgba(255, 110, 128, 0.78);
  color: #ffc2ca;
}
.reroll.muted {
  background: rgba(114, 134, 164, 0.16);
  border: 1px solid rgba(114, 134, 164, 0.42);
  color: #a9bcd4;
}
.delta-chip {
  margin-left: auto;
  font-size: 16px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
}
.delta-chip.pos {
  color: #5cf2a9;
  text-shadow: 0 0 10px rgba(92, 242, 169, 0.35);
}
.delta-chip.neg {
  color: #ff7e8d;
}
.reason {
  font-size: 14px;
  font-weight: 500;
  line-height: 1.35;
  color: #dce7f7;
}
.detail-metrics {
  margin-top: 2px;
  padding-top: 7px;
  border-top: 1px solid rgba(90, 114, 148, 0.35);
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 13px;
  color: #b0c4de;
  font-variant-numeric: tabular-nums;
}
.detail-metrics b {
  color: #f4f8ff;
}
.gold-pill {
  padding: 2px 10px;
  border-radius: 999px;
  background: rgba(234, 185, 73, 0.22);
  border: 1px solid #f2c95d;
  color: #ffe799;
  font-weight: 800;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}

/* Shop & Champ Select */
.shop-grid {
  display: grid;
  grid-template-columns: 1.35fr 1fr;
  gap: 14px;
}
.shop-grid.single {
  grid-template-columns: 1fr;
}
.shop-panel {
  position: relative;
  overflow: hidden;
  background: linear-gradient(180deg, rgba(13, 20, 34, 0.96) 0%, rgba(8, 12, 20, 0.95) 100%);
  border: 1.5px solid rgba(102, 128, 166, 0.58);
  border-radius: 12px;
  padding: 12px 15px 11px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.68);
}
.core-panel {
  border-color: rgba(234, 185, 73, 0.72);
}
.counter-panel {
  border-color: rgba(235, 92, 110, 0.72);
}
.gold-accent {
  height: 4px;
  background: linear-gradient(90deg, #c89b3c 0%, #fff0a8 50%, #c89b3c 100%);
}
.red-accent {
  height: 4px;
  background: linear-gradient(90deg, #9c2436 0%, #ff7386 50%, #9c2436 100%);
}
.shop-panel-title {
  font-size: 13px;
  font-weight: 700;
  color: #a8bdd9;
}
.shop-items-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 10px;
}
.shop-item-box {
  background: rgba(19, 28, 44, 0.88);
  border: 1px solid rgba(86, 110, 146, 0.45);
  border-radius: 9px;
  padding: 8px 10px;
}
.shop-item-box.buyable {
  border-color: #36d990;
  background: rgba(15, 42, 34, 0.88);
}
.shop-item-main {
  display: flex;
  align-items: center;
  gap: 10px;
}
.shop-item-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ov-item-lg {
  width: 40px;
  height: 40px;
  border-radius: 8px;
  border: 1px solid rgba(200, 155, 60, 0.55);
  background: #0a0f18;
  flex-shrink: 0;
}
.ov-item-md {
  width: 32px;
  height: 32px;
  border-radius: 7px;
  border: 1px solid rgba(214, 72, 92, 0.65);
  background: #0a0f18;
  flex-shrink: 0;
}
.ov-item-xs {
  width: 16px;
  height: 16px;
  border-radius: 3px;
}
.shop-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.shop-item-name {
  font-size: 16px;
  font-weight: 800;
  color: #ffffff;
}
.shop-note {
  margin: 0 0 6px;
  padding: 5px 8px;
  border-left: 2px solid rgba(250, 204, 21, 0.55);
  background: rgba(250, 204, 21, 0.08);
  border-radius: 4px;
  color: rgba(253, 230, 138, 0.86);
  font-size: 11px;
  line-height: 1.45;
}

/* 流派对比卡：一行小 chips，只读提示，不参与买装推荐 */
.arch-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 2px;
  border-top: 1px dashed rgba(102, 128, 166, 0.35);
}
.arch-row-label {
  font-size: 11px;
  font-weight: 700;
  color: rgba(168, 189, 217, 0.8);
  letter-spacing: 0.5px;
}
.arch-chip {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  padding: 2px 8px;
  border: 1px solid rgba(86, 110, 146, 0.55);
  border-radius: 8px;
  background: rgba(19, 28, 44, 0.8);
  font-size: 11.5px;
  line-height: 1.5;
}
.arch-chip.best {
  border-color: rgba(234, 185, 73, 0.75);
  background: rgba(234, 185, 73, 0.12);
}
.arch-chip.thin {
  opacity: 0.72;
}
.arch-name {
  font-weight: 700;
  color: rgba(226, 232, 240, 0.9);
}
.arch-wr {
  font-weight: 800;
  color: #ffffff;
}
.arch-games {
  color: rgba(148, 163, 184, 0.85);
}
.arch-delta.up {
  color: #4ef2ab;
  font-weight: 700;
}
.arch-delta.down {
  color: #ff7386;
  font-weight: 700;
}
.arch-thin {
  color: rgba(250, 204, 21, 0.8);
  font-size: 10.5px;
}

.sample-chip {
  flex-shrink: 0;
  padding: 1px 6px;
  border: 1px solid rgba(148, 163, 184, 0.35);
  border-radius: 999px;
  color: rgba(226, 232, 240, 0.62);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
}
.buy-chip {
  font-size: 12.5px;
  font-weight: 800;
  padding: 2px 8px;
  border-radius: 6px;
  white-space: nowrap;
}
.buy-chip.ok {
  background: linear-gradient(135deg, #0d6e47, #17a368);
  border: 1px solid #4ef2ab;
  color: #ffffff;
}
.buy-chip.short {
  background: rgba(234, 185, 73, 0.2);
  border: 1px solid rgba(242, 198, 92, 0.65);
  color: #ffe38f;
}
.comp-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12.5px;
}
.comp-label {
  color: #9bb4d4;
  font-weight: 600;
}
.comp-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 6px;
  background: rgba(45, 168, 255, 0.18);
  border: 1px solid rgba(88, 196, 255, 0.58);
  color: #b8ebff;
  font-weight: 700;
}
.comp-pill.ok {
  background: rgba(23, 163, 104, 0.24);
  border-color: #4ef2ab;
  color: #bdfce0;
}
.muted-note {
  color: #8ea4c2;
}
.counter-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.counter-row {
  background: rgba(27, 22, 32, 0.86);
  border: 1px solid rgba(186, 78, 94, 0.42);
  border-radius: 9px;
  padding: 7px 10px;
  display: flex;
  align-items: center;
  gap: 9px;
}
.counter-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.counter-head {
  display: flex;
  align-items: center;
  gap: 7px;
}
.threat-badge {
  font-size: 12.5px;
  font-weight: 800;
  padding: 2px 7px;
  border-radius: 6px;
  white-space: nowrap;
}
.threat-badge.high {
  background: linear-gradient(135deg, #871c2b, #bd2c40);
  border: 1px solid #ff7d8d;
  color: #fff0f2;
}
.threat-badge.medium {
  background: rgba(214, 134, 34, 0.25);
  border: 1px solid rgba(246, 178, 86, 0.7);
  color: #ffdc9e;
}
.counter-item-name {
  font-size: 15px;
  font-weight: 800;
  color: #ffffff;
  flex: 1;
}
.counter-cost {
  font-size: 12.5px;
  font-weight: 700;
  color: #ffd98a;
}
.counter-cost.ok {
  color: #5cf2a9;
}

.cs-grid {
  display: grid;
  grid-template-columns: 1.05fr 0.95fr 1.15fr;
  gap: 12px;
}
.cs-hero-head {
  display: flex;
  align-items: center;
  gap: 10px;
}
.cs-hero-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.cs-hero-line {
  display: flex;
  align-items: center;
  gap: 7px;
}
.ov-avatar-lg {
  width: 44px;
  height: 44px;
  border-radius: 9px;
  object-fit: cover;
  border: 1.5px solid #d9a944;
  flex-shrink: 0;
}
.ov-avatar-sm {
  width: 26px;
  height: 26px;
  border-radius: 6px;
  object-fit: cover;
  border: 1px solid rgba(200, 155, 60, 0.5);
  flex-shrink: 0;
}
.ov-avatar-xs {
  width: 18px;
  height: 18px;
  border-radius: 4px;
  object-fit: cover;
}
.ov-spell-pair {
  display: flex;
  gap: 4px;
}
.ov-spell-icon {
  width: 20px;
  height: 20px;
  border-radius: 4px;
  border: 1px solid rgba(200, 155, 60, 0.5);
}
.cs-wr {
  font-size: 15.5px;
  font-weight: 800;
  color: #5cf2a9;
  font-variant-numeric: tabular-nums;
}
.cs-rk {
  font-size: 12.5px;
  color: #9bb4d4;
  font-weight: 700;
}
.tier-pill {
  font-size: 12.5px;
  font-weight: 900;
  padding: 2px 7px;
  border-radius: 6px;
}
.tier-pill.sm {
  font-size: 11px;
  padding: 1px 6px;
}
.t-Sp {
  background: linear-gradient(135deg, #c77b16, #f4c654);
  color: #1b1102;
}
.t-S {
  background: linear-gradient(135deg, #6b2496, #b94be0);
  color: #fff;
}
.t-A {
  background: linear-gradient(135deg, #164980, #236ec2);
  color: #eef7ff;
}
.t-B {
  background: #2c3a4f;
  color: #c8d8ed;
}
.t-C {
  background: #47252d;
  color: #ffb8c2;
}
.bal-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.bal-pill {
  font-size: 12px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 5px;
}
.bal-pill.sm {
  font-size: 10.5px;
  padding: 1px 5px;
}
.bal-pill.buff {
  background: rgba(23, 163, 104, 0.24);
  border: 1px solid #4ef2ab;
  color: #a8ffd6;
}
.bal-pill.nerf {
  background: rgba(214, 52, 74, 0.24);
  border: 1px solid #ff7d8d;
  color: #ffc2ca;
}
.bal-pill.neutral {
  background: rgba(114, 134, 164, 0.16);
  border: 1px solid rgba(114, 134, 164, 0.42);
  color: #b4c6de;
}
.spell-row {
  font-size: 13px;
  display: flex;
  align-items: center;
  gap: 6px;
}
.spell-status {
  font-weight: 700;
  color: #ffe08c;
}
.spell-status.ok {
  color: #6ef0ad;
}
.comp-summary {
  font-size: 15px;
  font-weight: 800;
  color: #6ef0ad;
}
.comp-summary.warn {
  color: #ffd07a;
}
.comp-counts {
  display: flex;
  gap: 10px;
  font-size: 12.5px;
  color: #b9cde6;
  font-weight: 600;
}
.team-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.team-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  padding: 2px 7px;
  border-radius: 6px;
  background: rgba(25, 36, 54, 0.9);
  border: 1px solid rgba(90, 114, 148, 0.42);
  color: #dce8f8;
}
.team-chip b {
  color: #6ef0ad;
}
.bench-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.bench-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 8px;
  border-radius: 7px;
  background: rgba(21, 30, 46, 0.88);
  border: 1px solid rgba(86, 110, 146, 0.38);
}
.bench-name {
  font-size: 14.5px;
  font-weight: 800;
  color: #ffffff;
  flex: 1;
}
.bench-wr {
  font-size: 13.5px;
  font-weight: 800;
  color: #5cf2a9;
  font-variant-numeric: tabular-nums;
}
.fit-pill {
  font-size: 11px;
  font-weight: 800;
  padding: 1px 6px;
  border-radius: 5px;
  background: rgba(45, 168, 255, 0.22);
  border: 1px solid #58c4ff;
  color: #a6e6ff;
}
.pick-row {
  margin-top: 2px;
  display: flex;
  justify-content: flex-end;
}
.pick-btn {
  padding: 3px 9px;
  font-size: 11.5px;
  font-weight: 700;
  border-radius: 6px;
  border: 1px solid rgba(130, 162, 209, 0.45);
  background: rgba(24, 34, 52, 0.92);
  color: #bfd4ef;
  cursor: pointer;
}
.pick-btn:hover {
  border-color: #d9a944;
  color: #ffe399;
}
.pick-btn.picked {
  background: linear-gradient(135deg, rgba(111, 44, 156, 0.48), rgba(200, 155, 60, 0.35));
  border-color: #ebc25d;
  color: #fff2be;
}
.shop-aug-hint {
  color: #e6c6ff;
  font-weight: 600;
}
.shop-item-box.synergy {
  border-color: rgba(186, 114, 245, 0.85);
  background: linear-gradient(180deg, rgba(35, 22, 54, 0.92), rgba(20, 26, 44, 0.9));
}
.shop-item-box.synergy.buyable {
  border-color: #4ef2ab;
}
.shop-name-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.synergy-pill {
  font-size: 11px;
  font-weight: 800;
  padding: 1px 6px;
  border-radius: 5px;
  background: linear-gradient(135deg, #6d28a3, #c89b3c);
  border: 1px solid #f0cb6e;
  color: #fff8df;
  white-space: nowrap;
}
.synergy-reason {
  font-size: 12px;
  color: #dfc3ff;
  font-weight: 600;
}
</style>
