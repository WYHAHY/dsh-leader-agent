import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanupTempDirs, makeTempDir } from './helpers/temp-dir.js'
import { createDispatcher, buildNotificationText, buildWorkerReport } from '../src/host/dispatch.js'
import { foldTurns, renderTranscript } from '../src/host/worker-transcript.js'
import { describeTurnFailure } from '../src/shared/turn-failure.js'
import { createNotificationStore } from '../src/host/notification-store.js'
import { createCardStore } from '../src/host/cards/store.js'
import { createWorkerRegistry } from '../src/host/worker-registry.js'
import { applyCardTag, applyManualTags } from '../src/host/worker-tags.js'
import { createWorkerSessions } from '../src/host/worker-sessions.js'
import { createSpawnWorkerTool } from '../src/host/tools/spawn-worker.js'
import { createListWorkersTool, renderWorkerList } from '../src/host/tools/list-workers.js'
import { WORKER_STALL_SOURCE_KIND } from '../src/shared/worker-stall.js'
import { WORKER_REPORT_SOURCE_KIND } from '../src/shared/worker-report.js'

// 临时目录统一登记、测试结束后统一删：用例自己 rm 容易漏，也会在在途写盘
// 与删除之间撞出 ENOENT / ENOTEMPTY。
after(cleanupTempDirs)

/**
 * 等待条件成立。落盘与唤醒是异步链，固定轮次的等待会在慢机器上偶发失败。
 * @param {() => boolean | Promise<boolean>} predicate - 条件
 * @param {number} [timeoutMs] - 超时毫秒
 * @returns {Promise<boolean>} 条件是否成立
 */
async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return await predicate()
}

/**
 * 构造一个假的 dsh 上下文与会话工厂。
 * @returns {object} 测试夹具
 */
function createFixture({ permissions } = {}) {
  /** 建过的 worker 会话：{ sessionId, messages, disposed, appends } */
  const spawned = []
  /** 冷恢复过的会话 id */
  const resumed = []
  const delivered = []
  /** 已创建的 worker 会话（`sessions` 服务的假身按 id 查它） */
  const sessions = new Map()
  /** 会话标题改写记录 */
  const titles = new Map()
  /** 父会话 agent（测试用 `agents.set` 挂进来） */
  const parents = new Map()
  /** 宿主的活 agent 表：`agents.get()` 读它，dispose 后移除 */
  const hostAgents = new Map()
  /** 订阅上来的 `session/event` 监听器 */
  const sessionEventListeners = []
  /** 订阅上来的 `agent/inbox/claimed` 监听器 */
  const inboxClaimListeners = []
  /** 会话 id → 当前句柄的记录（冷恢复会用同一 id 再建一份） */
  const entries = new Map()
  /** 会话上已落盘的权限覆盖：`{ [sessionId]: { sandbox?, approval? } }` */
  const overrides = {}
  let sequence = 0

  /**
   * 造一个假 AgentHandle：`steer` 记录投递，session 供标题改写与身份判定。
   * @param {string} sessionId - 会话 id
   * @param {object} [options] - 宿主传给 create/resume 的完整参数
   * @returns {object} 句柄
   */
  function createHandle(sessionId, options = {}) {
    // pending 是投给 worker、还没被某个 step 取走的输入：宿主只在 `user/message`
    // 落盘时才算消费，结算归属要靠这条边界。
    const entry = {
      sessionId,
      options,
      messages: [],
      pending: [],
      turns: 0,
      openTurn: undefined,
      disposed: false,
      appends: [],
      // 照 0.2.2+ 的 agent.model 面：续聊换模型读 current()、写 select()。
      selection: { provider: 'mock', model: 'mock-echo', reasoningEffort: 'low', ...options.agentOptions },
      selections: [],
    }
    spawned.push(entry)
    entries.set(sessionId, entry)
    const session = {
      id: sessionId,
      header: { id: sessionId },
      append(type, data) {
        entry.appends.push({ type, data })
        // 覆盖事件落盘后该会话的有效权限就变了：回执回读的是这份状态。
        overrides[sessionId] ??= {}
        if (type === 'sandbox/mode') overrides[sessionId].sandbox = data.mode
        if (type === 'approval/policy') overrides[sessionId].approval = data.policy
      },
    }
    sessions.set(sessionId, session)
    const agent = {
      id: sessionId,
      session,
      steer(message) {
        // 投递失败（写句柄被别的进程占着、冷恢复被拒等）：记录要退回上一条。
        if (entry.deliverError !== undefined) throw entry.deliverError
        entry.messages.push(message)
        entry.pending.push(message)
        // 投递途中 worker 可能自己把上一轮报了：测试用它复现这类时序。
        if (typeof entry.onDeliver === 'function') entry.onDeliver(message)
      },
      followup() {},
      model: {
        current: () => entry.selection,
        select(selection) {
          entry.selections.push({ ...selection })
          entry.selection = { ...selection }
        },
      },
    }
    hostAgents.set(sessionId, agent)
    return {
      entry,
      handle: {
        agent,
        async dispose() {
          entry.disposed = true
          hostAgents.delete(sessionId)
          sessions.delete(sessionId)
        },
      },
    }
  }

  const agents = {
    async create(options) {
      sequence += 1
      const sessionId = options.sessionId ?? `worker-${sequence}`
      const { handle } = createHandle(sessionId, options)
      return handle
    },
    async resume(options) {
      const resumeSessionId = options.resumeSessionId
      resumed.push(resumeSessionId)
      // 冷恢复沿用同一个会话 id，历史消息不在这个假身里重建。
      const existing = spawned.find((item) => item.sessionId === resumeSessionId)
      if (existing !== undefined) existing.disposed = false
      const { handle } = createHandle(resumeSessionId, options)
      return handle
    },
    get(sessionId) {
      const parent = parents.get(sessionId)
      if (parent !== undefined) return parent
      return hostAgents.get(sessionId)
    },
    /** 测试用：把父会话 agent 挂进注册表，供通知投递解析。 */
    set(sessionId, agent) {
      parents.set(sessionId, agent)
    },
  }

  const ctx = {
    /**
     * 订阅会话事件的假身：派工器靠它结算 worker 的轮次。
     * @param {string} event - 事件名
     * @param {(session: object, payload: object) => unknown} listener - 监听器
     * @returns {() => void} 解除订阅
     */
    on(event, listener) {
      const listeners = event === 'session/event'
        ? sessionEventListeners
        : event === 'agent/inbox/claimed'
          ? inboxClaimListeners
          : undefined
      assert.notEqual(listeners, undefined, `未预期的宿主事件：${event}`)
      listeners.push(listener)
      return () => {
        const at = listeners.indexOf(listener)
        if (at >= 0) listeners.splice(at, 1)
      }
    },
    get(key) {
      if (key === 'agents') return agents
      if (key === 'sessions') return { get: (id) => sessions.get(id) }
      if (key === 'sessionTitle') {
        return {
          rename(session, title) {
            titles.set(session.id, title)
          },
        }
      }
      if (key === 'sessionPersistence') return { append() {} }
      if (key === 'sessionQuery') return { observeSession() {} }
      // 模型预检假件：只认一个「解析不了」的模型，其余原样通过。
      if (key === 'llm') {
        return {
          async resolveCallConfig(selection) {
            if (selection.model === 'missing') throw new Error('unknown model')
            return selection
          },
        }
      }
      // 权限服务照 rc.2 的方法面；默认不提供，只有权限继承用例打开。
      if (key === 'sandboxPolicy' && permissions !== undefined) {
        return {
          resolve: ({ session }) => ({ mode: overrides[session.id]?.sandbox ?? permissions.sandbox?.[session.id] ?? 'workspace-write' }),
          overrideOf: (session) => overrides[session.id]?.sandbox ?? permissions.sandbox?.[session.id] ?? 'workspace-write',
        }
      }
      if (key === 'approval' && permissions !== undefined) {
        return {
          config: { policy: 'ask' },
          overrideOf: (session) => overrides[session.id]?.approval ?? permissions.approval?.[session.id] ?? 'ask',
        }
      }
      return undefined
    },
  }
  /**
   * 把一条事件原样交给监听器（不自动补回合边界）。
   *
   * @param {string} sessionId - 会话 id
   * @param {object} event - 会话事件
   * @returns {Promise<unknown> | undefined} 结算结果
   */
  function emitRaw(sessionId, event) {
    const pending = sessionEventListeners
      .map((listener) => listener({ id: sessionId }, event))
      .filter((item) => item !== undefined)
    return pending.length === 0 ? undefined : Promise.all(pending).then((list) => list[0])
  }

  /**
   * 模拟宿主在步骤边界取走一条输入：`agent/inbox/claimed`。
   *
   * @param {string} sessionId - 会话 id
   * @param {object} message - 取走的用户消息
   * @param {number} turn - 回合序号
   * @returns {void}
   */
  function emitClaim(sessionId, message, turn) {
    for (const listener of inboxClaimListeners) {
      listener({ agent: { id: sessionId }, message, turn })
    }
  }

  /**
   * 开一个回合：宿主先落 `turn/start`，再把收件箱里取走的输入落成 `user/message`。
   *
   * 没有待取输入时补一条真人输入——夹具里的「用户下钻对话」就是这种回合，结算
   * 归属靠它区分。
   *
   * @param {string} sessionId - 会话 id
   * @returns {Promise<void>} 边界落完
   */
  async function beginTurn(sessionId) {
    const entry = entries.get(sessionId)
    if (entry === undefined) return
    entry.turns += 1
    entry.openTurn = entry.turns
    await emitRaw(sessionId, { type: 'turn/start', data: { turn: entry.openTurn } })
    const consumed = entry.pending.splice(0)
    for (const message of consumed) {
      emitClaim(sessionId, message, entry.openTurn)
      await emitRaw(sessionId, { type: 'user/message', data: message })
    }
    if (consumed.length === 0) {
      const message = {
        id: `user-${sessionId}-${entry.openTurn}`,
        role: 'user',
        content: [{ type: 'text', text: '用户插话' }],
        source: { kind: 'user' },
      }
      emitClaim(sessionId, message, entry.openTurn)
      await emitRaw(sessionId, { type: 'user/message', data: message })
    }
  }

  return {
    ctx,
    agents,
    spawned,
    resumed,
    delivered,
    sessions,
    titles,
    workers: createMemoryRegistry(),

    /**
     * 模拟宿主 append 一条会话事件。
     *
     * 返回监听器的结算结果（非结算事件返回 undefined）——宿主的 `session/event` 是
     * fire-and-forget，同步返回，所以结算是否完成要靠监听器自己的 promise。
     * `assistant/message` 与 `turn/end` 之前没有打开回合时，按宿主的顺序先补
     * `turn/start` 与这一轮取走的输入。
     *
     * @param {string} sessionId - 会话 id
     * @param {object} event - 会话事件
     * @returns {Promise<unknown> | undefined} 结算结果
     */
    async emitSessionEvent(sessionId, event) {
      const entry = entries.get(sessionId)
      const needsTurn = event?.type === 'assistant/message' || event?.type === 'turn/end'
      if (needsTurn && entry !== undefined && entry.openTurn === undefined) {
        await beginTurn(sessionId)
      }
      if (event?.type === 'turn/end' && entry !== undefined) entry.openTurn = undefined
      return await emitRaw(sessionId, event)
    },

    /**
     * 开一个回合：先落 `turn/start`，再落这一轮取走的输入。
     *
     * @param {string} sessionId - 会话 id
     * @returns {Promise<void>} 边界落完
     */
    startTurn(sessionId) {
      return beginTurn(sessionId)
    },

    /**
     * 只落 `turn/start`，不消费收件箱、也不补真人输入。
     *
     * 模拟模型 route 在 `preStep`/`prepareRequest` 就失败：这一轮已经打开，但
     * `user/message` 还没落盘，派工消息 id 无从归属。
     *
     * @param {string} sessionId - 会话 id
     * @param {object[]} [claims] - 这一轮宿主取走、但没落成 user/message 的输入
     * @returns {Promise<void>} 边界落完
     */
    async startTurnBare(sessionId, claims = []) {
      const entry = entries.get(sessionId)
      if (entry === undefined) return
      entry.turns += 1
      entry.openTurn = entry.turns
      await emitRaw(sessionId, { type: 'turn/start', data: { turn: entry.openTurn } })
      for (const message of claims) emitClaim(sessionId, message, entry.openTurn)
    },

    /**
     * 模拟 worker 的下一步取走收件箱里的输入（`steer` 的 next-step 边界）。
     *
     * `steer` 在回合进行中投进来的消息要等下一个 step 才落成 `user/message`；用例
     * 需要「并入当前轮」时显式调它。
     *
     * @param {string} sessionId - 会话 id
     * @returns {Promise<void>} 输入落完
     */
    async consumePending(sessionId) {
      const entry = entries.get(sessionId)
      if (entry === undefined) return
      const consumed = entry.pending.splice(0)
      for (const message of consumed) {
        emitClaim(sessionId, message, entry.openTurn)
        await emitRaw(sessionId, { type: 'user/message', data: message })
      }
    },

    /**
     * 让某个 worker 走完一轮：先落这一轮的 assistant 文本，再落 `turn/end`。
     *
     * @param {string} sessionId - 会话 id
     * @param {{ text?: string, reason?: object, withMessage?: boolean }} [options] - 轮次内容
     * @returns {Promise<unknown>} 结算结果（是否确实结算了一条在飞记录）
     */
    async finishTurn(sessionId, { text = '产物在此', reason = { kind: 'completed' }, withMessage = true } = {}) {
      if (withMessage) {
        await this.emitSessionEvent(sessionId, {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text }] } },
        })
      }
      return await this.emitSessionEvent(sessionId, { type: 'turn/end', data: { reason } })
    },
  }
}

/**
 * 内存版 worker 登记表假件：dispatch 测试不关心落盘，登记表落盘行为由
 * `worker-registry.test.js` 单独覆盖。
 * @returns {object} 登记表接口
 */
function createMemoryRegistry() {
  const workers = new Map()
  return {
    async register(worker) {
      const registeredAt = typeof worker.registeredAt === 'number' ? worker.registeredAt : Date.now()
      const lastUsedAt = typeof worker.lastUsedAt === 'number' ? worker.lastUsedAt : registeredAt
      workers.set(worker.childId, {
        tags: [],
        ...worker,
        registeredAt,
        lastUsedAt,
        lastActiveAt: typeof worker.lastActiveAt === 'number' ? worker.lastActiveAt : registeredAt,
      })
      return workers.get(worker.childId)
    },
    async get(childId) {
      return workers.get(childId)
    },
    async list() {
      return [...workers.values()].sort((left, right) => right.registeredAt - left.registeredAt)
    },
    async rename(childId, name) {
      const existing = workers.get(childId)
      if (existing === undefined) return undefined
      existing.name = name
      return existing
    },
    async markUsed(childId, at = Date.now()) {
      const existing = workers.get(childId)
      if (existing === undefined) return undefined
      existing.lastUsedAt = at
      existing.lastActiveAt = at
      delete existing.retiredAt
      return existing
    },
    async markActive(childId, at = Date.now()) {
      const existing = workers.get(childId)
      if (existing === undefined) return undefined
      existing.lastActiveAt = at
      delete existing.retiredAt
      return existing
    },
    async addCardTag(childId, cardTag, at = Date.now()) {
      const existing = workers.get(childId)
      if (existing === undefined) return undefined
      const { tags, dropped } = applyCardTag(existing.tags, cardTag)
      existing.tags = tags
      existing.lastActiveAt = at
      return { tags, dropped }
    },
    async updateTags(childId, { add, remove }, at = Date.now()) {
      const existing = workers.get(childId)
      if (existing === undefined) return undefined
      const { tags } = applyManualTags(existing.tags, { add, remove })
      existing.tags = tags
      existing.lastActiveAt = at
      return { tags }
    },
    async updateWorker(childId, { name, add, remove }, at = Date.now()) {
      const existing = workers.get(childId)
      if (existing === undefined) return undefined
      const { tags } = applyManualTags(existing.tags, { add, remove })
      if (typeof name === 'string' && name !== '') existing.name = name
      existing.tags = tags
      existing.lastActiveAt = at
      delete existing.retiredAt
      return { name: existing.name, tags }
    },
    async remove(childId) {
      return workers.delete(childId)
    },
    async setModel(childId, { agentOptions, modelSource }) {
      const existing = workers.get(childId)
      if (existing === undefined) return undefined
      existing.agentOptions = { ...agentOptions }
      if (modelSource !== undefined) existing.modelSource = modelSource
      return existing
    },
    async setAssignment(childId, assignment) {
      const existing = workers.get(childId)
      if (existing === undefined) return undefined
      existing.assignment = { cardId: assignment.cardId, slot: assignment.slot }
      return existing
    },
    async markReported(childId, at = Date.now()) {
      const existing = workers.get(childId)
      if (existing === undefined) return undefined
      existing.lastReportAt = at
      existing.lastUsedAt = at
      existing.lastActiveAt = at
      delete existing.retiredAt
      return existing
    },
  }
}

/**
 * 建派工器。leader 索引默认放行，个别用例覆盖它验证拒绝路径。
 * @param {object} options - 传给 createDispatcher 的选项
 * @returns {object} 派工器
 */
function makeDispatcher(options) {
  return createDispatcher({
    // worker 会话管理器用同一份假 ctx：它会去 ctx 取 agents / sessions / sessionTitle。
    workerSessions: createWorkerSessions({
      ctx: options.ctx,
      logger: options.logger,
      resolveSessionSelection: options.resolveSessionSelection,
    }),
    leaderIndex: {
      async awaitIndex() {
        return true
      },
      isLeaderSession: () => true,
    },
    ...options,
  })
}

/**
 * 建一个父 agent 假身。
 *
 * 记录走 `followup`：完成通知排进父会话的下一个 turn（inbox 的 next-turn 边界）。
 *
 * @param {string} id - 会话 id
 * @param {object[]} delivered - 收到的消息数组
 * @returns {object} agent 假身
 */
function createParent(id, delivered, status = 'idle') {
  return {
    id,
    status,
    followup(message) {
      delivered.push(message)
    },
  }
}

/**
 * 建 worker 并投递第一条任务消息。
 *
 * 派工已两段化：`dispatch` 只建会话、不开工，任务正文由 `message` 投递。
 * 大多数用例关心的是「派出去之后 worker 跑一轮」，用这个复合动作保持原语义；
 * 只验派工本身（身份、名册、绑卡、回滚）的用例直接调 `dispatcher.dispatch`。
 *
 * @param {object} dispatcher - 派工器
 * @param {object} options - 派工参数（含 `initialMessage`）
 * @returns {Promise<object>} 派工记录
 */
async function dispatchAndStart(dispatcher, { initialMessage, cardId, slot, ...rest }) {
  const record = await dispatcher.dispatch({
    ...rest,
    ...cardId === undefined ? {} : { cardId },
    ...slot === undefined ? {} : { slot },
  })
  if (initialMessage !== undefined) {
    await dispatcher.message({
      parent: rest.parent,
      sessionId: record.childId,
      message: initialMessage,
      signal: rest.signal,
      ...cardId === undefined ? {} : { cardId },
    })
  }
  return record
}

/**
 * 让最近派出的 worker 走完一轮（宿主落 `assistant/message` 与 `turn/end`）。
 *
 * @param {object} dispatcher - 派工器
 * @param {object} fixture - 夹具
 * @param {{ summary?: string, outcome?: 'completed' | 'failed' }} [options] - 回报内容
 * @returns {Promise<boolean>} 是否结算成功
 */
function finishWorker(dispatcher, fixture, { summary = '产物在此', outcome = 'completed' } = {}) {
  const target = fixture.spawned.at(-1)
  return fixture.finishTurn(target.sessionId, {
    text: summary,
    reason: outcome === 'completed' ? { kind: 'completed' } : { kind: 'error', error: { message: summary } },
  })
}

/**
 * 取某条 worker 收件箱里最后一条尚未取走的输入。
 *
 * @param {object} fixture - 夹具
 * @param {string} sessionId - worker 会话 id
 * @returns {object | undefined} 待取消息
 */
function pendingTask(fixture, sessionId) {
  return fixture.spawned.find((item) => item.sessionId === sessionId)?.pending.at(-1)
}

test('通知正文包含任务标签、状态与产物摘要', () => {
  const text = buildNotificationText(
    { name: '实现派工', childId: 'child-1' },
    { ok: true, result: { stopReason: 'completed', output: [{ type: 'text', text: '改完了' }] } },
  )
  assert.match(text, /实现派工/)
  assert.match(text, /child-1/)
  assert.match(text, /completed/)
  assert.match(text, /改完了/)
})

test('失败终态的通知正文写明失败原因', () => {
  const text = buildNotificationText(
    { name: '实现派工', childId: 'child-1' },
    { ok: false, error: new Error('模型不可用') },
  )
  assert.match(text, /failed/)
  assert.match(text, /模型不可用/)
})

test('worker 报失败时通知判失败并写明原因', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件长活',
    name: '长活',
    signal: new AbortController().signal,
  })
  await finishWorker(dispatcher, fixture, { summary: '产出被 max-tokens 截断', outcome: 'failed' })
  await waitFor(() => fixture.delivered.length === 1)

  const text = fixture.delivered[0].content[0].text
  assert.match(text, /状态：failed/)
  assert.match(text, /max-tokens/)
})

test('worker 一轮说完话就自动回报，不需要它调任何工具', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  // 宿主在收尾时自己落这两条事件：worker 全程没调过任何「报告完成」的工具。
  await fixture.finishTurn(childId, { text: '改完了 auth.js' })
  await waitFor(() => fixture.delivered.length === 1)

  assert.equal(dispatcher.inflightCount(), 0)
  assert.match(fixture.delivered[0].content[0].text, /改完了 auth\.js/)
  assert.match(fixture.delivered[0].content[0].text, /状态：completed/)
})

test('人直接跟 worker 聊的轮次不打扰 leader', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  await fixture.finishTurn(childId, { text: '这一轮做完了' })
  await waitFor(() => fixture.delivered.length === 1)

  // 人在这个 worker 会话里自己又问了一句：不经过派工器，没有在飞记录。
  const settled = await fixture.finishTurn(childId, { text: '顺手问一句' })
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(settled, false)
  assert.equal(fixture.delivered.length, 1)
})

test('一轮里有多个 step 时，摘要取最后一条 assistant 文本', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  // 一个 turn 里有多个 step，前面几步往往只有「我先看一下」这类过程叙述。
  await fixture.emitSessionEvent(childId, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '先看一下现有实现' }] } },
  })
  await fixture.emitSessionEvent(childId, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '改完了 auth.js，362 例全绿' }] } },
  })
  await fixture.emitSessionEvent(childId, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await waitFor(() => fixture.delivered.length === 1)

  const text = fixture.delivered[0].content[0].text
  assert.match(text, /改完了 auth\.js/)
  assert.doesNotMatch(text, /先看一下现有实现/)
})

test('这一轮只调了工具没说话，摘要如实说没产出文本', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  await fixture.finishTurn(fixture.spawned.at(-1).sessionId, { withMessage: false })
  await waitFor(() => fixture.delivered.length === 1)

  assert.match(fixture.delivered[0].content[0].text, /（worker 未产出文本）/)
})

test('被取消、被阻断、撞 token 上限的轮次都判失败并写明原因', async () => {
  const cases = [
    // `aborted.reason` 在 rc.2 是对象（`{ kind: 'user' | 'parent' | 'hook' | … }`），
    // 不是字符串——夹具按宿主真实形状造，渲染成 `[object Object]` 才能暴露出来。
    { reason: { kind: 'aborted', reason: { kind: 'user' } }, pattern: /被取消：user/ },
    { reason: { kind: 'blocked' }, pattern: /被阻断/ },
    { reason: { kind: 'max-tokens' }, pattern: /token 上限/ },
    { reason: { kind: 'error', error: { message: '模型不可用' } }, pattern: /失败原因：模型不可用/ },
  ]
  for (const { reason, pattern } of cases) {
    const fixture = createFixture()
    const home = await makeTempDir('dsh-leader-agent-dispatch-')
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)

    await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '实现派工',
      signal: new AbortController().signal,
    })
    // 失败的轮次里 assistant 文本往往只写到一半，摘要必须用终态原因而不是它。
    await fixture.finishTurn(fixture.spawned.at(-1).sessionId, { text: '写到一半', reason })
    await waitFor(() => fixture.delivered.length === 1)

    const text = fixture.delivered[0].content[0].text
    assert.match(text, /状态：failed/, `${JSON.stringify(reason)}`)
    assert.match(text, pattern)
    assert.doesNotMatch(text, /写到一半/, `${JSON.stringify(reason)} 不该拿半截产物当摘要`)
  }
})

test('漏传 leaderIndex 时装配直接报错，不静默跳过派工校验', () => {
  assert.throws(
    () => createDispatcher({ ctx: createFixture().ctx, store: {}, workers: {} }),
    /leaderIndex/,
  )
})

test('派工立即返回，不等待 worker 完成', async () => {  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const store = createNotificationStore({ home })
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
    const parent = createParent('parent-1', fixture.delivered)

    const record = await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '实现派工',
      signal: new AbortController().signal,
    })

    assert.match(record.childId, /^worker-/)
    assert.equal(dispatcher.inflightCount(), 1)
    assert.equal(fixture.delivered.length, 0)
  } finally {
  }
})

test('回合在飞时销毁：给 leader 投中断回报并清掉在飞记录', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const store = createNotificationStore({ home })
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)

    const record = await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '被销毁的派工',
      signal: new AbortController().signal,
    })
    assert.equal(dispatcher.hasInflight(record.childId), true)

    assert.equal(await dispatcher.notifyDisposed(record.childId, 'detach'), true)
    assert.equal(dispatcher.hasInflight(record.childId), false)
    assert.equal(dispatcher.inflightCount(), 0)
    await waitFor(() => fixture.delivered.length === 1)
    const text = fixture.delivered[0].content[0].text
    assert.match(text, /会话被销毁，任务中断/)
    assert.match(text, /来源：detach/)
    assert.match(text, /状态：failed/)
    assert.match(text, /本轮回报不会再到达/)
    // 已结算过的销毁不能再生成第二条回报。
    assert.equal(await dispatcher.notifyDisposed(record.childId, 'detach'), false)
  } finally {
  }
})

test('销毁回报落盘与 turn/end 并发时只发一条，不死锁也不重复', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const real = createNotificationStore({ home })
  let release
  let startedResolve
  const gate = new Promise((resolve) => { release = resolve })
  const started = new Promise((resolve) => { startedResolve = resolve })
  let held = false
  const store = {
    ...real,
    async enqueue(notification) {
      if (!held) {
        held = true
        startedResolve()
        await gate
      }
      return real.enqueue(notification)
    },
  }
  try {
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)
    const record = await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '并发销毁',
      signal: new AbortController().signal,
    })

    const disposing = dispatcher.notifyDisposed(record.childId, 'host')
    await started
    // 销毁回报已冻结摘要但还没落盘完；这个 turn/end 不能再生成第二条。
    assert.equal(await fixture.finishTurn(record.childId, { text: '不该被回报' }), false)
    release()
    assert.equal(await disposing, true)
    await waitFor(() => fixture.delivered.length === 1)
    assert.match(fixture.delivered[0].content[0].text, /会话被销毁，任务中断/)
    assert.doesNotMatch(fixture.delivered[0].content[0].text, /不该被回报/)
  } finally {
  }
})

test('中断回报落盘失败时恢复在飞记录，后续 turn/end 仍能结算', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const real = createNotificationStore({ home })
  let failEnqueue = true
  const store = {
    ...real,
    async enqueue(notification) {
      if (failEnqueue) {
        failEnqueue = false
        throw new Error('disk full')
      }
      return real.enqueue(notification)
    },
  }
  try {
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)
    const record = await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '落盘失败',
      signal: new AbortController().signal,
    })

    await assert.rejects(
      () => dispatcher.notifyDisposed(record.childId, 'detach'),
      /disk full/,
    )
    assert.equal(dispatcher.hasInflight(record.childId), true)
    assert.equal(await fixture.finishTurn(record.childId, { text: '落盘恢复后完成' }), true)
    await waitFor(() => fixture.delivered.length === 1)
    assert.match(fixture.delivered[0].content[0].text, /落盘恢复后完成/)
  } finally {
  }
})

test('中断回报投递失败仍已落盘，并记日志', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const logs = []
  const real = createNotificationStore({ home })
  const store = {
    ...real,
    async markDelivered() {
      throw new Error('write failed')
    },
  }
  try {
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store,
      workers: fixture.workers,
      logger: (line) => logs.push(line),
    })
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)
    const record = await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '投递失败',
      signal: new AbortController().signal,
    })

    assert.equal(await dispatcher.notifyDisposed(record.childId, 'host'), true)
    assert.equal(dispatcher.hasInflight(record.childId), false)
    assert.ok(logs.some((line) => line.includes('投递 worker') && line.includes('中断回报失败')))
  } finally {
  }
})

test('插件卸载后的中断回报落盘，重启 dispatcher 后补投', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const first = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  const record = await dispatchAndStart(first, {
    parent,
    initialMessage: '做一件事',
    name: '卸载中断',
    signal: new AbortController().signal,
  })

  first.dispose()
  assert.equal(await first.notifyDisposed(record.childId, 'unload'), true)
  const pending = await store.listPending()
  assert.equal(pending.length, 1)
  assert.match(pending[0].text, /会话被销毁，任务中断/)

  const restarted = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  await restarted.redeliverPending(parent)
  await waitFor(() => fixture.delivered.length === 1)
  assert.match(fixture.delivered[0].content[0].text, /会话被销毁，任务中断/)
})

test('turn/end 结算落盘失败后再 dispose：只留日志，不第二次回报', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const real = createNotificationStore({ home })
  let failEnqueue = true
  const logs = []
  const store = {
    ...real,
    async enqueue(notification) {
      if (failEnqueue) {
        failEnqueue = false
        throw new Error('disk full')
      }
      return real.enqueue(notification)
    },
  }
  try {
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store,
      workers: fixture.workers,
      logger: (line) => logs.push(line),
    })
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)
    const record = await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '已结束但落盘失败',
      signal: new AbortController().signal,
    })

    // turn/end 已冻结 summary，落盘失败后记录仍在内存里；此时再 dispose 只能
    // 按「这一轮已结束」处理，不能生成第二条中断回报。
    assert.equal(await fixture.finishTurn(record.childId, { text: '这一轮已结束' }), false)
    assert.equal(dispatcher.hasInflight(record.childId), false)
    assert.equal(await dispatcher.notifyDisposed(record.childId, 'detach'), false)
    assert.equal(fixture.delivered.length, 0)
    assert.ok(logs.some((line) => line.includes('结算 worker') && line.includes('disk full')))
  } finally {
  }
})

test('turn/end 先开始、dispose 在落盘中途：不重复回报且按完成结算', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const real = createNotificationStore({ home })
  let release
  let startedResolve
  const gate = new Promise((resolve) => { release = resolve })
  const started = new Promise((resolve) => { startedResolve = resolve })
  let held = false
  const store = {
    ...real,
    async enqueue(notification) {
      if (!held) {
        held = true
        startedResolve()
        await gate
      }
      return real.enqueue(notification)
    },
  }
  try {
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)
    const record = await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '反序并发',
      signal: new AbortController().signal,
    })

    const settling = fixture.finishTurn(record.childId, { text: '这一轮已完成' })
    await started
    // settle 已同步冻结 summary；此时 dispose 不算新的中断，不能抢在结算前发失败。
    assert.equal(dispatcher.hasInflight(record.childId), false)
    assert.equal(await dispatcher.notifyDisposed(record.childId, 'detach'), false)
    release()
    assert.equal(await settling, true)
    await waitFor(() => fixture.delivered.length === 1)
    assert.match(fixture.delivered[0].content[0].text, /这一轮已完成/)
    assert.doesNotMatch(fixture.delivered[0].content[0].text, /任务中断/)
  } finally {
  }
})

test('worker 完成后通知父会话并从队列移除', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const store = createNotificationStore({ home })
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)

    await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '实现派工',
      signal: new AbortController().signal,
    })
    await finishWorker(dispatcher, fixture)
    await waitFor(() => fixture.delivered.length === 1)
    await waitFor(async () => (await store.listPending()).length === 0)

    assert.equal(fixture.delivered.length, 1)
    assert.equal(fixture.delivered[0].role, 'user')
    assert.match(fixture.delivered[0].content[0].text, /产物在此/)
    assert.equal((await store.listPending()).length, 0)
  } finally {
  }
})

test('父会话正忙时通知先留队，空闲后自动投递', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  try {
    const store = createNotificationStore({ home })
    const parent = createParent('parent-1', fixture.delivered, 'running')
    fixture.agents.set('parent-1', parent)

    await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '实现派工',
      signal: new AbortController().signal,
    })
    await finishWorker(dispatcher, fixture)
    // leader 正忙：不投，通知留在落盘队列里
    await waitFor(async () => (await store.listPending()).length === 1)
    assert.equal(fixture.delivered.length, 0)

    // 转空闲后自动投递。投递与落盘的「已投递」标记之间有一步异步：
    // 消息先到父会话，队列文件随后才清——等两件事都成立再断言。
    parent.status = 'idle'
    await waitFor(async () => (
      fixture.delivered.length === 1 && (await store.listPending()).length === 0
    ), 5000)
    assert.equal(fixture.delivered.length, 1)
    assert.equal((await store.listPending()).length, 0)
  } finally {
    dispatcher.dispose()
  }
})

test('轮询重入不会重复投递同一条通知', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const real = createNotificationStore({ home })
  // 造出「两次轮询拿到同一份待投快照」：第一份读到的结果被缓存下来，
  // 之后每次轮询都返回它——两个轮询都认为这条通知还等着投。
  let calls = 0
  let snapshot = null
  const store = {
    listPending: async () => {
      calls += 1
      if (snapshot === null) snapshot = await real.listPending()
      await new Promise((resolve) => setTimeout(resolve, calls % 2 === 1 ? 800 : 300))
      return snapshot
    },
    markDelivered: (id) => real.markDelivered(id),
    markUndelivered: (id, reason) => real.markUndelivered(id, reason),
    enqueue: (notification) => real.enqueue(notification),
  }
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  try {
    const parent = createParent('parent-1', fixture.delivered, 'running')
    fixture.agents.set('parent-1', parent)
    await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '实现派工',
      signal: new AbortController().signal,
    })
    await finishWorker(dispatcher, fixture)
    await waitFor(async () => (await real.listPending()).length === 1)
    parent.status = 'idle'
    // 两轮轮询（500ms 一次）都跑过
    await new Promise((resolve) => setTimeout(resolve, 2000))
    assert.equal(fixture.delivered.length, 1)
  } finally {
    dispatcher.dispose()
  }
})

test('空闲检测读盘失败不会变成未处理拒绝', async () => {
  const fixture = createFixture()
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  const store = {
    listPending: async () => { throw new Error('EIO: i/o error, read') },
    markDelivered: async () => {},
    markUndelivered: async () => {},
    enqueue: async () => {},
  }
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  try {
    const parent = createParent('parent-1', fixture.delivered, 'running')
    fixture.agents.set('parent-1', parent)
    await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '实现派工',
      signal: new AbortController().signal,
    })
    await finishWorker(dispatcher, fixture)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.deepEqual(rejections, [])
    assert.equal(fixture.delivered.length, 0)
  } finally {
    process.off('unhandledRejection', onRejection)
    dispatcher.dispose()
  }
})

test('改造前落盘的旧通知补投不会失败', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  try {
    // PR #6 形状的记录：没有 summary / report / outcome 字段。
    await store.enqueue({
      id: 'note-old-1',
      childId: 'child-old',
      parentSessionId: 'parent-1',
      name: '实现派工',
      text: '任务「实现派工」已结束。\n子会话：child-old',
      createdAt: 1,
      attempts: 0,
    })
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)
    const delivered = await dispatcher.redeliverPending(parent)
    assert.equal(delivered, 1)
    assert.equal(fixture.delivered.length, 1)
    const source = fixture.delivered[0].source
    assert.equal(source.summary, '任务「实现派工」已结束。')
    assert.equal(source.worker.report, '')
    assert.equal(source.worker.outcome, 'completed')
  } finally {
    dispatcher.dispose()
  }
})

test('插件卸载后不再观察会话，也不再起定时器', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  try {
    dispatcher.dispose()
    // 卸载后即便父会话转空闲，也不该再有定时器把它投出去
    const parent = createParent('parent-1', fixture.delivered, 'idle')
    fixture.agents.set('parent-1', parent)
    await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '实现派工',
      signal: new AbortController().signal,
    })
    await finishWorker(dispatcher, fixture)
    await new Promise((resolve) => setTimeout(resolve, 1200))
    // 卸载时订阅已解除：worker 结束轮次也不会被结算，既不投递也不入队，
    // 更不该有轮询把它送出去。
    assert.equal(fixture.delivered.length, 0)
    assert.equal((await store.listPending()).length, 0)
  } finally {
    dispatcher.dispose()
  }
})

test('worker 最后一次回报的内容只取产物摘要或失败原因', () => {
  assert.equal(
    buildWorkerReport({ ok: true, result: { output: [{ type: 'text', text: '改完了' }] } }),
    '改完了',
  )
  assert.equal(buildWorkerReport({ ok: true, result: { output: [] } }), '（worker 未产出文本）')
  assert.equal(buildWorkerReport({ ok: false, error: new Error('模型不可用') }), '失败：模型不可用')
})

test('多块产物摘要按空行连接，交给 Markdown 渲染时不被折成一段', () => {
  const output = [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }]
  assert.equal(buildWorkerReport({ ok: true, result: { output } }), '第一段\n\n第二段')
  // 通知正文仍用单换行：同一个 messageText，分隔符由调用点决定。
  const text = buildNotificationText({ name: 'w', childId: 'c' }, { ok: true, result: { output } })
  assert.equal(text.includes('产物摘要：\n第一段\n第二段'), true)
})

test('超长产物按上限截断，协议字段与下一步不被挤掉', () => {
  const output = [{ type: 'text', text: '产'.repeat(6000) }]
  const text = buildNotificationText({ name: '实现派工', childId: 'child-1' }, { ok: true, result: { output } })
  assert.ok(text.length <= 4000, `正文长度 ${text.length} 超出上限`)
  // 截断要说清原长与去哪儿读全文：静默截断会被当成 worker 只写了这么多。
  assert.match(text, /已截断，原长 \d+ 码元/)
  assert.match(text, /read_worker_session 回看该 worker 的回合/)
  // 摘要再长也不能把「下一步」挤掉：它决定 leader 收到之后做什么。
  assert.match(text, /状态：completed/)
  assert.match(text, /下一步：按 leader 协议判断验收、返工或派新工。/)
})

test('失败原因超长时同样保留下一步与换模型提示', () => {
  const text = buildNotificationText(
    { name: '实现派工', childId: 'child-1', model: 'deepseek/reasoner' },
    { ok: false, error: new Error('错'.repeat(5000)) },
  )
  assert.ok(text.length <= 4000, `正文长度 ${text.length} 超出上限`)
  assert.match(text, /已截断，原长 \d+ 码元/)
  assert.match(text, /下一步：按 leader 协议判断验收、返工或派新工。/)
  assert.match(text, /list_worker_models/)
  assert.match(text, /message_worker 重试/)
})

test('回报气泡超长时标注原长并指向回看入口', () => {
  const report = buildWorkerReport({ ok: true, result: { output: [{ type: 'text', text: '乙'.repeat(5000) }] } })
  assert.ok(report.length <= 4000, `气泡正文长度 ${report.length} 超出上限`)
  assert.match(report, /已截断，原长 5000 码元/)
  assert.match(report, /read_worker_session/)
})

test('worker 名超长时压名字，协议字段与下一步不被挤掉', () => {
  const text = buildNotificationText(
    { name: '名'.repeat(5000), childId: 'child-1' },
    { ok: true, result: { output: [{ type: 'text', text: '完成' }] } },
  )
  assert.ok(text.length <= 4000, `正文长度 ${text.length} 超出上限`)
  assert.match(text, /状态：completed/)
  assert.match(text, /子会话：child-1/)
  assert.match(text, /下一步：按 leader 协议判断验收、返工或派新工。/)
  assert.doesNotMatch(text, /名{200}/)
})

test('长名 + 失败 + model：重投提示与协议字段仍在', () => {
  const text = buildNotificationText(
    { name: '名'.repeat(5000), childId: 'child-1', model: 'deepseek/reasoner' },
    { ok: false, error: new Error('错'.repeat(5000)) },
  )
  assert.ok(text.length <= 4000, `正文长度 ${text.length} 超出上限`)
  assert.match(text, /状态：failed/)
  assert.match(text, /下一步：按 leader 协议判断验收、返工或派新工。/)
  assert.match(text, /list_worker_models/)
  assert.match(text, /message_worker 重试/)
  assert.match(text, /失败原因：错+/)
})

test('失败气泡超长时也标注原长，不把错误栈整段塞进界面', () => {
  const report = buildWorkerReport({ ok: false, error: new Error('错'.repeat(5000)) })
  assert.ok(report.length <= 4000)
  assert.match(report, /已截断，原长 \d+ 码元/)
})

test('失败原因超长时，通知里可见的那段在回看里是子串', () => {
  const message = `错误：${'错'.repeat(5000)}`
  const reason = { kind: 'error', error: { message } }
  const notification = buildNotificationText(
    { name: '实现派工', childId: 'child-1' },
    { ok: false, error: new Error(describeTurnFailure(reason)) },
  )
  const start = notification.indexOf('失败原因：') + '失败原因：'.length
  const end = notification.indexOf('…（已截断')
  const visible = notification.slice(start, end)
  assert.ok(visible.length > 3000, `通知里可见的失败原因只有 ${visible.length} 码元`)
  assert.ok(visible.startsWith('错误：错'), '取失败原因前缀时定位错了')
  const { turns } = foldTurns([
    { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason } },
  ])
  const read = renderTranscript({ turns, sessionId: 'child-1', name: '实现派工', limit: 1 })
  assert.ok(read.includes(visible), `回看里没有通知可见的 ${visible.length} 码元失败原因`)
})

test('完成通知的产物摘要也在回看里读得到', () => {
  const output = [{ type: 'text', text: '产'.repeat(5000) }]
  const notification = buildNotificationText({ name: '实现派工', childId: 'child-1' }, { ok: true, result: { output } })
  const start = notification.indexOf('产物摘要：\n') + '产物摘要：\n'.length
  const end = notification.indexOf('…（已截断')
  const visible = notification.slice(start, end)
  const { turns } = foldTurns([
    { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } },
    { type: 'assistant/message', seq: 1, time: 1, data: { message: { content: [{ type: 'text', text: '产'.repeat(5000) }] } } },
    { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const read = renderTranscript({ turns, sessionId: 'child-1', name: '实现派工', limit: 1 })
  assert.ok(read.includes(visible), `回看里没有通知可见的 ${visible.length} 码元产物`)
})

test('父会话已销毁时通知留在队列等待补投', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const store = createNotificationStore({ home })
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
    const parent = createParent('parent-1', fixture.delivered)
    dispatcher.markDisposed('parent-1')

    await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '实现派工',
      signal: new AbortController().signal,
    })
    await finishWorker(dispatcher, fixture, { summary: '做完了' })
    await waitFor(async () => (await store.listPending()).length === 1)

    assert.equal(fixture.delivered.length, 0)
    assert.equal((await store.listPending()).length, 1)
  } finally {
  }
})

test('父会话注册后补投队列中的通知', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const store = createNotificationStore({ home })
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
    const parent = createParent('parent-1', fixture.delivered)
    dispatcher.markDisposed('parent-1')

    await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '实现派工',
      signal: new AbortController().signal,
    })
    await finishWorker(dispatcher, fixture, { summary: '做完了' })
    await waitFor(async () => (await store.listPending()).length === 1)
    assert.equal(fixture.delivered.length, 0)

    dispatcher.markAlive('parent-1')
    const delivered = await dispatcher.redeliverPending(parent)

    assert.equal(delivered, 1)
    assert.equal(fixture.delivered.length, 1)
    assert.equal((await store.listPending()).length, 0)
  } finally {
  }
})

test('连续自动续行达到上限后不再唤醒', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers, getAutoResumeLimit: () => 2 })
  try {
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)

    for (let index = 0; index < 3; index += 1) {
      await dispatchAndStart(dispatcher, {
        parent,
        initialMessage: '做一件事',
        name: `工 ${index}`,
        signal: new AbortController().signal,
      })
      await finishWorker(dispatcher, fixture, { summary: '做完了' })
      await waitFor(() => fixture.delivered.length === Math.min(index + 1, 2))
    }
    await waitFor(async () => (await store.listPending()).length === 1)

    assert.equal(fixture.delivered.length, 2)
    assert.equal((await store.listPending()).length, 1)
  } finally {
    dispatcher.dispose()
  }
})

test('撞续行上限后不再每轮重试', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers, getAutoResumeLimit: () => 1 })
  try {
    const parent = createParent('parent-1', fixture.delivered, 'running')
    fixture.agents.set('parent-1', parent)

    // 两条通知都在父会话忙时进等待表
    for (let index = 0; index < 2; index += 1) {
      await dispatchAndStart(dispatcher, {
        parent,
        initialMessage: '做一件事',
        name: `工 ${index}`,
        signal: new AbortController().signal,
      })
      await finishWorker(dispatcher, fixture, { summary: '做完了' })
    }
    await waitFor(async () => (await store.listPending()).length === 2)

    // 转空闲：第一条投出，第二条撞上限
    parent.status = 'idle'
    await waitFor(() => fixture.delivered.length === 1, 5000)
    await waitFor(async () => {
      const pending = await store.listPending()
      return pending.some((item) => typeof item.lastError === 'string' && item.lastError.includes('上限'))
    }, 5000)

    // 撞上限后不再每 500ms 重试：尝试次数不再增长
    const before = (await store.listPending()).map((item) => item.attempts ?? 0)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const after = (await store.listPending()).map((item) => item.attempts ?? 0)
    assert.deepEqual(after, before)
    assert.equal(fixture.delivered.length, 1)
  } finally {
    dispatcher.dispose()
  }
})

test('上限复位后被挡下的通知能重新投出', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers, getAutoResumeLimit: () => 1 })
  try {
    const parent = createParent('parent-1', fixture.delivered, 'running')
    fixture.agents.set('parent-1', parent)

    for (let index = 0; index < 2; index += 1) {
      await dispatchAndStart(dispatcher, {
        parent,
        initialMessage: '做一件事',
        name: `工 ${index}`,
        signal: new AbortController().signal,
      })
      await finishWorker(dispatcher, fixture, { summary: '做完了' })
    }
    await waitFor(async () => (await store.listPending()).length === 2)

    // 转空闲：第一条投出，第二条撞上限被挡下
    parent.status = 'idle'
    await waitFor(() => fixture.delivered.length === 1, 5000)
    await waitFor(async () => {
      const pending = await store.listPending()
      return pending.some((item) => typeof item.lastError === 'string' && item.lastError.includes('上限'))
    }, 5000)
    assert.equal(fixture.delivered.length, 1)

    // 用户开口：上限复位 → 被挡下的那条要能重新投出
    dispatcher.resetResumeCount('parent-1')
    await waitFor(() => fixture.delivered.length === 2, 5000)
    assert.equal(fixture.delivered.length, 2)
    assert.equal((await store.listPending()).length, 0)
  } finally {
    dispatcher.dispose()
  }
})

test('调高上限后释放被旧上限挡下的回报', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  let limit = 1
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers, getAutoResumeLimit: () => limit })
  try {
    const parent = createParent('parent-1', fixture.delivered, 'running')
    fixture.agents.set('parent-1', parent)

    for (let index = 0; index < 2; index += 1) {
      await dispatchAndStart(dispatcher, {
        parent,
        initialMessage: '做一件事',
        name: `工 ${index}`,
        signal: new AbortController().signal,
      })
      await finishWorker(dispatcher, fixture, { summary: '做完了' })
    }
    await waitFor(async () => (await store.listPending()).length === 2)

    // 父会话空闲：第一条投出，第二条被上限 1 挡下
    parent.status = 'idle'
    await waitFor(() => fixture.delivered.length === 1, 5000)
    await waitFor(async () => {
      const pending = await store.listPending()
      return pending.some((item) => typeof item.lastError === 'string' && item.lastError.includes('上限'))
    }, 5000)

    // 上限仍是 1：释放不动
    assert.equal(dispatcher.releaseExhausted(), 0)
    await new Promise((resolve) => { setTimeout(resolve, 600) })
    assert.equal(fixture.delivered.length, 1)

    // 调高到 2：释放被挡下的那条，父会话空闲时投出；再调一次不应重复计数
    limit = 2
    assert.equal(dispatcher.releaseExhausted(), 1)
    assert.equal(dispatcher.releaseExhausted(), 0, '释放后必须清掉 exhausted 标记，不能每次调用都算释放')
    assert.equal(await waitFor(() => fixture.delivered.length === 2, 5000), true, '调高后应投出第二条')
    assert.equal(
      await waitFor(async () => (await store.listPending()).length === 0, 5000),
      true,
      '投出后队列应清空',
    )
  } finally {
    dispatcher.dispose()
  }
})

test('调低上限不释放已挡下的回报', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  let limit = 2
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers, getAutoResumeLimit: () => limit })
  try {
    const parent = createParent('parent-1', fixture.delivered, 'running')
    fixture.agents.set('parent-1', parent)

    for (let index = 0; index < 3; index += 1) {
      await dispatchAndStart(dispatcher, {
        parent,
        initialMessage: '做一件事',
        name: `工 ${index}`,
        signal: new AbortController().signal,
      })
      await finishWorker(dispatcher, fixture, { summary: '做完了' })
    }
    await waitFor(async () => (await store.listPending()).length === 3)

    // 上限 2：前两条投出，第三条被挡下
    parent.status = 'idle'
    assert.equal(await waitFor(() => fixture.delivered.length === 2, 5000), true, '旧上限下应投出两条')
    assert.equal(
      await waitFor(async () => {
        const pending = await store.listPending()
        return pending.some((item) => typeof item.lastError === 'string' && item.lastError.includes('上限'))
      }, 5000),
      true,
      '第三条应被上限挡下',
    )

    // 调低到 1：已用 2 次，新上限覆盖不了，释放不能放行
    limit = 1
    assert.equal(dispatcher.releaseExhausted(), 0)
    await new Promise((resolve) => { setTimeout(resolve, 600) })
    assert.equal(fixture.delivered.length, 2)
    assert.equal((await store.listPending()).length, 1)

    // 人工开口重置计数后才放行
    dispatcher.resetResumeCount('parent-1')
    assert.equal(await waitFor(() => fixture.delivered.length === 3, 5000), true, '人工开口后应投出第三条')
    assert.equal(
      await waitFor(async () => (await store.listPending()).length === 0, 5000),
      true,
      '投出后队列应清空',
    )
  } finally {
    dispatcher.dispose()
  }
})

test('外部输入重置自动续行计数', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const store = createNotificationStore({ home })
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers, getAutoResumeLimit: () => 1 })
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)

    await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '工 0',
      signal: new AbortController().signal,
    })
    await finishWorker(dispatcher, fixture, { summary: '做完了' })
    await waitFor(() => fixture.delivered.length === 1)
    assert.equal(fixture.delivered.length, 1)

    dispatcher.resetResumeCount('parent-1')

    await dispatchAndStart(dispatcher, {
      parent,
      initialMessage: '做一件事',
      name: '工 1',
      signal: new AbortController().signal,
    })
    await finishWorker(dispatcher, fixture, { summary: '做完了' })
    await waitFor(() => fixture.delivered.length === 2)
    assert.equal(fixture.delivered.length, 2)
  } finally {
  }
})

test('spawn_worker 缺少调用方 agent 时报错', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const store = createNotificationStore({ home })
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
    const tool = createSpawnWorkerTool({ dispatcher })

    await assert.rejects(
      () => tool.execute({ name: '工' }, { signal: new AbortController().signal }),
      /调用方 agent/,
    )
    await assert.rejects(
      () => tool.execute({ name: '  ' }, { signal: new AbortController().signal, agent: createParent('p', []) }),
      /name 不能为空/,
    )
    // 旧调用还带任务正文：收下会让人以为已经开工，实际 worker 在等消息。
    await assert.rejects(
      () => tool.execute({ name: '工', initialMessage: '做一件事' }, { signal: new AbortController().signal, agent: createParent('p', []) }),
      /initialMessage 已移除/,
    )
    // 只给一半绑定参数会让人以为绑上了，实际什么都没写。
    await assert.rejects(
      () => tool.execute({ name: '工', cardId: 'card-1' }, { signal: new AbortController().signal, agent: createParent('p', []) }),
      /cardId 与 slot 必须成对/,
    )
    // 模型与 effort 传非字符串会被当成没传，worker 静默跑在别的模型上。
    await assert.rejects(
      () => tool.execute({ name: '工', model: 42 }, { signal: new AbortController().signal }),
      /model 必须是字符串/,
    )
    await assert.rejects(
      () => tool.execute({ name: '工', effort: 42 }, { signal: new AbortController().signal }),
      /effort 必须是字符串/,
    )
  } finally {
  }
})

test('spawn_worker 只建会话并返回子会话 id，不开工', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const store = createNotificationStore({ home })
    const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
    const tool = createSpawnWorkerTool({ dispatcher })

    const result = await tool.execute(
      { name: '实现派工' },
      { signal: new AbortController().signal, agent: createParent('parent-1', fixture.delivered) },
    )

    assert.match(result.childId, /^worker-/)
    assert.equal(result.status, 'spawned')
    assert.equal(result.name, '实现派工')
    // 建会话不产生模型调用：任务正文等 leader 的 message_worker。
    assert.equal(fixture.spawned[0].messages.length, 0)
    assert.equal(dispatcher.inflightCount(), 0)
  } finally {
  }
})

test('派工时 worker 继承 leader 的权限（沙箱模式 + 审批策略）', async () => {
  const fixture = createFixture({
    permissions: {
      sandbox: { 'leader-1': 'danger-full-access' },
      approval: { 'leader-1': 'never' },
    },
  })
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  // 权限来源是 leader 会话本身：宿主的默认 preset 不一定是用户当前选的那套。
  const parent = { ...createParent('leader-1', []), session: { id: 'leader-1' } }

  const record = await dispatcher.dispatch({
    parent,
    name: '实现派工',
    signal: new AbortController().signal,
  })

  assert.equal(record.childId, fixture.spawned[0].sessionId)
  assert.deepEqual(fixture.spawned[0].appends, [
    { type: 'sandbox/mode', data: { mode: 'danger-full-access', source: 'delegation' } },
    { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
  ])
  // 派工结果要带着继承到的权限：完全权限的 worker 不能在用户不知情时开跑。
  assert.equal(record.permission.sandbox, 'danger-full-access')
  assert.equal(record.permission.approval, 'never')
  assert.deepEqual(record.permission.skipped, [])
})

test('spawn_worker 把继承到的权限写进回执，完全权限要让 leader 看见', async () => {
  const fixture = createFixture({
    permissions: {
      sandbox: { 'leader-1': 'danger-full-access' },
      approval: { 'leader-1': 'never' },
    },
  })
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const tool = createSpawnWorkerTool({ dispatcher })

  const result = await tool.execute(
    { name: '实现派工' },
    {
      signal: new AbortController().signal,
      agent: { ...createParent('leader-1', fixture.delivered), session: { id: 'leader-1' } },
    },
  )

  assert.equal(result.permission.sandbox, 'danger-full-access')
  assert.equal(result.permission.approval, 'never')
  // 组合里没有 permissionPresets：回执不能带 `preset: undefined` 的键——值为
  // undefined 的键过不了宿主工具结果的 lossless JSON 判定，而报错发生在派工
  // 完成之后（会话已建、卡片已绑），留下挂卡的孤儿 worker。
  assert.equal('preset' in result.permission, false)
  const rendered = tool.output.render({}, result).map((block) => block.text).join('\n')
  assert.match(rendered, /完全访问、无审批/)
})

test('写失败时派工回执报 worker 的实际权限，不是继承目标', async () => {
  const fixture = createFixture({
    permissions: {
      sandbox: { 'leader-1': 'danger-full-access' },
      approval: { 'leader-1': 'never' },
    },
  })
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const tool = createSpawnWorkerTool({ dispatcher })
  // 让 worker 的覆盖事件写不进去：会话已建好但权限停在默认上。
  const realCreate = fixture.agents.create
  fixture.agents.create = async (options) => {
    const handle = await realCreate(options)
    handle.agent.session.append = () => {
      throw new Error('session is closed')
    }
    return handle
  }

  const result = await tool.execute(
    { name: '实现派工' },
    {
      signal: new AbortController().signal,
      agent: { ...createParent('leader-1', fixture.delivered), session: { id: 'leader-1' } },
    },
  )

  assert.equal(result.permission.sandbox, 'workspace-write')
  assert.equal(result.permission.approval, 'ask')
  assert.deepEqual(result.permission.skipped.map((item) => item.knob), ['sandbox', 'approval'])
  const rendered = tool.output.render({}, result).map((block) => block.text).join('\n')
  assert.doesNotMatch(rendered, /完全访问、无审批/)
  assert.match(rendered, /权限未完整继承/)
  assert.match(rendered, /未必比 leader 的权限更严/)
})

test('派工带 cardId 与 slot 时，绑定先于开工完成', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const store = createNotificationStore({ home })
    const cards = createCardStore({ home })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store,
      workers: fixture.workers,
      bindCardSlot: (input) => cards.bindSlot(input),
    })
    const card = await cards.create({ title: '任务' })

    const record = await dispatcher.dispatch({
      parent: createParent('parent-1', fixture.delivered),
      name: '实现派工',
      cardId: card.id,
      slot: 'dev',
      signal: new AbortController().signal,
    })

    // 绑定在返回前完成：leader 接下来的第一条消息就带着角色与卡片事实。
    const bound = await cards.get(card.id)
    assert.deepEqual(bound.slots, { dev: { sessionId: record.childId } })
    assert.equal(cards.slotIndex.get(record.childId), 'dev')
    assert.equal(cards.cardIndex.get(record.childId)[0].cardId, card.id)
    // 建会话本身仍然不投递任务。
    assert.equal(fixture.spawned[0].messages.length, 0)
    assert.equal(dispatcher.inflightCount(), 0)
  } finally {
  }
})

test('槽位已绑别的会话时派工失败，销毁新会话且不登记', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const lines = []
  try {
    const store = createNotificationStore({ home })
    const cards = createCardStore({ home })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store,
      workers: fixture.workers,
      logger: (line) => lines.push(line),
      bindCardSlot: (input) => cards.bindSlot(input),
    })
    const card = await cards.create({ title: '任务', slots: { dev: { sessionId: 'worker-old' } } })

    await assert.rejects(
      () => dispatcher.dispatch({
        parent: createParent('parent-1', fixture.delivered),
        name: '实现派工',
        cardId: card.id,
        slot: 'dev',
        signal: new AbortController().signal,
      }),
      /已绑到会话 worker-old/,
    )

    const childId = fixture.spawned[0].sessionId
    assert.equal(fixture.spawned[0].disposed, true)
    assert.equal(await fixture.workers.get(childId), undefined)
    assert.ok(lines.some((line) => new RegExp(`worker ${childId}.*来源：rollback`).test(line)))
  } finally {
  }
})

test('装配没有 bindCardSlot 时带卡派工明确报错，不静默不绑', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
    })
    await assert.rejects(
      () => dispatcher.dispatch({
        parent: createParent('parent-1', fixture.delivered),
        name: '实现派工',
        cardId: 'card-1',
        slot: 'dev',
        signal: new AbortController().signal,
      }),
      /bindCardSlot/,
    )
    assert.equal(fixture.spawned[0].disposed, true)
  } finally {
  }
})

test('spawn_worker 拒绝把别的项目的卡绑给本项目的 worker', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const cards = createCardStore({ home })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
      bindCardSlot: (input) => cards.bindSlot(input),
      getCard: (cardId) => cards.get(cardId),
      resolveProject: async (sessionId) => ({ id: sessionId === 'parent-a' ? 'project-a' : 'project-b' }),
    })
    const foreign = await cards.create({ title: 'B 项目的任务', projectId: 'project-b' })

    await assert.rejects(
      () => dispatcher.dispatch({
        parent: createParent('parent-a', fixture.delivered),
        name: '实现派工',
        cardId: foreign.id,
        slot: 'dev',
        signal: new AbortController().signal,
      }),
      /属于另一个项目/,
    )
    // 校验在建会话之前完成：不建 worker，也就不会把 B 项目的卡注入 A 的上下文。
    assert.equal(fixture.spawned.length, 0)
    assert.equal((await cards.get(foreign.id)).slots, undefined)
  } finally {
  }
})

test('spawn_worker 允许绑本项目的卡，归属闸不误伤正常派工', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const cards = createCardStore({ home })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
      bindCardSlot: (input) => cards.bindSlot(input),
      getCard: (cardId) => cards.get(cardId),
      resolveProject: async () => ({ id: 'project-a' }),
    })
    const card = await cards.create({ title: '本项目的任务', projectId: 'project-a' })

    const record = await dispatcher.dispatch({
      parent: createParent('parent-a', fixture.delivered),
      name: '实现派工',
      cardId: card.id,
      slot: 'dev',
      signal: new AbortController().signal,
    })

    assert.deepEqual((await cards.get(card.id)).slots, { dev: { sessionId: record.childId } })
  } finally {
  }
})

test('spawn_worker 带卡时拒绝已关闭或已归档的卡，不建会话', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const cards = createCardStore({ home })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
      bindCardSlot: (input) => cards.bindSlot(input),
      getCard: (cardId) => cards.get(cardId),
      resolveProject: async () => ({ id: 'project-a' }),
    })
    const done = await cards.create({ title: '已关闭', projectId: 'project-a' })
    await cards.update({ id: done.id, status: 'done' })
    const archived = await cards.create({ title: '已归档', projectId: 'project-a' })
    await cards.update({ id: archived.id, status: 'archived' })

    for (const [card, pattern] of [[done, /已关闭/], [archived, /已归档/]]) {
      await assert.rejects(
        () => dispatcher.dispatch({
          parent: createParent('parent-a', fixture.delivered),
          name: '实现派工',
          cardId: card.id,
          slot: 'dev',
          signal: new AbortController().signal,
        }),
        pattern,
      )
    }
    // 拒绝而不是静默跳过：一条会话都没建，调用方拿不到「成功」回执。
    assert.equal(fixture.spawned.length, 0)
  } finally {
  }
})

test('spawn_worker 拒绝把含直接子卡的父卡绑给 worker，不建会话', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const cards = createCardStore({ home })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
      bindCardSlot: (input) => cards.bindSlot(input),
      getCard: (cardId) => cards.get(cardId),
      listCards: () => cards.list(),
      resolveProject: async () => ({ id: 'project-a' }),
    })
    const parent = await cards.create({ title: '父卡', projectId: 'project-a' })
    await cards.create({ title: '子卡', parentId: parent.id, projectId: 'project-a' })

    await assert.rejects(
      () => dispatcher.dispatch({
        parent: createParent('parent-a', fixture.delivered),
        name: '实现派工',
        cardId: parent.id,
        slot: 'dev',
        signal: new AbortController().signal,
      }),
      /父卡是聚合容器、不直接派工/,
    )
    // 门禁在建会话之前：没有 worker，也没有绑定。
    assert.equal(fixture.spawned.length, 0)
    assert.equal((await cards.get(parent.id)).slots, undefined)
  } finally {
  }
})

test('绑定失败回滚时不做呈现：不改标题、不挂工作区', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const cards = createCardStore({ home })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
      bindCardSlot: (input) => cards.bindSlot(input),
      getCard: (cardId) => cards.get(cardId),
      resolveProject: async () => ({ id: 'project-a' }),
    })
    const card = await cards.create({ title: '任务', projectId: 'project-a', slots: { dev: { sessionId: 'worker-old' } } })

    await assert.rejects(
      () => dispatcher.dispatch({
        parent: createParent('parent-a', fixture.delivered),
        name: '实现派工',
        cardId: card.id,
        slot: 'dev',
        signal: new AbortController().signal,
      }),
      /已绑到会话 worker-old/,
    )

    // 改名会追加 session/title 事件、让零 turn 会话在磁盘上 materialize；
    // 绑定失败时它必须还没发生，回滚才真的不留半成品。
    assert.equal(fixture.titles.size, 0)
    assert.equal(fixture.spawned[0].disposed, true)
  } finally {
  }
})

test('未启用 agents 服务时派工明确报错', async () => {
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const store = createNotificationStore({ home })
    // 续聊后端都在，只缺建会话的 agents 服务：报错要指向真正的缺口。
    const dispatcher = makeDispatcher({
      ctx: {
        on: () => () => {},
        get: (key) => (key === 'sessionPersistence'
          ? { append() {} }
          : key === 'sessionQuery'
            ? { observeSession() {} }
            : undefined),
      },
      store,
    })
    await assert.rejects(
      () => dispatchAndStart(dispatcher, {
        parent: createParent('parent-1', []),
        initialMessage: '做一件事',
        name: '工',
        signal: new AbortController().signal,
      }),
      /agents/,
    )
  } finally {
  }
})

test('派工工具拒绝空的 name，不退回任务正文前缀', async () => {
  const dispatcher = { dispatch: async () => ({ childId: 'child-1', name: 'x' }) }
  const tool = createSpawnWorkerTool({ dispatcher })
  await assert.rejects(
    () => tool.execute({ initialMessage: '做一件事', name: 7 }, { signal: new AbortController().signal, agent: createParent('p', []) }),
    /name 不能为空/,
  )
  await assert.rejects(
    () => tool.execute({ initialMessage: '做一件事', name: '  ' }, { signal: new AbortController().signal, agent: createParent('p', []) }),
    /name 不能为空/,
  )
})

test('项目索引读不出来时拒绝派工，不拉起子会话', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    leaderIndex: {
      async awaitIndex() {
        return false
      },
      isLeaderSession: () => true,
    },
  })

  await assert.rejects(
    () => dispatchAndStart(dispatcher, {
      parent: createParent('parent-1', []),
      initialMessage: '做一件事',
      name: '工',
      signal: new AbortController().signal,
    }),
    /注册表尚未读出/,
  )
  assert.equal(fixture.spawned.length, 0)
})

test('非 leader 会话派工被拒绝', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    leaderIndex: {
      async awaitIndex() {
        return true
      },
      isLeaderSession: () => false,
    },
  })

  await assert.rejects(
    () => dispatchAndStart(dispatcher, {
      parent: createParent('普通会话', []),
      initialMessage: '做一件事',
      name: '工',
      signal: new AbortController().signal,
    }),
    /只有项目 leader 能派工/,
  )
  assert.equal(fixture.spawned.length, 0)
})

test('换下的 leader 不能再给原班 worker 发消息', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({ childId: 'child-9', parentSessionId: 'retired-1', name: '实现工' })
  // 工具面只在建会话时裁一次，退役不重建会话：旧会话手里仍留着 message_worker，
  // 身份必须在调用时再判一遍。索引里已经没有退役后的它。
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    leaderIndex: {
      async awaitIndex() {
        return true
      },
      isLeaderSession: (sessionId) => sessionId !== 'retired-1',
    },
  })

  await assert.rejects(
    () => dispatcher.message({
      parent: createParent('retired-1', fixture.delivered),
      sessionId: 'child-9',
      message: '接着做',
      signal: new AbortController().signal,
    }),
    /只有项目 leader 能给 worker 发消息/,
  )
  // 拒绝发生在投递之前：既没冷恢复，也没往 worker 里塞消息。
  assert.deepEqual(fixture.resumed, [])
  assert.deepEqual(fixture.delivered, [])
})

test('注册表没读出来时 message_worker 不投递', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({ childId: 'child-9', parentSessionId: 'parent-1', name: '实现工' })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    leaderIndex: {
      async awaitIndex() {
        return false
      },
      isLeaderSession: () => true,
    },
  })

  await assert.rejects(
    () => dispatcher.message({
      parent: createParent('parent-1', fixture.delivered),
      sessionId: 'child-9',
      message: '接着做',
      signal: new AbortController().signal,
    }),
    /注册表尚未读出/,
  )
  assert.deepEqual(fixture.resumed, [])
})

test('换 leader 后新 leader 接管原班 worker，退役会话仍然投不进去', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const workers = createWorkerRegistry({ home })
  await workers.register({ childId: 'child-9', parentSessionId: 'retired-1', name: '实现工' })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers,
    leaderIndex: {
      async awaitIndex() {
        return true
      },
      isLeaderSession: (sessionId) => sessionId === 'leader-2',
    },
  })
  const send = (parentId) => dispatcher.message({
    parent: createParent(parentId, fixture.delivered),
    sessionId: 'child-9',
    message: '接着做',
    signal: new AbortController().signal,
  })

  // 换人前：新 leader 过不了父会话校验（登记表里还是退役会话派的工）
  await assert.rejects(() => send('leader-2'), /别的会话派的/)

  // 接管：登记表归属与派工器内存态一起改投
  assert.deepEqual(await workers.reassignParent('retired-1', 'leader-2'), ['child-9'])
  dispatcher.reassignParent('retired-1', 'leader-2')
  assert.equal((await send('leader-2')).code, 'sent')

  // 退役会话自己仍然被身份闸挡住
  await assert.rejects(() => send('retired-1'), /只有项目 leader 能给 worker 发消息/)
})

test('换 leader 后，在飞 worker 的回报投给新 leader', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const workers = createWorkerRegistry({ home })
  // 接手会话能被 `sessionController` 解析出来：换人后投递靠这条路取新 agent
  // （在飞记录里那个是退役会话的活对象，已随改绑丢掉）。
  const handedOverMessages = []
  const handedOver = createParent('parent-2', handedOverMessages)
  const ctx = {
    ...fixture.ctx,
    get(key) {
      if (key === 'sessionController') {
        return {
          async resolveAgent(sessionId) {
            return sessionId === 'parent-2' ? { agent: handedOver } : { error: '会话不在内存' }
          },
        }
      }
      return fixture.ctx.get(key)
    },
  }
  const dispatcher = makeDispatcher({ ctx, store, workers })
  await dispatchAndStart(dispatcher, {
    parent: createParent('parent-1', fixture.delivered),
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const workerId = fixture.spawned.at(-1).sessionId

  // 换 leader：登记表与内存态改绑之后这批在飞记录才跟着换父会话
  await workers.reassignParent('parent-1', 'parent-2')
  assert.equal(dispatcher.reassignParent('parent-1', 'parent-2'), 1)
  await fixture.finishTurn(workerId, { text: '改完了' })

  // 回报投给了新 leader，退役会话那边一条都没有
  assert.equal(handedOverMessages.length, 1)
  assert.match(handedOverMessages[0].content?.[0]?.text ?? '', /实现派工/)
  assert.equal(fixture.delivered.length, 0)
  // 已投出：队列清空
  assert.deepEqual(await store.listPending(), [])
})

test('接管后按会话 id 补投：改投过来的通知直接送到新 leader', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  // 队列里躺着一条已改投给新 leader 的通知：它没有对应的在飞记录，也没人在等
  await store.enqueue({
    id: 'note-1',
    childId: 'child-1',
    parentSessionId: 'leader-2',
    name: '实现工',
    text: '任务「实现工」已结束。',
    createdAt: 1,
    attempts: 0,
  })
  const messages = []
  const parent2 = createParent('leader-2', messages)
  const ctx = {
    ...fixture.ctx,
    get(key) {
      if (key === 'sessionController') {
        return {
          async resolveAgent(sessionId) {
            return sessionId === 'leader-2' ? { agent: parent2 } : { error: '会话不在内存' }
          },
        }
      }
      return fixture.ctx.get(key)
    },
  }
  const dispatcher = makeDispatcher({ ctx, store, workers: createWorkerRegistry({ home }) })

  assert.equal(await dispatcher.redeliverPendingFor('leader-2'), 1)
  assert.equal(messages.length, 1)
  assert.match(messages[0].content?.[0]?.text ?? '', /实现工/)
  assert.deepEqual(await store.listPending(), [])
})

test('换 leader 交接：live 巡查提醒补投给新 leader，过期的丢弃', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const messages = []
  const parent2 = createParent('leader-2', messages)
  const ctx = {
    ...fixture.ctx,
    get(key) {
      if (key === 'sessionController') {
        return {
          async resolveAgent(sessionId) {
            return sessionId === 'leader-2' ? { agent: parent2 } : { error: '会话不在内存' }
          },
        }
      }
      return fixture.ctx.get(key)
    },
  }
  const dispatcher = makeDispatcher({ ctx, store, workers: fixture.workers })
  const parent1 = createParent('leader-1', fixture.delivered)
  fixture.agents.set('leader-1', parent1)
  await dispatchAndStart(dispatcher, {
    parent: parent1,
    initialMessage: '做一件长活',
    name: '长活',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const startedAt = (await dispatcher.workerFacts()).get(childId).runningSince
  assert.equal(typeof startedAt, 'number')

  // 旧 leader 盘上两条 stalled：一条对应仍在飞的同一轮，另一条 runStartedAt 已对不上。
  const base = {
    notice: 'stalled',
    childId,
    parentSessionId: 'leader-1',
    name: '长活',
    text: 'worker「长活」已连续 15 分钟没有回报，可能卡住了。',
    summary: 'worker「长活」已连续 15 分钟没有回报',
    createdAt: 1700000000000,
    attempts: 0,
  }
  await store.enqueue({ ...base, id: 'stall-live', runStartedAt: startedAt })
  await store.enqueue({ ...base, id: 'stall-stale', runStartedAt: startedAt - 1 })

  // 交接：在飞记录与盘上通知一起改绑到新 leader。
  assert.equal(dispatcher.reassignParent('leader-1', 'leader-2'), 1)
  assert.equal(await store.reassignParent('leader-1', 'leader-2'), 2)
  assert.equal(await dispatcher.redeliverPendingFor('leader-2'), 1)

  // 断言最终 delivered 的 source，而不是只数 reassignParent 的条数。
  assert.equal(messages.length, 1)
  assert.equal(messages[0].source.kind, WORKER_STALL_SOURCE_KIND)
  assert.equal(messages[0].source.stall.childSessionId, childId)
  assert.equal(messages[0].source.stall.runStartedAt, startedAt)
  assert.equal(fixture.delivered.length, 0)
  assert.deepEqual(await store.listPending(), [])
  dispatcher.dispose()
})

test('补投期间会话转忙：新进等待表的那条仍然送达', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  for (const id of ['note-a', 'note-b']) {
    await store.enqueue({
      id,
      childId: `child-${id}`,
      parentSessionId: 'leader-2',
      name: '实现工',
      text: `任务「${id}」已结束。`,
      createdAt: 1,
      attempts: 0,
    })
  }
  const messages = []
  // 投出第一条之后会话转忙：第二条只能先进等待表（补投这一轮里 delivered 已经是 1）
  const parent2 = {
    id: 'leader-2',
    status: 'idle',
    followup(message) {
      messages.push(message)
      this.status = 'busy'
    },
  }
  const ctx = {
    ...fixture.ctx,
    get(key) {
      if (key === 'sessionController') {
        return {
          async resolveAgent(sessionId) {
            return sessionId === 'leader-2' ? { agent: parent2 } : { error: '会话不在内存' }
          },
        }
      }
      return fixture.ctx.get(key)
    },
  }
  const dispatcher = makeDispatcher({ ctx, store, workers: createWorkerRegistry({ home }) })

  assert.equal(await dispatcher.redeliverPendingFor('leader-2'), 1)
  // 会话空闲下来之后，等待表里那条要自己投出去（整表删会把刚进去的它一起丢掉）
  parent2.status = 'idle'
  assert.equal(await waitFor(() => messages.length === 2), true)
  assert.deepEqual(await store.listPending(), [])
})

test('接管后等待中的通知按接手会话的额度计，不绕过自动续行上限', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const workers = createWorkerRegistry({ home })
  const handedOverMessages = []
  const handedOver = createParent('leader-2', handedOverMessages)
  const ctx = {
    ...fixture.ctx,
    get(key) {
      if (key === 'sessionController') {
        return {
          async resolveAgent(sessionId) {
            return sessionId === 'leader-2' ? { agent: handedOver } : { error: '会话不在内存' }
          },
        }
      }
      return fixture.ctx.get(key)
    },
  }
  const dispatcher = makeDispatcher({ ctx, store, workers, getAutoResumeLimit: () => 1 })
  // 旧 leader 正忙：这条回报进等待表，条目里的通知还带着旧父会话 id
  const retiredParent = createParent('parent-1', [], 'busy')
  await dispatchAndStart(dispatcher, {
    parent: retiredParent,
    initialMessage: '第一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  await fixture.finishTurn(fixture.spawned.at(-1).sessionId, { text: '第一件事做完了' })
  assert.equal((await store.listPending()).length, 1)

  await workers.reassignParent('parent-1', 'leader-2')
  // 这一轮已经没有在飞记录（工已结算），改绑要动的是等待表里的那条通知
  dispatcher.reassignParent('parent-1', 'leader-2')
  // 等待表里的那条投给新会话：额度记在新会话名下（上限 1，这里用掉唯一一次）
  assert.equal(await waitFor(() => handedOverMessages.length === 1), true)

  const second = await dispatchAndStart(dispatcher, {
    parent: handedOver,
    initialMessage: '第二件事',
    name: '再来一单',
    signal: new AbortController().signal,
  })
  await fixture.finishTurn(second.childId, { text: '第二件事做完了' })
  // 额度已满：第二条不投，留在队列里等人工开口，而不是被当成 0 额度继续投
  assert.equal(handedOverMessages.length, 1)
  const pending = await store.listPending()
  assert.equal(pending.length, 1)
  assert.match(pending[0].lastError, /连续自动续行已达上限/)
})

test('接管后新会话不可达：在飞回报留给新会话，不投给退役会话', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const workers = createWorkerRegistry({ home })
  // ctx 没有 sessionController：投递只可能回落到记录里握着的 parent 活对象
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers })
  const retiredMessages = []
  await dispatchAndStart(dispatcher, {
    parent: createParent('parent-1', retiredMessages),
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const workerId = fixture.spawned.at(-1).sessionId

  await workers.reassignParent('parent-1', 'parent-2')
  dispatcher.reassignParent('parent-1', 'parent-2')
  await fixture.finishTurn(workerId, { text: '改完了' })

  // 换人之后的回报不能落进一个已经不能动手的会话
  assert.deepEqual(retiredMessages, [])
  const pending = await store.listPending()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].parentSessionId, 'parent-2')
})

test('投递途中 worker 报完工，不误报发不出去', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  // worker 在收到续聊消息的同时收尾了这一轮：这次 `turn/end` 落在投递过程中，
  // 投递方不能因为记录被结算掉就误报失败。
  const entry = fixture.spawned.find((item) => item.sessionId === record.childId)
  entry.onDeliver = () => {
    void fixture.finishTurn(record.childId, { text: '上一轮做完了' })
  }

  const outcome = await dispatcher.message({
    parent,
    sessionId: record.childId,
    message: '接着做',
    signal: new AbortController().signal,
  })

  assert.equal(outcome.code, 'merged')
  assert.equal(outcome.name, '实现派工')
})

test('续聊轮 worker 报失败时通知判失败', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '续聊工',
    signal: new AbortController().signal,
  })
  const outcome = await dispatcher.message({
    parent,
    sessionId: record.childId,
    message: '接着做',
    signal: new AbortController().signal,
  })
  assert.equal(outcome.code, 'merged')

  await finishWorker(dispatcher, fixture, { summary: '依赖装不上', outcome: 'failed' })
  await waitFor(() => fixture.delivered.length === 1)

  assert.match(fixture.delivered[0].content[0].text, /状态：failed/)
  assert.match(fixture.delivered[0].content[0].text, /失败原因/)
})

test('续聊轮正常结束仍报完成', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '续聊工',
    signal: new AbortController().signal,
  })
  await dispatcher.message({
    parent,
    sessionId: record.childId,
    message: '接着做',
    signal: new AbortController().signal,
  })
  await finishWorker(dispatcher, fixture, { summary: '续聊产物' })
  await waitFor(() => fixture.delivered.length === 1)

  assert.match(fixture.delivered[0].content[0].text, /状态：completed/)
  assert.match(fixture.delivered[0].content[0].text, /续聊产物/)
})

test('关闭卡片后 worker 被释放，可以接新任务', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const store = createNotificationStore({ home })
    const cards = createCardStore({ home })
    await fixture.workers.register({ childId: 'child-1', parentSessionId: 'parent-1', name: 'dev-a' })
    const card = await cards.create({ title: '旧活', slots: { dev: { sessionId: 'child-1' } } })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store,
      workers: fixture.workers,
      listCardBindings: (sessionId) => cards.bindingsOf(sessionId),
    })
    const parent = createParent('parent-1', fixture.delivered)

    // 挂着未完成的卡：不能接别的工作。
    await assert.rejects(
      () => dispatcher.message({
        parent,
        sessionId: 'child-1',
        message: '去做别的活',
        signal: new AbortController().signal,
      }),
      /挂着未完成的卡/,
    )

    // 关闭卡片即释放槽位：绑定真的被清掉（不只是门禁放行），角色与卡片注入
    // 也随之停止；否则 worker 收工后仍带着旧卡的上下文。
    await cards.update({ id: card.id, status: 'done' })
    assert.deepEqual((await cards.get(card.id)).slots, {})
    assert.equal(cards.slotIndex.has('child-1'), false)
    assert.equal(cards.cardIndex.has('child-1'), false)

    // 同一条 worker 立刻可以接新任务。
    const result = await dispatcher.message({
      parent,
      sessionId: 'child-1',
      message: '去做新活',
      signal: new AbortController().signal,
    })
    assert.equal(result.code, 'sent')
  } finally {
  }
})

test('listWorkers 列出本项目未归档 worker 的模型与 effort，最近使用在前', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({
    childId: 'child-a',
    parentSessionId: 'parent-1',
    name: 'dev-a',
    agentOptions: { provider: 'deepseek', model: 'chat', reasoningEffort: 'high' },
    modelSource: 'slot',
    lastUsedAt: 100,
    lastActiveAt: 100,
  })
  await fixture.workers.register({
    childId: 'child-b',
    parentSessionId: 'parent-1',
    name: 'dev-b',
    agentOptions: { provider: 'qwen', model: 'coder' },
    modelSource: 'spawn',
    lastUsedAt: 300,
    lastActiveAt: 300,
  })
  await fixture.workers.register({ childId: 'child-other', parentSessionId: 'parent-2', name: '别的 leader' })
  await fixture.workers.register({
    childId: 'child-archived',
    parentSessionId: 'parent-1',
    name: '已归档',
    lastUsedAt: 400,
  })
  await fixture.workers.register({ childId: 'child-old', parentSessionId: 'parent-1', name: '旧工', lastUsedAt: 50, lastActiveAt: 50 })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    archivedSessionIds: () => ['child-archived'],
  })

  const roster = await dispatcher.listWorkers({ parent: createParent('parent-1', fixture.delivered) })
  assert.equal(roster.archivedKnown, true)
  assert.deepEqual(roster.workers.map((worker) => worker.sessionId), ['child-b', 'child-a', 'child-old'])
  const first = roster.workers[0]
  assert.equal(first.sessionId, 'child-b')
  assert.equal(first.name, 'dev-b')
  assert.equal(first.model, 'qwen/coder')
  assert.equal(first.modelSource, 'spawn')
  assert.equal(first.running, false)
  assert.deepEqual(first.cards, [])
  assert.deepEqual(first.tags, [])
  assert.equal(first.lastUsedAt, 300)
  assert.equal(first.lastActiveAt, 300)
  assert.equal(first.cold, true)
  assert.equal(roster.workers[1].effort, 'high')
  assert.equal(roster.workers[1].modelSource, 'slot')
  // 旧登记没有 agentOptions：模型是「未记录」，不能拿部署默认冒充。
  assert.equal(roster.workers[2].model, undefined)
  assert.equal(roster.workers[2].modelSource, undefined)

  const limited = await dispatcher.listWorkers({ parent: createParent('parent-1', fixture.delivered), limit: 2 })
  assert.equal(limited.total, 3)
  assert.deepEqual(limited.workers.map((worker) => worker.sessionId), ['child-b', 'child-a'])
})

test('list_workers 集成：includeRetired 输出行内已退休，默认路径不列退休行', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({ childId: 'child-active', parentSessionId: 'parent-1', name: '在职工' })
  await fixture.workers.register({
    childId: 'child-retired',
    parentSessionId: 'parent-1',
    name: '退休工',
    retiredAt: 1,
  })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    archivedSessionIds: () => [],
  })
  const tool = createListWorkersTool({ dispatcher })
  const parent = createParent('parent-1', fixture.delivered)

  const withRetired = await tool.execute({ includeRetired: true }, { agent: parent })
  assert.match(withRetired, /worker「退休工」/)
  assert.match(withRetired, /状态 .*（已退休）/)

  const defaultView = await tool.execute({}, { agent: parent })
  assert.match(defaultView, /worker「在职工」/)
  assert.doesNotMatch(defaultView, /worker「退休工」/)
  assert.doesNotMatch(defaultView, /（已退休）/)
})

test('listWorkers 优先读活 agent 的当前模型，并标出在跑', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    archivedSessionIds: () => [],
  })
  const parent = createParent('parent-1', fixture.delivered)
  const record = await dispatchAndStart(dispatcher, {
    parent,
    name: 'dev-live',
    model: 'deepseek/chat',
    initialMessage: '干活',
    signal: new AbortController().signal,
  })
  // 用户在 worker 会话里换了模型：活 agent 的 route 与登记表的派工 route 不一致。
  fixture.agents.get(record.childId).model.select({ provider: 'qwen', model: 'coder', reasoningEffort: 'low' })

  const roster = await dispatcher.listWorkers({ parent })
  assert.equal(roster.workers[0].model, 'qwen/coder')
  assert.equal(roster.workers[0].effort, 'low')
  assert.equal(roster.workers[0].modelSource, 'live')
  assert.equal(roster.workers[0].running, true)
  assert.equal(typeof roster.workers[0].runningSince, 'number')
})

test('listWorkers 带上挂着的未完成卡，并支持逐会话读取回退', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({ childId: 'child-bound', parentSessionId: 'parent-1', name: 'dev-bound' })
  const cards = createCardStore({ home })
  const card = await cards.create({ title: '看板上的活', slots: { dev: { sessionId: 'child-bound' } } })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    archivedSessionIds: () => [],
    // 只有逐会话读取的旧提供方：名册要能退回这条路。
    listCardBindings: (sessionId) => cards.bindingsOf(sessionId),
  })

  const roster = await dispatcher.listWorkers({ parent: createParent('parent-1', fixture.delivered) })
  assert.equal(roster.workers[0].cards.length, 1)
  assert.equal(roster.workers[0].cards[0].cardId, card.id)
  assert.equal(roster.workers[0].cards[0].title, '看板上的活')
  assert.equal(roster.workers[0].cards[0].slot, 'dev')
  assert.equal(typeof roster.workers[0].cards[0].number, 'number')
})

test('listWorkers 读不到归档集合时列出全部登记并标明 archivedKnown=false', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({ childId: 'child-a', parentSessionId: 'parent-1', name: 'dev-a' })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })

  const roster = await dispatcher.listWorkers({ parent: createParent('parent-1', fixture.delivered) })
  assert.equal(roster.archivedKnown, false)
  assert.deepEqual(roster.workers.map((worker) => worker.sessionId), ['child-a'])

  // 生产装配在注册表缺失时让 provider 返回 undefined，而不是换成空数组：
  // 「读到空集合」不能当成「读不到」，否则名册的归档未知提示永远不会触发。
  const registryMissing = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    archivedSessionIds: () => undefined,
  })
  const missing = await registryMissing.listWorkers({ parent: createParent('parent-1', fixture.delivered) })
  assert.equal(missing.archivedKnown, false)
  assert.deepEqual(missing.workers.map((worker) => worker.sessionId), ['child-a'])
})

test('listWorkers 在 workerSessions 没有 get 时回落到宿主 agents，不抛 TypeError', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({
    childId: 'child-a',
    parentSessionId: 'parent-1',
    name: 'dev-a',
    agentOptions: { provider: 'deepseek', model: 'chat' },
  })
  const dispatcher = createDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    workerSessions: { spawn: async () => {}, send: async () => {} },
    leaderIndex: {
      async awaitIndex() {
        return true
      },
      isLeaderSession: () => true,
    },
    archivedSessionIds: () => [],
  })

  const roster = await dispatcher.listWorkers({ parent: createParent('parent-1', fixture.delivered) })
  assert.equal(roster.workers[0].model, 'deepseek/chat')
})

test('listWorkers 在没派过工的项目里返回空名册', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    archivedSessionIds: () => [],
  })
  const roster = await dispatcher.listWorkers({ parent: createParent('parent-1', fixture.delivered) })
  assert.deepEqual(roster.workers, [])
  assert.equal(roster.total, 0)
  assert.equal(roster.archivedKnown, true)
  assert.equal(typeof roster.cursorFor, 'function')
})

test('listWorkers 拒绝非 leader 与索引未就绪，避免把别人的 worker 列出去', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const parent = createParent('parent-1', fixture.delivered)
  const notLeader = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    archivedSessionIds: () => [],
    leaderIndex: {
      async awaitIndex() {
        return true
      },
      isLeaderSession: () => false,
    },
  })
  await assert.rejects(
    () => notLeader.listWorkers({ parent }),
    /只有项目 leader 能列本项目的 worker/,
  )

  const pending = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    archivedSessionIds: () => [],
    leaderIndex: {
      async awaitIndex() {
        return false
      },
      isLeaderSession: () => true,
    },
  })
  await assert.rejects(
    () => pending.listWorkers({ parent }),
    /项目注册表尚未读出/,
  )
})

test('投递未声明 cardId 而 worker 挂着未完成的卡时拒绝', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({ childId: 'child-9', parentSessionId: 'parent-1', name: '实现工' })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    listCardBindings: async (sessionId) => (sessionId === 'child-9'
      ? [{ cardId: 'card-1', number: 7, title: '实现登录', status: 'active', slot: 'dev' }]
      : []),
  })

  await assert.rejects(
    () => dispatcher.message({
      parent: createParent('parent-1', fixture.delivered),
      sessionId: 'child-9',
      message: '接着做',
      signal: new AbortController().signal,
    }),
    (error) => {
      assert.match(error.message, /未声明同卡/)
      assert.match(error.message, /#7 实现登录/)
      assert.match(error.message, /card-1/)
      assert.match(error.message, /槽位 dev/)
      return true
    },
  )
  // 拒绝发生在投递之前：既没建会话，也没冷恢复。
  assert.equal(fixture.spawned.length, 0)
  assert.deepEqual(fixture.resumed, [])
})

test('声明同卡时放行，声明别的卡时拒绝', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({ childId: 'child-9', parentSessionId: 'parent-1', name: '实现工' })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    listCardBindings: async (sessionId) => (sessionId === 'child-9'
      ? [{ cardId: 'card-1', number: 7, title: '实现登录', status: 'active', slot: 'dev' }]
      : []),
  })
  const parent = createParent('parent-1', fixture.delivered)

  const status = await dispatcher.message({
    parent,
    sessionId: 'child-9',
    message: '接着做',
    cardId: 'card-1',
    signal: new AbortController().signal,
  })
  assert.equal(status.code, 'sent')

  await assert.rejects(
    () => dispatcher.message({
      parent,
      sessionId: 'child-9',
      message: '换个活',
      cardId: 'card-2',
      signal: new AbortController().signal,
    }),
    (error) => {
      assert.match(error.message, /不一致/)
      assert.match(error.message, /card-2/)
      return true
    },
  )
})

test('同时挂两张未完成的卡时拒绝投递，声明哪张都一样', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({ childId: 'child-9', parentSessionId: 'parent-1', name: '实现工' })
  const bindings = [
    { cardId: 'card-1', number: 7, title: '实现登录', status: 'active', slot: 'dev' },
    { cardId: 'card-2', number: 8, title: '审查登录', status: 'active', slot: 'review' },
  ]
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    listCardBindings: async (sessionId) => (sessionId === 'child-9' ? bindings : []),
  })
  const parent = createParent('parent-1', fixture.delivered)

  // 两条工作线并行时产物无从归属；角色注入本来就只按一张卡算，上下文早就不一致。
  for (const cardId of ['card-1', 'card-2', undefined]) {
    await assert.rejects(
      () => dispatcher.message({
        parent,
        sessionId: 'child-9',
        message: '接着做',
        ...(cardId === undefined ? {} : { cardId }),
        signal: new AbortController().signal,
      }),
      (error) => {
        assert.match(error.message, /同时挂着 2 张未完成的卡/)
        assert.match(error.message, /#7 实现登录/)
        assert.match(error.message, /#8 审查登录/)
        assert.match(error.message, /只留一张 active 卡/)
        return true
      },
    )
  }
  assert.deepEqual(fixture.resumed, [])
})

test('挂着已完成卡的 worker 可以直接投递', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({ childId: 'child-9', parentSessionId: 'parent-1', name: '实现工' })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    listCardBindings: async () => ([{ cardId: 'card-1', number: 7, title: '实现登录', status: 'done', slot: 'dev' }]),
  })

  const status = await dispatcher.message({
    parent: createParent('parent-1', fixture.delivered),
    sessionId: 'child-9',
    message: '接新活',
    signal: new AbortController().signal,
  })
  assert.equal(status.code, 'sent')
})

test('派工时把 worker 会话标题定成 name', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: 'research-sources',
    signal: new AbortController().signal,
  })

  // 不钉住标题时宿主会按首条 user 消息自动起名，侧栏看到的是任务正文前几个字。
  assert.equal(fixture.titles.get(record.childId), 'research-sources')
})

test('宿主缺 sessionTitle 服务时派工照常成功，只是标题保持默认', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const warnings = []
  const inner = fixture.ctx.get
  fixture.ctx.get = (key) => (key === 'sessionTitle' ? undefined : inner(key))
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    logger: (message) => warnings.push(message),
  })

  const record = await dispatchAndStart(dispatcher, {
    parent: createParent('parent-1', fixture.delivered),
    initialMessage: '做一件事',
    name: 'research-sources',
    signal: new AbortController().signal,
  })

  assert.match(record.childId, /^worker-/)
  assert.equal(record.name, 'research-sources')
  assert.ok(warnings.some((message) => message.includes('sessionTitle')))
})

test('续聊带 rename 时登记表与会话标题都改到新名字', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: 'research-sources',
    signal: new AbortController().signal,
  })
  const status = await dispatcher.message({
    parent,
    sessionId: record.childId,
    message: '换个角色接着写',
    name: 'write-summary',
    signal: new AbortController().signal,
  })
  assert.equal(status.name, 'write-summary')
  assert.equal((await fixture.workers.get(record.childId)).name, 'write-summary')
  assert.equal(fixture.titles.get(record.childId), 'write-summary')

  // 完成通知也要用新名字：worker 已经换过角色，还喊旧名会让人对不上号。
  await finishWorker(dispatcher, fixture, { summary: '做完了' })
  await waitFor(() => fixture.delivered.length === 1)
  assert.match(fixture.delivered[0].content[0].text, /任务「write-summary」已结束/)
})

test('一轮只结算一次回报，重复上报不重复唤醒', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  assert.equal(await finishWorker(dispatcher, fixture), true)
  // worker 一时不确定有没有报过、又报一次：不能把 leader 唤醒两遍。
  assert.equal(await finishWorker(dispatcher, fixture), false)
  await waitFor(() => fixture.delivered.length === 1)
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(fixture.delivered.length, 1)
  assert.equal(record.childId, fixture.spawned[0].sessionId)
})

test('续聊并入当前轮：整轮只结算一次，不早报、不重复、不遗漏', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  // worker 正在跑：续聊消息并入当前轮，在飞记录仍是同一条会话的一条。
  await dispatcher.message({
    parent,
    sessionId: record.childId,
    message: '先补回归用例',
    signal: new AbortController().signal,
  })
  assert.equal(dispatcher.inflightCount(), 1)
  // 没到 turn/end 之前不能报：纠偏消息还属于当前轮。
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fixture.delivered.length, 0)

  // 整轮结束只结算一条，摘要取这一轮最后的文本。
  assert.equal(await fixture.finishTurn(record.childId, { text: '补完用例，全绿' }), true)
  assert.equal(dispatcher.inflightCount(), 0)
  // 宿主重放/重复上报同一个 turn/end：不能再结算一条。
  assert.equal(await fixture.finishTurn(record.childId, { text: '又来一条' }), false)

  await waitFor(() => fixture.delivered.length === 1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fixture.delivered.length, 1)
  assert.match(fixture.delivered[0].content[0].text, /补完用例，全绿/)
  assert.doesNotMatch(fixture.delivered[0].content[0].text, /又来一条/)
})

test('旧轮结算落盘期间投来的新消息，不会被旧轮误删', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const real = createNotificationStore({ home })
  // 把旧轮的落盘卡住，精确复现「turn/end 已到、结算还没完成」的窗口。
  let releaseEnqueue
  const gate = new Promise((resolve) => { releaseEnqueue = resolve })
  let enqueues = 0
  const store = {
    ...real,
    async enqueue(notification) {
      enqueues += 1
      if (enqueues === 1) await gate
      return real.enqueue(notification)
    },
  }
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做第一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const childId = record.childId
  // 旧轮的 turn/end 已落，结算卡在落盘上。
  const settling = fixture.finishTurn(childId, { text: '第一轮产物' })
  await waitFor(() => enqueues === 1)

  // 窗口内 leader 又投一条：这是下一轮的在飞记录。
  await dispatcher.message({
    parent,
    sessionId: childId,
    message: '接着做第二件事',
    signal: new AbortController().signal,
  })
  assert.equal(dispatcher.inflightCount(), 1)
  // 下一轮已经开始产出：旧轮结算不能把这条文本一起清掉。
  await fixture.emitSessionEvent(childId, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '第二轮产物' }] } },
  })

  releaseEnqueue()
  assert.equal(await settling, true)
  // 旧轮只删自己那条记录；新记录还在，等下一轮 turn/end 结算。
  assert.equal(dispatcher.inflightCount(), 1)
  await waitFor(() => fixture.delivered.length === 1)
  assert.match(fixture.delivered[0].content[0].text, /第一轮产物/)
  assert.doesNotMatch(fixture.delivered[0].content[0].text, /第二轮产物/)

  assert.equal(await fixture.finishTurn(childId, { withMessage: false }), true)
  assert.equal(dispatcher.inflightCount(), 0)
  await waitFor(() => fixture.delivered.length === 2)
  assert.match(fixture.delivered[1].content[0].text, /第二轮产物/)
})

test('新轮只产空 assistant 时，通知摘要不继承旧轮文本', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const real = createNotificationStore({ home })
  // 卡住旧轮落盘，让新消息落在「旧轮已 turn/end、结算未完成」的窗口里。
  let releaseEnqueue
  const gate = new Promise((resolve) => { releaseEnqueue = resolve })
  let enqueues = 0
  const store = {
    ...real,
    async enqueue(notification) {
      enqueues += 1
      if (enqueues === 1) await gate
      return real.enqueue(notification)
    },
  }
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做第一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const settling = fixture.finishTurn(record.childId, { text: '第一轮产物' })
  await waitFor(() => enqueues === 1)

  await dispatcher.message({
    parent,
    sessionId: record.childId,
    message: '接着做第二件事',
    signal: new AbortController().signal,
  })
  // 宿主对空响应也会落 assistant/message（`messageText` 得到空串）：不能因此
  // 沿用上一轮的文本，把旧产物标成新轮的产物。
  await fixture.emitSessionEvent(record.childId, {
    type: 'assistant/message',
    data: { message: { content: [] } },
  })
  releaseEnqueue()
  assert.equal(await settling, true)
  await waitFor(() => fixture.delivered.length === 1)

  assert.equal(await fixture.finishTurn(record.childId, { withMessage: false }), true)
  await waitFor(() => fixture.delivered.length === 2)
  const text = fixture.delivered[1].content[0].text
  assert.match(text, /（worker 未产出文本）/)
  assert.doesNotMatch(text, /第一轮产物/)
})

test('续聊并入当前轮时，消息前已产出的文本仍算这一轮', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  await fixture.emitSessionEvent(record.childId, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '先改完 auth.js' }] } },
  })
  // 纠偏消息并入当前轮；这一轮随后没有新文本，摘要应退回消息前那一条。
  await dispatcher.message({
    parent,
    sessionId: record.childId,
    message: '顺手补个测试',
    signal: new AbortController().signal,
  })
  // 纠偏消息在下一个 step 才进上下文：并入的就是当前这一轮。
  await fixture.consumePending(record.childId)
  assert.equal(await fixture.finishTurn(record.childId, { withMessage: false }), true)
  await waitFor(() => fixture.delivered.length === 1)
  assert.match(fixture.delivered[0].content[0].text, /先改完 auth\.js/)
})

test('投递写盘失败不会重结算，也不会把新一轮产物标成这一轮', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const real = createNotificationStore({ home })
  let failures = 1
  const store = {
    ...real,
    markDelivered: async (id) => {
      if (failures > 0) {
        failures -= 1
        throw new Error('EIO: i/o error, write')
      }
      return real.markDelivered(id)
    },
  }
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  // 通知已经投出，但「已投递」标记写盘失败：落盘即结算成功，不能再结算一遍。
  assert.equal(await finishWorker(dispatcher, fixture, { summary: '第一轮产物' }), true)
  assert.equal(fixture.delivered.length, 1)
  assert.equal(dispatcher.inflightCount(), 0)

  // worker 随后又跑了一轮（这一轮没有派工）：不产生第二条通知。
  await finishWorker(dispatcher, fixture, { summary: '新一轮产物' })
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(fixture.delivered.length, 1)
  assert.match(fixture.delivered[0].content[0].text, /第一轮产物/)
  assert.doesNotMatch(fixture.delivered[0].content[0].text, /新一轮产物/)
  // 队列里的那一条等空闲检测或补投通道处理，不重复入队。
  const pending = await real.listPending()
  assert.equal(pending.length, 1)
  assert.match(pending[0].text, /第一轮产物/)
})

test('派工消息被用户回合取走时不回报 leader，也不会被之后的轮次误领', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  await finishWorker(dispatcher, fixture, { summary: '第一轮做完了' })
  await waitFor(() => fixture.delivered.length === 1)

  // 人下钻到 worker 会话自己聊：这一轮还在跑，assistant 文本已落、turn/end 未到。
  await fixture.startTurn(record.childId)
  await fixture.emitSessionEvent(record.childId, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '人自己聊出来的东西' }] } },
  })
  // leader 此时给它投了消息，并被下一个 step 取进用户这一轮。
  await dispatcher.message({
    parent,
    sessionId: record.childId,
    message: '接着做',
    signal: new AbortController().signal,
  })
  await fixture.consumePending(record.childId)
  // 人的这一轮结束：它不是派工轮，不能拿用户的产物回报；记录已经进过上下文，
  // 也不能留到下一次无关轮次。
  assert.equal(await fixture.finishTurn(record.childId, { withMessage: false }), false)
  assert.equal(dispatcher.inflightCount(), 0)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fixture.delivered.length, 1)

  // 之后人再聊一轮也不会凭空结算出回报。
  assert.equal(await fixture.finishTurn(record.childId, { text: '又聊一句' }), false)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fixture.delivered.length, 1)
})

test('通知落盘失败时保留在飞记录，重试送出的仍是这一轮的产物', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const real = createNotificationStore({ home })
  let failures = 1
  const store = {
    ...real,
    enqueue: async (notification) => {
      if (failures > 0) {
        failures -= 1
        throw new Error('DISK_FULL')
      }
      return real.enqueue(notification)
    },
  }
  const logs = []
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    logger: (line) => logs.push(line),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })

  // 落盘失败要留痕，而且不能把在飞记录删掉——删了这条回报就没了，leader 还在等它。
  assert.equal(await finishWorker(dispatcher, fixture, { summary: '第一轮产物' }), false)
  assert.equal(dispatcher.inflightCount(), 1)
  assert.ok(logs.some((line) => /DISK_FULL/.test(line)), `期望日志留痕，实际：${logs.join(' / ')}`)

  // 这个 worker 下一次轮次结束时再结算。第二轮文本刻意不同：重试必须送出第一轮
  // 冻结下来的摘要，而不是被下一轮覆盖后的内容。
  assert.equal(await finishWorker(dispatcher, fixture, { summary: '第二轮产物' }), true)
  assert.equal(dispatcher.inflightCount(), 0)
  await waitFor(() => fixture.delivered.length === 1)
  const text = fixture.delivered[0].content[0].text
  assert.match(text, /第一轮产物/)
  assert.doesNotMatch(text, /第二轮产物/)
  assert.equal((await store.listPending()).length, 0)
})

test('每轮结算把回报时刻写进登记表，供巡查与槽位行判断活性', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const before = await fixture.workers.get(childId)
  assert.equal(before.lastReportAt, undefined)
  // 这一轮还没结束：活性事实里只有本轮起点。
  const running = await dispatcher.workerFacts()
  assert.equal(typeof running.get(childId).runningSince, 'number')
  assert.equal(running.get(childId).lastReportAt, undefined)

  await fixture.finishTurn(childId, { text: '改完了' })
  await waitFor(() => fixture.delivered.length === 1)
  const after = await fixture.workers.get(childId)
  assert.equal(typeof after.lastReportAt, 'number')

  // 人自己跟 worker 聊的轮次不经过派工器，不改回报时刻。
  const reportedAt = after.lastReportAt
  const settled = await fixture.finishTurn(childId, { text: '顺手问一句' })
  assert.equal(settled, false)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal((await fixture.workers.get(childId)).lastReportAt, reportedAt)
})

test('message_worker 成功投递会记录 lastUsedAt', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  let used = 0
  const workers = {
    ...fixture.workers,
    async markUsed(childId, at) {
      used += 1
      return fixture.workers.markUsed(childId, at)
    },
  }
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '使用工',
    signal: new AbortController().signal,
  })
  assert.ok(used >= 1)
  assert.equal(typeof (await fixture.workers.get(fixture.spawned.at(-1).sessionId)).lastUsedAt, 'number')
})

test('message_worker 复用换卡：无显式模型时应用新槽位的默认模型', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const projectDir = await makeTempDir('dsh-leader-agent-project-')
  await writeFile(join(projectDir, 'SLOTS.md'), [
    '---',
    'slots:',
    '  dev:',
    '    model: strong/model',
    '    effort: high',
    '---',
    '',
    '## dev',
    '',
    '实现。',
    '',
  ].join('\n'))
  let bound = false
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    resolveWorkerCwd: () => projectDir,
    listCardBindings: async () => (bound
      ? [{ cardId: 'card-1', number: 1, title: '新任务', status: 'active', slot: 'dev' }]
      : []),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '复用工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const worker = fixture.spawned.at(-1)
  // 复用流程：先 update_card 把新卡的 dev 槽位指向这个会话，再 message_worker。
  bound = true

  const result = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '承接 dev 角色',
    cardId: 'card-1',
    signal: new AbortController().signal,
  })

  assert.equal(result.model, 'strong/model')
  assert.equal(result.effort, 'high')
  assert.equal(result.modelSource, 'slot')
  assert.deepEqual(worker.selections, [{ provider: 'strong', model: 'model', reasoningEffort: 'high' }])
  const record = await fixture.workers.get(childId)
  assert.deepEqual(record.assignment, { cardId: 'card-1', slot: 'dev' })
  assert.equal(record.modelSource, 'slot')
})

test('槽位默认是裸模型 id 时沿用 leader 的 provider，与派工口径一致', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const projectDir = await makeTempDir('dsh-leader-agent-project-')
  await writeFile(join(projectDir, 'SLOTS.md'), [
    '---',
    'slots:',
    '  dev:',
    '    model: strong',
    '    effort: high',
    '---',
    '',
    '## dev',
    '',
    '实现。',
    '',
  ].join('\n'))
  let bound = false
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    resolveWorkerCwd: () => projectDir,
    listCardBindings: async () => (bound
      ? [{ cardId: 'card-1', number: 1, title: '新任务', status: 'active', slot: 'dev' }]
      : []),
  })
  const parent = createParentWithModel('parent-1', fixture.delivered, {
    provider: 'leader-provider',
    model: 'leader-model',
  })
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '复用工',
    model: 'mock/mock-echo',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const worker = fixture.spawned.at(-1)
  bound = true

  const result = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '承接 dev 角色',
    cardId: 'card-1',
    signal: new AbortController().signal,
  })

  assert.equal(result.model, 'leader-provider/strong')
  assert.equal(result.effort, 'high')
  assert.deepEqual(worker.selections, [{
    provider: 'leader-provider',
    model: 'strong',
    reasoningEffort: 'high',
  }])
})

test('复用同一张卡续聊不重置模型：槽位默认只在换指派时应用', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const projectDir = await makeTempDir('dsh-leader-agent-project-')
  await writeFile(join(projectDir, 'SLOTS.md'), [
    '---',
    'slots:',
    '  dev:',
    '    model: strong/model',
    '---',
    '',
    '## dev',
    '',
    '实现。',
    '',
  ].join('\n'))
  let bound = false
  let currentCard = 'card-1'
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    resolveWorkerCwd: () => projectDir,
    listCardBindings: async () => (bound
      ? [{ cardId: currentCard, number: 1, title: '新任务', status: 'active', slot: 'dev' }]
      : []),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '复用工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const worker = fixture.spawned.at(-1)
  bound = true
  await dispatcher.message({
    parent,
    sessionId: childId,
    message: '承接 dev 角色',
    cardId: 'card-1',
    model: 'explicit/model',
    signal: new AbortController().signal,
  })
  const switched = worker.selections.length

  const followUp = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '同一张卡继续追问',
    cardId: 'card-1',
    signal: new AbortController().signal,
  })

  assert.equal(followUp.model, undefined)
  assert.equal(worker.selections.length, switched)
  assert.deepEqual(worker.selections.at(-1), { provider: 'explicit', model: 'model' })

  // 换到另一张卡（新指派）只显式给 effort：模型仍用槽位默认，effort 用显式值。
  currentCard = 'card-2'
  const effortOnly = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '换卡，用更高的 effort',
    cardId: 'card-2',
    effort: 'max',
    signal: new AbortController().signal,
  })
  assert.equal(effortOnly.model, 'strong/model')
  assert.equal(effortOnly.effort, 'max')
  assert.equal(effortOnly.modelSource, 'message')
  assert.deepEqual(worker.selections.at(-1), {
    provider: 'strong',
    model: 'model',
    reasoningEffort: 'max',
  })
})

test('同一张卡换 slot：按新 slot 默认重选并更新 assignment', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const projectDir = await makeTempDir('dsh-leader-agent-project-')
  await writeFile(join(projectDir, 'SLOTS.md'), [
    '---',
    'slots:',
    '  dev:',
    '    model: dev/model',
    '    effort: low',
    '  review:',
    '    model: review/model',
    '    effort: max',
    '---',
    '',
    '## dev',
    '',
    '实现。',
    '',
    '## review',
    '',
    '审查。',
    '',
  ].join('\n'))
  let bound = false
  let currentSlot = 'dev'
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    resolveWorkerCwd: () => projectDir,
    listCardBindings: async () => (bound
      ? [{ cardId: 'card-1', number: 1, title: '任务', status: 'active', slot: currentSlot }]
      : []),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '换槽位的工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const worker = fixture.spawned.at(-1)
  bound = true

  const dev = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '先按 dev 做',
    cardId: 'card-1',
    signal: new AbortController().signal,
  })
  assert.equal(dev.model, 'dev/model')
  assert.equal(dev.effort, 'low')

  currentSlot = 'review'
  const review = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '同一张卡改走 review',
    cardId: 'card-1',
    signal: new AbortController().signal,
  })

  assert.equal(review.model, 'review/model')
  assert.equal(review.effort, 'max')
  assert.equal(review.modelSource, 'slot')
  assert.deepEqual(worker.selections.at(-1), {
    provider: 'review',
    model: 'model',
    reasoningEffort: 'max',
  })
  assert.deepEqual((await fixture.workers.get(childId)).assignment, { cardId: 'card-1', slot: 'review' })
})

test('卡被删除后重派到新卡：不沿用旧 assignment，应用新卡 slot 默认', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const projectDir = await makeTempDir('dsh-leader-agent-project-')
  await writeFile(join(projectDir, 'SLOTS.md'), [
    '---',
    'slots:',
    '  dev:',
    '    model: dev/model',
    '    effort: low',
    '  review:',
    '    model: review/model',
    '    effort: max',
    '---',
    '',
    '## dev',
    '',
    '实现。',
    '',
    '## review',
    '',
    '审查。',
    '',
  ].join('\n'))
  let binding = undefined
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    resolveWorkerCwd: () => projectDir,
    listCardBindings: async () => (binding === undefined ? [] : [binding]),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '重派的工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  binding = { cardId: 'card-1', number: 1, title: '旧任务', status: 'active', slot: 'dev' }

  const dev = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '先按旧卡做',
    cardId: 'card-1',
    signal: new AbortController().signal,
  })
  assert.equal(dev.model, 'dev/model')

  // 卡被删除：没有 active 绑定，worker 可以暂时不接卡；此时不应重放旧槽位默认。
  binding = undefined
  const idle = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '卡删了，先停一下',
    signal: new AbortController().signal,
  })
  assert.equal(idle.model, undefined)
  assert.deepEqual((await fixture.workers.get(childId)).assignment, { cardId: 'card-1', slot: 'dev' })

  // 重派到另一张卡：新卡 slot 默认重新生效。
  binding = { cardId: 'card-2', number: 2, title: '新任务', status: 'active', slot: 'review' }
  const review = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '改派到新卡',
    cardId: 'card-2',
    signal: new AbortController().signal,
  })
  assert.equal(review.model, 'review/model')
  assert.equal(review.effort, 'max')
  assert.equal(review.modelSource, 'slot')
  assert.deepEqual((await fixture.workers.get(childId)).assignment, { cardId: 'card-2', slot: 'review' })
})

test('复用换卡时显式 model 优先于槽位默认，来源仍是续聊指定', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const projectDir = await makeTempDir('dsh-leader-agent-project-')
  await writeFile(join(projectDir, 'SLOTS.md'), [
    '---',
    'slots:',
    '  dev:',
    '    model: strong/model',
    '---',
    '',
    '## dev',
    '',
    '实现。',
    '',
  ].join('\n'))
  let bound = false
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    resolveWorkerCwd: () => projectDir,
    listCardBindings: async () => (bound
      ? [{ cardId: 'card-1', number: 1, title: '新任务', status: 'active', slot: 'dev' }]
      : []),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '复用工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const worker = fixture.spawned.at(-1)
  bound = true

  const result = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '这个任务要更强的模型',
    cardId: 'card-1',
    model: 'explicit/model',
    signal: new AbortController().signal,
  })

  assert.equal(result.model, 'explicit/model')
  assert.equal(result.modelSource, 'message')
  assert.deepEqual(worker.selections, [{ provider: 'explicit', model: 'model' }])
})

test('复用换卡时显式 model 与 effort 同时压过槽位同名值', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const projectDir = await makeTempDir('dsh-leader-agent-project-')
  await writeFile(join(projectDir, 'SLOTS.md'), [
    '---',
    'slots:',
    '  dev:',
    '    model: strong/model',
    '    effort: high',
    '---',
    '',
    '## dev',
    '',
    '实现。',
    '',
  ].join('\n'))
  let bound = false
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    resolveWorkerCwd: () => projectDir,
    listCardBindings: async () => (bound
      ? [{ cardId: 'card-1', number: 1, title: '新任务', status: 'active', slot: 'dev' }]
      : []),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '复用工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const worker = fixture.spawned.at(-1)
  bound = true

  const result = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '两个参数都要显式指定',
    cardId: 'card-1',
    model: 'explicit/model',
    effort: 'max',
    signal: new AbortController().signal,
  })

  assert.equal(result.model, 'explicit/model')
  assert.equal(result.effort, 'max')
  assert.equal(result.modelSource, 'message')
  assert.deepEqual(worker.selections, [{ provider: 'explicit', model: 'model', reasoningEffort: 'max' }])
})

test('旧登记表没有指派记录：首次投递不按槽位改显式模型，之后换卡再应用', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const projectDir = await makeTempDir('dsh-leader-agent-project-')
  await writeFile(join(projectDir, 'SLOTS.md'), [
    '---',
    'slots:',
    '  dev:',
    '    model: strong/model',
    '---',
    '',
    '## dev',
    '',
    '实现。',
    '',
  ].join('\n'))
  let cardId = 'card-1'
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    resolveWorkerCwd: () => projectDir,
    listCardBindings: async () => ([{
      cardId,
      number: 1,
      title: '任务',
      status: 'active',
      slot: 'dev',
    }]),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  const spawned = await dispatcher.dispatch({
    parent,
    name: '旧工',
    model: 'explicit/model',
    signal: new AbortController().signal,
  })
  const record = await fixture.workers.get(spawned.childId)
  // 模拟升级前的登记：没有 assignment 字段，但有派工时显式指定的模型。
  delete record.assignment
  record.modelSource = 'spawn'
  const worker = fixture.spawned.at(-1)
  // 旧记录的第一条消息：不因为槽位默认把显式模型换掉。
  const first = await dispatcher.message({
    parent,
    sessionId: spawned.childId,
    message: '继续原任务',
    cardId: 'card-1',
    signal: new AbortController().signal,
  })
  assert.equal(first.model, undefined)
  assert.deepEqual(worker.selections, [])
  assert.deepEqual((await fixture.workers.get(spawned.childId)).assignment, { cardId: 'card-1', slot: 'dev' })

  // 之后换到另一张卡：这是新指派，按新卡槽位的默认模型切换。
  cardId = 'card-2'
  const second = await dispatcher.message({
    parent,
    sessionId: spawned.childId,
    message: '换一张新卡',
    cardId: 'card-2',
    signal: new AbortController().signal,
  })
  assert.equal(second.model, 'strong/model')
  assert.equal(second.modelSource, 'slot')
  assert.deepEqual(worker.selections, [{ provider: 'strong', model: 'model' }])
})

test('槽位只配 effort 时套在 worker 当前模型上', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const projectDir = await makeTempDir('dsh-leader-agent-project-')
  await writeFile(join(projectDir, 'SLOTS.md'), [
    '---',
    'slots:',
    '  dev:',
    '    effort: max',
    '---',
    '',
    '## dev',
    '',
    '实现。',
    '',
  ].join('\n'))
  let bound = false
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    resolveWorkerCwd: () => projectDir,
    listCardBindings: async () => (bound
      ? [{ cardId: 'card-1', number: 1, title: '新任务', status: 'active', slot: 'dev' }]
      : []),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '复用工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const worker = fixture.spawned.at(-1)
  bound = true

  const result = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '承接 dev 角色',
    cardId: 'card-1',
    signal: new AbortController().signal,
  })

  assert.equal(result.model, 'mock/mock-echo')
  assert.equal(result.effort, 'max')
  assert.equal(result.modelSource, 'slot')
  assert.deepEqual(worker.selections, [{ provider: 'mock', model: 'mock-echo', reasoningEffort: 'max' }])
})

test('message_worker 同次换模型：投递前切到新 route，登记表也更新', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '换模型的工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const worker = fixture.spawned.at(-1)

  const result = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '换强模型返工',
    model: 'deepseek/deepseek-reasoner',
    effort: 'high',
    signal: new AbortController().signal,
  })

  assert.equal(result.model, 'deepseek/deepseek-reasoner')
  assert.equal(result.effort, 'high')
  assert.deepEqual(worker.selections, [{
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
  }])
  // 切换与投递同一次：worker 收到的仍是这条消息。
  assert.equal(worker.messages.at(-1).content[0].text, '换强模型返工')
  const record = await fixture.workers.get(childId)
  assert.deepEqual(record.agentOptions, {
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
  })
  assert.equal(record.modelSource, 'message')
})

test('message_worker 只换 effort 时沿用当前模型；换模型没给 effort 时清掉旧 effort', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '换 effort 的工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const worker = fixture.spawned.at(-1)

  const effortOnly = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '想深一点',
    effort: 'max',
    signal: new AbortController().signal,
  })
  assert.deepEqual(effortOnly, {
    code: 'merged',
    name: '换 effort 的工',
    model: 'mock/mock-echo',
    effort: 'max',
    modelSource: 'message',
  })

  const modelOnly = await dispatcher.message({
    parent,
    sessionId: childId,
    message: '换模型',
    model: 'other/strong',
    signal: new AbortController().signal,
  })
  assert.deepEqual(modelOnly, {
    code: 'merged',
    name: '换 effort 的工',
    model: 'other/strong',
    modelSource: 'message',
  })
  assert.deepEqual(worker.selections.at(-1), { provider: 'other', model: 'strong' })
})

test('模型切换落盘失败只记日志：已经切过去的 route 不让投递回头变成失败', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const logs = []
  const workers = {
    ...fixture.workers,
    async setModel() {
      throw new Error('disk full')
    },
  }
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers,
    logger: (message) => logs.push(message),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '落盘失败的工',
    signal: new AbortController().signal,
  })
  const worker = fixture.spawned.at(-1)

  const result = await dispatcher.message({
    parent,
    sessionId: worker.sessionId,
    message: '换模型再来',
    model: 'other/strong',
    signal: new AbortController().signal,
  })

  assert.equal(result.model, 'other/strong')
  assert.equal(worker.messages.at(-1).content[0].text, '换模型再来')
  assert.equal(logs.some((line) => /模型切换落盘失败/.test(line)), true)
})

test('message_worker 换模型预检失败：不投递、不改登记表', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '预检失败的工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const worker = fixture.spawned.at(-1)
  const before = worker.messages.length

  await assert.rejects(
    () => dispatcher.message({
      parent,
      sessionId: childId,
      message: '不该投出去',
      model: 'other/missing',
      signal: new AbortController().signal,
    }),
    /指定的模型 other\/missing 不可用：unknown model/,
  )
  assert.equal(worker.messages.length, before)
  assert.deepEqual(worker.selections, [])
  assert.equal((await fixture.workers.get(childId)).agentOptions, undefined)
})

test('冷 worker 换模型预检失败：先预检，不唤醒、不登记 live', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({
    childId: 'cold-worker',
    parentSessionId: 'parent-1',
    name: '冷工',
    agentOptions: { provider: 'mock', model: 'mock-echo', reasoningEffort: 'low' },
  })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    resolveSessionSelection: async (sessionId) => (await fixture.workers.get(sessionId))?.agentOptions,
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  await assert.rejects(
    () => dispatcher.message({
      parent,
      sessionId: 'cold-worker',
      message: '不该投出去',
      model: 'other/missing',
      signal: new AbortController().signal,
    }),
    /指定的模型 other\/missing 不可用：unknown model/,
  )
  // 预检失败必须发生在 agents.resume() 之前：冷 worker 不能被这次失败唤醒。
  assert.deepEqual(fixture.resumed, [])
  assert.equal(fixture.spawned.length, 0)
  assert.equal(fixture.agents.get('cold-worker'), undefined)
})

test('冷 worker 只换 effort：用登记表当前 route 预检，失败也不唤醒', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  await fixture.workers.register({
    childId: 'cold-effort',
    parentSessionId: 'parent-1',
    name: '冷 effort 工',
    agentOptions: { provider: 'mock', model: 'missing' },
  })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    resolveSessionSelection: async (sessionId) => (await fixture.workers.get(sessionId))?.agentOptions,
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  await assert.rejects(
    () => dispatcher.message({
      parent,
      sessionId: 'cold-effort',
      message: '只换 effort',
      effort: 'high',
      signal: new AbortController().signal,
    }),
    /指定的模型 mock\/missing（effort high） 不可用：unknown model/,
  )
  assert.deepEqual(fixture.resumed, [])
  assert.equal(fixture.spawned.length, 0)
  assert.equal(fixture.agents.get('cold-effort'), undefined)
})

test('续聊换模型投递失败：旧 route 与登记表都保持原样', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '先做一版',
    name: '投递失败的工',
    signal: new AbortController().signal,
  })
  const worker = fixture.spawned.at(-1)
  const before = { ...worker.selection }
  const beforeMessages = worker.messages.length
  const beforeRecord = await fixture.workers.get(record.childId)
  worker.deliverError = new Error('SESSION_OCCUPIED')

  await assert.rejects(
    () => dispatcher.message({
      parent,
      sessionId: record.childId,
      message: '换了模型但没投出去',
      model: 'other/strong',
      effort: 'high',
      signal: new AbortController().signal,
    }),
    /SESSION_OCCUPIED/,
  )
  // 消息没投出去，route 必须退回切换前；登记表根本不该被 setModel 改写。
  assert.deepEqual(worker.selection, before)
  assert.deepEqual(worker.selections.at(-1), before)
  assert.equal(worker.messages.length, beforeMessages)
  assert.deepEqual(await fixture.workers.get(record.childId), beforeRecord)
})

test('续聊换模型后的失败回报把新 route 标成续聊指定', () => {
  const text = buildNotificationText(
    { name: 'w', childId: 'c', model: 'deepseek/deepseek-reasoner', effort: 'high', modelSource: 'message' },
    { ok: false, error: new Error('boom') },
  )
  assert.match(text, /模型：deepseek\/deepseek-reasoner，effort high（续聊指定）/)
  assert.match(text, /message_worker 带 model \/ effort 重投/)
})

test('markUsed 落盘慢于 turn/end 时仍在飞记录结算', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  let releaseMarkUsed
  const markUsedGate = new Promise((resolve) => { releaseMarkUsed = resolve })
  let markUsedStarted
  const started = new Promise((resolve) => { markUsedStarted = resolve })
  const workers = {
    ...fixture.workers,
    async markUsed(childId, at) {
      markUsedStarted()
      await markUsedGate
      return fixture.workers.markUsed(childId, at)
    },
  }
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  try {
    const record = await dispatcher.dispatch({
      parent,
      name: '竞态工',
      signal: new AbortController().signal,
    })
    const sending = dispatcher.message({
      parent,
      sessionId: record.childId,
      message: '做一件事',
      signal: new AbortController().signal,
    })
    // markUsed 已经进入落盘等待；此时让 worker 结束，旧顺序会因 inflight 未登记
    // 而结算失败。turn/end 不能被落盘窗口挡住。
    await started
    const settled = await fixture.finishTurn(record.childId, { text: '竞态产物' })
    releaseMarkUsed()
    await sending
    assert.equal(settled, true)
    await waitFor(() => fixture.delivered.length === 1)
    assert.match(fixture.delivered[0].content[0].text, /竞态产物/)
  } finally {
    releaseMarkUsed()
  }
})

test('并发投递失败只回滚自己的在飞记录', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const parent = createParent('parent-1', fixture.delivered)
  const childId = 'worker-concurrent'
  await fixture.workers.register({ childId, parentSessionId: parent.id, name: '并发工', registeredAt: 1 })
  /** @type {{ options: object, resolve: (value: string) => void, reject: (error: Error) => void }[]} */
  const sends = []
  const dispatcher = createDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    workerSessions: {
      async spawn() {
        throw new Error('本用例只验证 message 的并发回滚')
      },
      send(options) {
        return new Promise((resolve, reject) => {
          sends.push({ options, resolve, reject })
        })
      },
    },
    leaderIndex: {
      async awaitIndex() {
        return true
      },
      isLeaderSession: () => true,
    },
  })
  const signal = new AbortController().signal
  const first = dispatcher.message({ parent, sessionId: childId, message: 'A', signal })
  const second = dispatcher.message({ parent, sessionId: childId, message: 'B', signal })
  await waitFor(() => sends.length === 2)
  const sendA = sends.find((send) => send.options.text === 'A')
  const sendB = sends.find((send) => send.options.text === 'B')
  assert.ok(sendA)
  assert.ok(sendB)
  sendB.resolve('live')
  await second
  sendA.reject(new Error('A 投递失败'))
  await assert.rejects(first, /A 投递失败/)
  // A 失败时 B 已经登记成功：只能回滚 A 自己那条，不能把 B 的在飞记录吞掉。
  assert.equal(dispatcher.inflightCount(), 1)
})

test('未到 15 分钟不注入巡查提醒', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件长活',
    name: '长活',
    signal: new AbortController().signal,
  })
  // 用真实的在跑起点而不是投递前后的 Date.now()：这样恰好验证
  // 「阈值前 1ms 不报警」，提前 1ms 的回归也会在集成层变红。
  const runningSince = (await dispatcher.workerFacts()).get(record.childId)?.runningSince
  assert.equal(typeof runningSince, 'number')
  assert.equal(await dispatcher.scanStalled(runningSince + 15 * 60 * 1000 - 1), 0)
  assert.equal(fixture.delivered.length, 0)
  assert.equal((await store.listPending()).length, 0)
  dispatcher.dispose()
})

test('长时间没有回报：注入一条后台巡查提醒，带卡与可照抄的回看调用', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  // 投递之后才「绑上」卡：投递门禁会拒绝挂未完成卡的 worker 接别的活，这里的
  // 目的是验证巡查取卡，不是门禁。
  let bound = false
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    listCardBindings: async () => (bound ? [
      { cardId: 'card-1', number: 7, title: '修 auth 超时', status: 'active', slot: 'dev' },
      { cardId: 'card-2', number: 8, title: '已完成的卡', status: 'done', slot: 'review' },
    ] : []),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件长活',
    name: '长活',
    signal: new AbortController().signal,
  })
  bound = true
  const childId = fixture.spawned.at(-1).sessionId
  // 在飞记录里保存的是 spawn 时的名字；巡查必须按 sessionId 读当前登记名。
  await fixture.workers.rename(childId, '长活改名')
  const at = Date.now() + 15 * 60 * 1000
  assert.equal(await dispatcher.scanStalled(at), 1)
  await waitFor(() => fixture.delivered.length === 1)

  const message = fixture.delivered[0]
  assert.equal(message.source.kind, WORKER_STALL_SOURCE_KIND)
  assert.equal(message.source.stall.childSessionId, childId)
  assert.equal(typeof message.source.stall.runStartedAt, 'number')
  const text = message.content[0].text
  assert.match(text, /^【后台巡查】例行检查：worker「长活改名」已连续 15 分钟没有回报/)
  assert.match(text, /worker「长活改名」/)
  assert.match(text, /#7 修 auth 超时（槽位 dev）/)
  assert.doesNotMatch(text, /#8 已完成的卡/)
  assert.match(text, new RegExp(`read_worker_session\\(\\{ sessionId: "${childId}", turns: 3 \\}\\)`))
  assert.match(text, /没有中止 worker 的手段/)
  assert.match(text, /最后回报：无记录（这一轮还没有结束过）/)
  // 入队即投递，队列里不留残余。
  assert.equal((await store.listPending()).length, 0)

  // 结算之后这一轮不再巡查。
  await fixture.finishTurn(childId, { text: '改完了' })
  await waitFor(() => fixture.delivered.length === 2)
  assert.equal(await dispatcher.scanStalled(at + 15 * 60 * 1000), 0)
  dispatcher.dispose()
})

test('复用的 worker 带着上一轮回报开新轮：提醒写「本轮还没有回报」', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件新活',
    name: '复用派工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  // 复用的 session 带着上一轮的结算开新轮：回报时刻早于本轮起点。
  await fixture.workers.markReported(childId, Date.now() - 9 * 60 * 60 * 1000)
  const at = Date.now() + 15 * 60 * 1000
  assert.equal(await dispatcher.scanStalled(at), 1)
  await waitFor(() => fixture.delivered.length === 1)
  const text = fixture.delivered[0].content[0].text
  assert.match(text, /最后回报：本轮还没有回报（上一次回报在 9 小时 15 分钟前）/)
  assert.doesNotMatch(text, /最后回报：9 小时 15 分钟前/)
  dispatcher.dispose()
})

test('dispatcher.updateWorker 改名后，巡查提醒使用新名字', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件长活',
    name: '巡查旧名',
    signal: new AbortController().signal,
  })
  await dispatcher.updateWorker({ parent, sessionId: record.childId, name: '巡查新名' })
  assert.equal(await dispatcher.scanStalled(Date.now() + 15 * 60 * 1000), 1)
  await waitFor(() => fixture.delivered.length === 1)
  assert.match(fixture.delivered[0].content[0].text, /worker「巡查新名」/)
  assert.doesNotMatch(fixture.delivered[0].content[0].text, /worker「巡查旧名」/)
  dispatcher.dispose()
})

test('本轮已有回报：巡查正文的最后回报写「X 前」', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件新活',
    name: '本轮派工',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  await fixture.workers.markReported(childId)
  const at = Date.now() + 15 * 60 * 1000
  assert.equal(await dispatcher.scanStalled(at), 1)
  await waitFor(() => fixture.delivered.length === 1)
  const text = fixture.delivered[0].content[0].text
  assert.match(text, /最后回报：15 分钟前/)
  assert.doesNotMatch(text, /本轮还没有回报/)
  dispatcher.dispose()
})

test('扫描与入队之间正好结算：不补发旧轮次的巡查提醒', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  // 把 activeCardsOf 的读盘卡住，让扫描停在最后一个 await 上；期间结算这一轮，
  // 再放行。没有入队前的同步复核时，这条用例会先收回报、再收一条过期的提醒。
  let releaseCards
  const cardsGate = new Promise((resolve) => { releaseCards = resolve })
  let enteredCards = false
  // 只卡巡查里的 activeCardsOf，不能卡派工时 message 的投递门禁（同一个提供方）。
  let gateScan = false
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: fixture.workers,
    listCardBindings: async () => {
      if (!gateScan) return []
      enteredCards = true
      await cardsGate
      return []
    },
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件长活',
    name: '长活',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  gateScan = true
  const scan = dispatcher.scanStalled(Date.now() + 15 * 60 * 1000)
  await waitFor(() => enteredCards)
  assert.equal(await fixture.finishTurn(childId, { text: '改完了' }), true)
  releaseCards()
  const injected = await scan
  // 入队/投递还有微任务尾巴：给它们一个窗口，确认没有第二条。
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(
    fixture.delivered.map((message) => message.source.kind),
    [WORKER_REPORT_SOURCE_KIND],
  )
  assert.equal(injected, 0)
  assert.equal((await store.listPending()).filter((item) => item.notice === 'stalled').length, 0)
  dispatcher.dispose()
})

test('重启后补投：没有在飞轮次的巡查提醒直接丢弃', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  // 盘上留着上一进程的巡查提醒；新 dispatcher 没有任何在飞记录，补投它只会让
  // leader 去查一个早已结束的轮次。
  await store.enqueue({
    id: 'stall-child-old-1700000000000',
    notice: 'stalled',
    childId: 'child-old',
    parentSessionId: 'parent-1',
    runStartedAt: 1700000000000,
    name: '旧长活',
    text: 'worker「旧长活」已连续 15 分钟没有回报，可能卡住了。',
    summary: 'worker「旧长活」已连续 15 分钟没有回报',
    createdAt: 1700000000000,
    attempts: 0,
  })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  assert.equal(await dispatcher.redeliverPending(parent), 0)
  assert.equal(fixture.delivered.length, 0)
  assert.deepEqual(await store.listPending(), [])

  // 换 leader 的接管路径同样不补投过期提醒。
  await store.enqueue({
    id: 'stall-child-old-2-1700000000001',
    notice: 'stalled',
    childId: 'child-old-2',
    parentSessionId: 'leader-2',
    runStartedAt: 1700000000001,
    name: '另一个旧长活',
    text: 'worker「另一个旧长活」已连续 15 分钟没有回报，可能卡住了。',
    summary: 'worker「另一个旧长活」已连续 15 分钟没有回报',
    createdAt: 1700000000001,
    attempts: 0,
  })
  assert.equal(await dispatcher.redeliverPendingFor('leader-2'), 0)
  assert.deepEqual(await store.listPending(), [])
  dispatcher.dispose()
})

test('等待期间这一轮结算：过期巡查提醒在空闲后也不投', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  // 父会话先忙：巡查提醒与随后的完成回报都进等待表。
  const parent = createParent('parent-1', fixture.delivered, 'running')
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件长活',
    name: '长活',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  assert.equal(await dispatcher.scanStalled(Date.now() + 15 * 60 * 1000), 1)
  assert.equal((await store.listPending()).filter((item) => item.notice === 'stalled').length, 1)

  await fixture.finishTurn(childId, { text: '改完了' })
  assert.equal((await store.listPending()).filter((item) => item.notice === 'stalled').length, 1)
  parent.status = 'idle'
  await waitFor(() => fixture.delivered.length === 1)
  // 空闲轮询是 500ms 一拍：再给一拍，确认过期提醒没有被补投。
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.deepEqual(
    fixture.delivered.map((message) => message.source.kind),
    [WORKER_REPORT_SOURCE_KIND],
  )
  assert.equal((await store.listPending()).filter((item) => item.notice === 'stalled').length, 0)
  dispatcher.dispose()
})

test('提醒后十五分钟再提醒一次，同一次停滞不会重复入队', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  // 父会话正忙：提醒只能留在落盘队列里等空闲。
  const parent = createParent('parent-1', fixture.delivered, 'running')
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件长活',
    name: '长活',
    signal: new AbortController().signal,
  })
  const at = Date.now() + 15 * 60 * 1000
  assert.equal(await dispatcher.scanStalled(at), 1)
  assert.equal((await store.listPending()).filter((item) => item.notice === 'stalled').length, 1)

  // 同一条还没被消费：下一拍跳过，不再堆第二条。
  assert.equal(await dispatcher.scanStalled(at + 15 * 60 * 1000), 0)
  assert.equal((await store.listPending()).filter((item) => item.notice === 'stalled').length, 1)
  assert.equal(fixture.delivered.length, 0)
  dispatcher.dispose()
})

test('父会话空闲后第二条巡查提醒照常投递', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件长活',
    name: '长活',
    signal: new AbortController().signal,
  })
  const at = Date.now() + 15 * 60 * 1000
  assert.equal(await dispatcher.scanStalled(at), 1)
  assert.equal(await dispatcher.scanStalled(at + 15 * 60 * 1000), 1)
  await waitFor(() => fixture.delivered.length === 2)
  // 两次提醒是两个不同 id 的通知，没有互相顶掉。
  assert.notEqual(
    fixture.delivered[0].id,
    fixture.delivered[1].id,
  )
  dispatcher.dispose()
})

test('会话已销毁、或插件已卸载时不再巡查', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store, workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件长活',
    name: '长活',
    signal: new AbortController().signal,
  })
  const childId = fixture.spawned.at(-1).sessionId
  const at = Date.now() + 15 * 60 * 1000
  dispatcher.markDisposed(childId)
  // 销毁的会话不会再 turn/end，提醒只会变成噪声。
  assert.equal(await dispatcher.scanStalled(at), 0)
  dispatcher.markAlive(childId)
  assert.equal(await dispatcher.scanStalled(at), 1)
  dispatcher.dispose()
  assert.equal(await dispatcher.scanStalled(at + 15 * 60 * 1000), 0)
})

test('登记表读不出来时巡查退化为只按本轮起点判定，槽位附注也跳过', async () => {
  const fixture = createFixture()
  const logs = []
  // 只有 list 坏：投递路径还要读 get，坏在读登记表与坏在登记本身是两回事。
  const brokenRegistry = {
    ...createMemoryRegistry(),
    async list() {
      throw new Error('workers.json 损坏')
    },
  }
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const store = createNotificationStore({ home })
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store,
    workers: brokenRegistry,
    logger: (message) => logs.push(message),
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)
  await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件长活',
    name: '长活',
    signal: new AbortController().signal,
  })
  const facts = await dispatcher.workerFacts()
  assert.equal(facts.size, 1)
  assert.equal(typeof facts.get(fixture.spawned.at(-1).sessionId).runningSince, 'number')
  assert.equal(logs.some((line) => line.includes('读取 worker 活性事实失败')), true)
  // 登记表坏了仍然按本轮起点判超时；故障不静默，日志里能查到。
  assert.equal(await dispatcher.scanStalled(Date.now() + 15 * 60 * 1000), 1)
  assert.equal(logs.some((line) => line.includes('巡查读取 worker 登记表失败')), true)
  dispatcher.dispose()
})

test('用户自己跟 worker 聊的回合不回报 leader，派工消息留到它真正进入的那一轮', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const childId = record.childId
  const assistant = (text) => ({
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text }] } },
  })
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }

  // 第一轮：leader 派工，正常结算。
  await fixture.startTurn(childId)
  await fixture.emitSessionEvent(childId, assistant('第一轮产物'))
  assert.equal(await fixture.emitSessionEvent(childId, end), true)
  await waitFor(() => fixture.delivered.length === 1)

  // 第二轮：用户自己在下钻会话里发话，这一轮不是派工轮。
  await fixture.startTurn(childId)
  await fixture.emitSessionEvent(childId, assistant('用户这一轮的结果'))
  // 用户这一轮还在跑时，leader 又投了一条。它会留在收件箱里等下一轮。
  await dispatcher.message({
    parent,
    sessionId: childId,
    message: '接着做',
    signal: new AbortController().signal,
  })
  assert.equal(await fixture.emitSessionEvent(childId, end), false)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fixture.delivered.length, 1)

  // 第三轮：leader 那条消息被消费，这一轮才该回报，摘要取这一轮的文本。
  await fixture.startTurn(childId)
  await fixture.emitSessionEvent(childId, assistant('leader 任务的产物'))
  assert.equal(await fixture.emitSessionEvent(childId, end), true)
  await waitFor(() => fixture.delivered.length === 2)
  const text = fixture.delivered[1].content[0].text
  assert.match(text, /leader 任务的产物/)
  assert.doesNotMatch(text, /用户这一轮/)
})

test('续聊投递失败时把在飞记录退回去，上一轮不会失去结算', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const entry = fixture.spawned.find((item) => item.sessionId === record.childId)
  entry.deliverError = new Error('SESSION_OCCUPIED')
  await assert.rejects(
    () => dispatcher.message({
      parent,
      sessionId: record.childId,
      message: '接着做',
      signal: new AbortController().signal,
    }),
    /SESSION_OCCUPIED/,
  )
  // 第二段没投出去，在飞表里还是第一条：它那一轮结束时照常回报。
  assert.equal(dispatcher.inflightCount(), 1)
  assert.equal(await fixture.finishTurn(record.childId, { text: '第一轮产物' }), true)
  await waitFor(() => fixture.delivered.length === 1)
  assert.match(fixture.delivered[0].content[0].text, /第一轮产物/)
})

/**
 * 造一个带当前模型选择的 leader 假身。
 *
 * @param {string} id - 会话 id
 * @param {object[]} delivered - 收到的完成通知
 * @param {{ provider: string, model: string, reasoningEffort?: string }} selection - 当前模型
 * @returns {object} agent 假身
 */
function createParentWithModel(id, delivered, selection) {
  return {
    ...createParent(id, delivered),
    model: { current: () => selection },
  }
}

test('spawn_worker 把显式模型与 effort 交给 worker，回执写明来源', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
    })
    const tool = createSpawnWorkerTool({ dispatcher })
    const parent = createParentWithModel('leader-1', fixture.delivered, { provider: 'leader-provider', model: 'leader-model' })

    const result = await tool.execute(
      { name: '实现派工', model: 'deepseek/reasoner', effort: 'high' },
      { signal: new AbortController().signal, agent: parent },
    )

    assert.equal(result.model, 'deepseek/reasoner')
    assert.equal(result.effort, 'high')
    assert.equal(result.modelSource, 'spawn')
    assert.deepEqual(fixture.spawned[0].options.agentOptions, {
      provider: 'deepseek',
      model: 'reasoner',
      reasoningEffort: 'high',
    })
    // 模型选择随登记表落盘：冷恢复要按它还原 route。
    assert.deepEqual((await fixture.workers.get(result.childId)).agentOptions, {
      provider: 'deepseek',
      model: 'reasoner',
      reasoningEffort: 'high',
    })
    const rendered = tool.output.render({ name: '实现派工' }, result).map((block) => block.text).join('\n')
    assert.match(rendered, /模型：deepseek\/reasoner，effort high（来自派工参数）/)
  } finally {
  }
})

test('spawn_worker 绑定槽位时用 SLOTS.md 的角色默认模型', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const project = await makeTempDir('dsh-leader-agent-project-')
  try {
    await writeFile(join(project, 'SLOTS.md'), [
      '---',
      'slots:',
      '  dev:',
      '    label: 开发',
      '    model: deepseek/slot-model',
      '    effort: medium',
      '---',
      '## dev',
      '你是实现者。',
    ].join('\n'), 'utf8')
    const cards = createCardStore({ home })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
      resolveWorkerCwd: () => project,
      bindCardSlot: (input) => cards.bindSlot(input),
      getCard: (cardId) => cards.get(cardId),
      resolveProject: async () => ({ id: 'project-a' }),
    })
    const card = await cards.create({ title: '任务', projectId: 'project-a' })
    const parent = createParentWithModel('leader-1', fixture.delivered, {
      provider: 'leader-provider',
      model: 'leader-model',
      reasoningEffort: 'low',
    })

    const record = await dispatcher.dispatch({
      parent,
      name: '实现派工',
      cardId: card.id,
      slot: 'dev',
      signal: new AbortController().signal,
    })

    assert.equal(record.model, 'deepseek/slot-model')
    assert.equal(record.effort, 'medium')
    assert.equal(record.modelSource, 'slot')
    assert.deepEqual(fixture.spawned[0].options.agentOptions, {
      provider: 'deepseek',
      model: 'slot-model',
      reasoningEffort: 'medium',
    })
  } finally {
  }
})

test('spawn_worker 的模型预检失败时不建会话', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
    })
    const tool = createSpawnWorkerTool({ dispatcher })
    const parent = createParentWithModel('leader-1', fixture.delivered, { provider: 'leader-provider', model: 'leader-model' })

    await assert.rejects(
      () => tool.execute(
        { name: '实现派工', model: 'mock/missing' },
        { signal: new AbortController().signal, agent: parent },
      ),
      /模型 mock\/missing 不可用：unknown model/,
    )
    assert.equal(fixture.spawned.length, 0)
  } finally {
  }
})

test('spawn_worker 回执标出模型来自槽位还是 leader', () => {
  const tool = createSpawnWorkerTool({ dispatcher: {} })
  const slotText = tool.output.render(
    { slot: 'dev' },
    { childId: 'c', status: 'spawned', model: 'p/m', effort: 'medium', modelSource: 'slot' },
  ).map((block) => block.text).join('\n')
  assert.match(slotText, /模型：p\/m，effort medium（来自槽位「dev」的默认）/)

  const leaderText = tool.output.render(
    {},
    { childId: 'c', status: 'spawned', model: 'p/m', effort: 'low', modelSource: 'leader' },
  ).map((block) => block.text).join('\n')
  assert.match(leaderText, /模型：p\/m，effort low（来自leader 当前模型）/)

  const noneText = tool.output.render({}, { childId: 'c', status: 'spawned' })
    .map((block) => block.text).join('\n')
  assert.doesNotMatch(noneText, /模型：/)
})

test('失败通知带上 worker 的模型与 leader 可执行的下一步', () => {
  const text = buildNotificationText(
    {
      name: '实现派工',
      childId: 'child-1',
      model: 'deepseek/reasoner',
      effort: 'high',
      modelSource: 'spawn',
    },
    { ok: false, error: new Error('模型不可用') },
  )
  assert.match(text, /模型：deepseek\/reasoner，effort high（派工参数）/)
  assert.match(text, /失败原因：模型不可用/)
  assert.match(text, /list_worker_models/)
  assert.match(text, /message_worker 重试/)
})

test('失败气泡的回报也带模型，不让界面只剩一句错误', () => {
  assert.equal(
    buildWorkerReport(
      { ok: false, error: new Error('模型不可用') },
      { model: 'deepseek/reasoner', effort: 'high' },
    ),
    '失败（模型 deepseek/reasoner，effort high）：模型不可用',
  )
})

test('没有 claim 的裸 error 仍回报 leader，并标明归属不确定', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    model: 'deepseek/reasoner',
    effort: 'high',
    signal: new AbortController().signal,
  })
  // 没有 claim 通知的裸 error（event 丢失/宿主更早失败）：仍按无法归属的派工失败回报。
  await fixture.startTurnBare(record.childId)
  assert.equal(await fixture.emitSessionEvent(record.childId, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { message: '模型不可用' } } },
  }), true)
  await waitFor(() => fixture.delivered.length === 1)

  const text = fixture.delivered[0].content[0].text
  assert.match(text, /worker「实现派工」有一轮执行失败/)
  assert.match(text, /状态：failed/)
  assert.match(text, /模型：deepseek\/reasoner，effort high（派工参数）/)
  assert.match(text, /失败原因：模型不可用/)
  assert.match(text, /无法确认是否消费了你的任务/)
  assert.equal(dispatcher.inflightCount(), 0)
})

test('leader claim 后 preStep 失败仍按派工失败回报，并说明任务已被取走', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    model: 'deepseek/reasoner',
    effort: 'high',
    signal: new AbortController().signal,
  })
  const task = pendingTask(fixture, record.childId)
  assert.ok(task)
  // 宿主先 claim 了 leader 的任务消息，但 `preStep` 失败，消息没落成 user/message。
  await fixture.startTurnBare(record.childId, [task])
  assert.equal(await fixture.emitSessionEvent(record.childId, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { message: '模型不可用' } } },
  }), true)
  await waitFor(() => fixture.delivered.length === 1)

  const text = fixture.delivered[0].content[0].text
  assert.match(text, /worker「实现派工」有一轮执行失败/)
  assert.match(text, /任务消息已被取走/)
  assert.match(text, /还没落成 user\/message/)
  assert.match(text, /失败原因：模型不可用/)
  assert.doesNotMatch(text, /无法确认是否消费了你的任务/)
  assert.equal(dispatcher.inflightCount(), 0)
})

test('leader claim 后宿主阻断归档 worker，按失败回报并指出归档', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const archived = []
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store: createNotificationStore({ home }),
    workers: fixture.workers,
    archivedSessionIds: () => archived,
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const task = pendingTask(fixture, record.childId)
  assert.ok(task)
  // 人从宿主归档视图归档：登记还在，归档集合已经包含这条会话。
  // 宿主在 pre-step 直接 reject，leader 的消息被 claim 但不会落成 user/message。
  archived.push(record.childId)
  await fixture.startTurnBare(record.childId, [task])
  assert.equal(await fixture.emitSessionEvent(record.childId, {
    type: 'turn/end',
    data: { reason: { kind: 'blocked' } },
  }), true)
  await waitFor(() => fixture.delivered.length === 1)

  const text = fixture.delivered[0].content[0].text
  assert.match(text, /任务消息已被取走/)
  assert.match(text, /还没落成 user\/message/)
  assert.match(text, /失败原因：被阻断/)
  assert.match(text, /已归档/)
  assert.match(text, /反归档/)
  assert.match(text, /反归档不会补跑这条消息，需重新 message_worker 投递/)
  assert.equal(dispatcher.inflightCount(), 0)
})

test('leader claim 后被宿主阻断且归档集合为空，不追加已归档仍按失败回报', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({
    ctx: fixture.ctx,
    store: createNotificationStore({ home }),
    workers: fixture.workers,
    // 已知本项目没有归档会话：与「注册表缺失（undefined）」是不同分支。
    archivedSessionIds: () => [],
  })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    signal: new AbortController().signal,
  })
  const task = pendingTask(fixture, record.childId)
  assert.ok(task)
  await fixture.startTurnBare(record.childId, [task])
  assert.equal(await fixture.emitSessionEvent(record.childId, {
    type: 'turn/end',
    data: { reason: { kind: 'blocked' } },
  }), true)
  await waitFor(() => fixture.delivered.length === 1)

  const text = fixture.delivered[0].content[0].text
  assert.match(text, /任务消息已被取走/)
  assert.match(text, /失败原因：被阻断/)
  assert.doesNotMatch(text, /已归档/)
  assert.equal(dispatcher.inflightCount(), 0)
})

test('续聊轮失败也带上从登记表读回的模型', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    model: 'deepseek/reasoner',
    effort: 'high',
    signal: new AbortController().signal,
  })
  await finishWorker(dispatcher, fixture)
  await waitFor(() => fixture.delivered.length === 1)

  await dispatcher.message({
    parent,
    sessionId: record.childId,
    message: '接着做',
    signal: new AbortController().signal,
  })
  const continuation = pendingTask(fixture, record.childId)
  assert.ok(continuation)
  await fixture.startTurnBare(record.childId, [continuation])
  await fixture.emitSessionEvent(record.childId, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { message: '模型不可用' } } },
  })
  await waitFor(() => fixture.delivered.length === 2)

  const text = fixture.delivered[1].content[0].text
  assert.match(text, /模型：deepseek\/reasoner，effort high/)
  assert.match(text, /失败原因：模型不可用/)
})

test('用户开启的轮次失败时不冒充派工失败', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    model: 'deepseek/reasoner',
    signal: new AbortController().signal,
  })
  await finishWorker(dispatcher, fixture)
  await waitFor(() => fixture.delivered.length === 1)

  // 人先开一轮，leader 的消息被下一个 step 取进用户这一轮；这一轮失败不能
  // 按派工失败回报——产物不是 leader 任务的，归属已明确是用户。
  await fixture.startTurn(record.childId)
  await dispatcher.message({
    parent,
    sessionId: record.childId,
    message: '接着做',
    signal: new AbortController().signal,
  })
  await fixture.consumePending(record.childId)
  assert.equal(await fixture.finishTurn(record.childId, {
    text: '用户这一轮的半截',
    reason: { kind: 'error', error: { message: '模型不可用' } },
  }), false)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fixture.delivered.length, 1)
  assert.equal(dispatcher.inflightCount(), 0)
})

test('用户 claim 后 preStep 失败不回报派工失败，任务留到之后真正执行', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const dispatcher = makeDispatcher({ ctx: fixture.ctx, store: createNotificationStore({ home }), workers: fixture.workers })
  const parent = createParent('parent-1', fixture.delivered)
  fixture.agents.set('parent-1', parent)

  const record = await dispatchAndStart(dispatcher, {
    parent,
    initialMessage: '做一件事',
    name: '实现派工',
    model: 'deepseek/reasoner',
    signal: new AbortController().signal,
  })
  // 用户自己开轮，宿主 claim 了用户消息，但 `preStep` 失败：没有 user/message 可归属。
  // 这一轮不是派工轮，不能把 leader 的在飞任务报成失败。
  await fixture.startTurnBare(record.childId, [{
    id: 'user-claim-1',
    role: 'user',
    content: [{ type: 'text', text: '用户插话' }],
    source: { kind: 'user' },
  }])
  assert.equal(await fixture.emitSessionEvent(record.childId, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { message: '模型不可用' } } },
  }), false)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fixture.delivered.length, 0)
  // 记录不能丢：任务消息还在收件箱里，后面真正执行时仍要回报。
  assert.equal(dispatcher.inflightCount(), 1)

  await fixture.startTurn(record.childId)
  await fixture.finishTurn(record.childId, { text: '后来完成' })
  await waitFor(() => fixture.delivered.length === 1)
  const text = fixture.delivered[0].content[0].text
  assert.match(text, /任务「实现派工」已结束/)
  assert.match(text, /后来完成/)
  assert.equal(dispatcher.inflightCount(), 0)
})

test('spawn_worker 的出生标签与 update_worker 走同一套规则', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
    })
    const parent = createParent('parent-1', fixture.delivered)
    const record = await dispatcher.dispatch({
      parent,
      name: '带标签的工',
      tags: ['auth'],
      signal: new AbortController().signal,
    })
    assert.deepEqual(record.tags, ['auth'])
    assert.deepEqual((await fixture.workers.get(record.childId)).tags, ['auth'])

    await assert.rejects(
      () => dispatcher.dispatch({
        parent,
        name: '假卡标签',
        tags: ['card#999:dev 假卡'],
        signal: new AbortController().signal,
      }),
      /card#/,
    )
    await assert.rejects(
      () => dispatcher.dispatch({
        parent,
        name: 'a\nb',
        signal: new AbortController().signal,
      }),
      /控制字符/,
    )
    // 坏标签/坏名字在建会话前就拒绝，不能留下一个等消息的 worker。
    assert.equal(fixture.spawned.length, 1)

    const updated = await dispatcher.updateWorker({ parent, sessionId: record.childId, add: ['video'] })
    assert.deepEqual(updated.tags, ['auth', 'video'])
    const removed = await dispatcher.updateWorker({ parent, sessionId: record.childId, remove: ['AUTH'] })
    assert.deepEqual(removed.tags, ['video'])
    await assert.rejects(
      () => dispatcher.updateWorker({ parent, sessionId: record.childId, add: ['x'.repeat(31)] }),
      /超过 30 字符/,
    )
    const renamed = await dispatcher.updateWorker({ parent, sessionId: record.childId, name: '新名字' })
    assert.equal(renamed.name, '新名字')
    assert.equal((await fixture.workers.get(record.childId)).name, '新名字')
    assert.equal(fixture.titles.get(record.childId), '新名字')
    const beforeNameOnly = await fixture.workers.get(record.childId)
    await dispatcher.updateWorker({ parent, sessionId: record.childId, name: '只改名' })
    const afterNameOnly = await fixture.workers.get(record.childId)
    assert.equal(afterNameOnly.lastActiveAt, beforeNameOnly.lastActiveAt, '只改名不能 touch lastActiveAt')
    assert.equal(afterNameOnly.retiredAt, beforeNameOnly.retiredAt, '只改名不能改退休状态')
    // 标签非法时整次拒绝，名字也不能被改掉。
    await assert.rejects(
      () => dispatcher.updateWorker({ parent, sessionId: record.childId, name: '不该改', add: ['card#999:dev 假卡'] }),
      /card#/,
    )
    assert.equal((await fixture.workers.get(record.childId)).name, '只改名')
    await assert.rejects(
      () => dispatcher.updateWorker({ parent, sessionId: record.childId }),
      /至少给 name、add 或 remove/,
    )
    await assert.rejects(
      () => dispatcher.updateWorker({ parent, sessionId: record.childId, name: '  ' }),
      /name 必须是非空字符串/,
    )
    // 改名/改标签不唤醒 worker、不产生新的完成通知。
    assert.equal(fixture.delivered.length, 0)
  } finally {
  }
})

test('update_worker 与 message_worker 同口径校验归属与 leader', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
    })
    const parent = createParent('parent-1', fixture.delivered)
    const record = await dispatcher.dispatch({
      parent,
      name: '工',
      signal: new AbortController().signal,
    })
    await assert.rejects(
      () => dispatcher.updateWorker({ parent: createParent('parent-2', []), sessionId: record.childId, add: ['auth'] }),
      /别的会话派的/,
    )
    await assert.rejects(
      () => dispatcher.updateWorker({ parent, sessionId: 'missing', add: ['auth'] }),
      /没有会话/,
    )
  } finally {
  }
})

test('listWorkers 支持 tag/tagPrefix/sessionId 与注册顺序 cursor 翻页', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    for (const [childId, tags, at] of [
      ['worker-a', ['auth', 'card#42:dev 实现登录页'], 100],
      ['worker-b', ['video'], 200],
      ['worker-c', ['card#420:dev 别卡'], 300],
    ]) {
      await fixture.workers.register({
        childId,
        parentSessionId: 'parent-1',
        name: childId,
        tags,
        registeredAt: at,
        lastUsedAt: at,
        lastActiveAt: at,
      })
    }
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
    })
    const parent = createParent('parent-1', fixture.delivered)
    assert.deepEqual((await dispatcher.listWorkers({ parent, tag: 'video' })).workers.map((w) => w.sessionId), ['worker-b'])
    // 带冒号的前缀不会命中 card#420。
    assert.deepEqual((await dispatcher.listWorkers({ parent, tagPrefix: 'card#42:' })).workers.map((w) => w.sessionId), ['worker-a'])
    assert.deepEqual((await dispatcher.listWorkers({ parent, sessionId: 'worker-c' })).workers.map((w) => w.sessionId), ['worker-c'])

    const first = await dispatcher.listWorkers({ parent, limit: 2, sort: 'registered' })
    assert.deepEqual(first.workers.map((w) => w.sessionId), ['worker-c', 'worker-b'])
    assert.equal(typeof first.nextCursor, 'string')
    const second = await dispatcher.listWorkers({ parent, limit: 2, sort: 'registered', cursor: first.nextCursor })
    assert.deepEqual(second.workers.map((w) => w.sessionId), ['worker-a'])
    assert.equal(second.nextCursor, undefined)
    await assert.rejects(
      () => dispatcher.listWorkers({ parent, sort: 'recent', cursor: first.nextCursor }),
      /cursor 无效或与 sort 不匹配/,
    )
  } finally {
  }
})

test('登记失败时 spawn 失败并回滚：不呈现、不留登记、不留 owners', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const base = createMemoryRegistry()
    const failing = {
      ...base,
      async register() {
        throw new Error('磁盘满')
      },
    }
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: failing,
    })
    const parent = createParent('parent-1', fixture.delivered)
    await assert.rejects(
      () => dispatcher.dispatch({ parent, name: '工', signal: new AbortController().signal }),
      /worker 登记失败，已回滚/,
    )
    const childId = fixture.spawned[0].sessionId
    assert.equal(fixture.spawned[0].disposed, true)
    assert.equal(fixture.titles.size, 0)
    assert.equal(await failing.get(childId), undefined)
    // owners 也要清掉：否则同一轮里还能拿它投递一条没有登记记录的 worker。
    await assert.rejects(
      () => dispatcher.updateWorker({ parent, sessionId: childId, add: ['auth'] }),
      /没有会话/,
    )
  } finally {
  }
})

test('listWorkers 拒绝非法 sort 与坏 cursor；spawn 拒绝非数组 tags 与半对 cardId', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
    })
    const parent = createParent('parent-1', fixture.delivered)
    await assert.rejects(() => dispatcher.listWorkers({ parent, sort: 'oldest' }), /sort 必须是 recent 或 registered/)
    await assert.rejects(() => dispatcher.listWorkers({ parent, cursor: '!!!' }), /cursor 无效或与 sort 不匹配/)
    await assert.rejects(
      () => dispatcher.dispatch({ parent, name: '工', tags: 'auth', signal: new AbortController().signal }),
      /tags 必须是字符串数组/,
    )
    await assert.rejects(
      () => dispatcher.dispatch({ parent, name: '工', cardId: 'card-1', signal: new AbortController().signal }),
      /必须成对传入/,
    )
    await assert.rejects(
      () => dispatcher.updateWorker({ parent, sessionId: '  ', add: ['auth'] }),
      /sessionId 必须是非空字符串/,
    )
  } finally {
  }
})

test('updateWorker 在登记表返回空结果时报错，不静默成功', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const base = createMemoryRegistry()
    const workers = {
      ...base,
      async updateWorker() {
        return undefined
      },
    }
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers,
    })
    const parent = createParent('parent-1', fixture.delivered)
    await base.register({ childId: 'worker-1', parentSessionId: 'parent-1', name: '工' })
    await assert.rejects(
      () => dispatcher.updateWorker({ parent, sessionId: 'worker-1', add: ['auth'] }),
      /无法更新/,
    )
  } finally {
  }
})

test('present 失败时回滚并报错', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const real = createWorkerSessions({ ctx: fixture.ctx })
    const broken = {
      ...real,
      present() {
        throw new Error('present bad')
      },
    }
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: fixture.workers,
      workerSessions: broken,
    })
    const parent = createParent('parent-1', fixture.delivered)
    await assert.rejects(
      () => dispatcher.dispatch({ parent, name: '工', signal: new AbortController().signal }),
      /present bad/,
    )
    const childId = fixture.spawned[0].sessionId
    assert.equal(fixture.spawned[0].disposed, true)
    assert.equal(await fixture.workers.get(childId), undefined)
  } finally {
  }
})

test('回滚的摘卡/删登记/销毁失败只记日志，最终仍抛原始错误', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const logs = []
  try {
    const base = createMemoryRegistry()
    const workers = {
      ...base,
      async remove() {
        throw new Error('remove bad')
      },
    }
    const real = createWorkerSessions({ ctx: fixture.ctx })
    const broken = {
      ...real,
      async dispose() {
        throw new Error('dispose bad')
      },
    }
    const cards = createCardStore({ home })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers,
      workerSessions: broken,
      logger: (line) => logs.push(line),
      bindCardSlot: (input) => cards.bindSlot(input),
      detachCardSlot: async () => {
        throw new Error('detach bad')
      },
      getCard: (cardId) => cards.get(cardId),
      resolveProject: async () => ({ id: 'project-a' }),
    })
    const card = await cards.create({ title: '任务', projectId: 'project-a', slots: { dev: { sessionId: 'worker-old' } } })
    await assert.rejects(
      () => dispatcher.dispatch({
        parent: createParent('parent-a', fixture.delivered),
        name: '实现派工',
        cardId: card.id,
        slot: 'dev',
        signal: new AbortController().signal,
      }),
      /已绑到会话 worker-old/,
    )
    assert.ok(logs.some((line) => line.includes('摘卡失败')))
    assert.ok(logs.some((line) => line.includes('删登记失败')))
    assert.ok(logs.some((line) => line.includes('销毁会话失败')))
  } finally {
  }
})

test('三种卡绑定提供方组合下，挂 active 卡的 worker 都受安全线保护', async () => {
  for (const mode of ['batch', 'list', 'both']) {
    const fixture = createFixture()
    const home = await makeTempDir('dsh-leader-agent-dispatch-')
    const workers = createWorkerRegistry({ home, maxWorkers: 2 })
    await workers.register({
      childId: 'card-worker',
      parentSessionId: 'parent-1',
      name: '挂卡工',
      lastUsedAt: 1,
      lastActiveAt: 1,
    })
    await workers.register({
      childId: 'idle-worker',
      parentSessionId: 'parent-1',
      name: '空闲工',
      lastUsedAt: 2,
      lastActiveAt: 2,
    })
    const binding = [{ cardId: 'card-1', number: 1, title: '任务', status: 'active', slot: 'dev' }]
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers,
      ...mode === 'list' || mode === 'both'
        ? { listCardBindings: async (sessionId) => (sessionId === 'card-worker' ? binding : []) }
        : {},
      ...mode === 'batch' || mode === 'both'
        ? { cardBindingsBySession: async () => new Map([['card-worker', binding]]) }
        : {},
    })
    const record = await dispatcher.dispatch({
      parent: createParent('parent-1', fixture.delivered),
      name: '新工',
      signal: new AbortController().signal,
    })
    assert.notEqual(await workers.get('card-worker'), undefined, `${mode}: 挂 active 卡的 worker 不能被裁`)
    assert.notEqual(await workers.get(record.childId), undefined, `${mode}: 新派出的 worker 不能被自己裁掉`)
    assert.equal(await workers.get('idle-worker'), undefined, `${mode}: 没有保护的最老记录应被裁`)
  }
})

test('安全线不裁刚派出的 worker，卡槽不会指向登记表外的会话', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const logs = []
  try {
    const workers = createWorkerRegistry({ home, maxWorkers: 2, logger: (line) => logs.push(line) })
    await workers.register({
      childId: 'old-a',
      parentSessionId: 'parent-1',
      name: '老一',
      retiredAt: 1,
      registeredAt: 1,
      lastActiveAt: 1,
    })
    await workers.register({
      childId: 'old-b',
      parentSessionId: 'parent-1',
      name: '老二',
      retiredAt: 1,
      registeredAt: 2,
      lastActiveAt: 2,
    })
    const cards = createCardStore({ home })
    const card = await cards.create({ title: '任务', projectId: 'project-a' })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers,
      logger: (line) => logs.push(line),
      bindCardSlot: (input) => cards.bindSlot(input),
      getCard: (cardId) => cards.get(cardId),
      resolveProject: async () => ({ id: 'project-a' }),
    })
    const record = await dispatcher.dispatch({
      parent: createParent('parent-1', fixture.delivered),
      name: '新工',
      cardId: card.id,
      slot: 'dev',
      signal: new AbortController().signal,
    })
    assert.notEqual(await workers.get(record.childId), undefined, '新派出的 worker 必须留在登记表')
    const boundSessionId = (await cards.get(card.id)).slots.dev.sessionId
    assert.equal(boundSessionId, record.childId)
    assert.notEqual(await workers.get(boundSessionId), undefined, '卡槽指向的 sessionId 必须在登记表里')
    assert.ok(logs.some((line) => line.includes('受保护记录已超上限')), '全受保护越过安全线时要有明确告警')
  } finally {
  }
})

test('保护集合读取失败时 fail closed，跳过裁剪并保留全部记录', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const logs = []
  try {
    const base = createWorkerRegistry({ home, maxWorkers: 2 })
    await base.register({ childId: 'old-a', parentSessionId: 'parent-1', name: '老一', registeredAt: 1, lastActiveAt: 1 })
    await base.register({ childId: 'old-b', parentSessionId: 'parent-1', name: '老二', registeredAt: 2, lastActiveAt: 2 })
    const workers = {
      ...base,
      async list() {
        throw new Error('registry read failed')
      },
    }
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers,
      logger: (line) => logs.push(line),
    })
    const record = await dispatcher.dispatch({
      parent: createParent('parent-1', fixture.delivered),
      name: '新工',
      signal: new AbortController().signal,
    })
    assert.notEqual(await base.get('old-a'), undefined, '读不出保护集合时不能裁旧记录')
    assert.notEqual(await base.get('old-b'), undefined)
    assert.notEqual(await base.get(record.childId), undefined, '读不出保护集合时新记录也要保留')
    assert.ok(logs.some((line) => line.includes('保护集合不可读，跳过裁剪')), 'fail closed 要有明确日志')
    assert.equal(logs.some((line) => line.includes('本次不裁')), false, '不能一边说不裁一边裁')
  } finally {
  }
})

test('listWorkers 截断时 cursor 按实际渲染条数回退，不跳过中间记录', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const workers = createWorkerRegistry({ home })
    const cards = Array.from({ length: 10 }, (_, cardIndex) => ({
      cardId: `card-${cardIndex}`,
      number: cardIndex + 1,
      title: 'y'.repeat(200),
      slot: 'dev',
      status: 'active',
    }))
    for (let index = 0; index < 60; index += 1) {
      await workers.register({
        childId: `worker-${String(index).padStart(2, '0')}`,
        parentSessionId: 'parent-1',
        name: `工-${index}`,
        tags: ['card#42:dev 实现登录页'],
        lastUsedAt: index,
        lastActiveAt: index,
      })
    }
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers,
      listCardBindings: async () => cards,
    })
    const parent = createParent('parent-1', fixture.delivered)
    const page = await dispatcher.listWorkers({ parent, limit: 50, sort: 'recent' })
    const rosterPage = renderWorkerList(page, { fullTags: true })
    const text = rosterPage.text
    const rendered = text.split('\n').filter((line) => line.startsWith('- worker「'))
    assert.ok(rendered.length > 0 && rendered.length < page.workers.length, `本页应被 12k 截断，实际 ${rendered.length}`)
    assert.equal(rosterPage.shown, rendered.length)
    const last = rendered.at(-1).match(/会话 (worker-\d+)/)?.[1]
    assert.equal(typeof last, 'string')
    const cursor = typeof page.cursorFor === 'function' ? page.cursorFor(rosterPage.shown) : page.nextCursor
    assert.equal(rosterPage.nextCursor, cursor, 'renderer 返回的 nextCursor 必须与 cursorFor(shown) 一致')
    const next = await dispatcher.listWorkers({ parent, limit: 50, sort: 'recent', cursor })
    assert.equal(typeof cursor, 'string')
    const lastNumber = Number(last.slice('worker-'.length))
    const nextNumber = Number(next.workers[0].sessionId.slice('worker-'.length))
    assert.equal(Math.abs(nextNumber - lastNumber), 1, `下一页第一条应紧接本页最后一条 ${last}，实际 ${next.workers[0].sessionId}`)
  } finally {
  }
})

test('单条 worker 自身超过 12k 时 shown=1，nextCursor 指向第二条', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const workers = createWorkerRegistry({ home })
    await workers.register({
      childId: 'worker-huge',
      parentSessionId: 'parent-1',
      name: '巨大工',
      lastUsedAt: 2,
      lastActiveAt: 2,
    })
    await workers.register({
      childId: 'worker-next',
      parentSessionId: 'parent-1',
      name: '下一条',
      lastUsedAt: 1,
      lastActiveAt: 1,
    })
    const cards = Array.from({ length: 500 }, (_, index) => ({
      number: index + 1,
      title: 'y'.repeat(200),
      slot: 'dev',
      cardId: `card-${index}`,
      status: 'active',
    }))
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers,
      listCardBindings: async () => cards,
    })
    const parent = createParent('parent-1', fixture.delivered)
    const page = await dispatcher.listWorkers({ parent, limit: 2, sort: 'recent' })
    const rendered = renderWorkerList(page)
    assert.ok(rendered.text.length <= 12_000)
    assert.match(rendered.text, /单条 worker 过长/)
    assert.equal(rendered.shown, 1)
    assert.equal(typeof rendered.nextCursor, 'string')
    const next = await dispatcher.listWorkers({ parent, limit: 2, sort: 'recent', cursor: rendered.nextCursor })
    assert.equal(next.workers[0].sessionId, 'worker-next')
  } finally {
  }
})

test('listWorkers 60 条 / limit 15 完整翻 4 页无重无漏', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const workers = createWorkerRegistry({ home })
    for (let index = 0; index < 60; index += 1) {
      await workers.register({
        childId: `worker-${String(index).padStart(2, '0')}`,
        parentSessionId: 'parent-1',
        name: `工-${index}`,
        lastUsedAt: index,
        lastActiveAt: index,
      })
    }
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers,
    })
    const parent = createParent('parent-1', fixture.delivered)
    const ids = []
    let cursor
    let pages = 0
    do {
      const page = await dispatcher.listWorkers({ parent, limit: 15, sort: 'recent', cursor })
      assert.equal(page.workers.length, 15)
      ids.push(...page.workers.map((worker) => worker.sessionId))
      cursor = page.nextCursor
      pages += 1
    } while (cursor !== undefined)
    assert.equal(pages, 4)
    assert.equal(ids.length, 60)
    assert.equal(new Set(ids).size, 60)
  } finally {
  }
})

test('register 抛错时派工回滚，卡槽/登记/会话都不留残留', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const base = createMemoryRegistry()
    const failing = {
      ...base,
      async register() {
        throw new Error('register failed')
      },
    }
    const cards = createCardStore({ home })
    const card = await cards.create({ title: '任务', projectId: 'project-a' })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers: failing,
      bindCardSlot: (input) => cards.bindSlot(input),
      getCard: (cardId) => cards.get(cardId),
      resolveProject: async () => ({ id: 'project-a' }),
    })
    const parent = createParent('parent-1', fixture.delivered)
    await assert.rejects(
      () => dispatcher.dispatch({ parent, name: '新工', cardId: card.id, slot: 'dev', signal: new AbortController().signal }),
      /worker 登记失败，已回滚/,
    )
    assert.equal((await cards.get(card.id)).slots?.dev, undefined, '登记失败不能留下卡槽')
    assert.equal(fixture.spawned[0].disposed, true, '登记失败要销毁刚建的会话')
    assert.equal(await failing.get(fixture.spawned[0].sessionId), undefined, '登记失败不能留下登记')
  } finally {
  }
})

test('保护集合的卡绑定读失败时 fail closed，不裁任何记录', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const logs = []
  try {
    const workers = createWorkerRegistry({ home, maxWorkers: 2 })
    await workers.register({ childId: 'old-a', parentSessionId: 'parent-1', name: '老一', lastUsedAt: 1, lastActiveAt: 1 })
    await workers.register({ childId: 'old-b', parentSessionId: 'parent-1', name: '老二', lastUsedAt: 2, lastActiveAt: 2 })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers,
      logger: (line) => logs.push(line),
      listCardBindings: async () => { throw new Error('cards read failed') },
    })
    const record = await dispatcher.dispatch({
      parent: createParent('parent-1', fixture.delivered),
      name: '新工',
      signal: new AbortController().signal,
    })
    assert.notEqual(await workers.get('old-a'), undefined)
    assert.notEqual(await workers.get('old-b'), undefined)
    assert.notEqual(await workers.get(record.childId), undefined)
    assert.ok(logs.some((line) => line.includes('保护集合不可读，跳过裁剪：cards read failed')))
  } finally {
  }
})

test('保护集合的活 agent 读失败时 fail closed，不裁任何记录', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const logs = []
  try {
    const workers = createWorkerRegistry({ home, maxWorkers: 2 })
    await workers.register({ childId: 'old-a', parentSessionId: 'parent-1', name: '老一', lastUsedAt: 1, lastActiveAt: 1 })
    await workers.register({ childId: 'old-b', parentSessionId: 'parent-1', name: '老二', lastUsedAt: 2, lastActiveAt: 2 })
    const agents = fixture.ctx.get('agents')
    const ctx = {
      ...fixture.ctx,
      get(key) {
        if (key !== 'agents') return fixture.ctx.get(key)
        return {
          ...agents,
          get(id) {
            if (id === 'old-a') throw new Error('agents read failed')
            return agents.get(id)
          },
        }
      },
    }
    const dispatcher = makeDispatcher({
      ctx,
      store: createNotificationStore({ home }),
      workers,
      logger: (line) => logs.push(line),
    })
    const record = await dispatcher.dispatch({
      parent: createParent('parent-1', fixture.delivered),
      name: '新工',
      signal: new AbortController().signal,
    })
    assert.notEqual(await workers.get('old-a'), undefined)
    assert.notEqual(await workers.get('old-b'), undefined)
    assert.notEqual(await workers.get(record.childId), undefined)
    assert.ok(logs.some((line) => line.includes('保护集合不可读，跳过裁剪：agents read failed')))
  } finally {
  }
})

test('open turn 的 worker 在安全线裁剪时受保护', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  try {
    const workers = createWorkerRegistry({ home, maxWorkers: 2 })
    await workers.register({ childId: 'old-a', parentSessionId: 'parent-1', name: '老一', lastUsedAt: 1, lastActiveAt: 1 })
    await workers.register({ childId: 'old-b', parentSessionId: 'parent-1', name: '老二', lastUsedAt: 2, lastActiveAt: 2 })
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers,
    })
    await fixture.emitSessionEvent('old-a', { type: 'turn/start', data: { turn: 1 } })
    const record = await dispatcher.dispatch({
      parent: createParent('parent-1', fixture.delivered),
      name: '新工',
      signal: new AbortController().signal,
    })
    assert.notEqual(await workers.get('old-a'), undefined, 'open turn 的 worker 不能被裁')
    assert.notEqual(await workers.get(record.childId), undefined)
  } finally {
  }
})

test('用户回合结束时 markActive 失败只记日志，不影响结算', async () => {
  const fixture = createFixture()
  const home = await makeTempDir('dsh-leader-agent-dispatch-')
  const logs = []
  try {
    const base = createMemoryRegistry()
    const workers = {
      ...base,
      async markActive() {
        throw new Error('mark bad')
      },
    }
    const dispatcher = makeDispatcher({
      ctx: fixture.ctx,
      store: createNotificationStore({ home }),
      workers,
      logger: (line) => logs.push(line),
      now: () => Date.now() + 10_000,
    })
    const parent = createParent('parent-1', fixture.delivered)
    fixture.agents.set('parent-1', parent)
    const record = await dispatcher.dispatch({ parent, name: '工', signal: new AbortController().signal })
    await fixture.emitSessionEvent(record.childId, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.equal(await waitFor(() => logs.some((line) => line.includes('活跃时间落盘失败')), 2000), true)
  } finally {
  }
})
