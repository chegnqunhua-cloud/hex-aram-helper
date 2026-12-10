<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type {
  AiCoachConfig,
  AppDiagnostics,
  DamageFieldProbe,
  HistoryOverviewPayload,
  UpdateCheckResult
} from '../../../shared/types'

const props = defineProps<{
  diag: AppDiagnostics | null
  damageProbe?: DamageFieldProbe | null
  damageProbeBusy?: boolean
  history: HistoryOverviewPayload | null
  aiConfig: AiCoachConfig
  syncBusy: boolean
  updateBusy?: boolean
  updateResult?: UpdateCheckResult | null
  theme: 'light' | 'dark'
}>()

const emit = defineEmits<{
  (e: 'simulateOverlay', slotCount: 3 | 4): void
  (e: 'simulateShop'): void
  (e: 'simulateChampSelect'): void
  (e: 'hideOverlay'): void
  (e: 'toggleMinimal'): void
  (e: 'openCalibration'): void
  (e: 'testOfflineImage'): void
  (e: 'updateOpacity', val: number): void
  (e: 'updateScale', val: number): void
  (e: 'setTheme', theme: 'light' | 'dark'): void
  (e: 'saveAiConfig', cfg: AiCoachConfig): void
  (e: 'syncCloud'): void
  (e: 'probeDamageFields'): void
  (e: 'checkUpdates'): void
  (e: 'saveUpdateConfig', manifestUrl: string): void
  (e: 'openDownloadUrl', url: string): void
  (e: 'seedSample'): void
  (e: 'openLogsDir'): void
  (e: 'quitApp'): void
}>()

const rulesStateText = computed(() => {
  const state = props.diag?.rulesState
  const ver = props.diag?.rulesVersion
  if (state === 'ok') return `已加载 v${ver ?? '-'}`
  if (state === 'missing') return '未随包提供（退回兜底判定）'
  if (state === 'patch_mismatch') return `版本不一致 v${ver ?? '-'}（已停用）`
  if (state === 'sha_mismatch') return '校验失败（已停用）'
  if (state === 'read_error') return '读取失败（已降级）'
  return '待检查'
})

const updateTone = computed(() => {
  const r = props.updateResult
  if (!r) return 'muted'
  if (!r.ok) return r.status === 'not_configured' ? 'gold' : 'red'
  if (r.status === 'client_required' || r.status === 'client_update_available') return 'gold'
  return 'pine'
})

const rewriteRateText = computed(() => {
  const m = props.diag?.advisorMetrics
  if (!m || m.adviceShown === 0) return '尚无推荐记录'
  if (m.rewriteRate === null) return `${m.counterRewriteCount} / ${m.adviceShown}`
  return `${m.counterRewriteCount} / ${m.adviceShown}（${(m.rewriteRate * 100).toFixed(1)}%）`
})

const liveAugmentRead = computed(() => {
  const live = props.diag?.live
  if (!live || live.state !== 'in_kiwi') return null
  const detected = live.detectedAugmentIds?.length ?? 0
  return {
    detected,
    picked: props.diag?.selectedAugments.length ?? 0,
    tone: detected > 0 ? 'pine' : 'gold',
    text: detected > 0 ? `直读 ${detected} 张（已并入 ${props.diag?.selectedAugments.length ?? 0} 张）` : '局内未读到强化字段'
  }
})

const probeVerdict = computed(() => {
  const p = props.damageProbe
  if (!p) return null
  if (!p.ok) return { tone: 'red' as const, text: p.error ?? '体检失败' }
  if (p.hasPhysical && p.hasMagic)
    return { tone: 'pine' as const, text: `提供分项（物 ${p.physicalSample ?? '-'} / 法 ${p.magicSample ?? '-'}）` }
  return { tone: 'gold' as const, text: `不含伤害分项，stats 共 ${p.keys.length} 个键` }
})

const subTab = ref<'general' | 'ai_data' | 'diag'>('general')

const formBaseUrl = ref(props.aiConfig.apiBaseUrl)
const formApiKey = ref(props.aiConfig.apiKey)
const formModel = ref(props.aiConfig.model)
const formManifestUrl = ref(props.diag?.updateManifestUrl ?? '')

watch(
  () => props.diag?.updateManifestUrl,
  (val) => {
    formManifestUrl.value = val ?? ''
  }
)

watch(
  () => props.aiConfig,
  (val) => {
    formBaseUrl.value = val.apiBaseUrl
    formApiKey.value = val.apiKey
    formModel.value = val.model
  },
  { deep: true }
)

function applyPreset(preset: 'deepseek' | 'openai' | 'gemini' | 'ollama'): void {
  if (preset === 'deepseek') {
    formBaseUrl.value = 'https://api.deepseek.com/v1'
    formModel.value = 'deepseek-chat'
  } else if (preset === 'openai') {
    formBaseUrl.value = 'https://api.openai.com/v1'
    formModel.value = 'gpt-4o-mini'
  } else if (preset === 'gemini') {
    formBaseUrl.value = 'https://generativelanguage.googleapis.com/v1beta/openai'
    formModel.value = 'gemini-2.5-flash'
  } else {
    formBaseUrl.value = 'http://127.0.0.1:11434/v1'
    formModel.value = 'qwen2.5:14b'
  }
}

function submitAiForm(): void {
  emit('saveAiConfig', {
    apiBaseUrl: formBaseUrl.value.trim(),
    apiKey: formApiKey.value.trim(),
    model: formModel.value.trim()
  })
}
</script>

<template>
  <div class="st-wrap">
    <!-- Top Header -->
    <div class="st-header">
      <div>
        <h1 class="ed-page-title">设置</h1>
        <div class="st-sub ed-page-meta">
          HEXARAM · 本机控制台 — 客户端 v{{ diag?.clientVersion || '0.1.0' }} · 数据 {{ diag?.bundlePatch || '—' }} · 浮窗热键 F7 / 识卡 F8 / 极简 F9
        </div>
      </div>
    </div>

    <!-- Top Overlay Simulation Banner -->
    <section class="ed-card st-preview-bar">
      <div class="st-pv-info">
        <strong>局内面板预览</strong>
        <span>不用进游戏，先预览各阶段悬浮窗样子，调整好透明度与缩放倍率</span>
      </div>
      <div class="st-pv-actions">
        <button class="ed-btn sm" @click="emit('simulateOverlay', 3)">模拟 3 卡</button>
        <button class="ed-btn sm" @click="emit('simulateOverlay', 4)">模拟 4 卡</button>
        <button class="ed-btn sm" @click="emit('simulateShop')">模拟买装条</button>
        <button class="ed-btn sm" @click="emit('simulateChampSelect')">模拟选人窗</button>
        <button class="ed-btn sm primary" @click="emit('hideOverlay')">隐藏浮窗 (F7)</button>
      </div>
    </section>

    <!-- 3 Underlined Sub-Tabs -->
    <div class="ed-utabs">
      <button class="ed-utab" :class="{ active: subTab === 'general' }" @click="subTab = 'general'">
        <div class="ed-utab-title">01 常用设置</div>
        <div class="ed-utab-sub">主题 · 浮窗外观 · 识卡校准 · 托盘退出</div>
      </button>
      <button class="ed-utab" :class="{ active: subTab === 'ai_data' }" @click="subTab = 'ai_data'">
        <div class="ed-utab-title">02 AI 与数据</div>
        <div class="ed-utab-sub">模型接口 · 离线数据包 · 2000 局战绩账本</div>
      </button>
      <button class="ed-utab" :class="{ active: subTab === 'diag' }" @click="subTab = 'diag'">
        <div class="ed-utab-title">03 排障与状态</div>
        <div class="ed-utab-sub">客户端权限 · 识别引擎 · 热键冲突 · 日志</div>
      </button>
    </div>

    <!-- Sub-Tab 1: General Settings -->
    <div v-if="subTab === 'general'" class="st-grid-2">
      <section class="ed-card st-card">
        <div class="st-card-title">界面主题与局内浮窗</div>

        <div class="st-field">
          <div class="st-field-label">
            <span>主界面色彩模式</span>
            <span class="st-hint">局内浮窗固定保持暗金低反光，不刺眼</span>
          </div>
          <div class="ed-seg">
            <button class="ed-seg-btn" :class="{ active: theme === 'light' }" @click="emit('setTheme', 'light')">
              宣纸水墨浅色
            </button>
            <button class="ed-seg-btn" :class="{ active: theme === 'dark' }" @click="emit('setTheme', 'dark')">
              曜石黑金暗色
            </button>
          </div>
        </div>

        <div class="st-field">
          <div class="st-field-label">
            <span>浮窗不透明度</span>
            <strong class="mono-num">{{ Math.round((diag?.uiSettings.overlayOpacity ?? 0.96) * 100) }}%</strong>
          </div>
          <input
            type="range"
            min="0.72"
            max="1"
            step="0.02"
            :value="diag?.uiSettings.overlayOpacity ?? 0.96"
            @input="emit('updateOpacity', Number(($event.target as HTMLInputElement).value))"
          />
        </div>

        <div class="st-field">
          <div class="st-field-label">
            <span>浮窗缩放比例</span>
            <strong class="mono-num">{{ Math.round((diag?.uiSettings.overlayScale ?? 1) * 100) }}%</strong>
          </div>
          <input
            type="range"
            min="0.85"
            max="1.15"
            step="0.05"
            :value="diag?.uiSettings.overlayScale ?? 1"
            @input="emit('updateScale', Number(($event.target as HTMLInputElement).value))"
          />
        </div>

        <div class="st-btn-row">
          <button class="ed-btn sm" @click="emit('toggleMinimal')">切换极简 / 展开模式 (F9)</button>
        </div>
      </section>

      <section class="ed-card st-card">
        <div class="st-card-title">识卡校准与程序生命周期</div>

        <div class="st-field-desc">
          自动识卡默认支持 16:9 / 21:9 / 16:10 / 4K 画面并在首次开卡时静默自定位；如果遇到非标准 HUD 缩放导致未命中，可冻结截图手动框选。
        </div>

        <div class="st-btn-row">
          <button class="ed-btn sm" @click="emit('openCalibration')">冻结截图校准 (Ctrl+Shift+F8)</button>
          <button class="ed-btn sm" @click="emit('testOfflineImage')">离线截图识卡测试</button>
        </div>

        <div class="st-divider" />

        <div class="st-card-subtitle">托盘常驻与彻底退出</div>
        <div class="st-field-desc">
          点击窗口右上角 `×` 会最小化到系统托盘保持后台监听与浮窗可用。如果需要升级重启或完全关闭后台进程，请点下方按钮彻底退出。
        </div>
        <div class="st-btn-row">
          <button class="ed-btn sm danger" @click="emit('quitApp')">彻底退出助手（退出托盘进程）</button>
        </div>
      </section>
    </div>

    <!-- Sub-Tab 2: AI & Data -->
    <div v-else-if="subTab === 'ai_data'" class="st-grid-2">
      <section class="ed-card st-card">
        <div class="st-card-title">AI 教练接口配置（OpenAI 兼容格式）</div>
        <div class="st-field-desc">
          不配置 API Key 时，也可在「战绩」页免费使用「复制 Prompt」粘贴给任意网页版 AI；配置后可直接点击一键复盘。Key 仅存本地，严禁上传英雄/装备/海克斯以外的隐私信息。
        </div>

        <div class="st-presets">
          <button class="ed-btn sm" @click="applyPreset('deepseek')">DeepSeek</button>
          <button class="ed-btn sm" @click="applyPreset('openai')">OpenAI</button>
          <button class="ed-btn sm" @click="applyPreset('gemini')">Gemini</button>
          <button class="ed-btn sm" @click="applyPreset('ollama')">本地 Ollama</button>
        </div>

        <div class="st-form">
          <label class="st-input-group">
            <span>API Base URL</span>
            <input v-model="formBaseUrl" class="ed-input" type="text" placeholder="https://api.deepseek.com/v1" />
          </label>
          <label class="st-input-group">
            <span>模型名 (Model)</span>
            <input v-model="formModel" class="ed-input" type="text" placeholder="deepseek-chat" />
          </label>
          <label class="st-input-group">
            <span>API Key</span>
            <input v-model="formApiKey" class="ed-input" type="password" placeholder="sk-... (本地 Ollama 可留空)" />
          </label>
          <div class="st-btn-row">
            <button class="ed-btn primary" @click="submitAiForm">保存 AI 配置</button>
          </div>
        </div>
      </section>

      <section class="ed-card st-card">
        <div class="st-card-title">版本更新 · 离线数据包与战绩账本</div>

        <div class="st-kv-list">
          <div class="st-kv">
            <span>数据包版本</span>
            <span class="st-kv-right">
              <strong>Patch {{ diag?.bundlePatch || '—' }}</strong>
              <span v-if="diag?.dataCutoff" class="st-hint">截止 {{ diag?.dataCutoff?.slice(0, 10) }}</span>
              <span class="ed-tag" :class="diag?.snapshotSource === 'hot_cache' ? 'pine' : 'muted'">
                {{ diag?.snapshotSource === 'hot_cache' ? '热更新缓存' : '随包内置' }}
              </span>
            </span>
          </div>
          <div class="st-kv">
            <span>客户端版本</span>
            <span class="st-kv-right">
              <strong>v{{ diag?.clientVersion || '0.1.0' }}</strong>
              <span v-if="updateResult?.clientUpdateAvailable" class="ed-tag gold">
                发现新版 v{{ updateResult.latestClientVersion }}
              </span>
              <span v-else class="ed-tag muted">当前版本</span>
            </span>
          </div>
          <div class="st-kv">
            <span>对照基准版本</span>
            <span>{{ diag?.priorPatch || '-' }}</span>
          </div>
          <div class="st-kv">
            <span>SHA256 完整性校验</span>
            <span class="ed-tag" :class="diag?.bundleVerified ? 'pine' : 'red'">
              {{ diag?.bundleVerified ? '已通过' : '未通过' }}
            </span>
          </div>
          <div class="st-kv">
            <span>包体积与覆盖范围</span>
            <span>{{ Math.round((diag?.bundleSizeBytes ?? 0) / 1024) }} KB · {{ diag?.heroCount ?? 0 }} 英雄 / {{ diag?.augmentCount ?? 0 }} 海克斯</span>
          </div>
          <div class="st-kv">
            <span>出装规则表</span>
            <span class="ed-tag" :class="diag?.rulesState === 'ok' ? 'pine' : 'red'">
              {{ rulesStateText }}
            </span>
          </div>
          <div class="st-kv">
            <span>对位改写率（改写/推荐）</span>
            <span class="mono-num">{{ rewriteRateText }}</span>
          </div>
          <div class="st-kv">
            <span>本地已记录对局</span>
            <strong>{{ history?.records.length ?? 0 }} / {{ history?.maxRetained ?? 2000 }} 局</strong>
          </div>
        </div>

        <div class="st-btn-row">
          <button class="ed-btn sm primary" :disabled="updateBusy" @click="emit('checkUpdates')">
            {{ updateBusy ? '检查更新中…' : '🔄 检查更新' }}
          </button>
          <button
            v-if="updateResult?.clientUpdateAvailable && updateResult?.clientDownloadUrl"
            class="ed-btn sm"
            @click="emit('openDownloadUrl', updateResult.clientDownloadUrl!)"
          >
            ⬇ 下载新版客户端
          </button>
          <button class="ed-btn sm" :disabled="syncBusy" @click="emit('syncCloud')">
            {{ syncBusy ? '云端同步中…' : '☁ 同步云端战绩' }}
          </button>
          <button class="ed-btn sm" @click="emit('seedSample')">生成示例复盘</button>
          <button class="ed-btn sm" :disabled="damageProbeBusy" @click="emit('probeDamageFields')">
            {{ damageProbeBusy ? '体检中…' : '🧪 伤害字段体检' }}
          </button>
        </div>

        <div v-if="updateResult" class="st-alert" :class="updateTone">
          <span class="ed-tag" :class="updateTone">{{ updateResult.checkedAt }}</span>
          {{ updateResult.message }}
        </div>

        <details class="st-update-cfg">
          <summary>更新源配置（Manifest URL）{{ diag?.updateManifestUrl ? ' · 已配置' : ' · 未配置' }}</summary>
          <div class="st-update-cfg-body">
            <div class="st-hint">
              默认指向你的 GitHub Releases 每日自动发布包：<code>https://github.com/chegnqunhua-cloud/hex-aram-helper/releases/download/data-latest/manifest.json</code>（仅允许 HTTPS）。
            </div>
            <div class="st-update-row">
              <input
                v-model="formManifestUrl"
                class="ed-input"
                type="text"
                placeholder="https://github.com/chegnqunhua-cloud/hex-aram-helper/releases/download/data-latest/manifest.json"
              />
              <button class="ed-btn sm" @click="emit('saveUpdateConfig', formManifestUrl)">保存地址</button>
            </div>
          </div>
        </details>

        <div v-if="probeVerdict" class="st-kv" :style="{ marginTop: '8px' }">
          <span>伤害分项可用性</span>
          <span class="ed-tag" :class="probeVerdict.tone">{{ probeVerdict.text }}</span>
        </div>
      </section>
    </div>

    <!-- Sub-Tab 3: Diagnostics & Troubleshooting -->
    <div v-else class="st-grid-2">
      <section class="ed-card st-card">
        <div class="st-card-title">客户端连接 & 权限诊断</div>

        <div class="st-kv-list">
          <div class="st-kv">
            <span>LCU 客户端端口</span>
            <span class="ed-tag" :class="diag?.lcu.connected ? 'pine' : diag?.lcu.elevationBlocked ? 'gold' : 'red'">
              {{ diag?.lcu.connected ? `已连接 (${diag.lcu.phase})` : diag?.lcu.elevationBlocked ? '被高权限阻隔' : '未运行' }}
            </span>
          </div>
          <div class="st-kv">
            <span>2999 局内接口</span>
            <span class="ed-tag" :class="diag?.live.state === 'in_kiwi' ? 'pine' : 'muted'">
              {{ diag?.live.errorMessage || '等待进入对局' }}
            </span>
          </div>
          <div v-if="liveAugmentRead" class="st-kv">
            <span>局内已选强化直读</span>
            <span class="ed-tag" :class="liveAugmentRead.tone">{{ liveAugmentRead.text }}</span>
          </div>
          <div class="st-kv">
            <span>OCR 识卡引擎</span>
            <span class="ed-tag" :class="diag?.ocr.ready ? 'pine' : 'gold'">
              {{ diag?.ocr.ready ? `就绪 (${diag.ocr.lastElapsedMs ? Math.round(diag.ocr.lastElapsedMs) + 'ms' : '待机'})` : diag?.ocr.lastMessage }}
            </span>
          </div>
          <div class="st-kv">
            <span>已载入截图配置档</span>
            <span>{{ diag?.ocr.profileCount ?? 0 }} 套分辨率模板 · 重启 {{ diag?.ocr.restarts ?? 0 }} 次</span>
          </div>
        </div>

        <div v-if="diag?.lcu.elevationBlocked" class="st-alert gold">
          <strong>高权限运行说明：</strong>检测到你通过 WeGame 以管理员身份运行游戏。普通权限下<strong>局内识卡、买装条与战绩记录完全正常</strong>；若要使用「自动选人窗」「☁ 云端战绩同步」「查任意玩家主页」或让游戏内 F8 热键不被系统吞掉，请右键 `启动助手.bat` 以管理员身份启动，或直接点击浮窗顶栏「↻ 重扫」。
        </div>
      </section>

      <section class="ed-card st-card">
        <div class="st-card-title">全局热键状态 & 运行日志</div>

        <div class="st-kv-list">
          <div class="st-kv">
            <span>热键注册状态</span>
            <span class="ed-tag" :class="(diag?.hotkeyConflicts.length ?? 0) === 0 ? 'pine' : 'red'">
              {{ (diag?.hotkeyConflicts.length ?? 0) === 0 ? '全部成功 (F7 / F8 / F9 / Ctrl+Shift+F8)' : '存在热键冲突' }}
            </span>
          </div>
        </div>

        <ul v-if="(diag?.hotkeyConflicts.length ?? 0) > 0" class="st-conflict-list">
          <li v-for="c in diag?.hotkeyConflicts" :key="c">{{ c }}</li>
        </ul>

        <div class="st-field-desc">
          Python 路径：<code>{{ diag?.ocr.pythonPath || '-' }}</code>
        </div>

        <div class="st-btn-row">
          <button class="ed-btn sm" @click="emit('openLogsDir')">打开运行日志目录 (runtime.log)</button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.st-wrap {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.st-sub {
  margin-top: 4px;
}

.st-preview-bar {
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.st-pv-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
}

.st-pv-info span {
  font-size: 11.5px;
  color: var(--ink-muted);
}

.st-pv-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.st-grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}

.st-card {
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.st-card-title {
  font-size: 14px;
  font-weight: 700;
}

.st-card-subtitle {
  font-size: 12.5px;
  font-weight: 600;
}

.st-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.st-field-label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 12px;
}

.st-hint {
  font-size: 11px;
  color: var(--ink-muted);
}

.st-field-desc {
  font-size: 12px;
  color: var(--ink-secondary);
  line-height: 1.55;
}

.st-field-desc code {
  font-size: 11px;
  word-break: break-all;
}

.st-btn-row,
.st-presets {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.st-divider {
  height: 1px;
  background: var(--border-hair);
}

.st-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.st-input-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  color: var(--ink-secondary);
}

.st-kv-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.st-kv {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 7px;
  border-bottom: 1px solid var(--border-hair);
  font-size: 12px;
}

.st-kv:last-child {
  border-bottom: none;
  padding-bottom: 0;
}

.st-alert {
  padding: 9px 11px;
  border-radius: 6px;
  background: var(--accent-gold-soft);
  color: var(--ink-primary);
  font-size: 11.5px;
  line-height: 1.55;
}

.st-conflict-list {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  color: var(--accent-red);
}

.st-kv-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.st-update-cfg {
  font-size: 12px;
  border-top: 1px solid var(--border-hair);
  padding-top: 8px;
}

.st-update-cfg summary {
  cursor: pointer;
  color: var(--ink-secondary);
  user-select: none;
}

.st-update-cfg-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
}

.st-update-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.st-update-row .ed-input {
  flex: 1;
}

.st-alert.pine {
  background: rgba(45, 122, 91, 0.12);
}

.st-alert.red {
  background: rgba(180, 50, 50, 0.12);
}
</style>
