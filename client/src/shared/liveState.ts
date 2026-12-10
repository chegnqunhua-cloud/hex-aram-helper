/**
 * 「是否还在对局里」的状态迁移判定（从 `index.ts` 的轮询 tick 里抽出来，为了可单测）。
 *
 * 背景：2999 `/liveclientdata` 在切屏、加载尖峰、单次 800ms 超时时会直接失败，
 * `pollLiveClient2999` 把它统一转成 `connected:false / state:'disconnected'`。
 * 如果直接用 `wasInKiwi && !nowInKiwi` 判定结束，一次抖动就会把正在打的对局
 * 结算掉，并把同局拆成多条记录（`gameId` 相同但 `selectedAugments`/`rounds` 全丢）。
 *
 * 所以"离开对局"按可信度分三档：
 *  - `state === 'not_kiwi'`：客户端明确回答"当前模式不是 KIWI" → **可信，立即结束**；
 *  - `state === 'player_unknown'`：还在 KIWI，只是这一帧没匹配到本人（payload 不完整）
 *    → **不是结束信号**，必须走连续失配防抖；
 *  - `disconnected` / `error`：可能只是抓不到 → 同样必须连续失败 LIVE_LOST_END_TICKS 次。
 *
 * 关键：`player_unknown` 的 `connected` 是 true，所以**不能**用 `connected` 当
 * "可信答案"的判据，必须看 `state`。早期版本这里用 `connected || streak>=3`，
 * 会把一帧不完整负载当成"已回大厅"，当场把对局结算掉。
 */

import type { LiveGameState } from './types'

/** 连续多少次没读到 KIWI 才认定对局已结束（1 次抖动不算） */
export const LIVE_LOST_END_TICKS = 3

export interface LiveTransitionInput {
  /** 上一 tick 是否处于对局中（黏性状态，抖动期间保持 true） */
  wasInKiwi: boolean
  /** 本 tick 是否读到 KIWI 对局 */
  nowInKiwi: boolean
  /** 本 tick 2999 给出的结论（`not_kiwi` 才是客户端在明确说"已不在对局"） */
  state: LiveGameState
  /** 连续未读到 `in_kiwi` 的 tick 数（含本 tick；断连与 player_unknown 都计入） */
  missStreak: number
}

export interface LiveTransition {
  /** 本 tick 应新建对局草稿 */
  startMatch: boolean
  /** 本 tick 应结算并落盘 */
  endMatch: boolean
  /** 下个 tick 的 wasInKiwi（抖动期间保持 true，避免恢复后被当成新局） */
  nextWasInKiwi: boolean
}

export function decideLiveTransition({
  wasInKiwi,
  nowInKiwi,
  state,
  missStreak
}: LiveTransitionInput): LiveTransition {
  if (!wasInKiwi && nowInKiwi) {
    return { startMatch: true, endMatch: false, nextWasInKiwi: true }
  }
  const leftMatch =
    wasInKiwi && !nowInKiwi && (state === 'not_kiwi' || missStreak >= LIVE_LOST_END_TICKS)
  if (leftMatch) {
    return { startMatch: false, endMatch: true, nextWasInKiwi: false }
  }
  return { startMatch: false, endMatch: false, nextWasInKiwi: nowInKiwi || wasInKiwi }
}
