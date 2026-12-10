import type { RuleGate } from './types.ts'

/**
 * 门控文案：把"这条推荐过了哪些闸门"讲清楚。
 * 对齐"样本不足时闸门不判定、不冒充通过"的原则——未判定单独计数，不并进通过；
 * overridden 也单独计数，它是"与定位不符但本方证据更强"，不等于普通通过。
 */
const GATE_LABEL: Record<RuleGate['id'], string> = {
  sample: '样本',
  purchasable: '可购买',
  school: '定位',
  pure_defense: '混装',
  support_only: '辅助位',
  grant: '强化指定',
  augment: '强化互斥'
}

const STATUS_LABEL: Record<RuleGate['status'], string> = {
  passed: '通过',
  failed: '未通过',
  skipped: '未判定',
  overridden: '降级放行'
}

const STATUS_MARK: Record<RuleGate['status'], string> = {
  passed: '✓',
  failed: '✗',
  skipped: '○',
  overridden: '▲'
}

/** 按显示宽度补齐（中日韩字符占 2 列），让悬停明细能对齐成三列 */
function padW(text: string, width: number): string {
  const used = [...text].reduce((n, ch) => n + (/[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1), 0)
  return text + ' '.repeat(Math.max(0, width - used))
}

export function formatGateChip(gates?: RuleGate[]): string {
  if (!gates || gates.length === 0) return ''
  const count = (status: RuleGate['status']): number => gates.filter((g) => g.status === status).length
  const failed = count('failed')
  const skipped = count('skipped')
  const overridden = count('overridden')
  const passed = count('passed')
  const parts = [`门控 ${passed}✓`]
  if (overridden > 0) parts.push(`${overridden}▲`)
  if (skipped > 0) parts.push(`${skipped}未判定`)
  if (failed > 0) parts.push(`${failed}✗`)
  return parts.join(' ')
}

/** 悬停明细：要求 / 状态 / 依据 三列 */
export function formatGateTooltip(gates?: RuleGate[]): string {
  if (!gates || gates.length === 0) return ''
  const header = `${padW('要求', 8)}${padW('状态', 14)}依据`
  const rows = gates.map(
    (g) => `${padW(GATE_LABEL[g.id], 8)}${padW(`${STATUS_MARK[g.status]} ${STATUS_LABEL[g.status]}`, 14)}${g.reason}`
  )
  return [header, ...rows].join('\n')
}

export interface GateRow {
  requirement: string
  state: string
  mark: string
  status: RuleGate['status']
  reason: string
}

/** 结构化明细，供页面渲染成真正的三列表格（而不是只靠 title 悬停） */
export function gateRows(gates?: RuleGate[]): GateRow[] {
  if (!gates) return []
  return gates.map((g) => ({
    requirement: GATE_LABEL[g.id],
    state: STATUS_LABEL[g.status],
    mark: STATUS_MARK[g.status],
    status: g.status,
    reason: g.reason
  }))
}
