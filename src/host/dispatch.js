/**
 * 派工与完成唤醒。
 *
 * 派工建的是**普通根会话**（`src/host/worker-sessions.js` 的 `agents.create`），不是
 * subagent：worker 要常驻，也要能被人下钻对话，而宿主的 subagent 结算即销毁、界面
 * 上只读。本模块**不等待** worker 跑完——工具立即返回，父 turn 正常结束，worker 在
 * 后台继续。
 *
 * 完成信号由本模块从会话事件里认：订阅宿主的 `session/event`，在 `turn/end` 那一刻
 * 折叠这一轮的 `assistant/message` 文本与终态。worker 不调用任何工具回报——这与
 * 外部编排工具的 `<subagent-notification>`、以及宿主 subagent 的 `captureLocalResult()`
 * （同样从会话事件折叠产出与 stopReason）是同一个机制：产出与终态都由机制侧取，
 * 模型漏写一句话不会让 leader 卡在等待里。
 *
 * 唤醒走 dsh 自带的 agent 入口：`agent.followup()` 会「queue a follow-up turn and
 * wake the driver」，父会话空闲时由此开新 turn。这补上了 dsh 原生缺失的一环：
 * 「worker 结束 → leader 自动被唤醒并继续」。
 *
 * 完成通知走 **next-turn** 边界（`followup`）：它是「下一个 turn 的一次输入」，
 * 语义上就该排进下一轮，而不是插进 leader 当前这一步里。
 *
 * 投递时机是「父会话空闲时」：宿主输入框上方的「消息队列」面板显示的是 inbox 的
 * next-turn 未消费项（`ui-conversation` 的 QueueDock 读 `inbox['next-turn']`）。
 * leader 正忙时把通知投进去，它就会以「一条待发消息」的形态挂在那里——那是用户的
 * 输入队列，不是后台通知该待的地方。改为忙时先不投（通知留在落盘队列），检测到
 * 空闲再投：投递即被消费，队列面板不会看到它，唤醒时机与排进 next-turn 也几乎
 * 一样（两者都要等当前 turn 结束）。
 *
 * 本模块不新增 session event 类型（仓外插件的硬约束），完成通知走自有落盘队列。
 *
 * 结算按**回合归属**判：在飞记录记的是「这条 leader 消息」的消息 id，`turn/end`
 * 只在两种条件下结算——这一轮真的消费了这条消息，且这一轮是 leader 开启的（第一
 * 条人消息就是它）。人自己下钻跟 worker 聊出来的回合不回报；leader 的消息如果落
 * 在用户回合的收件箱里还没被取走，记录留到它真正进入的那一轮，不会被用户回合
 * 顶名结算。
 *
 * @module dsh-leader-agent/host/dispatch
 */

import { randomUUID } from 'node:crypto'
import { createUserMessage } from './message.js'
import { AUTO_RESUME_LIMIT_DEFAULT } from '../shared/settings.js'
import { messageText } from '../shared/message-text.js'
import { clipText } from '../shared/truncate.js'
import { describeTurnFailure } from '../shared/turn-failure.js'
import { foldTurns, renderTranscript } from './worker-transcript.js'
import { workerReportSource } from '../shared/worker-report.js'
import { stallNoticeSummary, workerStallSource } from '../shared/worker-stall.js'
import {
  STALL_THRESHOLD_MS,
  STALL_TICK_MS,
  buildStallNoticeText,
  createStallWatch,
  formatElapsed,
} from './worker-stall.js'
import { readWorkerTaskSource } from '../shared/worker-task.js'
import { loadSlotTemplates } from './slots/slot-templates.js'
import { applyManualTags } from './worker-tags.js'
import { normalizeWorkerName } from './worker-name.js'
import { leaderModelSelection, liveModelSelection, normalizeModelSelection, resolveWorkerModel } from './worker-model.js'

/**
 * 名册单次最多取多少条。
 *
 * 这是**输出上限，不是生命周期上限**：worker 可以超过 50 个，`list_workers` 只取
 * 最近 50 条；翻页用 keyset cursor，不用 offset（新 spawn 会插到顶部）。
 */
const LIST_WORKERS_MAX_LIMIT = 50
/** 名册默认列出多少个 worker；上限防止 leader 把整张表一次性拉进上下文。 */
const LIST_WORKERS_DEFAULT_LIMIT = 20
/** 用户下钻的回合也更新 lastActiveAt，但按会话节流，不每回合整表写。 */
const ACTIVE_WRITE_THROTTLE_MS = 5000
const NOTIFICATION_LIMIT = 4000
/**
 * 截断标记之后的下一步：回报被压短时必须告诉 leader 去哪儿读全文。
 *
 * 指向 `read_worker_session` 而不是「让 worker 复述」——前者只读、不产生模型
 * 调用，也不会把 worker 再推进一轮。
 */
const REPORT_TRUNCATED_HINT = '；完整内容用 read_worker_session 回看该 worker 的回合，可按 turns/offset 翻页'

/**
 * 通知头部里的 worker 名上限。
 *
 * `name` 由 `spawn_worker` / `message_worker` 的调用方给，没有长度约束；整段拼完
 * 再切会把「状态」「下一步」一起切掉，所以先把这一个无界字段压到小上限。
 */
const HEAD_NAME_LIMIT = 120

/**
 * 头部展示用的 worker 名：只压展示，`子会话` 等协议字段不动。
 *
 * @param {unknown} name - 登记表里的名字
 * @returns {unknown} 不超过 {@link HEAD_NAME_LIMIT} 的名字
 */
function headName(name) {
  if (typeof name !== 'string' || name.length <= HEAD_NAME_LIMIT) return name
  // 切点落在代理对中间会留下半个字符，退一位再截。
  const last = name.charCodeAt(HEAD_NAME_LIMIT - 1)
  const end = last >= 0xd800 && last <= 0xdbff ? HEAD_NAME_LIMIT - 1 : HEAD_NAME_LIMIT
  return `${name.slice(0, end)}…`
}

/**
 * worker 最近一次被使用的时刻。
 *
 * 旧登记表没有 `lastUsedAt`；读取时注册表会按 `registeredAt` 补值，这里再兜一层，
 * 让自定义登记表实现也能按同一口径排序。
 *
 * @param {object} worker - 登记记录
 * @returns {number} 最后使用时刻（毫秒）
 */
function lastUsedAtOf(worker) {
  if (typeof worker.lastUsedAt === 'number') return worker.lastUsedAt
  return typeof worker.registeredAt === 'number' ? worker.registeredAt : 0
}

/**
 * 一条记录的活跃度：最后活跃优先，其次最后使用，再退登记时间。
 *
 * @param {object} worker - 登记记录
 * @returns {number} 毫秒时刻
 */
function activityOf(worker) {
  if (typeof worker.lastActiveAt === 'number') return worker.lastActiveAt
  return lastUsedAtOf(worker)
}
/** 空闲检测的轮询间隔（毫秒）。 */
const IDLE_POLL_MS = 500

/** 投递结果：已投出。 */
const DELIVERED = 'delivered'
/** 投递结果：可重试——父会话忙、暂时失败或别处正在投同一条。 */
const RETRYABLE = 'retryable'
/** 投递结果：不可重试——已达自动续行上限，再投也是同一个结果。 */
const EXHAUSTED = 'exhausted'

/**
 * 把派工记录里的模型选择写成给 leader 看的短标签。
 *
 * 首次派工记录带 `modelSource`，续聊记录只有从登记表读回的路由；两者都能给出
 * route 与 effort，来源只在知道时标注。
 *
 * @param {{ model?: string, effort?: string, modelSource?: string } | undefined} record - 派工记录
 * @returns {string | undefined} 模型标签；没有模型选择时 undefined
 */
function describeRecordModel(record) {
  if (record?.model === undefined) return undefined
  const effort = record.effort === undefined ? '' : `，effort ${record.effort}`
  const source = record.modelSource === 'spawn'
    ? '（派工参数）'
    : record.modelSource === 'slot'
      ? '（槽位默认）'
      : record.modelSource === 'leader'
        ? '（leader 当前模型）'
        : record.modelSource === 'message'
          ? '（续聊指定）'
          : ''
  return `${record.model}${effort}${source}`
}

/**
 * 构造完成通知正文。
 *
 * 产物摘要与失败原因没有长度上限（worker 写多少都可能），所以正文按
 * `NOTIFICATION_LIMIT` 截断；但协议字段（任务、子会话、状态、下一步）必须先占住
 * 预算再截内容——整段拼完再切会把「下一步」和重投提示一起切掉。
 *
 * @param {object} record - 派工记录
 * @param {{ ok: boolean, result?: object, error?: unknown }} outcome - 终态
 * @returns {string} 通知正文
 */
export function buildNotificationText(record, outcome) {
  const status = outcome.ok ? outcome.result?.stopReason ?? 'completed' : 'failed'
  // 正文不带「谁在说话」的前缀：说话人由消息的 source 标记，客户端渲染成
  // 带头像与身份的气泡。前缀写进正文会同时污染模型读的事实与用户看到的界面。
  const name = headName(record.name)
  const head = [
    record.disposed !== undefined
      ? `worker「${name}」的会话被销毁，任务中断。`
      : record.unattributed === true
        ? record.claimed === true
          ? `worker「${name}」有一轮执行失败；任务消息已被取走，但还没落成 user/message。`
          : `worker「${name}」有一轮执行失败，且无法确认是否消费了你的任务。`
        : `任务「${name}」已结束。`,
    `子会话：${record.childId}`,
    `状态：${status}`,
  ]
  const tail = []
  if (!outcome.ok) {
    const reason = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
    const model = describeRecordModel(record)
    if (model !== undefined) head.push(`模型：${model}`)
    if (record.unattributed === true) {
      tail.push(record.claimed === true
        ? '注意：这一轮在你的任务消息落成 user/message 前失败；消息已被取走，不在收件箱里。先 read_worker_session 查看，再决定重投或换模型。'
        : '注意：这一轮在你的任务消息被记录进会话前失败；先 read_worker_session 查看，再决定重投或换模型。')
    }
    if (record.disposed !== undefined) {
      tail.push(`注意：会话在回合中被销毁（来源：${record.disposed}），本轮回报不会再到达。`)
    }
    tail.push('下一步：按 leader 协议判断验收、返工或派新工。')
    if (record.model !== undefined) {
      tail.push('若怀疑模型或凭据不可用，用 list_worker_models 查 route 后用 message_worker 带 model / effort 重投（或重新派工）；瞬时故障可 message_worker 重试。')
    }
    const reasonBody = `失败原因：${reason}`
    return joinNotification(head, reasonBody, tail)
  }
  const summary = messageText(outcome.result?.output ?? [])
  const body = `产物摘要：\n${summary === '' ? '（worker 未产出文本）' : summary}`
  tail.push('下一步：按 leader 协议判断验收、返工或派新工。')
  return joinNotification(head, body, tail)
}

/**
 * 把固定段与可截断的中段拼成受 `NOTIFICATION_LIMIT` 约束的正文。
 *
 * @param {string[]} head - 固定头部行
 * @param {string} body - 可截断的中段（产物摘要或失败原因）
 * @param {string[]} tail - 固定尾部行
 * @returns {string} 通知正文
 */
function joinNotification(head, body, tail) {
  const headText = head.join('\n')
  const tailText = tail.join('\n')
  // 两个换行也要计入：截断后的正文加上固定段不能超上限。
  const budget = NOTIFICATION_LIMIT - headText.length - tailText.length - 2
  // 固定段自己就超限（名字已压到 120，剩下的只能是会话 id 之类异常长的字段）：
  // 先保住尾部协议字段，再压头部，别把「下一步」和重投提示一起切掉。
  if (budget < 1) {
    const room = NOTIFICATION_LIMIT - tailText.length - 1
    if (room < 1) return clipText(tailText, NOTIFICATION_LIMIT, REPORT_TRUNCATED_HINT)
    return `${clipText(headText, room, REPORT_TRUNCATED_HINT)}\n${tailText}`
  }
  return `${headText}\n${clipText(body, budget, REPORT_TRUNCATED_HINT)}\n${tailText}`
}

/**
 * 构造 worker 最后一次回报的内容（界面渲染用）。
 *
 * 消息正文是给模型读的事实，含会话 id、状态、下一步这些协议字段；界面只渲染
 * worker 真正产出的内容——成功是产物摘要，失败是失败原因。
 *
 * @param {{ ok: boolean, result?: object, error?: unknown }} outcome - 终态
 * @param {{ model?: string, effort?: string, modelSource?: string }} [record] - 派工记录；有模型时失败回报点名
 * @returns {string} 最后一次回报的内容
 */
export function buildWorkerReport(outcome, record) {
  if (!outcome.ok) {
    const reason = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
    const model = describeRecordModel(record)
    return clipText(
      `${model === undefined ? '失败' : `失败（模型 ${model}）`}：${reason}`,
      NOTIFICATION_LIMIT,
      REPORT_TRUNCATED_HINT,
    )
  }
  // 气泡按 Markdown 渲染：块间要空行，单个 \n 是软换行，多块会被折成一段。
  const summary = messageText(outcome.result?.output ?? [], '\n\n')
  return clipText(summary === '' ? '（worker 未产出文本）' : summary, NOTIFICATION_LIMIT, REPORT_TRUNCATED_HINT)
}

/**
 * 创建派工与唤醒器。
 *
 * @param {object} options - 选项
 * @param {object} options.ctx - Cordis 上下文
 * @param {object} options.store - 通知落盘队列
 * @param {object} options.workers - worker 登记表（见 `worker-registry.js`）
 * @param {object} options.workerSessions - worker 会话管理器（见 `worker-sessions.js`）
 * @param {object} options.leaderIndex - 项目注册表（提供 `awaitIndex` 与 `isLeaderSession`）
 * @param {() => number} [options.getAutoResumeLimit] - 连续自动续行上限的取值函数（每次投递时现取，设置页改完即时生效）
 * @param {(parentSessionId: string) => string | undefined} [options.resolveWorkerCwd] - 取 worker 的工作目录
 * @param {() => readonly string[] | undefined} [options.archivedSessionIds] - 宿主已归档的会话 id；返回 undefined 表示注册表缺失（名册标明可能含已归档会话，派工不限数量）
 * @param {(sessionId: string) => Promise<{ cardId: string, number: number, title: string, status: string, slot: string }[]>} [options.listCardBindings] - 会话挂到哪些卡上；缺省时不做投递卡门禁
 * @param {() => Promise<Map<string, { cardId: string, number: number, title: string, status: string, slot: string }[]>>} [options.cardBindingsBySession] - 一次读盘取全部会话的绑定；名册用它避免逐 worker 读卡
 * @param {(input: { cardId: string, slot: string, sessionId: string }) => Promise<object>} [options.bindCardSlot] - 派工时把卡槽位绑到新会话；缺省时传了 cardId 就报错
 * @param {(sessionId: string) => Promise<unknown>} [options.detachCardSlot] - 回滚时摘掉卡槽位；缺省时只记日志
 * @param {(sessionId: string | undefined) => Promise<object | undefined>} [options.resolveProject] - 调用方会话所属项目；与 `getCard` 一起校验绑卡归属
 * @param {(cardId: string) => Promise<object | undefined>} [options.getCard] - 按 id 读卡；派工绑卡前校验归属与状态
 * @param {() => Promise<object[]>} [options.listCards] - 列出全部卡片；派工绑卡前判断目标卡是否已含子卡
 * @param {number} [options.stallThresholdMs] - 多久没有回报算可能卡住
 * @param {number} [options.stallTickMs] - 巡查节拍间隔
 * @param {() => number} [options.now] - 当前时刻（测试注入）
 * @param {(message: string) => void} [options.logger] - 日志输出
 * @returns {object} 派工器接口
 */
export function createDispatcher({
  ctx,
  store,
  workers,
  workerSessions,
  leaderIndex,
  getAutoResumeLimit = () => AUTO_RESUME_LIMIT_DEFAULT,
  resolveWorkerCwd,
  archivedSessionIds,
  listCardBindings,
  cardBindingsBySession,
  bindCardSlot,
  detachCardSlot,
  resolveProject,
  getCard,
  listCards,
  stallThresholdMs = STALL_THRESHOLD_MS,
  stallTickMs = STALL_TICK_MS,
  now = Date.now,
  logger = () => {},
}) {
  // 派工校验依赖它，漏传就整段静默跳过——宁可装配时报错，也不要悄悄少一道闸。
  if (typeof leaderIndex?.awaitIndex !== 'function'
    || typeof leaderIndex?.isLeaderSession !== 'function') {
    throw new Error('dsh-leader-agent: createDispatcher 缺少 leaderIndex，无法校验 leader 身份')
  }
  // worker 会话是派工的唯一落点，漏传会让派工在运行到一半时炸。
  if (typeof workerSessions?.spawn !== 'function' || typeof workerSessions?.send !== 'function') {
    throw new Error('dsh-leader-agent: createDispatcher 缺少 workerSessions，无法创建或唤醒 worker 会话')
  }
  // 绑卡归属校验要同时读调用方项目与卡片；只给一半会静默少一道闸。
  if ((typeof resolveProject === 'function') !== (typeof getCard === 'function')) {
    throw new Error('dsh-leader-agent: createDispatcher 的 resolveProject 与 getCard 必须成对提供，否则跨项目绑卡校验会静默失效')
  }
  /** @type {Map<string, object>} 派工记录，key 为 worker 会话 id */
  const inflight = new Map()
  /**
   * 当前打开的回合，key 为会话 id。
   *
   * 结算归属要落到回合这一级：同一会话里用户自己聊的轮次与 leader 派工的轮次交错，
   * 只看「会话里有没有在飞记录」会把用户的产物当成派工产物。这里按宿主的事件序列
   * 折叠：`turn/start` 开回合、`user/message` 认输入来源、`assistant/message` 攒
   * 文本、`turn/end` 结算。
   *
   * @type {Map<string, {
   *   turn: number | undefined,
   *   openedBy: 'leader' | 'user' | undefined,
   *   leaderMessageIds: Set<string>,
   *   leaderClaimedMessageIds: Set<string>,
   *   text: string
   * }>}
   */
  const openTurns = new Map()
  /**
   * 本进程派出的 worker 归属，key 为会话 id。
   *
   * 派工两段化后，第一条消息要过 `message` 的归属校验，而那条校验原本只读落盘
   * 登记表。登记失败（磁盘满等）时会话已经建好、同一轮里还要立刻投递，不能因为
   * 落盘失败就拒绝这次投递。登记表仍是跨进程的真源，这里只补本进程的窗口。
   *
   * @type {Map<string, { parentSessionId: string, name: string, model?: string, effort?: string, modelSource?: string }>}
   */
  const owners = new Map()
  /** @type {Map<string, number>} 每个父会话的连续自动续行次数 */
  const resumeCounts = new Map()
  /** @type {Set<string>} 本进程注入过的通知消息 id，用于区分外部输入 */
  const injected = new Set()
  /** @type {Set<string>} 已销毁的会话 id。失活的 agent 会静默接受投递，投递前必须排除。 */
  const disposed = new Set()
  /** @type {Map<string, object[]>} 等待父会话空闲的通知，按父会话分组 */
  const waiting = new Map()
  /** @type {ReturnType<typeof setInterval> | undefined} 空闲检测定时器 */
  let idleTimer = undefined
  /** @type {Set<string>} 正在投递的通知 id：同一条通知只投一次。 */
  const delivering = new Set()
  /** @type {boolean} 空闲检测是否正在跑：轮询重入会重复投递，用它当闸门。 */
  let flushing = false
  /** @type {boolean} 插件是否已卸载：卸载后不再起定时器、不再投递。 */
  let closed = false
  /** @type {Map<string, number>} 每个 worker 上一次注入巡查提醒的时刻 */
  const alertAt = new Map()
  /** @type {Map<string, number>} 每个 worker 上一次落盘 lastActiveAt 的时刻（节流用） */
  const activeWriteAt = new Map()

  /**
   * 解析父会话的 agent。
   *
   * 优先走 `sessionController.resolveAgent()`：它给出活 agent 并确保会话的 inbox
   * 投影处于激活状态。缺失该服务时回退到派工时持有的父 agent 活对象——实测只要
   * 父 agent 尚未被销毁，对空闲 agent 调 `steer()` 就能唤醒它开新 turn。
   *
   * 真正让唤醒落空的是父 agent 已被销毁（headless 一次性 CLI 会在 turn 结束后
   * dispose 会话）。这类通知留在队列里，等父会话重新打开时补投。
   *
   * @param {string} parentSessionId - 父会话 id
   * @param {object} [fallbackAgent] - 派工时持有的父 agent 活对象
   * @returns {Promise<object | undefined>} agent 或 undefined
   */
  async function resolveParentAgent(parentSessionId, fallbackAgent) {
    try {
      const controller = ctx.get('sessionController')
      if (controller !== undefined) {
        const resolved = await controller.resolveAgent(parentSessionId)
        if (!('error' in resolved)) return resolved.agent
      }
    } catch {
      // 服务不可用或解析失败时落到派工时持有的活对象。
    }
    return fallbackAgent
  }

  /**
   * 把一条通知投进父会话的下一个 turn。
   *
   * 走 `followup`：通知是「下一个 turn 的一次输入」，语义上就该排进下一轮。
   *
   * @param {object} notification - 通知记录
   * @param {object} agent - 父会话的 agent 活对象
   * @returns {Promise<string>} 投递结果：`delivered` / `retryable` / `exhausted`
   */
  async function deliverNow(notification, agent) {
    // 幂等闸：轮询重入、补投与轮询并发时，同一条通知只投一次。
    if (delivering.has(notification.id)) return RETRYABLE
    delivering.add(notification.id)
    try {
      return await deliverOnce(notification, agent)
    } finally {
      delivering.delete(notification.id)
    }
  }

  /**
   * 真正投递一条通知（幂等闸之外的部分）。
   *
   * @param {object} notification - 通知记录
   * @param {object} agent - 父会话的 agent 活对象
   * @returns {Promise<string>} 投递结果：`delivered` / `retryable` / `exhausted`
   */
  async function deliverOnce(notification, agent) {
    const used = resumeCounts.get(notification.parentSessionId) ?? 0
    const limit = getAutoResumeLimit()
    if (used >= limit) {
      // 不可重试：上限不会自己涨，再试一次也是同一个结果。写盘与日志交给调用方，
      // 那里知道还有多少条在等。
      return EXHAUSTED
    }
    const message = createUserMessage(
      [{ type: 'text', text: notification.text }],
      // 巡查提醒不是 worker 的产物：换一个 source kind，界面才不会把「沉寂」
      // 渲染成一次交付。
      notification.notice === 'stalled'
        ? workerStallSource(
          notification.name ?? notification.label,
          notification.childId,
          notification.summary ?? notification.text.split('\n')[0] ?? '',
          {
            runStartedAt: notification.runStartedAt,
            lastReportAt: notification.lastReportAt,
          },
        )
        : workerReportSource(
          // 本轮改名（label → name）之前落盘的通知只有 label，读旧队列时退回它。
          notification.name ?? notification.label,
          notification.childId,
          // 改造前落盘的记录没有 summary / report / outcome：摘要退回正文首行
          // （与当时的算法一致），回报正文与终态按缺省处理。
          notification.summary ?? notification.text.split('\n')[0] ?? '',
          notification.report ?? '',
          notification.outcome ?? 'completed',
        ),
    )
    injected.add(message.id)
    resumeCounts.set(notification.parentSessionId, used + 1)
    try {
      agent.followup(message)
    } catch (error) {
      // 失活的 agent 会静默接受或直接拒绝投递，通知必须留在队列里等待补投。
      await store.markUndelivered(
        notification.id,
        `投递失败：${error instanceof Error ? error.message : String(error)}`,
      )
      return RETRYABLE
    }
    await store.markDelivered(notification.id)
    return DELIVERED
  }

  /**
   * 记录一条不可重试的投递失败：已达自动续行上限。
   *
   * 原因里带上积压条数——积压本身在界面上没有任何提示，这条记录是唯一的线索。
   *
   * @param {object} notification - 通知记录
   * @param {number} pendingCount - 当前落盘队列里的待投条数
   * @returns {Promise<void>} 写盘完成
   */
  async function markExhausted(notification, pendingCount) {
    const reason = `连续自动续行已达上限 ${getAutoResumeLimit()}，当前有 ${pendingCount} 条完成通知待投`
    await store.markUndelivered(notification.id, reason)
    logger(
      `dsh-leader-agent: 父会话 ${notification.parentSessionId} 的${reason}，`
      + `通知 ${notification.id} 留待人工处理`,
    )
  }

  /**
   * 向父会话投递完成通知。
   *
   * 父会话正忙时不投：通知排在 inbox 的 next-turn 队列里，会以「一条待发消息」的
   * 形态出现在宿主输入框上方的消息队列面板——那是用户的输入队列，不是后台通知
   * 该待的地方。改为留在落盘队列里等空闲，检测到空闲再投：投递即被消费。
   *
   * @param {object} notification - 通知记录
   * @param {object} [parentAgent] - 派工时持有的父 agent 活对象
   * @returns {Promise<string>} 投递结果：`delivered` / `retryable` / `exhausted`
   */
  async function deliver(notification, parentAgent) {
    if (closed) {
      await store.markUndelivered(notification.id, '插件已卸载，等待下次启动后补投')
      return RETRYABLE
    }
    if (disposed.has(notification.parentSessionId)) {
      await store.markUndelivered(notification.id, '父会话已销毁，等待重新打开后补投')
      return RETRYABLE
    }
    const agent = await resolveParentAgent(notification.parentSessionId, parentAgent)
    if (agent === undefined) {
      await store.markUndelivered(notification.id, '父会话当前不可达')
      return RETRYABLE
    }
    if (agent.status !== 'idle') {
      const list = waiting.get(notification.parentSessionId) ?? []
      // 记下当时的 agent 活对象：空闲检测里没有第二个入口能拿到它
      if (!list.some((item) => item.notification.id === notification.id)) {
        list.push({ notification, agent })
      }
      waiting.set(notification.parentSessionId, list)
      await store.markUndelivered(notification.id, '父会话正忙，等待空闲后投递')
      ensureIdleTimer()
      return RETRYABLE
    }
    const result = await deliverNow(notification, agent)
    if (result === EXHAUSTED) {
      await markExhausted(notification, (await store.listPending()).length)
      // 条目留在等待表里并打标记：上限复位后还能重新投，不能就此丢掉。
      const list = waiting.get(notification.parentSessionId) ?? []
      if (!list.some((item) => item.notification.id === notification.id)) {
        list.push({ notification, agent, exhausted: true })
      }
      waiting.set(notification.parentSessionId, list)
    }
    return result
  }

  /**
   * 启动空闲检测定时器。
   * @returns {void}
   */
  function ensureIdleTimer() {
    if (closed) return
    if (idleTimer !== undefined) return
    idleTimer = setInterval(() => {
      if (flushing) return
      flushing = true
      void flushWaiting()
        .catch((error) => {
          // 读盘失败等异常必须在这里兜住：宿主对未处理拒绝是致命退出（proc.exit(1)），
          // 一次磁盘抖动不该带走整个 dsh 进程。
          logger(`dsh-leader-agent: 空闲检测失败：${error instanceof Error ? error.message : String(error)}`)
        })
        .finally(() => {
          flushing = false
        })
    }, IDLE_POLL_MS)
    // 空闲检测不该拖住进程退出：dsh 退出时通知仍在落盘队列里，重启后补投。
    idleTimer.unref?.()
  }

  /**
   * 把等待中的通知投给已经空闲的父会话。
   *
   * 投递前先看通知还在不在落盘队列里：父会话重新打开时补投通道（`redeliverPending`）
   * 可能已经投过同一条，重复投会让 leader 收到两遍。
   *
   * @returns {Promise<void>} 处理完成
   */
  async function flushWaiting() {
    // 全是「已达上限、等人工介入复位」的条目时不必读盘：轮询只是等上限复位。
    const hasWork = [...waiting.values()].some((list) => list.some((item) => item.exhausted !== true))
    if (!hasWork) return
    const pending = await store.listPending()
    for (const [parentSessionId, list] of Array.from(waiting)) {
      // 先摘后投：投递期间等待表里没有这些条目，轮询重入也拿不到同一条。
      waiting.delete(parentSessionId)
      /** 已达上限、等人工介入复位的条目：不投、不写盘、不记日志，但留在表里。 */
      const kept = []
      const remaining = []
      for (const item of list) {
        if (item.exhausted === true) {
          kept.push(item)
          continue
        }
        const { notification } = item
        if (!pending.some((entry) => entry.id === notification.id)) continue
        // 等待期间这一轮可能已经结算：过期提醒不再投，落盘队列里也一并丢掉。
        if (notification.notice === 'stalled' && !stalledNoticeIsLive(notification)) {
          await store.discard(notification.id)
          continue
        }
        const agent = await resolveParentAgent(parentSessionId, item.agent)
        if (agent === undefined || agent.status !== 'idle') {
          remaining.push(item)
          continue
        }
        const result = await deliverNow(notification, agent)
        if (result === RETRYABLE) {
          remaining.push(item)
          continue
        }
        if (result === EXHAUSTED) {
          // 不可重试：再投一次也是同一个结果。条目留在等待表里并打标记——
          // 上限复位后（用户开口）还要能重新投出去，不能就此丢掉。
          await markExhausted(notification, pending.length)
          kept.push({ ...item, exhausted: true })
          continue
        }
      }
      if (kept.length > 0 || remaining.length > 0) {
        // 合并而不是覆盖：投递期间新到的通知也在这个等待表里。
        waiting.set(parentSessionId, [
          ...kept,
          ...remaining,
          ...(waiting.get(parentSessionId) ?? []),
        ])
      }
    }
    if (waiting.size === 0 && idleTimer !== undefined) {
      clearInterval(idleTimer)
      idleTimer = undefined
    }
  }

  /**
   * 落盘一条完成通知。首轮与续聊轮共用：通知形态、投递时机、护栏都一样。
   *
   * 落盘与投递分开：落盘是结算的判据（写进队列就再也不会丢），投递失败的通知
   * 留在队列里由空闲检测或补投通道处理。
   *
   * @param {object} record - 通知记录源（首轮派工记录或续聊登记）
   * @param {{ ok: boolean, result?: object, error?: unknown }} outcome - 终态
   * @returns {Promise<object>} 已落盘的通知记录
   */
  async function emitNotification(record, outcome) {
    const text = buildNotificationText(record, outcome)
    const notification = {
      id: `note-${record.childId}-${record.startedAt}`,
      childId: record.childId,
      parentSessionId: record.parentSessionId,
      name: record.name,
      text,
      summary: text.split('\n')[0] ?? '',
      report: buildWorkerReport(outcome, record),
      outcome: outcome.ok ? 'completed' : 'failed',
      createdAt: Date.now(),
      attempts: 0,
    }
    await store.enqueue(notification)
    return notification
  }

  /**
   * 取「按会话查卡绑定」的读函数。
   *
   * 优先一次读盘取全量再分组：逐 worker 读 `cards.json` 会让一次列表付
   * O(N × 文件体积)。两个提供方都没有时返回 undefined，调用方不做卡分类。
   *
   * @returns {Promise<((sessionId: string) => Promise<object[]>) | undefined>} 读函数
   */
  async function cardBindingsResolver() {
    if (typeof cardBindingsBySession === 'function') {
      const all = await cardBindingsBySession()
      return async (sessionId) => all.get(sessionId) ?? []
    }
    if (typeof listCardBindings === 'function') return (sessionId) => listCardBindings(sessionId)
    return undefined
  }

  /**
   * 读宿主已归档的会话 id。
   *
   * `undefined` 表示注册表缺失，与「读到空集合」是两回事：后者说明本项目确实没有
   * 已归档会话，前者只能把登记表全列出来并标明可能含已归档会话。
   *
   * @returns {readonly string[] | undefined} 归档 id；读不到为 undefined
   */
  function readArchivedSessionIds() {
    if (typeof archivedSessionIds !== 'function') return undefined
    const ids = archivedSessionIds()
    return Array.isArray(ids) ? ids : undefined
  }

  /**
   * 列本项目 leader 派出的 worker，附模型、状态、标签与挂卡。
   *
   * 模型真源分两层：会话还在内存时读活 agent 的当前选择（用户可能在模型选择器
   * 里换过），否则用登记表里建会话时落盘的 `agentOptions`。后者也是冷恢复会
   * 还原的 route，所以进程重启后两者一致。
   *
   * 归属按 `parentSessionId` 精确匹配，与 `message_worker` 的投递校验同一口径：
   * 列出来的每条都能直接续聊，不会出现「看得见、投不进」。
   *
   * 分页用 keyset cursor：`sort=recent` 按活跃度，`sort=registered` 按登记顺序。
   * 不用 offset——新 spawn 会插到顶部，offset 会跳/重；cursor 编码上一页最后一条
   * 的排序键与 sessionId。
   *
   * @param {object} options - 列名参数
   * @param {object} options.parent - 调用方 leader agent
   * @param {number} [options.limit] - 最多列出多少个（默认 20，最大 50）
   * @param {string} [options.tag] - 精确匹配标签（大小写不敏感）
   * @param {string} [options.tagPrefix] - 标签前缀匹配（大小写不敏感）
   * @param {string} [options.sessionId] - 只列这一条
   * @param {'recent' | 'registered'} [options.sort] - 排序键
   * @param {string} [options.cursor] - 上一页返回的 nextCursor
   * @param {boolean} [options.includeRetired] - 是否包含退休记录（默认不列）
   * @returns {Promise<{ workers: object[], total: number, archivedKnown: boolean, includeRetired: boolean, cursorFor: (shown: number) => string | undefined, nextCursor?: string }>} 名册
   */
  async function listWorkers({
    parent,
    limit = LIST_WORKERS_DEFAULT_LIMIT,
    tag,
    tagPrefix,
    sessionId,
    sort = 'recent',
    cursor,
    includeRetired = false,
  }) {
    await assertLeader(parent, {
      pending: 'list_workers: 项目注册表尚未读出，无法确认 leader 身份，暂不能列 worker',
      refused: 'list_workers: 只有项目 leader 能列本项目的 worker——这个会话已不是任何项目的 leader',
    })
    if (sort !== 'recent' && sort !== 'registered') {
      throw new Error('list_workers: sort 必须是 recent 或 registered')
    }
    const archivedIds = readArchivedSessionIds()
    const archivedKnown = archivedIds !== undefined
    const archived = archivedKnown ? new Set(archivedIds) : undefined
    const tagNeedle = typeof tag === 'string' && tag !== '' ? tag.toLowerCase() : undefined
    const prefixNeedle = typeof tagPrefix === 'string' && tagPrefix !== '' ? tagPrefix.toLowerCase() : undefined
    const records = (await workers.list()).filter((record) => {
      if (record.parentSessionId !== parent.id) return false
      if (archived !== undefined && archived.has(record.childId)) return false
      if (!includeRetired && record.retiredAt !== undefined) return false
      if (sessionId !== undefined && record.childId !== sessionId) return false
      const tags = Array.isArray(record.tags) ? record.tags : []
      if (tagNeedle !== undefined && !tags.some((item) => item.toLowerCase() === tagNeedle)) return false
      if (prefixNeedle !== undefined && !tags.some((item) => item.toLowerCase().startsWith(prefixNeedle))) return false
      return true
    })
    const bindingsFor = await cardBindingsResolver()
    const liveAgents = ctx.get('agents')
    const rows = []
    for (const record of records) {
      // 旧组合/自定义 manager 没有 get：回落到宿主 agents，不能因为缺一个可选方法整条名册 TypeError。
      const session = typeof workerSessions.get === 'function' ? workerSessions.get(record.childId) : undefined
      const agent = session?.agent
        ?? (typeof liveAgents?.get === 'function' ? liveAgents.get(record.childId) : undefined)
      const recorded = normalizeModelSelection(record.agentOptions)
      const liveSelection = liveModelSelection(agent)
      const selection = liveSelection ?? recorded
      // 活 agent 换过模型时以它为准；来源标成「当前会话」而不是派工来源，
      // 否则列表会把一个后来改过的 route 说成是派工时选的。
      const moved = liveSelection !== undefined && recorded !== undefined
        && (liveSelection.provider !== recorded.provider
          || liveSelection.model !== recorded.model
          || liveSelection.reasoningEffort !== recorded.reasoningEffort)
      const cards = bindingsFor === undefined
        ? []
        : (await bindingsFor(record.childId)).filter((binding) => binding.status === 'active')
      const run = inflight.get(record.childId)
      const running = run !== undefined && run.summary === undefined
      const lastUsedAt = lastUsedAtOf(record)
      const lastActiveAt = activityOf(record)
      rows.push({
        sessionId: record.childId,
        name: typeof record.name === 'string' && record.name !== '' ? record.name : record.childId,
        ...selection === undefined ? {} : {
          model: `${selection.provider}/${selection.model}`,
          ...selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort },
        },
        ...moved ? { modelSource: 'live' } : typeof record.modelSource === 'string' ? { modelSource: record.modelSource } : {},
        running,
        ...running ? { runningSince: run.startedAt } : {},
        cards: cards.map((card) => ({
          number: card.number,
          title: card.title,
          slot: card.slot,
          cardId: card.cardId,
        })),
        tags: Array.isArray(record.tags) ? record.tags : [],
        lastUsedAt,
        lastActiveAt,
        cold: agent === undefined,
        ...record.retiredAt === undefined ? {} : { retiredAt: record.retiredAt },
        registeredAt: typeof record.registeredAt === 'number' ? record.registeredAt : 0,
        sortAt: sort === 'registered'
          ? (typeof record.registeredAt === 'number' ? record.registeredAt : 0)
          : Math.max(lastUsedAt, lastActiveAt),
      })
    }
    rows.sort((left, right) => right.sortAt - left.sortAt
      || left.sessionId.localeCompare(right.sessionId))
    const total = rows.length
    let pageRows = rows
    if (cursor !== undefined) {
      const decoded = decodeListCursor(cursor)
      if (decoded === undefined || decoded.sort !== sort) {
        throw new Error('list_workers: cursor 无效或与 sort 不匹配')
      }
      pageRows = rows.filter((row) => row.sortAt < decoded.at
        || (row.sortAt === decoded.at && row.sessionId.localeCompare(decoded.sessionId) > 0))
    }
    const effectiveLimit = Number.isInteger(limit) && limit > 0
      ? Math.min(limit, LIST_WORKERS_MAX_LIMIT)
      : LIST_WORKERS_DEFAULT_LIMIT
    const workersPage = pageRows.slice(0, effectiveLimit)
    /**
     * 取「只渲染前 shown 条」时下一页的游标。
     *
     * 12k 截断会把 pageRows 尾部整块丢掉；游标必须落在真正渲染的最后一条，
     * 不能继续用 limit 条的位置，否则中间记录永远不会出现在任何一页。
     *
     * @param {number} shown - 实际渲染条数
     * @returns {string | undefined} 下一页游标
     */
    const cursorFor = (shown) => {
      if (shown <= 0 || shown >= pageRows.length) return undefined
      const last = pageRows[shown - 1]
      return encodeListCursor({ sort, at: last.sortAt, sessionId: last.sessionId })
    }
    const nextCursor = pageRows.length > effectiveLimit ? cursorFor(effectiveLimit) : undefined
    return {
      workers: workersPage.map(({ sortAt: _sortAt, ...row }) => row),
      total,
      archivedKnown,
      includeRetired: includeRetired === true,
      cursorFor,
      ...nextCursor === undefined ? {} : { nextCursor },
    }
  }

  /**
   * 编码 keyset cursor（base64url JSON）。
   *
   * @param {{ sort: string, at: number, sessionId: string }} cursor - 游标
   * @returns {string} 不透明字符串
   */
  function encodeListCursor(cursor) {
    return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
  }

  /**
   * 解码 keyset cursor；坏游标返回 undefined，由调用方报错。
   *
   * @param {string} value - 不透明字符串
   * @returns {{ sort: string, at: number, sessionId: string } | undefined} 游标
   */
  function decodeListCursor(value) {
    if (typeof value !== 'string' || value === '') return undefined
    try {
      const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
      if (parsed === null || typeof parsed !== 'object') return undefined
      if (typeof parsed.at !== 'number' || typeof parsed.sessionId !== 'string') return undefined
      if (parsed.sort !== 'recent' && parsed.sort !== 'registered') return undefined
      return { sort: parsed.sort, at: parsed.at, sessionId: parsed.sessionId }
    } catch {
      return undefined
    }
  }

  /**
   * 收集安全线不能裁的 worker 会话 id。
   *
   * protected = 挂 active 卡 ∪ 有活 agent ∪ 有 open turn（含用户下钻） ∪ 有
   * `retiredAt` 的记录。`inflight` 只记 leader 派出的轮次，不能单独当「在跑」。
   *
   * 任何保护来源读失败都必须返回 null（fail closed）：空集合会被登记表理解成
   * 「没有保护对象」，从而裁掉仍有活 agent / 挂卡的记录。
   *
   * @returns {Promise<Set<string> | null>} 会话 id 集合；保护集合不可读时为 null
   */
  async function collectProtectedWorkerIds() {
    if (workers === undefined || typeof workers.list !== 'function') {
      logger('dsh-leader-agent: 安全线缺少 worker 登记表，保护集合不可读，跳过裁剪')
      return null
    }
    try {
      const records = await workers.list()
      const ids = new Set()
      const liveAgents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      for (const record of records) {
        if (record.retiredAt !== undefined) ids.add(record.childId)
        const session = typeof workerSessions.get === 'function' ? workerSessions.get(record.childId) : undefined
        const agent = session?.agent
          ?? (typeof liveAgents?.get === 'function' ? liveAgents.get(record.childId) : undefined)
        if (agent !== undefined) ids.add(record.childId)
      }
      // 复用名册的绑定读法，兼容只提供 listCardBindings 的装配；逐条读只在
      // 没有批量读盘时才发生，且和名册一样受 resolver 的回落规则约束。
      const bindingsFor = await cardBindingsResolver()
      if (bindingsFor !== undefined) {
        for (const record of records) {
          const bindings = await bindingsFor(record.childId)
          if (!Array.isArray(bindings)) {
            throw new Error(`card bindings for ${record.childId} is not an array`)
          }
          if (bindings.some((binding) => binding.status === 'active')) ids.add(record.childId)
        }
      }
      for (const workerId of openTurns.keys()) ids.add(workerId)
      return ids
    } catch (error) {
      logger(`dsh-leader-agent: 安全线保护集合不可读，跳过裁剪：${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /**
   * 记录一次 worker 活跃，按会话节流到 5 秒。
   *
   * 用户下钻的回合不在 `inflight` 里，必须从 `turn/end` 单独记；否则名册排序与
   * 安全线会把用户常聊的 worker 当成最久没动的。
   *
   * @param {string} sessionId - 会话 id
   * @returns {void}
   */
  function touchActive(sessionId) {
    if (typeof workerSessions.isWorkerSession === 'function'
      && !workerSessions.isWorkerSession(sessionId)) return
    const nowMs = now()
    const last = activeWriteAt.get(sessionId) ?? 0
    if (nowMs - last < ACTIVE_WRITE_THROTTLE_MS) return
    if (typeof workers.markActive !== 'function') return
    activeWriteAt.set(sessionId, nowMs)
    void workers.markActive(sessionId, nowMs).catch((error) => {
      logger(`dsh-leader-agent: worker ${sessionId} 的活跃时间落盘失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  /**
   * 改 worker 的显示名与手写标签。
   *
   * 与 `message_worker` 同一套归属校验：leader 身份、登记表里有这条记录、父会话
   * 是调用方。`card#` 命名空间由关卡自动维护，`updateWorker` 的标签校验会拒绝
   * 手写；这里不额外开例外。不唤醒 worker、不产生模型调用。
   *
   * 名字先写登记表（通知与名册的真源）；live worker 再顺手改会话标题，冷 worker
   * 只改登记表，等下次恢复/打开时由宿主标题面显示旧名——不为了改名唤醒它。
   *
   * @param {object} options - 调用参数
   * @param {object} options.parent - 调用方 leader agent
   * @param {string} options.sessionId - worker 会话 id
   * @param {string} [options.name] - 新的显示名
   * @param {string[]} [options.add] - 要加的标签
   * @param {string[]} [options.remove] - 要删的标签
   * @returns {Promise<{ sessionId: string, name: string, tags: string[] }>} 更新后的名字与标签
   */
  async function updateWorker({ parent, sessionId, name, add = [], remove = [] }) {
    await assertLeader(parent, {
      pending: 'update_worker: 项目注册表尚未读出，无法确认 leader 身份，暂不能改 worker',
      refused: 'update_worker: 只有项目 leader 能改 worker——这个会话已不是任何项目的 leader',
    })
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new Error('update_worker: sessionId 必须是非空字符串')
    }
    if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) {
      throw new Error('update_worker: name 必须是非空字符串')
    }
    if (!Array.isArray(add) || !Array.isArray(remove)
      || add.some((tag) => typeof tag !== 'string') || remove.some((tag) => typeof tag !== 'string')) {
      throw new Error('update_worker: add/remove 必须是字符串数组')
    }
    if (name === undefined && add.length === 0 && remove.length === 0) {
      throw new Error('update_worker: 至少给 name、add 或 remove')
    }
    const worker = await workers.get(sessionId) ?? owners.get(sessionId)
    if (worker === undefined) {
      throw new Error(`update_worker: 没有会话 ${sessionId} 的派工记录，它不是本协调体系派出的 worker`)
    }
    if (worker.parentSessionId !== parent.id) {
      throw new Error('update_worker: 该 worker 是别的会话派的，不能跨会话改它')
    }
    const displayName = name === undefined ? undefined : normalizeWorkerName(name)
    const updated = await workers.updateWorker(sessionId, {
      ...displayName === undefined ? {} : { name: displayName },
      add,
      remove,
    })
    if (updated === undefined) {
      throw new Error(`update_worker: 没有会话 ${sessionId} 的派工记录，无法更新`)
    }
    const owned = owners.get(sessionId)
    if (owned !== undefined) owned.name = updated.name
    const running = inflight.get(sessionId)
    if (running !== undefined) running.name = updated.name
    // 名字的登记表真源已经落盘；标题只是呈现，冷 worker 不为改名唤醒。
    if (displayName !== undefined
      && typeof workerSessions.get === 'function'
      && workerSessions.get(sessionId) !== undefined) {
      try {
        workerSessions.present(sessionId, { name: displayName })
      } catch (error) {
        logger(`dsh-leader-agent: worker ${sessionId} 的会话标题改名失败，登记表名字已更新：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { sessionId, name: updated.name, tags: updated.tags }
  }

  /**
   * 投递卡门禁：worker 挂着未完成的卡时，只允许同卡续跑。
   *
   * 我们的槽位绑定是「卡 → 槽位 → 会话」的投影，同一个会话可能被多张卡绑到
   * 不同槽位上。挂 done / archived 卡、或者不挂卡时不拦——那时卡已经不是它
   * 当前在服务的工作。
   *
   * 同时挂多张 `active` 卡是必须拦下的坏状态：它意味着会话在并行服务多条
   * 工作线，产物无从归属，而角色槽位注入本来就只按一张卡算（`slotIndex` 后绑
   * 胜出），上下文与实际服务对象已经不一致。只有整卡替换 `slots` 才会造成这种
   * 状态，正常派工与关卡释放都不会。
   *
   * @param {string} sessionId - worker 会话 id
   * @param {string | undefined} cardId - 本次投递声明的卡
   * @returns {Promise<object[] | undefined>} 该会话当前挂着的 active 卡绑定；读不到绑定表时 undefined
   */
  async function assertCardGateOpen(sessionId, cardId) {
    if (typeof listCardBindings !== 'function') return undefined
    const active = (await listCardBindings(sessionId)).filter((item) => item.status === 'active')
    if (active.length === 0) return active
    const refs = active
      .map((item) => `#${item.number} ${item.title}（cardId: ${item.cardId}，槽位 ${item.slot}）`)
      .join('、')
    if (active.length > 1) {
      throw new Error(`message_worker: worker ${sessionId} 同时挂着 ${active.length} 张未完成的卡（${refs}），无法判断这次产物属于哪一张，已拒绝投递：先用 update_card 关掉多余的卡（done / archived 会释放槽位上的执行者），只留一张 active 卡再派活。`)
    }
    if (cardId !== undefined && active[0].cardId === cardId) return active
    const way = '同卡续跑：带 cardId 重发本消息；该卡已完成：先 update_card 标 done（会释放槽位上的执行者）再投递；新任务：spawn_worker 新建 worker 并把卡槽位绑到它。'
    if (cardId === undefined) {
      throw new Error(`message_worker: worker ${sessionId} 挂着未完成的卡 ${refs}，本次投递未声明同卡，已拒绝：挂未完成卡的 worker 不得接别的工作，否则会话同时服务两张卡、产物会落错卡。${way}`)
    }
    throw new Error(`message_worker: worker ${sessionId} 挂着的卡（${refs}）与本次声明的 cardId（${cardId}）不一致：一张卡一条会话，跨卡投递会把产物落错卡。${way}`)
  }

  /**
   * 校验调用方当前仍是项目 leader。
   *
   * 工具面在 `agent/created` 一次性裁，而换 leader 不会重建旧会话：退役的那个会话
   * 手里仍留着 `message_worker` / `list_cards`，直到进程重启才按普通会话重裁。
   * 所以「换下的 leader 不再能指挥」只能落在调用时再判一次身份。
   *
   * 判定先等一次索引重建结果：`isLeaderSession()` 在索引未就绪时一律放行
   * （那是为了 leader 首轮不至于没有工具），而放行意味着**任何**会话都被认成 leader。
   * 高危操作不能建立在这个宽松判定上，读不出来就拒绝。
   *
   * @param {object} parent - 调用方 agent
   * @param {object} messages - 报错正文
   * @param {string} messages.pending - 索引读不出时的报错正文
   * @param {string} messages.refused - 调用方不是 leader 时的报错正文
   * @returns {Promise<void>} 校验通过
   */
  async function assertLeader(parent, { pending, refused }) {
    const ready = await leaderIndex.awaitIndex()
    if (!ready) throw new Error(pending)
    if (!leaderIndex.isLeaderSession(parent?.id)) throw new Error(refused)
  }

  /**
   * 派工绑卡前的归属与状态校验。
   *
   * 与 `update_card` 同口径：卡有归属时，调用方所属项目必须与它一致；无归属的
   * 存量卡不拦（没有归属可冲突）。`bindSlot` 自己只看得见「卡在不在、是不是
   * 归档」，拿不到调用方是谁——跨项目写会作废对方持有的 `expectedRevision`，
   * 还会让 A 项目的 worker 每轮上下都带着 B 项目的 spec 全文。
   *
   * 已关闭（done）的卡同样拒绝：关闭即释放执行者，再把它绑到新会话会让门禁按
   * `active` 过滤时看不见这条绑定，worker 却能靠 `cardIndex` 继续读到卡的事实。
   * 归档是终态，另有一条更明确的报错。
   *
   * @param {string} cardId - 卡片 id
   * @param {object} parent - 发起派工的父 agent
   * @returns {Promise<void>} 校验通过
   */
  async function assertCardAssignable(cardId, parent) {
    if (typeof getCard !== 'function') return
    const card = await getCard(cardId)
    if (card === undefined) throw new Error(`spawn_worker: 卡片 ${cardId} 不存在`)
    if (card.status === 'archived') {
      throw new Error(`spawn_worker: 卡片 ${cardId} 已归档，归档是终态，不能再绑执行者`)
    }
    if (card.status === 'done') {
      throw new Error(`spawn_worker: 卡片 ${cardId} 已关闭（done），关闭即释放执行者，不能再绑新 worker；要重新指派请先 update_card 把状态改回 active`)
    }
    // 父卡是聚合容器，不直接派工：先拦住，避免建完会话再回滚。存储层 `bindSlot`
    // 还有同一道闸，漏传 `listCards` 的装配也不会写出坏状态。
    if (typeof listCards === 'function') {
      const children = (await listCards()).filter((item) => item.parentId === cardId)
      if (children.length > 0) {
        throw new Error(
          `spawn_worker: 卡片 #${card.number} 含 ${children.length} 张直接子卡，父卡是聚合容器、不直接派工；请派工到具体子卡`,
        )
      }
    }
    const project = await resolveProject?.(parent?.id)
    const owner = typeof card.projectId === 'string' ? card.projectId : ''
    const scope = typeof project?.id === 'string' ? project.id : ''
    if (owner !== '' && owner !== scope) {
      throw new Error(`spawn_worker: 卡片 ${cardId} 属于另一个项目，不能跨项目把它绑给 worker；请用本项目的卡片，或让那个项目的 leader 派工`)
    }
  }

  /**
   * 给已派出的 worker 发后续消息。
   *
   * 会话还在内存时消息直接投进它的当前轮次（下一步注入，空闲即开工）；进程重启后
   * 会话不在内存，先 `agents.resume` 冷恢复再投。两种形态对调用方是同一步，只是
   * 回执码不同。
   *
   * @param {object} options - 续聊参数
   * @param {object} options.parent - 调用方 agent（宿主要求精确活对象）
   * @param {string} options.sessionId - worker 会话 id
   * @param {string} options.message - 消息正文
   * @param {string} [options.name] - 顺手改的 worker 显示名
   * @param {string} [options.cardId] - 本次投递声明的卡；worker 挂着未完成的卡时必填
   * @param {string} [options.model] - 同次切换 worker 的模型
   * @param {string} [options.effort] - 同次切换 worker 的 reasoning effort
   * @param {AbortSignal} options.signal - 取消信号
   * @returns {Promise<{ code: 'merged' | 'sent', name: string, model?: string, effort?: string }>} 投递结果与 worker 显示名；切换过模型时带新 route
   */
  async function message({ parent, sessionId, message, name, cardId, model, effort, signal }) {
    // 退役会话不能借「我是它的父会话」继续下指令：换人时登记表里的归属已经改投
    // 新 leader（见 `leader-handover`），这道身份校验挡的是「换人之前就在飞」
    // 的那个会话本身。
    await assertLeader(parent, {
      pending: 'message_worker: 项目注册表尚未读出，无法确认 leader 身份，暂不能给 worker 发消息',
      refused: 'message_worker: 只有项目 leader 能给 worker 发消息——这个会话已不是任何项目的 leader（换下的 leader 降级为项目里的普通会话）',
    })
    const renamedTo = name === undefined ? undefined : normalizeWorkerName(name)
    // 卡门禁：在跑的 worker 也不能被拉去干别的卡，否则同一条会话会把两卡的
    // 产物混在一起。返回的 active 绑定同时用来判断这次是不是换了角色（换卡/换槽位）。
    const activeBindings = await assertCardGateOpen(sessionId, cardId)
    // 登记表是跨进程真源；本进程刚派出、登记落盘失败的会话靠 `owners` 兜底，
    // 否则同一个 leader 在本轮里都投不进自己刚建的 worker。
    const worker = await workers.get(sessionId) ?? owners.get(sessionId)
    if (worker === undefined) {
      throw new Error(`message_worker: 没有会话 ${sessionId} 的派工记录，它不是本协调体系派出的 worker`)
    }
    if (worker.parentSessionId !== parent.id) {
      throw new Error('message_worker: 该 worker 是别的会话派的，不能跨会话给它发消息')
    }
    const displayName = renamedTo ?? (typeof worker.name === 'string' ? worker.name : sessionId)
    // 复用承接新角色时，槽位默认模型要像派工那样生效：卡门禁拿到的绑定给出本次
    // 槽位，与登记表里的上次指派比对。同卡同槽续聊不重置——否则 leader 显式换过
    // 的 route 会被下一条追问悄悄改回默认。
    const boundSlot = cardId === undefined || activeBindings === undefined
      ? undefined
      : activeBindings.find((item) => item.cardId === cardId)?.slot
    const assignment = cardId === undefined ? undefined : { cardId, slot: boundSlot ?? null }
    const previousAssignment = worker.assignment
    // 旧登记表没有 assignment：第一次投递只补记录、不按槽位改 route，避免把派工时
    // 显式选的模型在升级后的第一句话上悄悄换掉；之后换卡再按新槽位应用。
    const assignmentChanged = assignment !== undefined && (previousAssignment === undefined
      ? worker.modelSource !== 'spawn'
      : previousAssignment.cardId !== assignment.cardId || previousAssignment.slot !== assignment.slot)
    let slotDefault
    if (assignmentChanged) {
      const cwd = resolveWorkerCwd?.(parent.id)
      const slotEntry = cwd === undefined || boundSlot === undefined ? undefined : loadSlotTemplates(cwd).get(boundSlot)
      if (slotEntry?.model !== undefined || slotEntry?.effort !== undefined) {
        slotDefault = {
          ...slotEntry.model === undefined ? {} : { model: slotEntry.model },
          ...slotEntry.effort === undefined ? {} : { effort: slotEntry.effort },
        }
      }
    }
    let requestedModel = model ?? slotDefault?.model
    // 显式 effort 只压过槽位 effort：新角色的默认模型仍该生效；显式换模型时才
    // 不套槽位 effort（旧 effort 不跨模型），交给新模型自己的默认。
    let requestedEffort = effort ?? (model === undefined ? slotDefault?.effort : undefined)
    // 槽位默认沿用派工的 provider 口径：裸模型 id 跟 leader，而不是 worker 当前
    // 的 provider——同一份 SLOTS.md 在新派与复用承接时该解析到同一条 route。
    if (model === undefined && slotDefault?.model !== undefined && !slotDefault.model.includes('/')) {
      const leaderProvider = leaderModelSelection(parent, ctx)?.provider
      if (leaderProvider === undefined) {
        throw new Error(`message_worker: 槽位默认模型「${slotDefault.model}」没带 provider，且读不到 leader 的 provider；请写成 provider/model`)
      }
      requestedModel = `${leaderProvider}/${slotDefault.model}`
    }
    const requestedSource = requestedModel === undefined && requestedEffort === undefined
      ? undefined
      : model !== undefined || effort !== undefined ? 'message' : 'slot'
    // 续聊记录也带上模型：失败回报要能直接说出 worker 跑在哪个 route 上。
    // 登记表是跨进程真源；`owners` 兜住本次进程里登记落盘失败的会话。
    const knownSelection = normalizeModelSelection(worker.agentOptions)
    const knownModel = knownSelection === undefined
      ? worker.model
      : `${knownSelection.provider}/${knownSelection.model}`
    const knownEffort = knownSelection?.reasoningEffort ?? worker.effort
    // 消息 id 先于投递生成并记进在飞表：worker 可能在本轮收尾时立刻取走这条消息，
    // 等 `send` 返回再登记就赶不上那次 `turn/end` 了。投递失败把记录退回去。
    const messageId = randomUUID()
    const previous = inflight.get(sessionId)
    const record = {
      childId: sessionId,
      parentSessionId: parent.id,
      parent,
      name: displayName,
      ...knownModel === undefined ? {} : {
        model: knownModel,
        ...knownEffort === undefined ? {} : { effort: knownEffort },
        ...typeof worker.modelSource === 'string' ? { modelSource: worker.modelSource } : {},
      },
      task: message,
      messageId,
      startedAt: Date.now(),
    }
    // 必须在任何落盘 await 之前登记：`workerSessions.send()` 对活会话是同步
    // `agent.steer`，worker 可能在 `markUsed` 写 workers.json 的窗口里就结束
    // 一轮；先等落盘会让 `turn/end` 找不到在飞记录，消息发出去了却不结算。
    inflight.set(sessionId, record)
    // worker 活着就直接投，不在内存就冷恢复后再投——两种形态对调用方是同一步。
    // 模型切换与投递同一次完成：切在消息之前，这一轮的首步就用新 route。
    let delivered
    try {
      delivered = await workerSessions.send({
        sessionId,
        text: message,
        name: renamedTo,
        parentSessionId: parent.id,
        messageId,
        signal,
        ...requestedModel === undefined ? {} : { model: requestedModel },
        ...requestedEffort === undefined ? {} : { effort: requestedEffort },
      })
    } catch (error) {
      // 没投出去的消息没有「属于它的回合」，留着记录会让下一轮结束时的结算
      // 认领一条从未发生的派工。只回滚自己登记的那条：并发的 B 可能已经
      // 成功写入，无条件恢复/删除会把 B 的在飞记录一起吞掉。
      if (inflight.get(sessionId) === record) {
        if (previous === undefined) inflight.delete(sessionId)
        else inflight.set(sessionId, previous)
      }
      throw error
    }
    const switched = delivered.selection
    if (switched !== undefined) {
      // 在飞记录先改：本轮结束的完成通知要报实际跑完的 route，而不是切换前那条。
      record.model = `${switched.provider}/${switched.model}`
      if (switched.reasoningEffort === undefined) delete record.effort
      else record.effort = switched.reasoningEffort
      record.modelSource = requestedSource ?? 'message'
      const owned = owners.get(sessionId)
      if (owned !== undefined) {
        owned.model = record.model
        if (record.effort === undefined) delete owned.effort
        else owned.effort = record.effort
        owned.modelSource = record.modelSource
      }
      // 登记表是 rc.2 冷恢复的 route 真源；新宿主还会从会话日志的 model/selection
      // 还原。落盘失败时 worker 已经切过去了，只记日志——不能让投递回头变成失败。
      try {
        await workers.setModel(sessionId, { agentOptions: { ...switched }, modelSource: record.modelSource })
      } catch (error) {
        logger(`dsh-leader-agent: worker ${sessionId} 的模型切换落盘失败，重启后可能回到旧 route：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (assignment !== undefined) {
      try {
        await workers.setAssignment(sessionId, assignment)
      } catch (error) {
        logger(`dsh-leader-agent: worker ${sessionId} 的指派记录落盘失败，下次复用可能重放槽位默认模型：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // 投递成功才算一次使用；失败/回滚不动 LRU。落盘失败只影响候选顺序，不能让
    // 已经投出的消息回头变成失败。
    try {
      await workers.markUsed(sessionId, Date.now())
    } catch (error) {
      logger(`dsh-leader-agent: worker ${sessionId} 的最后使用时刻落盘失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (renamedTo !== undefined) {
      try {
        await workers.rename(sessionId, renamedTo)
        const owned = owners.get(sessionId)
        if (owned !== undefined) owned.name = renamedTo
        record.name = renamedTo
      } catch (error) {
        // 消息已经投进 worker 了，改名落盘失败不该让调用方以为投递失败。
        logger(`dsh-leader-agent: worker ${sessionId} 登记表改名失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return {
      code: delivered.form === 'resumed' ? 'sent' : 'merged',
      name: displayName,
      ...switched === undefined ? {} : {
        model: `${switched.provider}/${switched.model}`,
        ...switched.reasoningEffort === undefined ? {} : { effort: switched.reasoningEffort },
        modelSource: record.modelSource,
      },
    }
  }

  /**
   * 读一个 worker 会话最近的回合内容。
   *
   * 与完成通知的分工：通知只说「这一轮结束了、产物是什么」；这里回看它是怎么做
   * 的——中间调了哪些工具、哪一步失败、失败原因是什么。读取走宿主的
   * `sessionQuery.readSession()`（完整事件数组，live 会话读内存快照），不唤醒
   * worker、不产生模型调用。
   *
   * 归属判据与 `message` 同一套：登记表是跨进程真源，本进程的 `owners` 补窗口。
   * 身份校验与派工同档——退役 leader 手里仍留着这个工具，不能在调用时放行。
   *
   * @param {object} options - 读取参数
   * @param {object} options.parent - 调用方 agent
   * @param {string} options.sessionId - worker 会话 id
   * @param {number} options.turns - 保留的最近回合数
   * @param {number} [options.offset] - 跳过最新的几个回合（翻页用），默认 0
   * @returns {Promise<{ sessionId: string, name: string, totalTurns: number, running: boolean, text: string }>} 回合视图
   */
  async function transcript({ parent, sessionId, turns, offset = 0 }) {
    await assertLeader(parent, {
      pending: 'read_worker_session: 项目注册表尚未读出，无法确认 leader 身份，暂不能读 worker 的会话',
      refused: 'read_worker_session: 只有项目 leader 能读 worker 的会话——这个会话已不是任何项目的 leader（换下的 leader 降级为项目里的普通会话）',
    })
    const worker = await workers.get(sessionId) ?? owners.get(sessionId)
    if (worker === undefined) {
      throw new Error(`read_worker_session: 没有会话 ${sessionId} 的派工记录，它不是本协调体系派出的 worker`)
    }
    if (worker.parentSessionId !== parent.id) {
      throw new Error('read_worker_session: 该 worker 是别的会话派的，不能跨会话读它的会话内容')
    }
    const query = ctx.get('sessionQuery')
    if (query === undefined || typeof query.readSession !== 'function') {
      throw new Error('read_worker_session: 当前组合缺少会话查询后端（sessionQuery），读不了 worker 的会话日志')
    }
    let snapshot
    try {
      snapshot = await query.readSession(sessionId)
    } catch (error) {
      // 还没投过消息的 worker 没有落盘日志：这是预期状态，不是故障，要说清。
      throw new Error(`read_worker_session: 读不到 worker ${sessionId} 的会话日志（可能还没跑过任何回合，或日志不可读）：${error instanceof Error ? error.message : String(error)}`)
    }
    // 空会话也是合法日志（`events` 是空数组），但形状不对说明后端契约变了：
    // 静默当成空日志会让 leader 以为 worker「什么都没做」。
    if (!Array.isArray(snapshot?.events)) {
      throw new Error(`read_worker_session: 会话查询后端返回的日志形状不符（缺 events 数组），无法读 worker ${sessionId} 的会话`)
    }
    const { turns: list, running } = foldTurns(snapshot.events)
    // offset 要对着真实回合数判：负数与类型错误在工具层拦，这里只拦越界。
    // 越界不静默返回空正文——那会让 leader 以为 worker 没有更早的回合。
    if (offset > 0 && offset >= list.length) {
      throw new Error(`read_worker_session: offset=${offset} 超出范围，会话共 ${list.length} 个回合`)
    }
    const displayName = typeof worker.name === 'string' ? worker.name : sessionId
    return {
      sessionId,
      name: displayName,
      totalTurns: list.length,
      running,
      text: renderTranscript({ turns: list, sessionId, name: displayName, limit: turns, offset, running }),
    }
  }

  /**
   * 建一个 worker 会话并登记，**不投递任务、不产生模型调用**。
   *
   * 开工由 leader 随后的 `message` 触发。分成两步是为了让槽位绑定先落盘：第一条
   * 任务请求组装时，角色槽位与卡片事实都能读到；否则首轮只能靠简报里的口头
   * 交代，role / card 上下文要晚一个请求才出现。
   *
   * 这里不建在飞记录：没有 turn 就不会有 `turn/end`，先挂一条在飞记录只会让
   * 结算路径等一个永远不来的事件。在飞记录由 `message` 首次投递时建立。
   *
   * @param {object} options - 派工参数
   * @param {object} options.parent - 发起派工的父 agent
   * @param {string} options.name - worker 显示名
   * @param {string} [options.cardId] - 要绑的卡片 id；与 `slot` 成对
   * @param {string} [options.slot] - 要绑的槽位名；与 `cardId` 成对
   * @param {string} [options.model] - 显式模型（`provider/model` 或裸模型 id）
   * @param {string} [options.effort] - 显式 reasoning effort
   * @param {string[]} [options.tags] - 出生标签（与 update_worker 同规则）
   * @param {AbortSignal} options.signal - 取消信号
   * @returns {Promise<object>} 派工记录
   */
  async function dispatch({ parent, name, cardId, slot, tags, model, effort, signal }) {
    const normalizedName = normalizeWorkerName(name)
    // 绑定参数成对出现：只给一半会让调用方以为绑上了，实际什么都没发生。
    if ((cardId === undefined) !== (slot === undefined)) {
      throw new Error('spawn_worker: cardId 与 slot 必须成对传入（要绑卡就两者都给，不绑就都不给）')
    }
    if (tags !== undefined && !Array.isArray(tags)) {
      throw new Error('spawn_worker: tags 必须是字符串数组')
    }
    // 派工是唯一会真的拉起一个会话的操作，身份判定必须比工具面严一档。
    await assertLeader(parent, {
      pending: 'spawn_worker: 项目注册表尚未读出，无法确认 leader 身份，暂不能派工',
      refused: 'spawn_worker: 只有项目 leader 能派工，请在左栏项目区块建项目并进入 leader 会话',
    })
    // 续聊是 worker 的既定能力：缺持久化后端（日志不落盘）或查询后端（冷恢复
    // 读不了日志）时 worker 只能跑一轮，拒绝派工而不是静默降级成一次性 worker。
    if (ctx.get('sessionPersistence') === undefined) {
      throw new Error('dsh-leader-agent: 当前组合缺少会话持久化后端，worker 无法续聊，拒绝派工')
    }
    if (ctx.get('sessionQuery') === undefined) {
      throw new Error('dsh-leader-agent: 当前组合缺少会话查询后端，worker 无法冷恢复续聊，拒绝派工')
    }
    // 绑卡前先校验归属与状态：跨项目写会污染对方的看板与上下文，已关闭的卡绑上去
    // 会绕过投递门禁。校验放在建会话之前，被拒时磁盘上连会话都不会留下。
    if (cardId !== undefined) await assertCardAssignable(cardId, parent)
    // 出生标签在建会话前校验：坏标签不能先建一个会话再回滚。
    const birthTags = tags === undefined || tags.length === 0
      ? []
      : applyManualTags([], { add: tags }).tags
    // worker 的工作目录由项目决定：leader 不能指定 worker 跑在哪，也不该让
    // worker 跑到项目外面去。项目目录是绝对路径，worker 会话直接采用。
    const cwd = resolveWorkerCwd?.(parent.id)
    // 槽位默认模型从项目目录的 SLOTS.md 读；模型/effort 的选择与预检放在建会话
    // 之前——非法 route 不该先留下一个等消息的 worker。
    const slotEntry = cwd === undefined || slot === undefined ? undefined : loadSlotTemplates(cwd).get(slot)
    const modelChoice = await resolveWorkerModel({
      ctx,
      parent,
      slot: slotEntry,
      slotName: slot,
      model,
      effort,
      signal,
    })
    // 安全线的保护集合在派工前算好：登记表是纯存储层，自己读不到卡片/活 agent/
    // open turn。超过 maxWorkers 时只裁不受保护的记录。新 childId 在 spawn 前
    // 还不存在，必须等建完会话后再补进去；否则它会是唯一候选、被自己裁掉。
    const protectedIds = await collectProtectedWorkerIds()
    // 「呈现」（改名）推到绑定成功之后：改名会追加 `session/title` 事件、让会话
    // 在磁盘上 materialize，先做就没有东西可回滚了。
    //
    // 权限跟着会话一起交下去：宿主的默认 preset 不一定是 leader 当前那套，而
    // worker 在后台跑，需要审批的调用没人应答。
    const { sessionId: childId, permission } = await workerSessions.spawn({
      cwd,
      name: normalizedName,
      signal,
      permissionFrom: parent.session,
      deferPresentation: true,
      ...modelChoice === undefined ? {} : { selection: modelChoice.selection },
    })
    const agentOptions = modelChoice?.selection
    const record = {
      childId,
      parentSessionId: parent.id,
      parent,
      name: normalizedName,
      tags: birthTags,
      startedAt: Date.now(),
      // worker 以什么权限跑要跟着派工结果回去：继承到完全权限时，用户在派工
      // 那一刻就该知道，而不是事后翻 worker 的会话日志。
      permission,
      ...agentOptions === undefined ? {} : {
        model: `${agentOptions.provider}/${agentOptions.model}`,
        ...agentOptions.reasoningEffort === undefined ? {} : { effort: agentOptions.reasoningEffort },
        modelSource: modelChoice.source,
      },
    }
    // 先记本进程归属，再落登记表：落盘失败时同轮投递仍然可用（见 `owners`）。
    owners.set(childId, {
      parentSessionId: parent.id,
      name: normalizedName,
      assignment: { cardId: cardId ?? null, slot: slot ?? null },
      ...agentOptions === undefined ? {} : {
        model: `${agentOptions.provider}/${agentOptions.model}`,
        ...agentOptions.reasoningEffort === undefined ? {} : { effort: agentOptions.reasoningEffort },
        modelSource: modelChoice.source,
      },
    })
    // 登记先于绑卡/呈现：登记失败时还没有卡槽与半成品会话要回滚。
    // 保护集合不可读时 skipTrim，不能把空集合当成「无保护」。
    const protectedForRegister = protectedIds === null
      ? null
      : new Set(protectedIds).add(childId)
    try {
      await workers.register({
        childId: record.childId,
        parentSessionId: parent.id,
        name: normalizedName,
        tags: birthTags,
        // 记下派工时的指派：续聊复用换卡/换槽位时，要靠它判断是不是新角色。
        assignment: { cardId: cardId ?? null, slot: slot ?? null },
        ...agentOptions === undefined ? {} : {
          agentOptions: { ...agentOptions },
          modelSource: modelChoice.source,
        },
      }, protectedForRegister === null ? { skipTrim: true } : { protectedIds: protectedForRegister })
    } catch (error) {
      await rollbackSpawn(childId)
      throw new Error(`spawn_worker: worker 登记失败，已回滚：${error instanceof Error ? error.message : String(error)}`)
    }
    // 绑卡必须在返回前完成：leader 接下来投递的第一条消息就该带着角色与卡片事实。
    // 绑不上就销毁刚建的会话并撤掉登记——它还没 materialize，磁盘上不会留下半成品。
    if (cardId !== undefined && slot !== undefined) {
      if (typeof bindCardSlot !== 'function') {
        await rollbackSpawn(childId)
        throw new Error('dsh-leader-agent: 当前装配没有提供 bindCardSlot，无法在派工时绑卡')
      }
      try {
        await bindCardSlot({ cardId, slot, sessionId: childId })
      } catch (error) {
        await rollbackSpawn(childId)
        throw error
      }
    }
    try {
      workerSessions.present(childId, { name: normalizedName })
    } catch (error) {
      await rollbackSpawn(childId)
      throw error
    }
    return record
  }

  /**
   * 派工失败时按反向顺序清理：卡槽、登记、本进程 owners、会话。
   *
   * 每一步都 best-effort：前一步失败不能阻止后面的清理，但都要留下日志。漏掉
   * 卡槽会留下指向已销毁 worker 的死引用；漏掉登记会让重启后找不到它。
   *
   * @param {string} childId - 刚建的 worker 会话 id
   * @returns {Promise<void>} 清理完成
   */
  async function rollbackSpawn(childId) {
    owners.delete(childId)
    if (typeof detachCardSlot === 'function') {
      try {
        await detachCardSlot(childId)
      } catch (error) {
        logger(`dsh-leader-agent: 派工回滚摘卡失败 ${childId}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    try {
      await workers.remove(childId)
    } catch (error) {
      logger(`dsh-leader-agent: 派工回滚删登记失败 ${childId}：${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      await workerSessions.dispose(childId, 'rollback')
    } catch (error) {
      logger(`dsh-leader-agent: 派工回滚销毁会话失败 ${childId}：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * 取当前在跑、值得巡查的 worker。
   *
   * 只认本进程的在飞记录：进程重启后没有正在跑的轮次，也就没有必要补提醒；
   * 已经结算、正在等落盘重试的记录（`summary` 已冻结）不算在跑。
   *
   * `lastReportAt` 从落盘登记表读：它跨进程还在，而本轮起点只活在内存里。
   *
   * @returns {Promise<object[]>} 巡查候选
   */
  async function listRunningForStall() {
    if (inflight.size === 0) return []
    let records = []
    try {
      records = await workers.list()
    } catch (error) {
      // 读不出登记表时不算「没在跑」：本轮起点仍然是活性事实，按没有 lastReportAt 判。
      logger(`dsh-leader-agent: 巡查读取 worker 登记表失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const byId = new Map(records.map((record) => [record.childId, record]))
    const items = []
    for (const [sessionId, record] of inflight) {
      if (record.summary !== undefined) continue
      // 会话已销毁：它的 turn/end 不会再来，提醒只会变成噪声。
      if (disposed.has(sessionId)) continue
      items.push({
        sessionId,
        name: byId.get(sessionId)?.name ?? record.name ?? sessionId,
        parentSessionId: record.parentSessionId,
        parentAgent: record.parent,
        runStartedAt: record.startedAt,
        lastReportAt: byId.get(sessionId)?.lastReportAt,
        lastAlertAt: alertAt.get(sessionId),
      })
    }
    return items
  }

  /**
   * worker 挂着的未完成卡：提醒里要能指出是哪条工作线。
   *
   * 与投递门禁同口径，只看 `active`：已完成的卡已经不是它当前在服务的工作。
   *
   * @param {string} sessionId - worker 会话 id
   * @returns {Promise<{ number: number|string, title: string, slot: string }[]>} 卡引用
   */
  async function activeCardsOf(sessionId) {
    if (typeof listCardBindings !== 'function') return []
    const bindings = await listCardBindings(sessionId)
    return bindings
      .filter((binding) => binding.status === 'active')
      .map((binding) => ({ number: binding.number, title: binding.title, slot: binding.slot }))
  }

  /**
   * 取 worker 的活性快照：最后回报时刻与「从什么时候起在跑」。
   *
   * `list_cards` 的槽位行与巡查共用这份事实。一次读盘取全量登记表，再叠上本进程
   * 的在飞起点——逐 worker 读 `workers.json` 会让一次列卡付 O(N × 文件体积)。
   *
   * @returns {Promise<Map<string, { lastReportAt?: number, runningSince?: number }>>} 会话 id → 活性事实
   */
  async function workerFacts() {
    const facts = new Map()
    try {
      for (const record of await workers.list()) {
        facts.set(record.childId, typeof record.lastReportAt === 'number'
          ? { lastReportAt: record.lastReportAt }
          : {})
      }
    } catch (error) {
      // 读不出登记表时不阻塞查卡：只是槽位行少一段附注。
      logger(`dsh-leader-agent: 读取 worker 活性事实失败：${error instanceof Error ? error.message : String(error)}`)
    }
    for (const [sessionId, record] of inflight) {
      const previous = facts.get(sessionId) ?? {}
      facts.set(sessionId, { ...previous, runningSince: record.startedAt })
    }
    return facts
  }

  /**
   * 这个会话是否仍是同一条在飞、未结算的轮次。
   *
   * 巡查从扫描到入队跨了多个 await，期间 `turn/end` 可能已经结算并把记录删掉。
   * 每次跨 await 之后都必须用这个同步判定复核，否则会把已经结束那轮的提醒补发出去。
   *
   * @param {string} sessionId - worker 会话 id
   * @param {number} startedAt - 扫描时记录的本轮起点
   * @returns {boolean} 是否同一条仍在飞且未结算的记录
   */
  function sameInflightRun(sessionId, startedAt) {
    const current = inflight.get(sessionId)
    return current !== undefined && current.summary === undefined && current.startedAt === startedAt
  }

  /**
   * 盘上的巡查提醒是否仍对应一条在飞、未结算的同一轮。
   *
   * @param {object} notification - 待投递/补投的巡查提醒
   * @returns {boolean} 是否还有效
   */
  function stalledNoticeIsLive(notification) {
    return sameInflightRun(notification.childId, notification.runStartedAt)
  }

  /**
   * 给一个超时没有回报的 worker 注入一条巡查提醒。
   *
   * 落盘复用完成通知的队列：巡查与回报走同一条投递路径（父会话空闲才投、忙则等、
   * 换 leader 一并改投），不需要第二套唤醒机制。
   *
   * 幂等两层：
   * - 盘上已有该 worker 没被消费的提醒时不再入队——leader 长期缺位时每个 worker
   *   只留一条，不会每十五分钟堆一条；
   * - 入队后立刻记 `lastAlertAt`，下一拍起算新的 15 分钟。
   *
   * @param {object} item - 巡查候选（见 `listRunningForStall`）
   * @returns {Promise<boolean>} 是否真的注入了提醒
   */
  async function alertStalled(item) {
    if (closed) return false
    // 扫描与注入之间轮次可能已经结束、或者 leader 又发了一条消息开了新的一轮：
    // 那就不再是「这条轮次」的停滞，下一拍会按新的起点重算。
    if (!sameInflightRun(item.sessionId, item.runStartedAt)) return false
    const pending = await store.listPending()
    if (pending.some((entry) => entry.notice === 'stalled' && entry.childId === item.sessionId)) {
      return false
    }
    // 父会话归属以落盘登记表为准：换 leader 后内存记录已经改过，但登记表才是
    // 跨进程真源；读不到时退回在飞记录上的归属。
    const worker = await workers.get(item.sessionId)
    const parentSessionId = typeof worker?.parentSessionId === 'string'
      ? worker.parentSessionId
      : item.parentSessionId
    const lastReportAt = typeof worker?.lastReportAt === 'number'
      ? worker.lastReportAt
      : item.lastReportAt
    const cards = await activeCardsOf(item.sessionId)
    // 扫描到入队之间还有 listPending / workers.get / activeCardsOf 三个 await：
    // 这一轮可能已经结算。入队前必须同步再核一次（不跨 await），否则会把结束
    // 那轮的提醒补发出去，leader 会先收到回报、紧接着又收到「15 分钟没回报」。
    if (!sameInflightRun(item.sessionId, item.runStartedAt)) return false
    const text = buildStallNoticeText({
      name: item.name,
      childId: item.sessionId,
      elapsedMs: item.elapsedMs,
      lastReportAt,
      runStartedAt: item.runStartedAt,
      now: item.now,
      cards,
    })
    const notification = {
      // 同一段停滞只对应一条提醒：baseline 在两次扫描间稳定，入队幂等。
      id: `stall-${item.sessionId}-${item.baseline}`,
      notice: 'stalled',
      childId: item.sessionId,
      parentSessionId,
      runStartedAt: item.runStartedAt,
      name: item.name,
      text,
      summary: stallNoticeSummary(item.name, formatElapsed(item.elapsedMs)),
      // 值为 undefined 的键过不了宿主工具结果的 lossless JSON 判定。
      ...lastReportAt === undefined ? {} : { lastReportAt },
      createdAt: item.now,
      attempts: 0,
    }
    await store.enqueue(notification)
    alertAt.set(item.sessionId, item.now)
    try {
      await deliver(notification, item.parentAgent)
    } catch (error) {
      // 已落盘：投递失败留给空闲检测与补投通道，下一拍不再重复入队。
      logger(`dsh-leader-agent: 投递 worker ${item.sessionId} 的巡查提醒失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return true
  }

  /**
   * 被宿主 `agent/pre-step` 拦下的轮次，给 leader 的失败说明。
   *
   * `blocked` 是通用终态、不带原因；归档是常见来源，能确认时直接写进说明，
   * 省掉一次 `read_worker_session` 反查。注册表读不到时退回通用文案。
   *
   * @param {string} sessionId - worker 会话 id
   * @param {object} reason - `turn/end` 的 `reason`
   * @returns {string} 失败说明
   */
  function describeBlockedTurn(sessionId, reason) {
    if (readArchivedSessionIds()?.includes(sessionId) === true) {
      return `${describeTurnFailure(reason)}（该 worker 会话已归档；先反归档再续聊，或重新派工。反归档不会补跑这条消息，需重新 message_worker 投递）`
    }
    return describeTurnFailure(reason)
  }

  /**
   * 结算一个 worker 的轮次：把这一轮的产物或失败原因交给 leader。
   *
   * 产出取这一轮的 `assistant/message`，终态取 `turn/end` 的 `reason`——与宿主
   * subagent 的 `captureLocalResult()` 同源，不依赖 worker 主动交付。
   *
   * 归属按回合判：这一轮必须真的消费了在飞记录的那条消息，且这一轮是 leader 开启
   * 的。用户自己聊出来的回合不结算；那条消息如果已经被用户回合吃掉，记录随即丢弃
   * ——它已经进过上下文，留到下一轮只会把别的产物认成它的。宿主在 pre-step 直接
   * 拒绝的 `blocked` 轮次是例外：消息已被 claim、不会落成 `user/message`，按失败结算，
   * 否则 leader 只看到投递成功。
   *
   * @param {string} sessionId - worker 会话 id
   * @param {object} reason - `turn/end` 的 `reason`
   * @param {object | undefined} turn - 这一轮的归属（从 `turn/start` 折叠到 `turn/end`）
   * @returns {Promise<boolean>} 是否确实结算了一条在飞的派工/续聊
   */
  async function settleTurn(sessionId, reason, turn) {
    const record = inflight.get(sessionId)
    if (record === undefined) return false
    // 销毁回报已经占住这一轮：并发的 turn/end 不能再发一条重复通知。
    if (record.disposed !== undefined) return false
    // 摘要与终态在第一次结算时冻结进记录：落盘失败后下一轮结束时重试的必须是
    // **这一轮**的产物，不能被下一轮的 assistant 文本覆盖。
    if (record.summary === undefined) {
      const consumed = turn?.leaderMessageIds.has(record.messageId) === true
      const claimed = turn?.leaderClaimedMessageIds?.has(record.messageId) === true
      const attributed = turn?.openedBy === 'leader' && consumed
      if (!attributed) {
        if (consumed) {
          inflight.delete(sessionId)
          return false
        }
        // 模型 route 在 `preStep`/`prepareRequest` 就失败时，这一轮还没走到
        // `user/message`，但宿主已经在 `agent/inbox/claimed` 里报过取走了谁的输入。
        // 用户 claim 的轮次失败不能算派工失败，记录要留着等任务消息真正进入下一轮。
        // 未归属的轮次只接 error 终态；`blocked` 是例外——宿主在 pre-step 就 reject，
        // 消息已被取走且不会落成 user/message，不结算就是「投递成功、随后静默」。
        if (turn?.openedBy !== undefined) return false
        const blockedAndClaimed = reason?.kind === 'blocked' && claimed
        if (!blockedAndClaimed && reason?.kind !== 'error') return false
        record.outcome = 'failed'
        record.summary = blockedAndClaimed
          ? describeBlockedTurn(sessionId, reason)
          : describeTurnFailure(reason)
        record.unattributed = true
        if (claimed) record.claimed = true
      } else {
        record.outcome = reason?.kind === 'completed' ? 'completed' : 'failed'
        record.summary = record.outcome === 'completed'
          ? turn.text
          : describeTurnFailure(reason)
      }
    }
    const judged = record.outcome === 'completed'
      ? { ok: true, result: { stopReason: 'completed', output: [{ type: 'text', text: record.summary }] } }
      : { ok: false, error: new Error(record.summary) }
    // 落盘即结算成功：通知进了队列就不会丢。落盘失败时记录（连同冻结的摘要）
    // 还在，这个 worker 下一轮结束时再结算同一份内容；`enqueue` 按 id 幂等，
    // 重试不会多出一条通知。
    const notification = await emitNotification(record, judged)
    // 回报时间是执行者的活性事实（巡查与 `list_cards` 都读它）：落盘成功之后再记，
    // 写不进去只少了这一个读面，不能让已经送到的结算回头变成失败。
    try {
      await workers.markReported(sessionId, Date.now())
    } catch (error) {
      logger(`dsh-leader-agent: worker ${sessionId} 的回报时间落盘失败：${error instanceof Error ? error.message : String(error)}`)
    }
    // 落盘期间 leader 可能已经投出下一轮并登记了新记录：只清自己那一条，否则
    // 会把新记录一起删掉，那一轮结束时就漏结算。
    if (inflight.get(sessionId) === record) inflight.delete(sessionId)
    // 这一轮已经结束，下一次提醒从下一轮重新起算。
    alertAt.delete(sessionId)
    try {
      await deliver(notification, record.parent)
    } catch (error) {
      // 已经落盘：投递失败留给空闲检测与补投通道，一次 IO 抖动不能让这一轮
      // 重结算一遍（那会再唤醒父会话一次，且第二条正文是新一轮的产物）。
      logger(`dsh-leader-agent: 投递 worker ${sessionId} 的完成通知失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return true
  }

  /**
   * 记录宿主在步骤边界取走了谁的输入。
   *
   * `preStep`/`prepareRequest` 失败时这一轮只有 `turn/start` + `turn/end`，
   * `user/message` 还没落盘；只靠会话事件看不出这一轮是用户自己开的。宿主的
   * `agent/inbox/claimed` 在取走输入时给出消息来源，正好补上这个窗口。
   *
   * @param {{ agent?: object, message?: object, turn?: number }} [payload] - 领取通知
   * @returns {void}
   */
  function observeClaim(payload = {}) {
    const agent = payload?.agent
    const sessionId = typeof agent?.id === 'string' ? agent.id : agent?.session?.id
    if (typeof sessionId !== 'string') return
    const turn = openTurns.get(sessionId)
    if (turn === undefined) return
    if (typeof payload?.turn === 'number' && turn.turn !== undefined && turn.turn !== payload.turn) return
    const input = payload?.message
    if (typeof input?.id !== 'string') return
    // leader 任务消息自带 parentSessionId 凭证；用户输入没有这个 kind。这里只记
    // claim，不把 leader 消息直接算成已消费——真正的消费仍以 `user/message` 为准。
    if (readWorkerTaskSource(input.source) !== null) {
      turn.leaderClaimedMessageIds.add(input.id)
    } else if (input.source?.kind === 'user') {
      turn.openedBy ??= 'user'
    }
  }

  /**
   * 观察会话事件，在轮次边界上按回合归属结算。
   *
   * 一个 turn 是 `agent.run()` 的一次调用（内部含多个 step）。宿主的追加顺序是
   * `turn/start` → 这一轮取走的 `user/message` → `assistant/message` → `turn/end`，
   * 所以「这一轮是谁的、用了哪条 leader 消息、产出是什么」只能在这条序列上折叠。
   *
   * @param {object} session - 追加事件的会话
   * @param {object} event - 刚追加的会话事件
   * @returns {Promise<unknown> | undefined} 结算 promise（只有 `turn/end` 有），
   *   供测试等待；宿主的 `session/event` 是 fire-and-forget，会忽略返回值
   */
  function observeTurn(session, event) {
    const sessionId = session?.id
    if (typeof sessionId !== 'string') return undefined
    switch (event?.type) {
      case 'turn/start': {
        openTurns.set(sessionId, {
          turn: event.data?.turn,
          openedBy: undefined,
          leaderMessageIds: new Set(),
          leaderClaimedMessageIds: new Set(),
          text: '',
        })
        return undefined
      }
      case 'user/message': {
        const turn = openTurns.get(sessionId)
        if (turn === undefined) return undefined
        const input = event.data
        // leader 任务消息自带 parentSessionId 凭证（见 `shared/worker-task.js`），
        // 用户输入与宿主注入的上下文都没有这个 kind。
        if (readWorkerTaskSource(input?.source) !== null) {
          turn.leaderMessageIds.add(input.id)
          turn.openedBy ??= 'leader'
        } else if (input?.source?.kind === 'user') {
          turn.openedBy ??= 'user'
        }
        return undefined
      }
      case 'assistant/message': {
        const turn = openTurns.get(sessionId)
        if (turn === undefined) return undefined
        const text = messageText(event.data?.message?.content)
        // 空内容（宿主对空响应也会发这条）不能覆盖本轮已有的文本。
        if (text !== '') turn.text = text
        return undefined
      }
      case 'turn/end': {
        const turn = openTurns.get(sessionId)
        openTurns.delete(sessionId)
        touchActive(sessionId)
        // 宿主会接住并记下观察者的异常，但那条日志混在宿主日志里查不出来源；自己接住，
        // 才能把「回报没送到」记成这条链上的失败。
        return settleTurn(sessionId, event.data?.reason, turn).catch((error) => {
          logger(`dsh-leader-agent: 结算 worker ${sessionId} 的轮次失败：${error instanceof Error ? error.message : String(error)}`)
          return false
        })
      }
    }
  }

  // cordis 的 Context 永远有 `on`（返回 disposer），所以这里不做出厂能力探测：
  // 订阅不到事件只可能是宿主低于 `engines.dsh` 下限（rc.2 已提供 `session/event`
  // 与 `turn/end`），那是版本契约问题，不是装配期能判定的事。
  const stopTurns = ctx.on('session/event', (session, event) => observeTurn(session, event))
  const stopClaims = ctx.on('agent/inbox/claimed', (payload) => observeClaim(payload))

  /**
   * 回合在飞时被销毁：把「任务中断」作为失败回报落盘并投给 leader，而不是让
   * 这个 worker 永远等不到 `turn/end`。调用方在真正 dispose 之前调用，父 agent
   * 还活着时能立即唤醒 leader；父会话之后才打开时由队列补投。
   *
   * @param {string} sessionId - 被销毁的 worker 会话 id
   * @param {string} source - 销毁入口：detach / unload / rollback / host
   * @returns {Promise<boolean>} 是否确实结算了一条在飞派工
   */
  async function notifyDisposed(sessionId, source) {
    const record = inflight.get(sessionId)
    if (record === undefined || record.summary !== undefined) return false
    record.outcome = 'failed'
    record.disposed = source
    record.summary = `会话被销毁，任务中断（来源：${source}）`
    const judged = { ok: false, error: new Error(record.summary) }
    let notification
    try {
      notification = await emitNotification(record, judged)
    } catch (error) {
      // 落盘失败不能把中断记录永久冻住：让下一次 turn/end 还能按正常结算重试。
      delete record.disposed
      delete record.summary
      delete record.outcome
      throw error
    }
    if (inflight.get(sessionId) === record) inflight.delete(sessionId)
    alertAt.delete(sessionId)
    try {
      await deliver(notification, record.parent)
    } catch (error) {
      // 已经落盘：投递失败留给补投通道，不能把已中断的回合重新结算一遍。
      logger(`dsh-leader-agent: 投递 worker ${sessionId} 的中断回报失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return true
  }

  // 单个 60s 节拍扫全部在飞轮次：没有在跑的 worker 时零动作，不给 leader 发例行询问。
  const stallWatch = createStallWatch({
    listRunning: listRunningForStall,
    alert: alertStalled,
    thresholdMs: stallThresholdMs,
    tickMs: stallTickMs,
    now,
    logger,
  })

  return {
    dispatch,
    message,
    transcript,
    listWorkers,
    updateWorker,

    /**
     * 立刻扫一遍巡查（不等下一拍）。
     *
     * 定时节拍是生产路径；这里给测试一个可注入时刻的确定性入口。
     *
     * @param {number} [at] - 判定时刻
     * @returns {Promise<number>} 实际注入的提醒条数
     */
    scanStalled(at) {
      return stallWatch.scan(at)
    },

    /**
     * worker 的活性快照（最后回报 / 在跑起点），`list_cards` 的槽位行用它。
     *
     * @returns {Promise<Map<string, { lastReportAt?: number, runningSince?: number }>>} 会话 id → 活性事实
     */
    workerFacts,

    /**
     * 补投队列里属于某个父会话的通知。
     *
     * 父会话重新打开时由宿主把 agent 活对象交过来——这是补投唯一可靠的入口：
     * `agents` 注册表在根作用域不可见。
     *
     * @param {object} agent - 父会话的 agent 活对象
     * @returns {Promise<number>} 成功补投的条数
     */
    async redeliverPending(agent) {
      const pending = await store.listPending()
      let delivered = 0
      for (const notification of pending) {
        if (notification.parentSessionId !== agent.id) continue
        // 重启后盘上的巡查提醒已经没有在飞轮次可对应。补投一条「15 分钟没回报」
        // 只会让 leader 去查一个早已结束的轮次，和「重启不重新生成提醒」的意图
        // 相反：直接丢弃，不占用一次唤醒与自动续行额度。
        if (notification.notice === 'stalled' && !stalledNoticeIsLive(notification)) {
          await store.discard(notification.id)
          continue
        }
        if (await deliver(notification, agent) === DELIVERED) delivered += 1
      }
      // 不清等待表：补投期间可能有条目刚进去（会话转忙、额度用尽），整表删会把它们
      // 一起丢掉。已投出的那些在 flushWaiting 里对不上落盘队列，会自己掉出去。
      return delivered
    },

    /**
     * 补投队列里属于某个父会话的通知（换 leader 后的接管用）。
     *
     * 与 `redeliverPending` 同一套投递路径，区别是只持有会话 id：接管的通知是刚
     * 改投过来的，而新会话可能早过了 `agent/created`（那一刻队列里还没它的事），
     * 总得有人推一把。新会话可达就直接投，正忙就进等待表等空闲检测。
     *
     * @param {string} parentSessionId - 父会话 id
     * @returns {Promise<number>} 成功补投的条数
     */
    async redeliverPendingFor(parentSessionId) {
      if (typeof parentSessionId !== 'string' || parentSessionId === '') return 0
      const pending = await store.listPending()
      let delivered = 0
      for (const notification of pending) {
        if (notification.parentSessionId !== parentSessionId) continue
        // 与 `redeliverPending` 同一条边界：接管时盘上的过期巡查提醒不再补投。
        if (notification.notice === 'stalled' && !stalledNoticeIsLive(notification)) {
          await store.discard(notification.id)
          continue
        }
        if (await deliver(notification, undefined) === DELIVERED) delivered += 1
      }
      // 同 `redeliverPending`：不清等待表，这一轮新进去的条目要留在里面等空闲。
      return delivered
    },

    /**
     * 释放定时器。
     * @returns {void}
     */
    dispose() {
      closed = true
      // 卸载后不再有派工：留着订阅会继续替已死记录结算，也会让宿主持住这个模块。
      stopTurns()
      stopClaims()
      stallWatch.dispose()
      if (idleTimer !== undefined) {
        clearInterval(idleTimer)
        idleTimer = undefined
      }
      waiting.clear()
      alertAt.clear()
      openTurns.clear()
    },

    /**
     * 换 leader：把按父会话归集的内存态改到接手的会话上。
     *
     * 三处都以父会话 id 为键，只改落盘归属的话，回报仍会投给退役会话：
     *
     * - 等待表（`waiting`）：退役会话没投出去的通知挪给接手会话，排在它已有条目
     *   之前——这些通知对应更早完成的工；条目里的通知跟着改父会话 id，否则续行
     *   计数与「会话已销毁」判定还查旧 id；
     * - 续行计数（`resumeCounts`）：取两者较大值。这批通知已经消耗过旧会话的自动
     *   续行额度，换人不清零，护栏不会因为换人而重置；人工在新会话里开口才复位。
     * - 在飞记录（`inflight`）：父会话改到接手会话，并丢掉 `parent` 活对象——那是
     *   退役会话的 agent，投递回退到它等于把回报送进一个已经不能动手的会话。
     *
     * 改绑是幂等的：没有对应键时什么都不动。
     *
     * @param {string} fromId - 退役的父会话 id
     * @param {string} toId - 接手的父会话 id
     * @returns {number} 改绑的在飞记录数
     */
    reassignParent(fromId, toId) {
      if (typeof fromId !== 'string' || fromId === '' || typeof toId !== 'string' || toId === '') return 0
      if (fromId === toId) return 0
      const list = waiting.get(fromId)
      if (list !== undefined && list.length > 0) {
        waiting.delete(fromId)
        // 条目里的通知要跟着改父会话 id：`deliverOnce` 按它取续行计数、`deliver`
        // 按它查「会话已销毁」。只挪表不改 id，这批通知就按 0 算额度，绕过了护栏。
        // 顺手丢掉条目里握着的旧 agent——那是退役会话的活对象，只能用来投错人。
        const adopted = list.map((item) => ({
          ...item,
          notification: { ...item.notification, parentSessionId: toId },
          agent: undefined,
        }))
        waiting.set(toId, [...adopted, ...(waiting.get(toId) ?? [])])
        ensureIdleTimer()
      }
      const used = resumeCounts.get(fromId)
      if (used !== undefined) {
        resumeCounts.delete(fromId)
        resumeCounts.set(toId, Math.max(used, resumeCounts.get(toId) ?? 0))
      }
      // 本进程派出的归属也要改投：只改落盘登记表的话，接手会话在同一轮里
      // 给原班 worker 投消息会被归属校验拒绝。
      for (const owner of owners.values()) {
        if (owner.parentSessionId === fromId) owner.parentSessionId = toId
      }
      let moved = 0
      for (const record of inflight.values()) {
        if (record.parentSessionId !== fromId) continue
        record.parentSessionId = toId
        record.parent = undefined
        moved += 1
      }
      return moved
    },

    /**
     * 外部输入抵达时重置该父会话的自动续行计数——人工介入后护栏应重新开始计数。
     * @param {string} parentSessionId - 父会话 id
     * @returns {void}
     */
    resetResumeCount(parentSessionId) {
      resumeCounts.delete(parentSessionId)
      // 上限复位了，此前被标记为「已达上限」的条目要能重新投：清掉标记，
      // 并让空闲检测重新跑起来。
      const list = waiting.get(parentSessionId)
      if (list === undefined) return
      let released = false
      const next = list.map((item) => {
        if (item.exhausted !== true) return item
        released = true
        return { ...item, exhausted: false }
      })
      if (!released) return
      waiting.set(parentSessionId, next)
      ensureIdleTimer()
    },

    /**
     * 上限调高后释放被挡下的回报。
     *
     * 设置页保存一个更大的上限也是一次人工介入：被旧上限挡下、标了 `exhausted`
     * 的条目如果继续跳过，用户会以为「改了设置也没用」。这里只清标记、不重置
     * 已用次数——新上限仍要覆盖已经消耗掉的自动唤醒；降低上限时条目继续等待，
     * 直到用户开口。
     *
     * @returns {number} 被释放的条目数
     */
    releaseExhausted() {
      const limit = getAutoResumeLimit()
      let released = 0
      for (const [parentSessionId, list] of waiting) {
        if ((resumeCounts.get(parentSessionId) ?? 0) >= limit) continue
        for (const item of list) {
          if (item.exhausted !== true) continue
          item.exhausted = false
          released += 1
        }
      }
      if (released > 0) ensureIdleTimer()
      return released
    },

    /**
     * 记录本进程注入的通知 id，供外部输入识别使用。
     * @param {string} messageId - 消息 id
     * @returns {void}
     */
    markInjected(messageId) {
      injected.add(messageId)
    },

    /**
     * 判断一条注入消息是否来自本进程。
     * @param {string} messageId - 消息 id
     * @returns {boolean} 是否为本进程注入
     */
    isInjected(messageId) {
      return injected.has(messageId)
    },

    /**
     * 当前在飞的派工数。
     * @returns {number} 在飞数量
     */
    inflightCount() {
      return inflight.size
    },

    /**
     * 这个 worker 是否有正在跑的派工回合。
     *
     * `summary` 一旦冻结就表示这一轮已进入结算；此时再销毁不能再生成一条重复
     * 回报，所以以「记录还在且尚未冻结摘要」为判据。
     *
     * @param {string} sessionId - 会话 id
     * @returns {boolean} 是否有在飞回合
     */
    hasInflight(sessionId) {
      const record = inflight.get(sessionId)
      return record !== undefined && record.summary === undefined
    },

    /**
     * 把回合中的销毁写成一条失败回报并投给 leader。
     *
     * @param {string} sessionId - 被销毁的 worker 会话 id
     * @param {string} source - 销毁入口
     * @returns {Promise<boolean>} 是否确实结算了一条在飞派工
     */
    notifyDisposed(sessionId, source) {
      return notifyDisposed(sessionId, source)
    },

    /**
     * 记录会话已销毁。
     * @param {string} sessionId - 会话 id
     * @returns {void}
     */
    markDisposed(sessionId) {
      disposed.add(sessionId)
      // 会话没了就不会再有回报，也没有可巡查的轮次。
      alertAt.delete(sessionId)
      // 会话已经没了：本进程归属也一并摘掉，后续投递改走登记表判断，
      // 避免「认得出归属却投不进」的半死状态。
      owners.delete(sessionId)
    },

    /**
     * 记录会话已重新注册。
     * @param {string} sessionId - 会话 id
     * @returns {void}
     */
    markAlive(sessionId) {
      disposed.delete(sessionId)
    },
  }
}
