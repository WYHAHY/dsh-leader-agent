/**
 * 槽位会话的失败判定。
 *
 * 快照的 `lastAgentError` 只在浏览器侧 `prompt()` 时清空；leader 通过
 * `message_worker` 投递走宿主 `agent.steer()`，不经过那条路径，所以上一轮的
 * 错误会一直粘着。回合边界（`turn/start` / `turn/end`）是持久事件，新的回合
 * 开始或结束会立刻冲掉旧失败，失败判定因此以事件窗口里的最近回合为准，
 * `lastAgentError` 只在窗口没有回合事件时兜底。
 *
 * @module dsh-leader-agent/client/slot-session-state
 */

/**
 * 事件窗口里最近一个回合的边界判定。
 *
 * 从尾部向前找最近的 `turn/start` 或 `turn/end`：后者带 reason，前者表示
 * 这个回合还没收尾。transient 条目（流式 chunk）不参与。
 *
 * @param {readonly object[]} entries - SessionEventWindow.entries
 * @returns {'open'|'failed'|'ok'|undefined} 最近回合的状态；窗口里没有回合事件时为 undefined
 */
export function latestTurnOutcome(entries) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry?.type !== 'event') continue
    const event = entry.event
    if (event?.type === 'turn/start') return 'open'
    if (event?.type !== 'turn/end') continue
    return event.data?.reason?.kind === 'error' ? 'failed' : 'ok'
  }
  return undefined
}

/**
 * 槽位会话的看板状态。
 *
 * 正在执行时不报旧失败：上一轮的错误已经过去，当前这一轮的错误会在
 * `turn/end` 落地后反映出来。
 *
 * @param {object|undefined} snapshot - 宿主 SessionSnapshot
 * @param {object|undefined} window - 宿主 SessionEventWindow
 * @returns {{ running: boolean, failed: boolean }} 槽位状态
 */
export function slotSessionState(snapshot, window) {
  const running = snapshot?.running === true
  if (running) return { running: true, failed: false }
  const outcome = latestTurnOutcome(window?.entries ?? [])
  if (outcome === 'failed') return { running: false, failed: true }
  if (outcome !== undefined) return { running: false, failed: false }
  return {
    running: false,
    failed: typeof snapshot?.lastAgentError === 'string' && snapshot.lastAgentError !== '',
  }
}

/**
 * 这次事件窗口变化是否需要重算回合判定。
 *
 * 流式 chunk 与普通消息只追加在窗口尾部，不改变最近的回合边界；只有边界事件
 * 本身（以及整窗替换/向前补页）需要重算。宿主没有提供 `change`（老版本）时
 * 保守地每次都重算。
 *
 * @param {object|undefined} window - 宿主 SessionEventWindow
 * @returns {boolean} 是否需要重算
 */
export function turnOutcomeChanged(window) {
  const change = window?.change
  if (change === undefined) return true
  if (change.kind === 'append') {
    return change.entries.some((entry) => entry?.type === 'event'
      && (entry.event?.type === 'turn/start' || entry.event?.type === 'turn/end'))
  }
  if (change.kind === 'settle-assistant') return false
  return true
}
