import type { RankedTierSummary } from '../../../shared/types'

export const ROLE_FILTERS: Array<{ key: string; label: string }> = [
  { key: 'ALL', label: '全部' },
  { key: 'Mage', label: '法师' },
  { key: 'Marksman', label: '射手' },
  { key: 'Fighter', label: '战士' },
  { key: 'Tank', label: '坦克' },
  { key: 'Support', label: '辅助' },
  { key: 'Assassin', label: '刺客' }
]

export const TAG_CN_MAP: Record<string, string> = {
  Mage: '法师',
  Marksman: '射手',
  Fighter: '战士',
  Tank: '坦克',
  Support: '辅助',
  Assassin: '刺客'
}

export const SPELL_NAME_MAP: Record<string, string> = {
  '1': '净化',
  '3': '虚弱',
  '4': '闪现',
  '6': '疾跑',
  '7': '治疗',
  '11': '惩戒',
  '13': '清晰',
  '14': '点燃',
  '21': '屏障',
  '32': '雪球'
}

export function rarityLabel(rarity: 0 | 1 | 2): string {
  if (rarity === 2) return '棱彩'
  if (rarity === 1) return '黄金'
  return '白银'
}

export function rarityClass(rarity: 0 | 1 | 2): 'prismatic' | 'gold' | 'silver' {
  if (rarity === 2) return 'prismatic'
  if (rarity === 1) return 'gold'
  return 'silver'
}

export function formatDurationMmSs(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = Math.max(0, Math.round(sec % 60))
  return `${m}:${String(s).padStart(2, '0')}`
}

export function formatRelativeDate(ts: number): string {
  if (!ts) return ''
  const now = new Date()
  const d = new Date(ts)
  const sameDay =
    now.getFullYear() === d.getFullYear() &&
    now.getMonth() === d.getMonth() &&
    now.getDate() === d.getDate()
  if (sameDay) {
    return `今天 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  const diffDays = Math.floor((now.getTime() - ts) / 86_400_000)
  if (diffDays === 1) return '昨天'
  if (diffDays >= 2 && diffDays <= 6) return `${diffDays}天前`
  return `${d.getMonth() + 1}/${d.getDate()}`
}

export function formatPct(val: number | null | undefined, digits = 1): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '--'
  return `${(val * 100).toFixed(digits)}%`
}

export function formatRankText(r?: RankedTierSummary | null): string {
  if (!r || r.unranked) return '未定级'
  return `${r.tierCn}${r.division ? ` ${r.division}` : ''} · ${r.lp} LP`
}

export function formatKdaRatio(k: number, d: number, a: number): string {
  return ((k + a) / Math.max(1, d)).toFixed(2)
}

export function splitSpellPair(pair: string): string[] {
  return pair
    .split('+')
    .map((x) => x.trim())
    .filter(Boolean)
}
