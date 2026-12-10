<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { CalibrationProfile, FreezeCapturePayload } from '../../shared/types'

type NormRect = [number, number, number, number]

const payload = ref<FreezeCapturePayload | null>(null)
const canvasEl = ref<HTMLCanvasElement | null>(null)
const imgObj = ref<HTMLImageElement | null>(null)

const slotCount = ref<3 | 4>(3)
const uiScale = ref<number>(100)
const zoom = ref<number>(1)
const activeTarget = ref<string>('anchor') // 'anchor' | 'title-0'..'title-3' | 'icon-0'..'icon-3'
const statusMsg = ref<string>('在画布上按住左键拖拽框选目标区域；按 Esc 立即关闭窗口并归还焦点')

const anchorRect = ref<NormRect>([0.38, 0.16, 0.24, 0.05])
const titleRects = ref<NormRect[]>([
  [0.2, 0.365, 0.145, 0.044],
  [0.427, 0.365, 0.145, 0.044],
  [0.655, 0.365, 0.145, 0.044]
])
const iconRects = ref<NormRect[]>([
  [0.236, 0.255, 0.073, 0.075],
  [0.464, 0.255, 0.073, 0.075],
  [0.691, 0.255, 0.073, 0.075]
])

let dragging = false
let startPt: { x: number; y: number } | null = null
let draftRect: NormRect | null = null
let unsubCalData: (() => void) | null = null

const stepItems = computed(() => {
  const list: Array<{ id: string; label: string }> = [{ id: 'anchor', label: '1. 顶部锚点区' }]
  for (let i = 0; i < slotCount.value; i++) {
    list.push({ id: `title-${i}`, label: `标题框 ${i + 1}` })
  }
  for (let i = 0; i < slotCount.value; i++) {
    list.push({ id: `icon-${i}`, label: `图标框 ${i + 1} (可选)` })
  }
  return list
})

function syncProfileForSelection(): void {
  const p = payload.value
  if (!p) return
  const matched =
    p.profiles.find(
      (pr) => pr.aspect_ratio === p.aspect_ratio && pr.ui_scale === uiScale.value && pr.slot_count === slotCount.value
    ) ?? p.profiles.find((pr) => pr.aspect_ratio === p.aspect_ratio && pr.slot_count === slotCount.value)

  if (matched) {
    anchorRect.value = [...matched.anchor_rect] as NormRect
    titleRects.value = matched.title_rects.map((r) => [...r] as NormRect)
    iconRects.value =
      matched.icon_rects.length === slotCount.value
        ? matched.icon_rects.map((r) => [...r] as NormRect)
        : matched.title_rects.map((r) => [r[0] + r[2] * 0.25, Math.max(0.05, r[1] - 0.11), r[2] * 0.5, 0.075])
  } else if (titleRects.value.length !== slotCount.value) {
    const w = slotCount.value === 4 ? 0.128 : 0.145
    const gap = slotCount.value === 4 ? 0.045 : 0.08
    const startX = 0.5 - (slotCount.value * w + (slotCount.value - 1) * gap) / 2
    titleRects.value = Array.from({ length: slotCount.value }, (_, i) => [
      Number((startX + i * (w + gap)).toFixed(4)),
      0.365,
      w,
      0.044
    ])
    iconRects.value = titleRects.value.map((r) => [r[0] + r[2] * 0.25, 0.255, r[2] * 0.5, 0.075])
  }
  if (!stepItems.value.some((s) => s.id === activeTarget.value)) {
    activeTarget.value = 'anchor'
  }
  redraw()
}

watch([slotCount, uiScale], syncProfileForSelection)
watch(zoom, () => redraw())

function loadPayload(next: FreezeCapturePayload | null): void {
  if (!next || !next.image_data_url) return
  payload.value = next
  const im = new Image()
  im.onload = () => {
    imgObj.value = im
    syncProfileForSelection()
  }
  im.src = next.image_data_url
}

function redraw(): void {
  const canvas = canvasEl.value
  const im = imgObj.value
  if (!canvas || !im) return

  const baseW = Math.min(1080, im.width)
  const scale = (baseW / im.width) * zoom.value
  const cw = Math.round(im.width * scale)
  const ch = Math.round(im.height * scale)
  canvas.width = cw
  canvas.height = ch

  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.clearRect(0, 0, cw, ch)
  ctx.drawImage(im, 0, 0, cw, ch)

  const drawBox = (rect: NormRect, color: string, label: string, dashed = false): void => {
    const [nx, ny, nw, nh] = rect
    ctx.save()
    ctx.strokeStyle = color
    ctx.lineWidth = 2
    if (dashed) ctx.setLineDash([6, 4])
    ctx.strokeRect(nx * cw, ny * ch, nw * cw, nh * ch)
    ctx.fillStyle = color
    ctx.font = '12px Segoe UI, Microsoft YaHei, sans-serif'
    ctx.fillText(label, nx * cw + 4, Math.max(14, ny * ch - 4))
    ctx.restore()
  }

  drawBox(anchorRect.value, '#f5c451', '锚点')
  titleRects.value.forEach((r, i) => drawBox(r, '#4fd1ff', `标题${i + 1}`))
  iconRects.value.forEach((r, i) => drawBox(r, '#c88cff', `图标${i + 1}`))

  // Safe overlay zone preview directly above cards
  const minX = Math.min(...titleRects.value.map((r) => r[0]))
  const maxX = Math.max(...titleRects.value.map((r) => r[0] + r[2]))
  const minY = Math.min(...titleRects.value.map((r) => r[1]))
  drawBox([minX, Math.max(0.02, minY - 0.19), maxX - minX, 0.08], '#46d18a', '浮窗避让安全区', true)

  if (draftRect) {
    drawBox(draftRect, '#ffffff', '框选中...', true)
  }
}

function getNormPoint(ev: MouseEvent): { x: number; y: number } | null {
  const canvas = canvasEl.value
  if (!canvas) return null
  const rect = canvas.getBoundingClientRect()
  const x = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width))
  const y = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height))
  return { x, y }
}

function onMouseDown(ev: MouseEvent): void {
  const pt = getNormPoint(ev)
  if (!pt) return
  dragging = true
  startPt = pt
  draftRect = [pt.x, pt.y, 0.001, 0.001]
}

function onMouseMove(ev: MouseEvent): void {
  if (!dragging || !startPt) return
  const pt = getNormPoint(ev)
  if (!pt) return
  draftRect = [
    Math.min(startPt.x, pt.x),
    Math.min(startPt.y, pt.y),
    Math.abs(pt.x - startPt.x),
    Math.abs(pt.y - startPt.y)
  ]
  redraw()
}

function onMouseUp(): void {
  if (!dragging || !draftRect) return
  dragging = false
  if (draftRect[2] > 0.01 && draftRect[3] > 0.01) {
    const clean: NormRect = draftRect.map((v) => Number(v.toFixed(5))) as NormRect
    if (activeTarget.value === 'anchor') {
      anchorRect.value = clean
    } else if (activeTarget.value.startsWith('title-')) {
      const idx = Number(activeTarget.value.split('-')[1])
      titleRects.value[idx] = clean
    } else if (activeTarget.value.startsWith('icon-')) {
      const idx = Number(activeTarget.value.split('-')[1])
      iconRects.value[idx] = clean
    }
    const items = stepItems.value
    const curIdx = items.findIndex((x) => x.id === activeTarget.value)
    if (curIdx >= 0 && curIdx + 1 < items.length) {
      activeTarget.value = items[curIdx + 1].id
    }
  }
  draftRect = null
  startPt = null
  redraw()
}

async function pickLocalImage(): Promise<void> {
  const picked = await window.hexApi.pickCalibrationImage()
  if (picked) {
    loadPayload(picked)
    statusMsg.value = `已载入本地截图（${picked.width}×${picked.height} · ${picked.aspect_ratio}）`
  }
}

async function saveProfile(): Promise<void> {
  if (!payload.value) return
  const profile: CalibrationProfile = {
    key: `${payload.value.aspect_ratio}|${uiScale.value}|${slotCount.value}`,
    aspect_ratio: payload.value.aspect_ratio,
    ui_scale: uiScale.value,
    slot_count: slotCount.value,
    calibrated: true,
    anchor_rect: anchorRect.value,
    title_rects: titleRects.value,
    icon_rects: iconRects.value
  }
  const res = await window.hexApi.saveCalibrationProfile(profile, payload.value.image_data_url)
  statusMsg.value = res.ok
    ? `已保存校准 Profile：${profile.key}（锚点亮度基准已同步采样）`
    : `保存失败：${res.message ?? '未知错误'}`
}

function closeWin(): void {
  void window.hexApi.closeCalibrationWindow()
}

function onKeyDown(ev: KeyboardEvent): void {
  if (ev.key === 'Escape') {
    closeWin()
  }
}

const isDesktopFallback = computed(() => payload.value?.source === 'desktop_fallback')

onMounted(async () => {
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('mouseup', onMouseUp)
  unsubCalData = window.hexApi.onCalibrationData((data) => {
    loadPayload(data)
  })
  const initial = await window.hexApi.getFrozenCapture()
  loadPayload(initial)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('mouseup', onMouseUp)
  unsubCalData?.()
})
</script>

<template>
  <div class="cal-shell">
    <header class="cal-bar">
      <div class="group">
        <span class="title">冻结截图静态校准</span>
        <span class="meta" v-if="payload">
          {{ payload.width }}×{{ payload.height }} · {{ payload.aspect_ratio }} · 来源: {{ payload.source }}
        </span>
      </div>
      <div class="group">
        <label>卡数：</label>
        <button class="chip" :class="{ active: slotCount === 3 }" @click="slotCount = 3">3 卡</button>
        <button class="chip" :class="{ active: slotCount === 4 }" @click="slotCount = 4">4 卡（烬地图）</button>
        <label>游戏内 HUD 缩放：</label>
        <select v-model.number="uiScale" class="sel" title="指游戏设置里的 HUD 缩放比例；Windows 显示缩放不影响无边框卡片物理像素">
          <option :value="100">100%</option>
          <option :value="90">90%</option>
          <option :value="80">80%</option>
          <option :value="70">70%</option>
          <option :value="50">50%</option>
        </select>
        <label>画布缩放：</label>
        <select v-model.number="zoom" class="sel">
          <option :value="1">1.0x</option>
          <option :value="1.25">1.25x</option>
          <option :value="1.5">1.5x</option>
          <option :value="2">2.0x</option>
        </select>
      </div>
      <div class="group">
        <button class="btn" @click="pickLocalImage">载入本地截图</button>
        <button class="btn primary" :disabled="isDesktopFallback" @click="saveProfile">
          {{ isDesktopFallback ? '桌面预览不可保存实战标定' : '保存校准 Profile' }}
        </button>
        <button class="btn" @click="closeWin">关闭 (Esc)</button>
      </div>
    </header>

    <div v-if="isDesktopFallback" class="warn-banner">
      当前未检测到 LOL 对局窗口，画面为主屏幕桌面预览（非游戏客户区，实战坐标会偏移）。请进入对局按 Ctrl+Shift+F8 或点「载入本地截图」选择游戏内选卡截图后再保存标定。
    </div>

    <div class="steps">
      <button
        v-for="st in stepItems"
        :key="st.id"
        class="chip"
        :class="{ active: activeTarget === st.id }"
        @click="activeTarget = st.id"
      >
        {{ st.label }}
      </button>
    </div>

    <div class="msg">{{ statusMsg }}</div>

    <div class="canvas-wrap">
      <canvas
        ref="canvasEl"
        @mousedown="onMouseDown"
        @mousemove="onMouseMove"
      />
    </div>
  </div>
</template>

<style>
* {
  box-sizing: border-box;
}
body {
  margin: 0;
  background: #141210;
  color: #efe8dc;
  font-family: 'Segoe UI', 'Microsoft YaHei', sans-serif;
}
.cal-shell {
  display: flex;
  flex-direction: column;
  height: 100vh;
  padding: 10px 14px;
  gap: 8px;
}
.cal-bar,
.group,
.steps {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.cal-bar {
  justify-content: space-between;
}
.title {
  font-weight: 700;
  font-size: 15px;
}
.meta {
  font-size: 12px;
  color: #b8ae9e;
}
.sel,
.chip,
.btn {
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid #403a33;
  background: #23201c;
  color: #efe8dc;
  font-size: 12px;
  cursor: pointer;
}
.chip.active,
.btn.primary {
  background: #dfb45a;
  border-color: #dfb45a;
  color: #141210;
}
.msg {
  font-size: 12px;
  color: #6fbf9f;
}
.warn-banner {
  background: #2a1a18;
  border: 1px solid #e8837c;
  color: #f0a8a2;
  padding: 7px 10px;
  border-radius: 6px;
  font-size: 12px;
}
.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.canvas-wrap {
  flex: 1;
  overflow: auto;
  border: 1px solid #2e2a25;
  border-radius: 8px;
  background: #100e0c;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 8px;
}
canvas {
  cursor: crosshair;
  display: block;
}
</style>
