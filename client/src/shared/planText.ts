import type { ShopItemPlan } from './types.ts'

function fmtGames(games: number): string {
  return games >= 1000 ? `${(games / 1000).toFixed(1)}k` : String(games)
}

/**
 * 推荐依据角标。
 * 有对照组时优先展示 lift（"+3.4pp（对照 49.5%）"），因为绝对胜率会把
 * "这批对局本来就赢得多"算成装备的功劳；没有对照组才退回绝对胜率。
 */
export function formatSampleChip(
  games?: number,
  winRate?: number,
  lift?: number,
  controlWinRate?: number
): string {
  if (!games || winRate === undefined) return ''
  if (lift !== undefined) {
    const sign = lift >= 0 ? '+' : ''
    const ctrl = controlWinRate === undefined ? '' : `（对照 ${Math.round(controlWinRate * 100)}%）`
    return `${sign}${(lift * 100).toFixed(1)}pp${ctrl} · ${fmtGames(games)}局`
  }
  return `${Math.round(winRate * 100)}% · ${fmtGames(games)}局`
}

/** 核心套选择率：说明这套是"主流"还是"小众但强" */
export function formatPickChip(pickRate?: number): string {
  if (pickRate === undefined || pickRate <= 0) return ''
  return `选 ${(pickRate * 100).toFixed(1)}%`
}

export function sampleChipOf(plan: Pick<ShopItemPlan, 'sampleGames' | 'sampleWinRate' | 'sampleLift' | 'controlWinRate'>): string {
  return formatSampleChip(plan.sampleGames, plan.sampleWinRate, plan.sampleLift, plan.controlWinRate)
}
