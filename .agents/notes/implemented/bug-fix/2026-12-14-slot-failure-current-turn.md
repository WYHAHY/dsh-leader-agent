# Agent Note: 槽位失败只认最近一次回合

Status: implemented

## Problem

worker 报错后 leader 用 `message_worker` 换模型重新投递，卡面信号灯仍是红色的「需注意」。宿主的 `SessionSnapshot.lastAgentError` 只在浏览器侧 `prompt()` 时清空；`message_worker` 走宿主 `agent.steer()`，不经过那条路径，快照里的错误会一直粘着。看板把快照的 `lastAgentError` 当成「最后一次执行失败」，新回合开始或成功结束后状态也不会变。

## Decision

- **失败改由会话的事件窗口判定**：保留会话的 `SessionEventWindow` 里从尾部找最近的 `turn/start` / `turn/end`；`turn/end` 的 `reason.kind === 'error'` 才算失败，其它结束原因不算。正在执行时一律不报失败——上一轮的错误已经过去，这一轮的错误会在 `turn/end` 落地后出现。
- **`lastAgentError` 降为兜底**：窗口里没有任何回合事件时才用它；窗口还没打开或老日志缺回合边界时不至于永远不报错。
- **事件窗口只在回合边界变化时重算**：`SlotRetention` 同时订阅会话快照与 `binding.eventSource`；窗口的 `change` 为追加普通消息 / 流式 chunk / `settle-assistant` 时跳过，只对 `turn/start`、`turn/end`、整窗替换或向前补页重算。宿主不提供 `change` 时保守地每次都重算，不崩。
- **判定抽成纯模块** `slot-session-state.js`，`SlotRetention` 只负责订阅与回调；原有失败档位、优先级与聚合不变。
- **旧笔记部分修正**：`2026-10-27-board-card-visual-and-interaction.md` 的「失败只在快照 lastAgentError 里」一句加上指向本篇的修正说明，其余结论仍有效。

## Alternatives considered

- **只调换优先级（执行中压过失败）**：能消掉重投后「还在跑却红灯」，但新回合成功结束后快照里的旧错误仍在，灯会再次变红，治标不治本。
- **在宿主侧投递时清掉错误**：要改宿主会话状态，或让浏览器会话走 `prompt()`；`message_worker` 是宿主工具，拿不到浏览器侧的 `lastAgentError`，且改宿主不在本仓边界内。
- **轮询或要求用户刷新**：刷新只是重新建会话对象丢掉内存态，不解决停在当前页面时的错灯，也不符合「状态实时投影」。
- **给快照错误加时间戳或回合号**：宿主契约没有，第三方不能改事件与快照形状。

## Consequences

- 信号灯的「需注意」现在表示**最近一次已结束回合失败**；新一轮开始即灭，成功结束后保持灭。
- 不读事件窗口（或窗口里没有回合事件）时退化为旧口径：快照有 `lastAgentError` 就报失败。
- 依赖宿主的 `SessionBinding.eventSource`（`engines.dsh` 下限版本已可用）；缺失时退回快照 `lastAgentError` 兜底；`change` 字段缺失时只增加扫描次数，不改变正确性。
- 事件窗口只在回合边界变化时重算，流式输出不会放大看板开销。
- `mergeSessionState` 在宿主 `running: true` 与快照 `failed: true` 同时存在时仍按 board 层旧口径返回两者同时 true；该行为有既有 board 测试固定。`slotSessionState` 的互斥不变量只在槽位层，当前看板 pane 不注入 `useSessionStatus`，生产不经过。

收益：leader 重新投递或换模型后卡面信号立即反映新一轮状态，不再被上一轮的错误粘住。

## Testing

- `tests/slot-session-state.test.js` 钉住回合边界取值、失败/成功/执行中、四种非 error 结束原因与无回合事件的兜底；`tests/slot-retain.test.js` 钉住事件窗口订阅只对边界重算、缺 `eventSource` 回落 `lastAgentError`、撤槽/销毁移除 session 与 eventSource 订阅；`tests/board-retain-followups.test.js` 钉住卡面信号 `attention → running → idle`。
- 双向验证：临时把 `slotSessionState` 改回只读 `lastAgentError`，回落用例与卡面用例变红；临时恢复 `SlotRetention` 直接读 `binding.eventSource` 的旧路径，缺 eventSource 用例变红；还原后全绿。
- `npm run check`；`npm run build:client`；现有 `tests/e2e/plugin.e2e.js`、`tests/e2e/board-card-kind-navigation.e2e.js` 在真实宿主通过。未新增 e2e：现有夹具没有让 worker 在 mock 里报错并跨回合重投的脚本能力，本卡只钉住事件窗口读取与投影逻辑。
