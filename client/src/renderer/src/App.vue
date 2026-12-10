<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type {
  AiCoachConfig,
  AppDiagnostics,
  AugmentCatalogRow,
  CatalogHeroRow,
  CloudGameDetail,
  DamageFieldProbe,
  HeroCatalogSummary,
  HistoryOverviewPayload,
  MatchPlayerDigest,
  MatchRecord,
  PlayerProfilePayload,
  UpdateCheckResult
} from '../../shared/types'
import DataPage from './components/DataPage.vue'
import HistoryPage from './components/HistoryPage.vue'
import LiveMatchPage from './components/LiveMatchPage.vue'
import OverviewPage from './components/OverviewPage.vue'
import SettingsPage from './components/SettingsPage.vue'

type PageKey = 'overview' | 'data' | 'history' | 'live' | 'settings'

const PAGE_META: Array<{ key: PageKey; num: string; label: string }> = [
  { key: 'overview', num: '01', label: '总览' },
  { key: 'data', num: '02', label: '数据' },
  { key: 'history', num: '03', label: '战绩' },
  { key: 'live', num: '04', label: '对局' },
  { key: 'settings', num: '05', label: '设置' }
]

const activePage = ref<PageKey>('overview')
// 与 main.ts 的首帧注入保持一致；onMounted 里 applyThemeAttr 会再次写同一个值，不会闪
const theme = ref<'light' | 'dark'>(
  document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
)

const diag = ref<AppDiagnostics | null>(null)
const catalog = ref<CatalogHeroRow[]>([])
const augmentCatalog = ref<AugmentCatalogRow[]>([])
const selectedHeroId = ref<string>('157')
const heroDetail = ref<HeroCatalogSummary | null>(null)
const dataDetailOpen = ref(false)
const lastAutoLockedHeroId = ref<string | null>(null)

const historyOverview = ref<HistoryOverviewPayload | null>(null)
const selectedMatchId = ref<string | null>(null)
const selfProfile = ref<PlayerProfilePayload | null>(null)

const aiConfigForm = ref<AiCoachConfig>({
  apiBaseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat'
})
const macroAiReport = ref('')

const syncBusy = ref(false)
const updateBusy = ref(false)
const updateResult = ref<UpdateCheckResult | null>(null)
const damageProbe = ref<DamageFieldProbe | null>(null)
const damageProbeBusy = ref(false)
const aiBusy = ref(false)
const profileBusy = ref(false)
const detailBusy = ref(false)
const profileStack = ref<PlayerProfilePayload[]>([])
const activeCloudDetail = ref<CloudGameDetail | null>(null)

const notice = ref('')
let noticeTimer: ReturnType<typeof setTimeout> | null = null
const brokenImgs = ref<Record<string, boolean>>({})

let unsubDiag: (() => void) | null = null
let unsubNotice: (() => void) | null = null
let unsubHistory: (() => void) | null = null

const currentMeta = computed(() => PAGE_META.find((p) => p.key === activePage.value) ?? PAGE_META[0])

const isLiveMatchActive = computed(() => {
  return Boolean(diag.value?.champSelectAdvice?.visible || diag.value?.live?.state === 'in_kiwi')
})

function showNotice(msg: string): void {
  notice.value = msg
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    if (notice.value === msg) notice.value = ''
  }, 5500)
}

function applyThemeAttr(t: 'light' | 'dark'): void {
  document.documentElement.setAttribute('data-theme', t)
}

watch(theme, (val) => {
  applyThemeAttr(val)
})

async function setTheme(next: 'light' | 'dark'): Promise<void> {
  theme.value = next
  const updated = await window.hexApi.updateUiSettings({ theme: next })
  if (diag.value) {
    diag.value = { ...diag.value, uiSettings: updated }
  }
}

function toggleTheme(): void {
  void setTheme(theme.value === 'light' ? 'dark' : 'light')
}

function handleImgBroken(key: string): void {
  if (!brokenImgs.value[key]) {
    brokenImgs.value = { ...brokenImgs.value, [key]: true }
  }
}

async function selectHero(heroId: string, openDetail = false): Promise<void> {
  selectedHeroId.value = heroId
  heroDetail.value = await window.hexApi.getHeroDetail(heroId)
  if (openDetail) dataDetailOpen.value = true
}

async function refreshSelfProfile(): Promise<void> {
  if (!diag.value?.lcu?.connected) return
  try {
    const res = await window.hexApi.getSelfProfile()
    if (res.ok) {
      selfProfile.value = res
    }
  } catch {
    // Non-fatal
  }
}

async function refreshAll(): Promise<void> {
  const [nextDiag, nextHistory] = await Promise.all([
    window.hexApi.getDiagnostics(),
    window.hexApi.getHistoryOverview()
  ])
  diag.value = nextDiag
  historyOverview.value = nextHistory
  if (nextDiag.uiSettings.theme === 'dark' || nextDiag.uiSettings.theme === 'light') {
    theme.value = nextDiag.uiSettings.theme
  }
  if (nextDiag.lcu.connected) {
    await refreshSelfProfile()
  }
}

async function handleProbeDamageFields(): Promise<void> {
  if (damageProbeBusy.value) return
  damageProbeBusy.value = true
  try {
    const res = await window.hexApi.probeDamageFields()
    damageProbe.value = res
    showNotice(
      res.ok
        ? res.hasPhysical && res.hasMagic
          ? '接口提供伤害分项：本地实测可以启用'
          : '接口不含伤害分项：本地实测应停用'
        : res.error ?? '体检失败'
    )
  } finally {
    damageProbeBusy.value = false
  }
}

async function handleSyncCloud(): Promise<void> {
  syncBusy.value = true
  try {
    const res = await window.hexApi.syncCloudHistory()
    if (res.overview) {
      historyOverview.value = res.overview
      if (!selectedMatchId.value && res.overview.records.length > 0) {
        selectedMatchId.value = res.overview.records[0].id
      }
    }
    showNotice(res.message)
    if (res.ok) {
      void refreshSelfProfile()
    }
  } finally {
    syncBusy.value = false
  }
}

async function handleSeedSample(): Promise<void> {
  historyOverview.value = await window.hexApi.seedSampleMatch()
  selectedMatchId.value = historyOverview.value.records[0]?.id ?? null
  activePage.value = 'history'
  showNotice('已生成 1 局示例复盘，可体验评分、十人列表与 AI Prompt')
}

async function handleToggleResult(match: MatchRecord, explicit?: MatchRecord['result']): Promise<void> {
  const next: MatchRecord['result'] =
    explicit ?? (match.result === 'win' ? 'loss' : match.result === 'loss' ? 'unknown' : 'win')
  historyOverview.value = await window.hexApi.setMatchResult(match.id, next)
}

async function handleDeleteMatch(matchId: string): Promise<void> {
  historyOverview.value = await window.hexApi.deleteMatchRecord(matchId)
  if (selectedMatchId.value === matchId) {
    selectedMatchId.value = historyOverview.value.records[0]?.id ?? null
  }
}

async function handleCopyPrompt(scope: 'single' | 'recent', matchId?: string): Promise<void> {
  const res = await window.hexApi.buildReviewPrompt(scope, matchId)
  if (!res.prompt) {
    showNotice('当前没有足够数据可生成复盘 Prompt')
    return
  }
  await navigator.clipboard.writeText(res.prompt)
  showNotice(scope === 'single' ? '已复制本局结构化 Prompt（无隐私ID），可直接粘贴给任意 AI' : '已复制个人近期战绩 Prompt')
}

async function handleRunAiReview(scope: 'single' | 'recent', matchId?: string): Promise<void> {
  aiBusy.value = true
  try {
    const res = await window.hexApi.runAiReview(scope, matchId)
    if (!res.ok) {
      showNotice(res.error || 'AI 复盘失败')
      return
    }
    if (res.overview) historyOverview.value = res.overview
    if (scope === 'recent' && res.content) {
      macroAiReport.value = res.content
    }
    showNotice('AI 教练复盘分析已完成')
  } finally {
    aiBusy.value = false
  }
}

async function openPlayerProfile(queryArgs: { puuid?: string; name?: string }): Promise<void> {
  if (!queryArgs.puuid && !queryArgs.name) return
  profileBusy.value = true
  activeCloudDetail.value = null
  try {
    const res = await window.hexApi.getPlayerProfile(queryArgs)
    if (!res.ok) {
      showNotice(res.error || '查询召唤师战绩失败')
      return
    }
    profileStack.value = [...profileStack.value, res]
  } finally {
    profileBusy.value = false
  }
}

function handleOpenDigestPlayer(p: MatchPlayerDigest): void {
  if (p.puuid) {
    void openPlayerProfile({ puuid: p.puuid })
  } else if (p.playerName) {
    void openPlayerProfile({ name: p.playerName })
  } else {
    showNotice('该对局记录未包含该玩家的云端召唤师信息')
  }
}

async function handleOpenCloudGame(gameId: number): Promise<void> {
  if (activeCloudDetail.value?.gameId === gameId) {
    activeCloudDetail.value = null
    return
  }
  detailBusy.value = true
  try {
    const res = await window.hexApi.getCloudGameDetail(gameId)
    if (!res.ok || !res.detail) {
      showNotice(res.error || '获取对局 10 人详情失败')
      return
    }
    activeCloudDetail.value = res.detail
  } finally {
    detailBusy.value = false
  }
}

async function handleSaveAiConfig(cfg: AiCoachConfig): Promise<void> {
  aiConfigForm.value = await window.hexApi.saveAiConfig(cfg)
  showNotice('AI 接口配置已保存到本地（Key 不会写入日志）')
}

function handleOpenMatchFromOverview(matchId: string): void {
  profileStack.value = []
  selectedMatchId.value = matchId
  activePage.value = 'history'
}

function handleOpenHeroFromOverview(heroId: string): void {
  activePage.value = 'data'
  void selectHero(heroId, true)
}

function handleInspectPlayerFromLive(playerName: string): void {
  activePage.value = 'history'
  void openPlayerProfile({ name: playerName })
}

function handleNavigate(page: PageKey): void {
  activePage.value = page
}

async function handleUpdateOpacity(val: number): Promise<void> {
  const next = await window.hexApi.updateUiSettings({ overlayOpacity: val })
  if (diag.value) diag.value = { ...diag.value, uiSettings: next }
}

async function handleUpdateScale(val: number): Promise<void> {
  const next = await window.hexApi.updateUiSettings({ overlayScale: val })
  if (diag.value) diag.value = { ...diag.value, uiSettings: next }
}

async function handleSimulateOverlay(slotCount: 3 | 4, heroId?: string): Promise<void> {
  await window.hexApi.simulateOverlay(slotCount, heroId || selectedHeroId.value)
}

async function handleSimulateShop(heroId?: string): Promise<void> {
  await window.hexApi.simulateShopOverlay(heroId || selectedHeroId.value)
}

async function handleSimulateChampSelect(): Promise<void> {
  await window.hexApi.simulateChampSelectOverlay(selectedHeroId.value)
}

async function handleHideOverlay(): Promise<void> {
  await window.hexApi.hideOverlay()
}

async function handleToggleMinimal(): Promise<void> {
  await window.hexApi.toggleMinimalOverlay()
}

async function handleManualRecognize(): Promise<void> {
  await window.hexApi.manualRecognize()
}

async function handleOpenCalibration(): Promise<void> {
  const res = await window.hexApi.openCalibration()
  if (!res.ok && res.message) showNotice(res.message)
}

async function handleTestOfflineImage(): Promise<void> {
  const res = await window.hexApi.recognizeOfflineImage(selectedHeroId.value)
  if (res.message) showNotice(res.message)
}

async function handleToggleAugment(augmentId: string, round: number): Promise<void> {
  await window.hexApi.toggleSelectedAugment(augmentId, round)
}

async function handleClearAugments(): Promise<void> {
  await window.hexApi.clearSelectedAugments()
}

async function handleOpenLogsDir(): Promise<void> {
  await window.hexApi.openLogsDir()
}

async function handleCheckUpdates(): Promise<void> {
  if (updateBusy.value) return
  updateBusy.value = true
  try {
    const res = await window.hexApi.checkUpdates()
    updateResult.value = res
    showNotice(res.message)
    if (res.dataUpdated) {
      const [nextDiag, nextCat, nextAugs] = await Promise.all([
        window.hexApi.getDiagnostics(),
        window.hexApi.getCatalogIndex(),
        window.hexApi.getAugmentIndex()
      ])
      diag.value = nextDiag
      catalog.value = nextCat
      augmentCatalog.value = nextAugs
      if (selectedHeroId.value) {
        heroDetail.value = await window.hexApi.getHeroDetail(selectedHeroId.value)
      }
    }
  } finally {
    updateBusy.value = false
  }
}

async function handleSaveUpdateConfig(manifestUrl: string): Promise<void> {
  const res = await window.hexApi.saveUpdateConfig({ manifestUrl })
  if (!res.ok) {
    showNotice(res.error || '保存更新源失败')
    return
  }
  if (diag.value) {
    diag.value = { ...diag.value, updateManifestUrl: res.manifestUrl }
  }
  showNotice(res.manifestUrl ? '更新源地址已保存，现在可点击「检查更新」' : '已清空更新源地址')
}

async function handleOpenDownloadUrl(url: string): Promise<void> {
  const res = await window.hexApi.openDownloadUrl(url)
  if (!res.ok) {
    showNotice(res.error || '打开下载链接失败')
  }
}

function minimizeWin(): void {
  window.hexApi.minimizeWindow()
}

function toggleMaximizeWin(): void {
  window.hexApi.toggleMaximizeWindow()
}

function closeWinToTray(): void {
  window.hexApi.closeWindowToTray()
}

async function handleQuitApp(): Promise<void> {
  await window.hexApi.quitApp()
}

onMounted(async () => {
  applyThemeAttr(theme.value)
  const [d, cat, augs, hist, aiCfg] = await Promise.all([
    window.hexApi.getDiagnostics(),
    window.hexApi.getCatalogIndex(),
    window.hexApi.getAugmentIndex(),
    window.hexApi.getHistoryOverview(),
    window.hexApi.getAiConfig()
  ])
  diag.value = d
  catalog.value = cat
  augmentCatalog.value = augs
  historyOverview.value = hist
  aiConfigForm.value = aiCfg
  if (d.lastUpdateCheck !== undefined) {
    updateResult.value = d.lastUpdateCheck
  }
  if (d.uiSettings.theme === 'dark' || d.uiSettings.theme === 'light') {
    theme.value = d.uiSettings.theme
  }
  if (hist.records.length > 0) {
    selectedMatchId.value = hist.records[0].id
  }

  const initialHero = d.activeHeroId || cat[0]?.id || '157'
  await selectHero(initialHero, false)
  if (d.lcu.connected) {
    void refreshSelfProfile()
  }

  unsubDiag = window.hexApi.onDiagUpdate((next) => {
    const wasConnected = Boolean(diag.value?.lcu?.connected)
    diag.value = next
    if (!wasConnected && next.lcu.connected) {
      void refreshSelfProfile()
    }
    if (next.activeHeroId && next.activeHeroId !== lastAutoLockedHeroId.value) {
      lastAutoLockedHeroId.value = next.activeHeroId
      void selectHero(next.activeHeroId, false)
    }
  })
  unsubNotice = window.hexApi.onDiagNotice((msg) => {
    showNotice(msg)
  })
  unsubHistory = window.hexApi.onHistoryUpdated((nextHist) => {
    historyOverview.value = nextHist
    if (!selectedMatchId.value && nextHist.records.length > 0) {
      selectedMatchId.value = nextHist.records[0].id
    }
  })
})

onUnmounted(() => {
  unsubDiag?.()
  unsubNotice?.()
  unsubHistory?.()
  if (noticeTimer) clearTimeout(noticeTimer)
})
</script>

<template>
  <div class="ed-shell">
    <!-- Left Fixed Narrow Sidebar -->
    <aside class="ed-sidebar">
      <div>
        <div class="ed-brand">
          <svg class="ed-brand-mark" viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path
              d="M14 2.2L24.2 8.1V19.9L14 25.8L3.8 19.9V8.1L14 2.2Z"
              stroke="currentColor"
              stroke-width="1.8"
            />
            <path d="M14 7.5L19.6 10.75V17.25L14 20.5L8.4 17.25V10.75L14 7.5Z" stroke="currentColor" stroke-width="1.4" />
            <circle cx="14" cy="14" r="2" fill="currentColor" />
          </svg>
          <div>
            <div class="ed-brand-title">HexAram</div>
            <div class="ed-brand-sub">v{{ diag?.clientVersion || '0.1.0' }} · 数据 {{ diag?.bundlePatch || '16.23' }}</div>
          </div>
        </div>

        <div class="ed-nav-group-label">工作台</div>
        <nav class="ed-nav-list">
          <button
            v-for="item in PAGE_META"
            :key="item.key"
            class="ed-nav-item"
            :class="{ active: activePage === item.key }"
            @click="activePage = item.key"
          >
            <span class="ed-nav-num">{{ item.num }}</span>
            <span>{{ item.label }}</span>
            <span v-if="item.key === 'live' && isLiveMatchActive" class="ed-live-dot" />
          </button>
        </nav>
      </div>

      <div class="ed-sidebar-foot">
        <div class="ed-sidebar-foot-title">
          <span>本地只读</span>
          <span class="ed-sidebar-foot-tag">开源免费</span>
        </div>
        <div class="ed-sidebar-foot-sub">零内存读写 · 零注入 · 零付费</div>
      </div>
    </aside>

    <!-- Main Right Column -->
    <div class="ed-main-col">
      <!-- Top Minimalist Frameless Titlebar -->
      <header class="ed-titlebar">
        <div class="ed-breadcrumb">海克斯助手 · {{ currentMeta.label }}</div>
        <div class="ed-win-actions">
          <button
            class="ed-win-btn"
            :title="theme === 'light' ? '切换曜石暗色' : '切换宣纸浅色'"
            @click="toggleTheme"
          >
            {{ theme === 'light' ? '☾' : '☀' }}
          </button>
          <button class="ed-win-btn" title="刷新状态与战绩" @click="refreshAll">↻</button>
          <button class="ed-win-btn" title="最小化" @click="minimizeWin">—</button>
          <button class="ed-win-btn" title="最大化 / 还原" @click="toggleMaximizeWin">□</button>
          <button class="ed-win-btn close" title="最小化到系统托盘（彻底退出请到 设置）" @click="closeWinToTray">×</button>
        </div>
      </header>

      <!-- Transient Toast Notice -->
      <div v-if="notice" class="ed-toast">
        <span>{{ notice }}</span>
        <button class="ed-btn sm" @click="notice = ''">知道了</button>
      </div>

      <!-- Page Body -->
      <main class="ed-content">
        <OverviewPage
          v-if="activePage === 'overview'"
          :diag="diag"
          :history="historyOverview"
          :self-profile="selfProfile"
          :catalog="catalog"
          :sync-busy="syncBusy"
          :broken-imgs="brokenImgs"
          @refresh="refreshAll"
          @sync-cloud="handleSyncCloud"
          @probe-damage-fields="handleProbeDamageFields"
          @seed-sample="handleSeedSample"
          @open-match="handleOpenMatchFromOverview"
          @open-hero="handleOpenHeroFromOverview"
          @navigate="handleNavigate"
          @img-broken="handleImgBroken"
        />

        <DataPage
          v-else-if="activePage === 'data'"
          :diag="diag"
          :catalog="catalog"
          :augment-catalog="augmentCatalog"
          :selected-hero-id="selectedHeroId"
          :hero-detail="heroDetail"
          :detail-open="dataDetailOpen"
          :broken-imgs="brokenImgs"
          @select-hero="(hid) => selectHero(hid, true)"
          @close-hero-detail="dataDetailOpen = false"
          @simulate-overlay="(cnt, hid) => handleSimulateOverlay(cnt, hid)"
          @simulate-shop="(hid) => handleSimulateShop(hid)"
          @img-broken="handleImgBroken"
        />

        <HistoryPage
          v-else-if="activePage === 'history'"
          :diag="diag"
          :history="historyOverview"
          :self-profile="selfProfile"
          :selected-match-id="selectedMatchId"
          :profile-stack="profileStack"
          :active-cloud-detail="activeCloudDetail"
          :sync-busy="syncBusy"
          :ai-busy="aiBusy"
          :profile-busy="profileBusy"
          :detail-busy="detailBusy"
          :macro-ai-report="macroAiReport"
          :broken-imgs="brokenImgs"
          @select-match="(id) => (selectedMatchId = id || null)"
          @toggle-result="handleToggleResult"
          @delete-match="handleDeleteMatch"
          @seed-sample="handleSeedSample"
          @sync-cloud="handleSyncCloud"
          @copy-prompt="handleCopyPrompt"
          @run-ai-review="handleRunAiReview"
          @search-player="(name) => openPlayerProfile({ name })"
          @open-digest-player="handleOpenDigestPlayer"
          @pop-profile="profileStack = profileStack.slice(0, -1)"
          @clear-profile-stack="profileStack = []"
          @open-cloud-game="handleOpenCloudGame"
          @open-ai-settings="activePage = 'settings'"
          @img-broken="handleImgBroken"
        />

        <LiveMatchPage
          v-else-if="activePage === 'live'"
          :diag="diag"
          :catalog="catalog"
          :broken-imgs="brokenImgs"
          @manual-recognize="handleManualRecognize"
          @toggle-augment="handleToggleAugment"
          @clear-augments="handleClearAugments"
          @simulate-overlay="(cnt) => handleSimulateOverlay(cnt)"
          @simulate-shop="handleSimulateShop()"
          @simulate-champ-select="handleSimulateChampSelect"
          @inspect-player-name="handleInspectPlayerFromLive"
          @img-broken="handleImgBroken"
        />

        <SettingsPage
          v-else
          :diag="diag"
          :history="historyOverview"
          :ai-config="aiConfigForm"
          :sync-busy="syncBusy"
          :update-busy="updateBusy"
          :update-result="updateResult"
          :damage-probe="damageProbe"
          :damage-probe-busy="damageProbeBusy"
          :theme="theme"
          @simulate-overlay="(cnt) => handleSimulateOverlay(cnt)"
          @simulate-shop="handleSimulateShop()"
          @simulate-champ-select="handleSimulateChampSelect"
          @hide-overlay="handleHideOverlay"
          @toggle-minimal="handleToggleMinimal"
          @open-calibration="handleOpenCalibration"
          @test-offline-image="handleTestOfflineImage"
          @update-opacity="handleUpdateOpacity"
          @update-scale="handleUpdateScale"
          @set-theme="setTheme"
          @save-ai-config="handleSaveAiConfig"
          @sync-cloud="handleSyncCloud"
          @probe-damage-fields="handleProbeDamageFields"
          @check-updates="handleCheckUpdates"
          @save-update-config="handleSaveUpdateConfig"
          @open-download-url="handleOpenDownloadUrl"
          @seed-sample="handleSeedSample"
          @open-logs-dir="handleOpenLogsDir"
          @quit-app="handleQuitApp"
        />
      </main>

      <!-- Bottom Minimalist Status Bar -->
      <footer class="ed-statusbar">
        <div class="ed-status-left">
          <span>HEXARAM v{{ diag?.clientVersion || '0.1.0' }}</span>
          <span class="ed-status-pill">
            <span class="ed-dot" :class="diag?.lcu?.connected ? 'ok' : diag?.lcu?.elevationBlocked ? 'warn' : 'err'" />
            <span>客户端 {{ diag?.lcu?.connected ? '已连接' : diag?.lcu?.elevationBlocked ? '高权限' : '未连接' }}</span>
          </span>
          <span class="ed-status-pill">
            <span class="ed-dot" :class="diag?.ocr?.ready ? 'ok' : 'warn'" />
            <span>识别 {{ diag?.ocr?.ready ? '已就绪' : '初始化中' }}</span>
          </span>
          <span class="ed-status-pill">
            <span class="ed-dot" :class="diag?.live?.state === 'in_kiwi' ? 'ok' : 'muted'" />
            <span>{{ diag?.live?.state === 'in_kiwi' ? '对局已接入' : '浮窗就绪 (F7)' }}</span>
          </span>
        </div>

        <div class="ed-status-right">
          <span v-if="diag && diag.hotkeyConflicts.length > 0" class="ed-hotkey-warn">
            {{ diag.hotkeyConflicts[0] }}（可直接点浮窗「↻ 重扫」）
          </span>
          <span class="mono-num">PAGE {{ currentMeta.num }} / 05 · {{ currentMeta.label }}</span>
        </div>
      </footer>
    </div>
  </div>
</template>
