import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  latestTurnOutcome,
  slotSessionState,
  turnOutcomeChanged,
} from '../src/client/slot-session-state.js'

/**
 * 造一个持久事件条目。
 * @param {string} type - 事件类型
 * @param {object} [data] - 事件数据
 * @returns {object} 事件窗口条目
 */
function turn(type, data = {}) {
  return { type: 'event', event: { type, data } }
}

test('最近回合边界取最后一个 turn/start 或 turn/end', () => {
  assert.equal(latestTurnOutcome([]), undefined)
  assert.equal(latestTurnOutcome([{ type: 'transient', event: { type: 'assistant/live-chunk' } }]), undefined)
  assert.equal(latestTurnOutcome([turn('user/message')]), undefined)
  assert.equal(latestTurnOutcome([turn('turn/end', { reason: { kind: 'error' } })]), 'failed')
  assert.equal(latestTurnOutcome([turn('turn/end', { reason: { kind: 'completed' } })]), 'ok')
  assert.equal(latestTurnOutcome([turn('turn/end', { reason: { kind: 'aborted' } })]), 'ok')
  assert.equal(latestTurnOutcome([
    turn('turn/end', { reason: { kind: 'error' } }),
    turn('turn/start'),
  ]), 'open')
  assert.equal(latestTurnOutcome([
    turn('turn/end', { reason: { kind: 'error' } }),
    turn('turn/start'),
    turn('turn/end', { reason: { kind: 'completed' } }),
  ]), 'ok')
})

test('只有 reason.kind === error 算失败，其它结束原因都不算', () => {
  for (const kind of ['blocked', 'max-tokens', 'interrupted', 'forked']) {
    const entries = [turn('turn/end', { reason: { kind } })]
    assert.equal(latestTurnOutcome(entries), 'ok', `${kind} 不是失败`)
    assert.deepEqual(
      slotSessionState({ running: false, lastAgentError: '旧错误' }, { entries }),
      { running: false, failed: false },
      `${kind} 不应报失败`,
    )
  }
})

test('槽位状态：执行中不报旧失败，成功的新回合清掉失败', () => {
  // 报错后 leader 重新指派模型并投递：宿主快照的 lastAgentError 仍是旧值
  assert.deepEqual(
    slotSessionState(
      { running: true, lastAgentError: '模型不可用' },
      { entries: [turn('turn/end', { reason: { kind: 'error' } })] },
    ),
    { running: true, failed: false },
  )
  // 新回合结束（成功）：事件窗口冲掉旧失败
  assert.deepEqual(
    slotSessionState(
      { running: false, lastAgentError: '模型不可用' },
      {
        entries: [
          turn('turn/end', { reason: { kind: 'error' } }),
          turn('turn/start'),
          turn('turn/end', { reason: { kind: 'completed' } }),
        ],
      },
    ),
    { running: false, failed: false },
  )
  // 新回合失败：失败要报出来
  assert.deepEqual(
    slotSessionState(
      { running: false, lastAgentError: '模型不可用' },
      {
        entries: [
          turn('turn/end', { reason: { kind: 'error' } }),
          turn('turn/start'),
          turn('turn/end', { reason: { kind: 'error' } }),
        ],
      },
    ),
    { running: false, failed: true },
  )
  // 回合还没收尾（turn/start 之后）：当前轮没有失败
  assert.deepEqual(
    slotSessionState(
      { running: false, lastAgentError: '模型不可用' },
      { entries: [turn('turn/end', { reason: { kind: 'error' } }), turn('turn/start')] },
    ),
    { running: false, failed: false },
  )
})

test('事件窗口没有回合事件时退回快照的 lastAgentError', () => {
  assert.deepEqual(
    slotSessionState({ running: false, lastAgentError: '模型不可用' }, { entries: [] }),
    { running: false, failed: true },
  )
  assert.deepEqual(
    slotSessionState({ running: false, lastAgentError: null }, undefined),
    { running: false, failed: false },
  )
  assert.deepEqual(
    slotSessionState(undefined, { entries: [] }),
    { running: false, failed: false },
  )
})

test('事件窗口只在回合边界变化时才需要重算', () => {
  assert.equal(turnOutcomeChanged(undefined), true)
  assert.equal(turnOutcomeChanged({ change: { kind: 'replace', entries: [] } }), true)
  assert.equal(turnOutcomeChanged({ change: { kind: 'prepend', entries: [] } }), true)
  assert.equal(turnOutcomeChanged({ change: { kind: 'settle-assistant' } }), false)
  assert.equal(turnOutcomeChanged({ change: { kind: 'append', entries: [turn('user/message')] } }), false)
  assert.equal(turnOutcomeChanged({ change: { kind: 'append', entries: [{ type: 'transient' }] } }), false)
  assert.equal(turnOutcomeChanged({ change: { kind: 'append', entries: [turn('turn/start')] } }), true)
  assert.equal(turnOutcomeChanged({ change: { kind: 'append', entries: [turn('turn/end')] } }), true)
})
