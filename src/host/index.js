/**
 * dsh-leader-agent 的宿主侧插件。
 *
 * 贡献这些能力：bundle 内置 skill 的发现（协议层）、后台派工工具、worker 会话的
 * 创建与续聊（常驻根会话 + 登记表落盘 + `message_worker` 工具）、列 worker 名册
 * （`list_workers`）、按回合回看 worker 会话（`read_worker_session`）、轮次结束时由
 * 会话事件自动结算回报并唤醒 leader、
 * 任务看板卡片存储与卡片工具、项目注册表、项目数据的 Typert 远程通道、角色槽位
 * 到系统提示词的注入，以及项目 leader 手册（`LEADER.md`）的注入。
 *
 * 客户端侧（交付看板 UI 与左栏项目区块）在 `src/client/`，跑在浏览器进程，与本
 * 模块不共处。
 *
 * @module dsh-leader-agent/host
 */

import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createSkillProvider } from './skills.js'
import { createSpawnWorkerTool } from './tools/spawn-worker.js'
import { createMessageWorkerTool } from './tools/message-worker.js'
import { createReadWorkerTool } from './tools/read-worker.js'
import { createListWorkersTool } from './tools/list-workers.js'
import { createListWorkerModelsTool } from './tools/list-worker-models.js'
import { createUpdateWorkerTool } from './tools/update-worker.js'
import { createCreateCardTool, createUpdateCardTool, createListCardsTool, createReadCardTool } from './tools/cards.js'
import { createNotificationStore } from './notification-store.js'
import { createSettingsStore } from './settings-store.js'
import { resolveDshHome } from './home-paths.js'
import { createWorkerRegistry } from './worker-registry.js'
import { createWorkerSessions } from './worker-sessions.js'
import { createCardStore } from './cards/store.js'
import { applyCardContext } from './cards/card-context.js'
import { createProjectStore } from './projects/store.js'
import { createProjectService, sessionExistsWithCtx } from './projects/service.js'
import { createProjectRemote } from './projects/remote.js'
import { createDispatcher } from './dispatch.js'
import { createLeaderHandover } from './leader-handover.js'
import { applyToolGate, canWriteCardsFor, HOST_SUBAGENT_TOOLS } from './tools/gate.js'
import { applyRoleContext } from './slots/index.js'
import { applyLeaderContext } from './leader-context.js'
import { applyTeamGuard } from './team-guard.js'
import { normalizeModelSelection } from './worker-model.js'

const here = dirname(fileURLToPath(import.meta.url))

/** bundle 根目录（src/host 的上两级）。 */
const bundleRoot = join(here, '..', '..')

/**
 * 协议层 skill 在包内的目录，相对 `bundleRoot`。
 * `package.json` 的 `files` 必须覆盖它，漏写时装机后 skill 全部失效且无报错——`tests/skills.test.js` 守着这一对。
 */
export const SKILLS_DIR = '.agents/skills'

export const name = 'dsh-leader-agent-host'
// `systemPrompt` 必须声明：角色槽位靠它注册运行时上下文，服务不在作用域内时
// 注入静默失效（实测：不声明时上下文不进组装结果）。该服务由 base bundle 提供，
// 官方各 profile 都有。
// `sessionQuery`、`sessionController`、`agents` 与 `workspaceRegistry` 都走
// `ctx.get()` 惰性获取：前者由 sqlite 引擎提供（引擎可能被部署替换），后几者只挂
// 在特定 bundle 上。声明成必需依赖会让不含该服务的 profile 整个插件挂起。
// 建 worker 会话要的 `agents` 也在这里——缺它时派工报错说清是哪个缺口。
export const inject = ['skills', 'tools', 'systemPrompt']

/**
 * 本 bundle 注册到宿主的工具定义。
 *
 * 装配与文档门禁（`scripts/verify-doc-tool-names.mjs`）都从这里取名字，工具名因此
 * 只有一处来源：工厂返回什么，门禁就比对什么。依赖只在 `call` 里用到，取名字时
 * 不传也能拿到完整的工具定义。
 *
 * @param {object} [options] - 工具依赖
 * @param {object} [options.dispatcher] - 派工器
 * @param {object} [options.ctx] - Cordis 上下文；`list_worker_models` 执行时用它取 `llm`
 * @param {object} [options.cards] - 卡片存储
 * @param {(sessionId: string | undefined) => Promise<object | undefined>} [options.resolveProject] - 卡片归属解析
 * @param {(sessionId: string | undefined) => boolean | Promise<boolean>} [options.canWriteCards] -
 *   写卡身份判定；传了 `cards` 就必须传它
 * @param {(sessionId: string | undefined) => boolean} [options.isWorkerSession] - worker 判定；
 *   与 `cardBindingsOf` 一起限定 worker 的写卡范围
 * @param {(sessionId: string) => Promise<object[]>} [options.cardBindingsOf] - 会话挂着的卡；
 *   与 `isWorkerSession` 一起限定 worker 的写卡范围，`read_card` 用它反查默认要读的卡
 * @param {(() => Promise<Map<string, { lastReportAt?: number, runningSince?: number }>>) | undefined} [options.workerFacts] -
 *   会话活性快照；`list_cards` 的槽位行用它渲染最后回报
 * @param {(message: string) => void} [options.logger] - 评论锚点等软告警出口
 * @returns {object[]} 工具定义
 */
export function createBundleTools({
  dispatcher,
  ctx,
  cards,
  workers,
  resolveProject,
  canWriteCards,
  isWorkerSession,
  cardBindingsOf,
  workerFacts,
  logger = () => {},
} = {}) {
  // 漏传判定会让写卡闸静默失效：工具面照裁，执行时却对所有会话放行。文档门禁走
  // 无参调用（没有 cards），单测直接调工具工厂，都不受这条约束。
  if (cards !== undefined) {
    if (typeof canWriteCards !== 'function') {
      throw new Error('createBundleTools: 传了 cards 就必须传 canWriteCards——否则卡片写入闸对所有会话放行')
    }
    if (typeof isWorkerSession !== 'function' || typeof cardBindingsOf !== 'function') {
      throw new Error('createBundleTools: 传了 cards 就必须传 isWorkerSession 与 cardBindingsOf——否则 worker 的写卡范围闸失效')
    }
  }
  return [
    createSpawnWorkerTool({ dispatcher }),
    createMessageWorkerTool({ dispatcher }),
    createReadWorkerTool({ dispatcher }),
    createListWorkersTool({ dispatcher }),
    createListWorkerModelsTool({ ctx }),
    createUpdateWorkerTool({ dispatcher }),
    createCreateCardTool({
      store: cards,
      resolveProject,
      canWrite: canWriteCards,
      isWorkerSession,
      logger,
    }),
    createUpdateCardTool({
      store: cards,
      resolveProject,
      canWrite: canWriteCards,
      isWorkerSession,
      cardBindingsOf,
      workers,
      logger,
    }),
    createListCardsTool({ store: cards, resolveProject, workerFacts }),
    createReadCardTool({
      store: cards,
      resolveProject,
      isWorkerSession,
      cardBindingsOf,
    }),
  ]
}

/**
 * 文档里可以引用的工具名：本 bundle 注册的，加上宿主 subagent 组合提供的四件。
 *
 * 门禁（`scripts/verify-doc-tool-names.mjs`）按它比对。宿主四件不进本 bundle 的
 * 注册面，但文档会写它们——所以从 `HOST_SUBAGENT_TOOLS` 这个语义来源取，而不是
 * 借用 deny 名单：那份名单的变化理由是「leader 能不能用」，与「文档能不能写」不同。
 *
 * @returns {string[]} 工具名
 */
export function documentedToolNames() {
  return [...createBundleTools().map((tool) => tool.name), ...HOST_SUBAGENT_TOOLS]
}

/**
 * 挂载本 bundle 的能力。
 * @param {object} ctx - Cordis 上下文
 * @returns {void}
 */
export function apply(ctx) {
  const logger = (message) => {
    ctx.logger?.warn?.(message)
  }

  ctx.skills.registerProvider(() =>
    createSkillProvider({
      skillsRoot: join(bundleRoot, SKILLS_DIR),
      providerName: 'dsh-leader-agent',
      logger,
    }),
  )

  // 项目注册表：编排语境的容器。目录是代码语境，项目是编排语境，二者不合并。
  const projects = createProjectStore({ home: resolveDshHome() })
  // 登记表先建：项目树按它的 `lastUsedAt` 给 worker 排序；冷恢复时 worker 会话
  // 管理器还要按它读回派工时的模型选择。文件读写都在调用时发生，这里只准备路径。
  const workers = createWorkerRegistry({ home: resolveDshHome(), logger })
  // worker 会话管理器要用登记表的同步判定（会话头没有 subagent 标记了，只有登记
  // 知道谁是 worker）。模型选择也随登记表落盘：rc.2 的 `agents.resume` 只从
  // agentOptions 取 route，冷恢复不传回它，自定义模型的 worker 首轮会失败。
  // 派工器要等项目和卡片服务装配完才建；workerSessions 先拿一个可替换的探针，
  // 建好后指向真正的在飞表。归档、卸载、回滚三条路径都经过同一处 dispose。
  let inflightProbe = () => false
  let disposedReporter = async () => {}
  const workerSessions = createWorkerSessions({
    ctx,
    logger,
    resolveSessionSelection: async (sessionId) => {
      const record = await workers.get(sessionId)
      return normalizeModelSelection(record?.agentOptions)
    },
    isInFlight: (sessionId) => inflightProbe(sessionId),
    onDispose: (sessionId, source) => disposedReporter(sessionId, source),
  })
  // 换 leader 后的接管要同时改登记表、通知队列与派工器内存态，而派工器依赖项目
  // 服务（身份判定、worker 目录），只能晚绑定：先占位，装配完再换成真动作。
  /** @type {(change: { projectId: string }) => Promise<void>} */
  let handover = async () => {}
  const projectService = createProjectService({
    store: projects,
    ctx,
    isWorkerSession: workerSessions.isWorkerSession,
    // 最近被投递或刚回报的 worker 排在项目树最前面。
    workerLastUsedAt: async () => new Map(
      (await workers.list()).map((record) => [record.childId, record.lastUsedAt]),
    ),
    // worker 的 cwd 跟着 leader 走，一个目录挂多个项目时目录判不出归属：
    // 派它的父会话才是真凭据。
    workerParents: async () => new Map(
      (await workers.list()).map((record) => [record.childId, record.parentSessionId]),
    ),
    onLeaderReplaced: (change) => handover(change),
    logger,
  })

  // 工具面按角色分配：leader 拿到编排与全库查询，worker 与普通会话都没有。
  // 裁剪在 `agent/created` 时对 agent 作用域做（见 `applyToolGate`）。
  const isLeaderSession = (sessionId) => projectService.isLeaderSession(sessionId)
  // 卡片写入只给 leader 与 worker。工具面已经按角色裁过，这里再判一次是因为换协调
  // 者不重建旧会话：退役者手里的写入工具要到下次会话重建才收走。
  const canWriteCards = (sessionId) => canWriteCardsFor({
    sessionId,
    isLeaderSession,
    isWorkerSession: workerSessions.isWorkerSession,
    awaitIndex: () => projectService.awaitIndex(),
  })

  const cards = createCardStore({ home: resolveDshHome() })
  // 卡片按项目归属：归属由宿主按调用方会话判定，模型不传项目参数。
  const resolveProject = (sessionId) => projectService.resolveProjectOfSession(sessionId)

  // 浏览器侧要读项目、也要建项目，走 dsh 官方的 Typert 远程调用（`/api`
  // 共享通道），与工作区控制器同构。
  const store = createNotificationStore({ logger })
  // 设置是实例级的：同一数据根下的所有项目共用一份，派工器在每次投递时现取，
  // 设置页保存后不需要重启。
  const settings = createSettingsStore({ home: resolveDshHome(), logger })
  // 启动时按登记表收编既有 worker 会话 id：工具面裁剪是同步判定，登记表是异步的，
  // 需要一份内存集合；不灌入的话重启后老 worker 会被当成普通会话，拿到 leader 工具。
  const adoptedWorkers = workers.list().then((records) => {
    for (const record of records) workerSessions.adopt(record.childId)
    return records.map((record) => record.childId)
  }).catch((error) => {
    logger(`dsh-leader-agent: 读取 worker 登记表失败，重启后的老 worker 工具面可能偏宽：${error instanceof Error ? error.message : String(error)}`)
    return []
  })
  // 旧版本把项目会话挂进了 dsh 工作区，宿主会把空白的 leader 当作可复用的新建草稿
  // （`ui-workspace` 的 `createInWorkspace`），用户在工作区新建会话会打开 leader。
  // 工作区服务要到宿主装配完才出现（`apply` 期间 `ctx.get` 还是 undefined），所以用
  // 注入等它就绪；没有工作区服务的组合里这段不会执行，也没东西可摘。
  ctx.inject(['workspaceRegistry'], (scope) => {
    void adoptedWorkers.then((workerIds) => projectService.detachFromWorkspaces({
      workerIds,
      registry: scope.get('workspaceRegistry'),
    })).catch((error) => {
      logger(`dsh-leader-agent: 摘除项目会话的历史工作区挂载失败：${error instanceof Error ? error.message : String(error)}`)
    })
  })
  // 归档会话后的收尾（摘卡 + 摘派工登记）也走这条通道：归档本身由宿主的
  // `workspaces` 服务执行，浏览器侧只负责按顺序调用。
  createProjectRemote({
    service: projectService,
    cards,
    workers,
    workerSessions,
    settings,
    ctx,
  })

  const dispatcher = createDispatcher({
    ctx,
    store,
    workers,
    // worker 是普通根会话（不是 subagent）：常驻、可被人下钻对话、进程重启后能
    // 用 `agents.resume` 接着跑。会话的创建与销毁都归它管。
    workerSessions,
    // worker 跑在项目目录里：leader 不能指定 worker 的工作目录。
    resolveWorkerCwd: (sessionId) => projectService.directoryOfLeader(sessionId),
    // 派工前要确认调用方是 leader，且索引真的读出来了，不能靠工具面的宽松放行。
    leaderIndex: projectService,
    // 名册过滤与投递卡门禁都读宿主现状：归档集合来自工作区注册表，卡绑定来自
    // 卡片库。注册表缺失时 provider 返回 undefined（不是空数组），名册据此标明
    // 列表可能含已归档会话；两者缺失时各自降级（不限数量 / 不做门禁），不阻塞派工。
    archivedSessionIds: () => ctx.get('workspaceRegistry')?.archivedSessionIds,
    listCardBindings: (sessionId) => cards.bindingsOf(sessionId),
    // 名册一次读盘取全量绑定再分组：逐 worker 读 cards.json 会让一次派工付
    // O(N × 文件体积)。
    cardBindingsBySession: () => cards.bindingsBySession(),
    // 派工时绑卡：会话 id 是预生成的，绑好之后 leader 投递的第一条消息就带着
    // 角色槽位与卡片事实。
    bindCardSlot: (input) => cards.bindSlot(input),
    // 派工失败回滚时摘掉已绑的卡槽位；漏掉会留下指向已销毁 worker 的死引用。
    detachCardSlot: (sessionId) => cards.detachSession(sessionId),
    // 绑卡前校验归属与状态：与 update_card 同口径，跨项目、已关闭或已归档的卡
    // 都不能拿来绑 worker。
    resolveProject,
    getCard: (cardId) => cards.get(cardId),
    listCards: () => cards.list(),
    getAutoResumeLimit: () => settings.get().autoResumeLimit,
    logger,
  })
  inflightProbe = (sessionId) => dispatcher.hasInflight(sessionId)
  disposedReporter = (sessionId, source) => dispatcher.notifyDisposed(sessionId, source)

  // 装配收尾：接管动作依赖上面全部组件，现在才成形。
  handover = createLeaderHandover({ projects, workers, notifications: store, dispatcher, logger })

  // 设置页把上限调高后，被旧上限挡下的回报不必再等用户开口：这是一次人工介入，
  // 释放条目并让空闲检测重新投。只在调高时做——调低时条目本来就该继续等待。
  ctx.effect(() => settings.subscribe((next, previous) => {
    if (next.autoResumeLimit > previous.autoResumeLimit) dispatcher.releaseExhausted()
  }), 'dsh-leader-agent 设置变更释放被挡回报')

  // 卡片写入只给 leader 与 worker（见 `applyToolGate`）：普通会话不在项目编排里，
  // 建出来的卡没有槽位、没人认领，改别人的卡更没有依据。查全库卡片、派工与续聊
  // 同样只给 leader。
  for (const tool of createBundleTools({
    dispatcher,
    ctx,
    cards,
    workers,
    resolveProject,
    canWriteCards,
    isWorkerSession: workerSessions.isWorkerSession,
    cardBindingsOf: (sessionId) => cards.bindingsOf(sessionId),
    workerFacts: () => dispatcher.workerFacts(),
    logger,
  })) ctx.tools.register(tool)

  // 角色槽位注入：会话被卡片绑到某个槽位时，每轮请求组装时求值该槽位在项目
  // `SLOTS.md` 里的正文，正文变化才追加一份新快照。槽位不注册工具、不改工具可见性。
  applyRoleContext({
    ctx,
    slotIndex: cards.slotIndex,
    // 手册属于项目：leader 会话按项目注册表反查项目目录，worker 的会话 cwd 就是
    // 项目目录。都不是时回落会话自己的目录。
    resolveDirectory: (sessionId) => projectService.directoryOfLeader(sessionId)
      ?? ctx.get('sessions')?.get(sessionId)?.header?.cwd,
    logger,
  })

  // 任务卡注入：会话被卡片绑到某个槽位后，每轮请求组装时渲染该卡的事实
  // （编号、状态、规格、链接、revision），文本变化才追加新快照。卡片是会被改
  // 的事实，因此不拼进派工消息；worker 自己挂链接后下一轮就能看到。
  applyCardContext({
    ctx,
    cardIndex: cards.cardIndex,
    logger,
  })

  // leader 手册注入：项目的 leader 会话每轮请求组装时求值项目根 `LEADER.md`
  // 的正文，内容变化才追加。它按身份决定，不需要卡片绑定——leader 天然属于这个项目。
  applyLeaderContext({
    ctx,
    // 只有 leader 会话在这里有值；索引还没重建完时同样为空，那一轮不注入、
    // 下一轮补上（上下文每轮重新求值）。
    resolveDirectory: (sessionId) => projectService.directoryOfLeader(sessionId),
    logger,
  })

  // agent-team（experimental）并存时的护栏：检测到 `agentTeams` 服务时告警一次，
  // 并给 leader 与 worker 注入「团队工具对本流程无效」的运行时上下文。工具面挡不住
  // 团队工具（它们注册在 Agent scope），原因见 `team-guard.js` 头注释。
  const teamGuard = applyTeamGuard({
    ctx,
    isLeaderSession,
    isWorkerSession: workerSessions.isWorkerSession,
    logger,
  })

  // 两份反查索引都是进程内的，崩溃后不会留下：启动时从卡片库重建（槽位与卡片事实）。
  void cards.loadIndexes().catch((error) => {
    logger(`dsh-leader-agent: 重建卡片索引失败：${error instanceof Error ? error.message : String(error)}`)
  })
  // 项目索引失败会永久停在「未就绪」，而那个状态下所有会话都被当作 leader。
  // 重启进程代价太大，退避重试几次；最终失败则由派工路径上的 awaitIndex 拒绝。
  /** @type {ReturnType<typeof setTimeout> | undefined} 重试定时器，卸载时清掉 */
  let indexRetryTimer
  /** @type {boolean} 插件是否已卸载：卸载后不再排新的重试 */
  let disposed = false
  const loadProjectIndex = async (attempt) => {
    try {
      await projectService.loadIndex()
    } catch (error) {
      logger(`dsh-leader-agent: 重建项目索引失败（第 ${attempt} 次）：${error instanceof Error ? error.message : String(error)}`)
      if (attempt >= 3 || disposed) return
      indexRetryTimer = setTimeout(() => { void loadProjectIndex(attempt + 1) }, 2000 * attempt)
    }
  }
  void loadProjectIndex(1)

  // 父会话注册后补投此前未送达的完成通知（进程崩溃窗口）。
  //
  // 工具面也在这里裁：`agent/created` 早于首轮请求组装，作用域是新建的，每次
  // 会话创建（含冷恢复）都重算一遍，不会带着上一次的限制。
  ctx.on('agent/created', ({ agent }) => {
    applyToolGate({ agent, isLeaderSession, isWorkerSession: workerSessions.isWorkerSession })
    // agent-team 服务可能在本次装配之后才注册（bundle 顺序不保证），所以检测放在
    // 第一次会话创建时，而不是 apply 里。
    teamGuard.warnOnce()
    dispatcher.markAlive(agent.id)
    void dispatcher.redeliverPending(agent).catch((error) => {
      logger(`dsh-leader-agent: 补投完成通知失败：${error instanceof Error ? error.message : String(error)}`)
    })
  })

  // 失活的 agent 会静默接受 followup，投递前必须知道会话已销毁。worker 会话还要
  // 从活表里摘掉：否则后续 `message_worker` 会投给一个死会话，回执成功而 worker
  // 一动不动。
  ctx.on('agent/disposed', ({ agent }) => {
    // 宿主侧销毁没有携带原因，只拿得到 agent；能在飞表里找到回合时，至少把
    // 「任务中断」回报给 leader，而不是只留一条被取消的 turn/end。
    if (workerSessions.isWorkerSession(agent.id)) {
      const inFlight = dispatcher.hasInflight(agent.id)
      logger(`dsh-leader-agent: 宿主销毁 worker ${agent.id}（来源：host，in-flight=${inFlight}，原因=宿主未提供）`)
      void dispatcher.notifyDisposed(agent.id, 'host').catch((error) => {
        logger(`dsh-leader-agent: worker ${agent.id} 的宿主销毁回报失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }
    dispatcher.markDisposed(agent.id)
    workerSessions.forget(agent.id)
    // 宿主自己销毁会话（会话管理删除、外部归档）时，卡片上的槽位就是死引用；
    // 浏览器归档路径已经调过 detachSession，这里可能重复触发，而它是幂等的。
    //
    // 但「agent 被销毁」不等于「会话被删除」：宿主重启时也会逐个销毁活 agent，
    // 此时会话记录还在，清卡会把重启变成一次数据丢失。只在会话确实不能服务时
    // 才摘——已归档，或会话记录已经不在。会话库不可用或报错时保留槽位（宁可留
    // 死引用，也不误删）。插件卸载时的 disposeAll 同样不算删会话，由 disposed 短路。
    if (disposed) return
    void (async () => {
      // 归档只往工作区注册表里加 id，不删会话记录：单看「记录还在」会把归档会话
      // 当成活会话，把一个不能服务的执行者永久留在卡上。
      const archived = ctx.get('workspaceRegistry')?.archivedSessionIds
      if (Array.isArray(archived) && archived.includes(agent.id)) {
        await cards.detachSession(agent.id)
        return
      }
      let exists
      try {
        exists = await sessionExistsWithCtx(ctx, agent.id)
      } catch (error) {
        logger(`dsh-leader-agent: 判断会话 ${agent.id} 是否还在时失败，保留卡片槽位：${error instanceof Error ? error.message : String(error)}`)
        return
      }
      if (exists !== false) return
      await cards.detachSession(agent.id)
    })().catch((error) => {
      logger(`dsh-leader-agent: 会话 ${agent.id} 销毁后摘卡片槽位失败：${error instanceof Error ? error.message : String(error)}`)
    })
  })

  // 外部输入抵达即重置该会话的自动续行计数——人工介入后护栏应重新开始计数。
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!dispatcher.isInjected(message.id)) {
      dispatcher.resetResumeCount(agent.id)
    }
  })

  // 空闲检测的定时器随插件卸载一起停掉；活着的 worker 会话也一并销毁，否则插件
  // 卸载后它们仍在跑、仍在写会话日志。
  ctx.on('dispose', async () => {
    disposed = true
    clearTimeout(indexRetryTimer)
    dispatcher.dispose()
    // 返回可等待的 Promise：宿主若按生命周期等待异步卸载，写盘与回报能在退出前
    // 落完；不能等待的宿主下仍是 best-effort，强杀/SIGINT 不保证。
    await workerSessions.disposeAll('unload')
  })
}
