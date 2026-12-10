/**
 * 统计小工具（与 `data-pipeline/stats_math.py` 同口径）。
 *
 * 这里只放「多处必须一致」的东西：推荐选品（buildAdvisor）与流派对比卡（buildArchetypes）
 * 都要按 Wilson 下界排序，各写一份就会出现「卡片说 A 更好、推荐却选了 B」的自相矛盾，
 * 而且改 z 值时会漏改另一份。
 */

/**
 * Wilson 95% 下界（默认 z=1.96）。
 *
 * 用途：小样本的高胜率不能直接排到前面。n=1000、p=60% 的下界约 56.9%，
 * n=100000、p=52% 的下界约 51.7%——按点估计排会把前者顶上去，按下界排才是后者。
 */
export function wilsonLower(wins: number, games: number, z = 1.96): number {
  if (games <= 0) return 0
  const p = Math.max(0, Math.min(1, wins / games))
  const z2 = z * z
  const denom = 1 + z2 / games
  const center = p + z2 / (2 * games)
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * games)) / games)
  return Math.max(0, (center - margin) / denom)
}
