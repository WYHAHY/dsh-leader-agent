import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  SlotRetention,
  neededSlotSessionIds,
} from '../src/client/slot-retain.js'
import { mergeSessionState, slotViewsForCard } from '../src/client/board-projection.js'

test('无 createdBy 的卡：根会话槽位仍被保留并显示真实状态', async () => {
  const card = {
    id: 'card-1',
    number: 1,
    title: '无建卡会话的卡',
    status: 'active',
    slots: { dev: { sessionId: 'root-1' } },
  }
  assert.equal('createdBy' in card, false)

  const needed = neededSlotSessionIds([card])
  assert.deepEqual(needed, ['root-1'])

  let settle
  const retained = []
  const states = new Map()
  const retention = new SlotRetention({
    retain: (sessionId) => {
      retained.push(sessionId)
      return {
        ready: new Promise((resolve) => { settle = resolve }),
        release: () => {},
      }
    },
    onState: (sessionId, state) => {
      states.set(sessionId, mergeSessionState(undefined, state))
    },
    onDrop: () => {},
  })

  retention.sync(new Set(needed))
  settle({
    session: {
      getSnapshot: () => ({ running: true, lastAgentError: null }),
      subscribe: () => () => {},
    },
    eventSource: {
      getSnapshot: () => ({ entries: [], change: { kind: 'replace', entries: [] }, hasMore: false, revision: 0 }),
      subscribe: () => () => {},
    },
  })
  await new Promise((resolve) => { setImmediate(resolve) })

  assert.deepEqual(retained, ['root-1'])
  assert.deepEqual(states.get('root-1'), { known: true, running: true, waiting: false, unread: false, failed: false })
  assert.equal(slotViewsForCard(card, states)[0].state, 'running')
  retention.dispose()
})

test('worker 报错后重新投递：卡面信号从 attention 回到 running 再回到 idle', async () => {
  const card = {
    id: 'card-2',
    number: 2,
    title: '重新指派模型',
    status: 'active',
    slots: { dev: { sessionId: 'root-2' } },
  }
  let snapshot = { running: false, lastAgentError: '模型不可用' }
  let window = {
    entries: [{ type: 'event', event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } } }],
    change: { kind: 'replace', entries: [] },
    hasMore: false,
    revision: 0,
  }
  const listeners = new Set()
  let settle
  const states = new Map()
  const retention = new SlotRetention({
    retain: () => ({
      ready: new Promise((resolve) => { settle = resolve }),
      release: () => {},
    }),
    onState: (sessionId, state) => {
      states.set(sessionId, mergeSessionState(undefined, state))
    },
    onDrop: () => {},
  })
  retention.sync(new Set(neededSlotSessionIds([card])))
  settle({
    session: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
    },
    eventSource: {
      getSnapshot: () => window,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
  })
  await new Promise((resolve) => { setImmediate(resolve) })
  assert.equal(slotViewsForCard(card, states)[0].state, 'attention')

  snapshot = { running: true, lastAgentError: '模型不可用' }
  const start = { type: 'event', event: { type: 'turn/start', data: { turn: 2 } } }
  window = {
    entries: [...window.entries, start],
    change: { kind: 'append', entries: [start] },
    hasMore: false,
    revision: 1,
  }
  for (const listener of listeners) listener()
  assert.equal(slotViewsForCard(card, states)[0].state, 'running')

  snapshot = { running: false, lastAgentError: '模型不可用' }
  const end = { type: 'event', event: { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } } }
  window = {
    entries: [...window.entries, end],
    change: { kind: 'append', entries: [end] },
    hasMore: false,
    revision: 2,
  }
  for (const listener of listeners) listener()
  assert.equal(slotViewsForCard(card, states)[0].state, 'idle')
  retention.dispose()
})
