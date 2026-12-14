import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SlotRetention, filterRetainErrors, isUnknownSessionError } from '../src/client/slot-retain.js'

/**
 * 造一个假的会话引用。
 *
 * @param {object} record - 调用记录
 * @param {string} sessionId - 会话 id
 * @returns {object} 假引用与 ready 的兑现函数
 */
function fakeReference(record, sessionId) {
  const existing = record.references.get(sessionId)
  if (existing !== undefined) return { reference: existing, settle: existing.settle }
  let settle
  const ready = new Promise((resolve) => { settle = resolve })
  const reference = {
    ready,
    settle,
    release: () => { record.released.push(sessionId) },
  }
  record.references.set(sessionId, reference)
  return { reference, settle }
}

/**
 * 造一个记录保留与释放的假保留器。
 *
 * @returns {object} 保留器与记录
 */
function makeRetention() {
  const record = { retained: [], released: [], states: [], dropped: [], errors: [], references: new Map() }
  const retention = new SlotRetention({
    retain: (sessionId) => {
      record.retained.push(sessionId)
      return fakeReference(record, sessionId).reference
    },
    onState: (sessionId, state) => { record.states.push([sessionId, state]) },
    onDrop: (sessionId) => { record.dropped.push(sessionId) },
    onError: (message) => { record.errors.push(message) },
  })
  return { retention, record }
}

/**
 * 让微任务队列跑完，等 `reference.ready` 的回调落地。
 * @returns {Promise<void>} 兑现
 */
function flush() {
  return new Promise((resolve) => { setImmediate(resolve) })
}

/**
 * 轮询到条件成立；超时抛错，避免固定墙钟在负载下不够。
 *
 * @param {() => boolean} check - 条件
 * @param {number} [timeoutMs] - 超时上限
 * @returns {Promise<void>} 条件成立时兑现
 */
async function until(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待条件超时')
    // 0ms 的 setTimeout 会被夹到 1ms，setImmediate 熬不过重试定时器。
    await new Promise((resolve) => { setTimeout(resolve, 1) })
  }
}

/**
 * 反证窗口：取消/销毁后确认没有迟到的重试跑出来。
 *
 * 这里没有可观察的「不会再发生」事件，只能观察一段时间内尝试次数不增长；
 * 这是测时间行为，不能换成等某个条件立即成立。
 *
 * 200ms 是 retryDelayMs=1ms 的 200 倍：取消逻辑若丢失，定时器足够跑完整条
 * 重试链并让 attempts 增长；若机器慢到定时器 2s 都没跑，`until` 会超时红，
 * 不会安静地假绿。先等 `timers` 归零，把「还没跑」与「已经跑完」分开。
 */
const NO_LATE_RETRY_WINDOW_MS = 200

/**
 * @param {number} [ms] - 观察窗口毫秒数
 * @returns {Promise<void>} 兑现
 */
function waitTimers(ms = NO_LATE_RETRY_WINDOW_MS) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/**
 * 先等重试定时器清空，再用一个有界反证窗口确认没有迟到的重试。
 *
 * @param {object} retention - 保留器
 * @param {string[]} attempts - 尝试记录
 * @returns {Promise<void>} 兑现
 */
async function assertNoLateRetry(retention, attempts) {
  await until(() => retention.timers.size === 0)
  await waitTimers()
  assert.deepEqual(attempts, ['s1'])
  assert.equal(retention.timers.size, 0)
}

test('需要的会话集合增加时保留一次，重复同步不重复保留', () => {
  const { retention, record } = makeRetention()
  retention.sync(new Set(['s1']))
  assert.deepEqual(record.retained, ['s1'])
  retention.sync(new Set(['s1']))
  assert.deepEqual(record.retained, ['s1'])
  assert.deepEqual(record.released, [])
})

test('需要的会话集合减少时释放一次，释放与保留严格配对', () => {
  const { retention, record } = makeRetention()
  retention.sync(new Set(['s1', 's2']))
  assert.deepEqual(record.retained, ['s1', 's2'])
  retention.sync(new Set(['s2']))
  assert.deepEqual(record.released, ['s1'])
  assert.deepEqual(record.dropped, ['s1'])
  retention.sync(new Set(['s2']))
  assert.deepEqual(record.released, ['s1'])
})

test('宿主不认识会话 id 时不保留，状态保持未知', () => {
  const record = { retained: [], released: [], states: [], dropped: [], references: new Map() }
  const retention = new SlotRetention({
    retain: (sessionId) => { record.retained.push(sessionId); throw new Error('sessions.retain: unknown session nope') },
    onState: () => {},
    onDrop: () => {},
    retryAttempts: 0,
  })
  retention.sync(new Set(['nope']))
  assert.deepEqual(record.retained, ['nope'])
  assert.equal(retention.entries.size, 0)
})

/**
 * 造一个不带任何回合事件的事件窗口。
 * @returns {object} SessionEventWindow 假件
 */
function emptyWindow() {
  return { entries: [], change: { kind: 'replace', entries: [] }, hasMore: false, revision: 0 }
}

test('保留成功后读到快照并继续订阅', async () => {
  const { retention, record } = makeRetention()
  retention.sync(new Set(['s1']))
  const { settle } = fakeReference(record, 's1')
  settle({
    session: { getSnapshot: () => ({ running: true, lastAgentError: null }), subscribe: () => () => {} },
    eventSource: { getSnapshot: emptyWindow, subscribe: () => () => {} },
  })
  await flush()
  assert.deepEqual(record.states, [['s1', { running: true, failed: false }]])
})

test('保留期间撤掉槽位：会话已释放就不再订阅它的快照', async () => {
  const { retention, record } = makeRetention()
  retention.sync(new Set(['s1']))
  const { settle } = fakeReference(record, 's1')
  retention.sync(new Set([]))
  assert.deepEqual(record.released, ['s1'])
  let subscribed = false
  settle({
    session: { getSnapshot: () => ({ running: false, lastAgentError: null }), subscribe: () => { subscribed = true; return () => {} } },
    eventSource: { getSnapshot: emptyWindow, subscribe: () => { subscribed = true; return () => {} } },
  })
  await flush()
  assert.equal(subscribed, false)
  assert.deepEqual(record.states, [])
})

test('绑定没有 eventSource 时回落快照 lastAgentError，不报保留失败', async () => {
  const { retention, record } = makeRetention()
  retention.sync(new Set(['s1']))
  const { settle } = fakeReference(record, 's1')
  settle({
    session: {
      getSnapshot: () => ({ running: false, lastAgentError: '模型不可用' }),
      subscribe: () => () => {},
    },
  })
  await flush()
  assert.deepEqual(record.states.at(-1), ['s1', { running: false, failed: true }])
  assert.deepEqual(record.errors, [])
  assert.equal(retention.entries.size, 1)
})

test('撤槽与销毁会移除 session 与 eventSource 的订阅', async () => {
  const { retention, record } = makeRetention()
  const sessionListeners = new Set()
  const eventListeners = new Set()
  let sessionUnsubscribed = 0
  let eventUnsubscribed = 0
  retention.sync(new Set(['s1']))
  const { settle } = fakeReference(record, 's1')
  settle({
    session: {
      getSnapshot: () => ({ running: false, lastAgentError: null }),
      subscribe: (listener) => {
        sessionListeners.add(listener)
        return () => {
          sessionListeners.delete(listener)
          sessionUnsubscribed += 1
        }
      },
    },
    eventSource: {
      getSnapshot: emptyWindow,
      subscribe: (listener) => {
        eventListeners.add(listener)
        return () => {
          eventListeners.delete(listener)
          eventUnsubscribed += 1
        }
      },
    },
  })
  await flush()
  assert.equal(sessionListeners.size, 1)
  assert.equal(eventListeners.size, 1)

  retention.sync(new Set([]))
  assert.equal(sessionListeners.size, 0)
  assert.equal(eventListeners.size, 0)
  assert.equal(sessionUnsubscribed, 1)
  assert.equal(eventUnsubscribed, 1)

  retention.sync(new Set(['s1']))
  await flush()
  assert.equal(sessionListeners.size, 1)
  assert.equal(eventListeners.size, 1)
  retention.dispose()
  assert.equal(sessionListeners.size, 0)
  assert.equal(eventListeners.size, 0)
  assert.equal(sessionUnsubscribed, 2)
  assert.equal(eventUnsubscribed, 2)
})

test('事件窗口的新回合冲掉旧失败，失败也会随 turn/end 落地', async () => {
  const { retention, record } = makeRetention()
  retention.sync(new Set(['s1']))
  const { settle } = fakeReference(record, 's1')
  const turnStart = () => ({ type: 'event', event: { type: 'turn/start', data: { turn: 2 } } })
  const turnEnd = (reason) => ({ type: 'event', event: { type: 'turn/end', data: { turn: 2, reason } } })
  const listeners = new Set()
  let snapshot = { running: false, lastAgentError: '模型不可用' }
  let window = {
    entries: [turnEnd({ kind: 'error' })],
    change: { kind: 'replace', entries: [] },
    hasMore: false,
    revision: 0,
  }
  const publish = (entries, change) => {
    window = { entries: [...window.entries, ...entries], change, hasMore: false, revision: window.revision + 1 }
    for (const listener of listeners) listener()
  }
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
  await flush()
  assert.deepEqual(record.states.at(-1), ['s1', { running: false, failed: true }])

  // 流式 chunk 之类的非边界追加不重算
  const chunksBefore = record.states.length
  publish([{ type: 'transient', event: { type: 'assistant/live-chunk' } }], {
    kind: 'append',
    entries: [{ type: 'transient', event: { type: 'assistant/live-chunk' } }],
  })
  assert.equal(record.states.length, chunksBefore)

  // leader 用 message_worker 续聊：新回合开始 → 旧失败消失
  snapshot = { running: true, lastAgentError: '模型不可用' }
  const start = turnStart()
  publish([start], { kind: 'append', entries: [start] })
  assert.deepEqual(record.states.at(-1), ['s1', { running: true, failed: false }])

  // 新回合成功结束：快照里的 lastAgentError 仍粘着，槽位也不再报失败
  snapshot = { running: false, lastAgentError: '模型不可用' }
  const end = turnEnd({ kind: 'completed' })
  publish([end], { kind: 'append', entries: [end] })
  assert.deepEqual(record.states.at(-1), ['s1', { running: false, failed: false }])
})

test('保留失败要报告，同一个会话只报一次', () => {
  const errors = []
  const retention = new SlotRetention({
    retain: () => { throw new Error('sessions.retain: unknown session nope') },
    onState: () => {},
    onDrop: () => {},
    onError: (message) => { errors.push(message) },
    retryAttempts: 0,
  })
  retention.sync(new Set(['nope']))
  retention.sync(new Set(['nope']))
  retention.sync(new Set(['nope']))
  assert.equal(errors.length, 1)
  assert.match(errors[0], /nope/)
  assert.match(errors[0], /sessions\.retain: unknown session nope/)
})

test('保留就绪失败也要报告，撤掉再加回会重新报告', async () => {
  const errors = []
  const retention = new SlotRetention({
    retain: () => ({ ready: Promise.reject(new Error('打开失败')), release: () => {} }),
    onState: () => {},
    onDrop: () => {},
    onError: (message) => { errors.push(message) },
  })
  retention.sync(new Set(['s1']))
  await flush()
  retention.sync(new Set([]))
  retention.sync(new Set(['s1']))
  await flush()
  assert.equal(errors.length, 2)
  assert.match(errors[0], /打开失败/)
  assert.match(errors[1], /打开失败/)
})

test('宿主其它错误只报告、不抛：一个槽位失败不能炸掉整块看板', () => {
  const errors = []
  const retention = new SlotRetention({
    retain: () => { throw new Error('subagent does not belong to the supplied parent') },
    onState: () => {},
    onDrop: () => {},
    onError: (message) => { errors.push(message) },
  })
  assert.doesNotThrow(() => retention.sync(new Set(['s1'])))
  assert.equal(errors.length, 1)
  assert.match(errors[0], /subagent does not belong to the supplied parent/)
  assert.equal(retention.entries.size, 0)
  assert.equal(isUnknownSessionError(new Error('sessions.retain: unknown session x')), true)
  assert.equal(isUnknownSessionError(new Error('宿主网络错误')), false)
})

test('宿主会话目录晚就绪：未知会话按次数重试，成功后不再报告', async () => {
  const attempts = []
  const errors = []
  const { retention, record } = makeRetention()
  const realRetain = retention.retain
  retention.retain = (sessionId) => {
    attempts.push(sessionId)
    // 前两次宿主还没认出这条会话，第三次才成功
    if (attempts.length < 3) throw new Error('sessions.retain: unknown session early')
    return realRetain(sessionId)
  }
  retention.onError = (message) => { errors.push(message) }
  retention.retryAttempts = 5
  retention.retryDelayMs = 1
  retention.sync(new Set(['s1']))
  await until(() => attempts.length >= 3 && retention.timers.size === 0)
  assert.deepEqual(attempts, ['s1', 's1', 's1'])
  assert.equal(retention.entries.size, 1)
  assert.deepEqual(errors, [])
  assert.deepEqual(record.retained, ['s1'])
})

test('未知会话重试用尽后报告一次，不无限重试', async () => {
  const attempts = []
  const errors = []
  const retention = new SlotRetention({
    retain: (sessionId) => { attempts.push(sessionId); throw new Error('sessions.retain: unknown session gone') },
    onState: () => {},
    onDrop: () => {},
    onError: (message) => { errors.push(message) },
    retryAttempts: 2,
    retryDelayMs: 1,
  })
  retention.sync(new Set(['s1']))
  await until(() => attempts.length >= 3 && retention.timers.size === 0)
  assert.deepEqual(attempts, ['s1', 's1', 's1'])
  assert.equal(errors.length, 1)
  assert.match(errors[0], /sessions\.retain: unknown session gone/)
  assert.equal(retention.entries.size, 0)
})

test('槽位撤掉时取消待跑的未知会话重试', async () => {
  const attempts = []
  const retention = new SlotRetention({
    retain: (sessionId) => { attempts.push(sessionId); throw new Error('sessions.retain: unknown session gone') },
    onState: () => {},
    onDrop: () => {},
    retryAttempts: 3,
    retryDelayMs: 1,
  })
  retention.sync(new Set(['s1']))
  retention.sync(new Set([]))
  await assertNoLateRetry(retention, attempts)
  assert.equal(retention.retries.size, 0)
})

test('dispose 后待跑的未知会话重试不再执行', async () => {
  const attempts = []
  const retention = new SlotRetention({
    retain: (sessionId) => { attempts.push(sessionId); throw new Error('sessions.retain: unknown session gone') },
    onState: () => {},
    onDrop: () => {},
    retryAttempts: 3,
    retryDelayMs: 1,
  })
  retention.sync(new Set(['s1']))
  retention.dispose()
  await assertNoLateRetry(retention, attempts)
  assert.equal(retention.retries.size, 0)
})

test('dispose 后迟到的同步不再保留', () => {
  const { retention, record } = makeRetention()
  retention.dispose()
  retention.sync(new Set(['s1']))
  assert.deepEqual(record.retained, [])
})

test('dispose 释放全部保留的会话，且不再回调状态更新', async () => {
  const { retention, record } = makeRetention()
  retention.sync(new Set(['s1', 's2']))
  retention.dispose()
  assert.deepEqual(record.released, ['s1', 's2'])
  assert.equal(retention.entries.size, 0)
  assert.deepEqual(record.dropped, [])
})

test('保留失败把原因与会话 id 交给看板 onError', () => {
  const reports = []
  const retention = new SlotRetention({
    retain: () => { throw new Error('subagent/unauthorized') },
    onState: () => {},
    onDrop: () => {},
    onError: (message, sessionId) => { reports.push({ message, sessionId }) },
    retryAttempts: 0,
  })
  assert.doesNotThrow(() => retention.sync(new Set(['root-1'])))
  assert.equal(reports.length, 1)
  assert.equal(reports[0].sessionId, 'root-1')
  assert.match(reports[0].message, /看板无法保留会话 root-1/)
  assert.match(reports[0].message, /subagent\/unauthorized/)
})

test('未知会话重试用尽：onError 带上会话与宿主原因', async () => {
  const reports = []
  const retention = new SlotRetention({
    retain: () => { throw new Error('sessions.retain: unknown session root-1') },
    onState: () => {},
    onDrop: () => {},
    onError: (message, sessionId) => { reports.push({ message, sessionId }) },
    retryAttempts: 1,
    retryDelayMs: 1,
  })
  retention.sync(new Set(['root-1']))
  await until(() => reports.length >= 1 && retention.timers.size === 0)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].sessionId, 'root-1')
  assert.match(reports[0].message, /sessions\.retain: unknown session root-1/)
})

test('失败槽位撤掉后错误从可见集合消失', () => {
  const errors = []
  const retention = new SlotRetention({
    retain: () => { throw new Error('subagent/unauthorized') },
    onState: () => {},
    onDrop: () => {},
    onError: (message, sessionId) => { errors.push({ message, sessionId }) },
    retryAttempts: 0,
  })
  retention.sync(new Set(['root-1']))
  assert.equal(errors.length, 1)
  retention.sync(new Set([]))
  assert.equal(filterRetainErrors(errors, '').length, 0)
  assert.equal(filterRetainErrors(errors, 'root-1').length, 1)
})

test('多条失败各自保留，撤掉一条只清自己', () => {
  const errors = [
    { sessionId: 'root-1', message: 'first' },
    { sessionId: 'root-2', message: 'second' },
  ]
  assert.deepEqual(filterRetainErrors(errors, 'root-1\nroot-2'), errors)
  assert.deepEqual(filterRetainErrors(errors, 'root-2'), [errors[1]])
  assert.deepEqual(filterRetainErrors(errors, 'root-1'), [errors[0]])
  assert.deepEqual(filterRetainErrors(errors, ''), [])
})

test('同一会话恢复后再失败，第二次仍能报告', () => {
  let attempt = 0
  const reports = []
  const retention = new SlotRetention({
    retain: () => {
      attempt += 1
      if (attempt === 1) throw new Error('第一次失败')
      if (attempt === 2) {
        return {
          ready: Promise.resolve({
            session: { getSnapshot: () => ({ running: true }), subscribe: () => () => {} },
            eventSource: { getSnapshot: emptyWindow, subscribe: () => () => {} },
          }),
          release: () => {},
        }
      }
      throw new Error('第二次失败')
    },
    onState: () => {},
    onDrop: () => {},
    onError: (message, sessionId) => { reports.push({ message, sessionId }) },
    retryAttempts: 0,
  })
  retention.sync(new Set(['s1']))
  assert.equal(reports.length, 1)
  retention.sync(new Set(['s1']))
  assert.equal(retention.reported.has('s1'), false)
  retention.sync(new Set([]))
  retention.sync(new Set(['s1']))
  assert.equal(reports.length, 2)
  assert.match(reports[1].message, /第二次失败/)
})

test('失败槽位撤掉再挂回，第二次失败仍报告', () => {
  let calls = 0
  const reports = []
  const retention = new SlotRetention({
    retain: () => {
      calls += 1
      throw new Error(`第${calls}次失败`)
    },
    onState: () => {},
    onDrop: () => {},
    onError: (message, sessionId) => { reports.push({ message, sessionId }) },
    retryAttempts: 0,
  })
  retention.sync(new Set(['s1']))
  retention.sync(new Set([]))
  retention.sync(new Set(['s1']))
  assert.equal(reports.length, 2)
  assert.match(reports[1].message, /第2次失败/)
})

test('撤槽后迟到的 ready 失败不再报告', async () => {
  let rejectReady
  const reports = []
  const retention = new SlotRetention({
    retain: () => ({
      ready: new Promise((resolve, reject) => { rejectReady = reject }),
      release: () => {},
    }),
    onState: () => {},
    onDrop: () => {},
    onError: (message, sessionId) => { reports.push({ message, sessionId }) },
    retryAttempts: 0,
  })
  retention.sync(new Set(['s1']))
  retention.sync(new Set([]))
  rejectReady(new Error('迟到的打开失败'))
  await flush()
  assert.equal(reports.length, 0)
})
