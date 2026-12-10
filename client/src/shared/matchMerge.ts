import type { MatchRecord, MatchRoundSnapshot, SelectedAugmentRef } from './types'

/**
 * 用"已选强化"回填每轮 `pickedId`。
 *
 * 为什么必须做：`computeRecommendationStats` 只认 `rounds[].pickedId`，不看
 * `record.selectedAugments`。云端补同步只带来 selectedAugments，若不回填，
 * 这类对局的首推命中率就永远算不出来（分母恒为 0）。
 *
 * 对齐策略（可信度从高到低）：
 *  1. 云端给了 `round` 号 → 找同号且该轮确实提供过这张卡 → 填；
 *  2. 没有号或号对不上 → 只在"pickedId 为空且 offered 含此 id"的轮次里按顺序一对一贪心；
 *  3. **只填空，不覆盖**已有的 pickedId（本地直读是更强证据）。
 */
function backfillPickedRounds(
  rounds: MatchRoundSnapshot[] | undefined,
  selected: SelectedAugmentRef[]
): { rounds: MatchRoundSnapshot[] | undefined; changed: boolean } {
  if (!rounds || rounds.length === 0 || selected.length === 0) {
    return { rounds, changed: false }
  }
  const next = rounds.map((r) => ({ ...r }))
  const claimed = new Set<string>()
  // 先把本地已有的 pickedId 预填进 claimed：`applyTo` 对已有 pickedId 的轮会直接 return，
  // 不会自己登记 → Pass 2 会以为这张卡"还没被用"，又把它填到另一轮的空位上。
  for (const r of next) {
    if (r.pickedId) claimed.add(r.pickedId)
  }
  let changed = false

  const applyTo = (idx: number, aug: SelectedAugmentRef): void => {
    const rd = next[idx]
    if (!rd || rd.pickedId) return
    const offer = rd.offered.find((o) => o.id === aug.id)
    if (!offer) return
    rd.pickedId = aug.id
    rd.pickedName = aug.name || offer.name || null
    claimed.add(aug.id)
    changed = true
  }

  for (const aug of selected) {
    if (typeof aug.round !== 'number') continue
    const idx = next.findIndex((r) => r.round === aug.round)
    if (idx >= 0) applyTo(idx, aug)
  }

  for (const aug of selected) {
    if (claimed.has(aug.id)) continue
    const idx = next.findIndex((r) => !r.pickedId && r.offered.some((o) => o.id === aug.id))
    if (idx >= 0) applyTo(idx, aug)
  }

  return { rounds: changed ? next : rounds, changed }
}

/**
 * 云端记录补进本地记录：**保留本地独有的 rounds（局内推荐历史）**，
 * 其余字段以云端为准——云端的结算数据比 live 局更完整（伤害、结果、装备、强化）。
 * 只返回 changed=true 才写盘，避免每次同步都重写整个文件。
 */
export function mergeCloudIntoLocal(
  local: MatchRecord,
  cloud: MatchRecord
): { record: MatchRecord; changed: boolean } {
  const augMap = new Map(local.selectedAugments.map((a) => [a.id, a]))
  const augBefore = augMap.size
  for (const ca of cloud.selectedAugments ?? []) {
    if (!augMap.has(ca.id)) augMap.set(ca.id, ca)
  }
  const selectedAugments = Array.from(augMap.values()).sort((a, b) => (a.round ?? 0) - (b.round ?? 0))

  const { rounds, changed: roundsChanged } = backfillPickedRounds(local.rounds, selectedAugments)

  const changed =
    augMap.size !== augBefore ||
    roundsChanged ||
    (local.result === 'unknown' && cloud.result !== 'unknown') ||
    (local.damageDealt === undefined && cloud.damageDealt !== undefined) ||
    (local.physDamageDealt === undefined && cloud.physDamageDealt !== undefined) ||
    (local.magicDamageDealt === undefined && cloud.magicDamageDealt !== undefined) ||
    (local.finalItemIds.length === 0 && cloud.finalItemIds.length > 0)

  if (!changed) return { record: local, changed: false }

  return {
    record: {
      ...local,
      gameId: cloud.gameId ?? local.gameId,
      source: 'merged',
      result: cloud.result,
      kills: cloud.kills,
      deaths: cloud.deaths,
      assists: cloud.assists,
      ...(cloud.damageDealt !== undefined ? { damageDealt: cloud.damageDealt } : {}),
      ...(cloud.physDamageDealt !== undefined ? { physDamageDealt: cloud.physDamageDealt } : {}),
      ...(cloud.magicDamageDealt !== undefined ? { magicDamageDealt: cloud.magicDamageDealt } : {}),
      durationSec: cloud.durationSec || local.durationSec,
      finalItemIds: cloud.finalItemIds.length > 0 ? cloud.finalItemIds : local.finalItemIds,
      finalItemNames: cloud.finalItemNames.length > 0 ? cloud.finalItemNames : local.finalItemNames,
      allies: cloud.allies.length > 0 ? cloud.allies : local.allies,
      enemies: cloud.enemies.length > 0 ? cloud.enemies : local.enemies,
      selectedAugments,
      // 只回填 pickedId，offered / altBestId 等本地证据原样保留
      rounds: rounds ?? local.rounds,
      // 云端诊断为空时不要清掉 live 局已经算出来的结论
      counterMissed: (cloud.counterMissed ?? []).length > 0 ? cloud.counterMissed : local.counterMissed
    },
    changed: true
  }
}
