/**
 * 看板的纯投影逻辑。
 *
 * 两部分都不碰 React，便于单测——面板组件只负责渲染：
 *
 * - **看板投影**：把卡片与槽位会话状态投影成信号灯、排序与停滞判定；
 * - **排布计算**：链接 chip 一行放得下几个。
 *
 * 卡片本身从宿主取（`src/client/project-board-data.js`），这里只管「卡片加上会话
 * 状态之后怎么显示」。
 *
 * 信号灯是实时投影零存储：推进/需注意/空闲/未知全部由槽位绑定的会话状态推导，
 * 卡片本体只存显式状态（active/done/archived）。发现任何「可从会话推导的字段落进
 * 卡片存储」即为设计缺陷。
 *
 * @module dsh-leader-agent/client/board-projection
 */

import { foldRows, nextRowWatermark } from './session-watermark.js'

/**
 * 停滞阈值：名下有会话但 24h 无活动。
 */
export const STALLED_THRESHOLD_MS = 24 * 60 * 60 * 1000

/**
 * 槽位状态。
 *
 * - `waiting`：槽位会话在等用户交互（宿主发布了待处理交互请求）；
 * - `attention`：槽位会话最后一次执行失败；
 * - `running`：槽位会话正在执行；
 * - `unread`：槽位会话已停下，且这次停止还没被主视图确认；
 * - `idle`：槽位会话已知且空闲；
 * - `empty`：槽位没有绑定会话（未派工）；
 * - `unknown`：绑定了会话但客户端读不到它的状态（会话不可达）。
 *
 * `empty` 与 `unknown` 都不谎称空闲：前者根本没派活，后者状态不可知。
 */
export const SLOT_STATES = Object.freeze([
  'waiting', 'attention', 'running', 'unread', 'idle', 'empty', 'unknown',
])

/**
 * 卡片级信号灯档位。聚合规则见 {@link cardSignal}。
 *
 * `ready` 是父卡专属档：全部直接子卡 done、父卡本身还没验收。它不是 done——
 * 完成父卡仍要 leader 显式动作。
 */
export const CARD_SIGNALS = Object.freeze([
  'waiting', 'attention', 'running', 'unread', 'idle', 'ready', 'unknown', 'none',
])

/**
 * 槽位的看板状态。
 *
 * @typedef {object} BoardSlotView
 * @property {string} name - 槽位名
 * @property {string} sessionId - 绑定的会话 id；未绑定时为空串
 * @property {'waiting'|'attention'|'running'|'unread'|'idle'|'empty'|'unknown'} state - 槽位状态
 */

/**
 * 会话的看板可见状态。
 *
 * @typedef {object} BoardSessionState
 * @property {boolean} known - 是否读到了该会话的状态
 * @property {boolean} running - 会话正在执行
 * @property {boolean} waiting - 会话在等用户交互
 * @property {boolean} unread - 会话已停下且未被主视图确认
 * @property {boolean} failed - 会话最后一次执行失败
 */

/**
 * 合并两个来源的会话状态。
 *
 * `status` 是宿主客户端状态存储给的会话状态（`SessionStatus`：权威运行态、
 * 待处理交互、未读确认），`snapshot` 是保留会话的槽位状态：运行态来自
 * `SessionSnapshot`，失败来自保留事件窗口里最近回合的结束原因（窗口没有回合
 * 事件时才退回快照的 `lastAgentError`）。
 *
 * `running` 与 `failed` 不同时成立只是 `slotSessionState` 的槽位层不变量；本函数
 * 在宿主 `status.running === true` 与快照 `failed === true` 同时存在时仍返回两者
 * 同时 true。这是 board 层既有口径（`tests/board-projection.test.js` 固定）；当前
 * 看板 pane 不注入 `useSessionStatus`，生产路径不经过该分支。
 *
 * 宿主给出运行态但它还没建立基线（`running` 为 `undefined`）时，状态判为未知：
 * 快照里的 `running` 对列表兜底出来的会话（如历史 subagent 时代的 worker）只是
 * 兜底值，据此说「空闲」是撒谎。
 *
 * @param {object|undefined} status - 宿主会话状态
 * @param {object|undefined} snapshot - 保留会话的快照状态
 * @returns {BoardSessionState} 合并后的状态
 */
export function mergeSessionState(status, snapshot) {
  if (status !== undefined) {
    return {
      known: status.running !== undefined,
      running: status.running === true,
      waiting: status.pendingInteraction !== undefined,
      unread: status.completionUnread === true,
      failed: snapshot?.failed === true,
    }
  }
  return {
    known: snapshot !== undefined,
    running: snapshot?.running === true,
    waiting: false,
    unread: false,
    failed: snapshot?.failed === true,
  }
}

/**
 * 取卡片绑定的槽位。
 *
 * 槽位绑定是 `{ 槽位名: { sessionId } }`；结构不对的条目整体跳过，不猜。
 * 槽位存在但没有可用 sessionId 时保留该槽位（状态为 `empty`）：「这个角色还没
 * 派工」本身就是要显示的状态。
 *
 * @param {object} card - 卡片
 * @returns {Array<{ name: string, sessionId: string }>} 槽位名与绑定会话 id
 */
export function slotBindingsOf(card) {
  const slots = card?.slots
  if (slots === null || typeof slots !== 'object' || Array.isArray(slots)) return []
  const bindings = []
  for (const [name, binding] of Object.entries(slots)) {
    if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) continue
    const sessionId = typeof binding.sessionId === 'string' && binding.sessionId !== ''
      ? binding.sessionId
      : ''
    bindings.push({ name, sessionId })
  }
  return bindings
}

/**
 * 单个槽位的状态。
 *
 * 绑定了会话但状态读不到时是 `unknown` 而不是 `idle`：把不可知说成空闲，
 * 等于在卡面上撒一个不实的信号。档位顺序：等你输入 > 需注意 > 执行中 >
 * 未读 > 空闲。
 *
 * @param {string} sessionId - 绑定的会话 id
 * @param {ReadonlyMap<string, BoardSessionState>} states - 会话 id 到状态
 * @returns {'waiting'|'attention'|'running'|'unread'|'idle'|'empty'|'unknown'} 槽位状态
 */
function slotStateOf(sessionId, states) {
  if (sessionId === '') return 'empty'
  const state = states.get(sessionId)
  if (state === undefined || !state.known) return 'unknown'
  if (state.waiting) return 'waiting'
  if (state.failed) return 'attention'
  if (state.running) return 'running'
  if (state.unread) return 'unread'
  return 'idle'
}

/**
 * 卡片的全部槽位视图（声明序 = 卡片 `slots` 的键序）。
 *
 * 只列卡片自己声明的槽位：dsh 的槽位集合由项目 `SLOTS.md` 决定，客户端不知道，
 * 渲染没声明的槽位等于宣称存在一个不存在的 worker。
 *
 * @param {object} card - 卡片
 * @param {ReadonlyMap<string, BoardSessionState>} states - 会话 id 到状态
 * @returns {BoardSlotView[]} 槽位视图
 */export function slotViewsForCard(card, states) {
  return slotBindingsOf(card).map(({ name, sessionId }) => ({
    name,
    sessionId,
    state: slotStateOf(sessionId, states),
  }))
}

/**
 * 反向派生直接子卡表：父卡不落 `children` 字段，投影每次从 `parentId` 算。
 *
 * 子卡按编号升序——看板上父卡内的顺序只随建卡变化，不随会话活动跳动。没有
 * `parentId` 的卡不进表；悬空 `parentId`（父卡已删）也不报错，那个子卡会按
 * 「父卡不在列表里」提升为根卡。
 *
 * @param {readonly object[]} cards - 卡片列表
 * @returns {Map<string, object[]>} 父卡 id 到直接子卡
 */
export function childrenByParent(cards) {
  /** @type {Map<string, object[]>} */
  const map = new Map()
  for (const card of cards) {
    if (typeof card?.parentId !== 'string' || card.parentId === '') continue
    const list = map.get(card.parentId) ?? []
    list.push(card)
    map.set(card.parentId, list)
  }
  for (const list of map.values()) {
    list.sort((left, right) => (left.number ?? 0) - (right.number ?? 0))
  }
  return map
}

/**
 * 这张卡是不是当前列表里的根卡。
 *
 * 子卡只在「渲染它的父卡也在当前列表里」时被吸收：
 * - active 父卡渲染全部非归档子卡（含已 done 的子卡，用于进度与验收），所以
 *   active 与 done 子卡都被吸收；
 * - done 父卡只渲染 done 子卡，active 子卡（异常状态）提升为根卡；
 * - 父卡被归档或已删时子卡提升为根卡。
 *
 * 不能只比父卡与子卡状态：active 父卡里的 done 子卡会因此同时出现在父卡容器与
 * done 区，同一张卡渲染两遍。
 *
 * @param {object} card - 卡片
 * @param {ReadonlyMap<string, object>} byId - 卡片 id 到卡片
 * @returns {boolean} 是否作为根卡渲染
 */
export function isRootCard(card, byId) {
  if (typeof card?.parentId !== 'string' || card.parentId === '') return true
  const parent = byId.get(card.parentId)
  if (parent === undefined) return true
  if (card.status === 'active') return parent.status !== 'active'
  if (card.status === 'done') return parent.status !== 'active' && parent.status !== 'done'
  return true
}

/**
 * 卡片的分类标签。
 *
 * `cards.json` 是人可编辑的真源，手改成 null / 数字 / 纯空白都算脏数据：只要不是
 * 非空字符串就当没设。卡面头部与详情浮层共用这一条判据，两处不会各显示一套。
 *
 * @param {object} card - 卡片
 * @returns {string | null} 分类文本；未分类时为 null
 */
export function cardKind(card) {
  if (typeof card?.kind !== 'string') return null
  const trimmed = card.kind.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * 卡片信号灯：由名下槽位会话聚合。
 *
 * 取名下槽位里档位最高的一档。优先级：等你输入 > 需注意 > 执行中 > 未读 >
 * 空闲 > 待验收 > 状态未知。等你输入压过需注意——有人在等你，别的都不急；
 * 需注意压过执行中：失败是更该先看的事实，worker 可能还在跑但已经错了。
 * 卡片本体不存信号——信号由会话状态实时推导。
 *
 * 父卡有子卡时，自己的槽位与直接子卡一起参与聚合：取两边最差的一档。全部
 * 直接子卡 done 时，父卡自己的 waiting / attention / running / unread 仍优先
 * 显示；若父卡槽位为空闲、未派工或读不到状态，则显示 `ready`（待验收，不是
 * done）。这样父卡绑 worker 与不绑 worker 都有明确口径。没有子卡时行为与单卡
 * 完全一致。
 *
 * @param {object} card - 卡片
 * @param {ReadonlyMap<string, BoardSessionState>} states - 会话 id 到状态
 * @param {readonly object[]} [childCards] - 直接子卡
 * @returns {'waiting'|'attention'|'running'|'unread'|'idle'|'ready'|'unknown'|'none'} 信号档位
 */
export function cardSignal(card, states, childCards = []) {
  if (card?.status === 'done') return 'none'
  const own = slotViewsForCard(card, states)
  let ownSignal = 'none'
  let ownRank = signalRank('none')
  for (const slot of own) {
    const rank = signalRank(slot.state)
    if (rank < ownRank) {
      ownSignal = slot.state
      ownRank = rank
    }
  }
  if (childCards.length === 0) return ownSignal

  const active = childCards.filter((child) => child?.status === 'active')
  if (childCards.every((child) => child?.status === 'done')) {
    return ownSignal === 'waiting' || ownSignal === 'attention'
      || ownSignal === 'running' || ownSignal === 'unread'
      ? ownSignal
      : 'ready'
  }

  let best = ownSignal
  let bestRank = ownRank
  for (const child of active) {
    const signal = cardSignal(child, states)
    const rank = signalRank(signal)
    if (rank < bestRank) {
      best = signal
      bestRank = rank
    }
  }
  return best
}

/**
 * 信号档位的排序权重（值越小越靠前）。
 *
 * 未派工与不可知都收在末尾；未派工与「无信号」同权重——卡片有槽位但都没派活，
 * 卡片级的说法就是「无信号」，把「未派工」抬到卡片级等于宣称存在一个状态档。
 *
 * @param {string} signal - 信号档位
 * @returns {number} 权重
 */
function signalRank(signal) {
  switch (signal) {
    case 'waiting': return 0
    case 'attention': return 1
    case 'running': return 2
    case 'unread': return 3
    case 'idle': return 4
    case 'ready': return 5
    case 'unknown': return 6
    default: return 7
  }
}

/**
 * 收件箱序排序 active 卡：信号档位升序 → 显式 sortOrder 升序（未设置排后）→
 * 最后活动降序 → 编号升序。档位按 dsh 可得的会话状态收敛。
 *
 * @param {readonly object[]} cards - 卡片列表
 * @param {ReadonlyMap<string, BoardSessionState>} states - 会话 id 到状态
 * @param {ReadonlyMap<string, object[]>} [childCardsByParent] - 父卡 id 到直接子卡；父卡按子卡聚合信号排序
 * @returns {object[]} 排好序的卡片
 */
export function sortActiveCards(cards, states, childCardsByParent = new Map()) {
  return [...cards].sort((left, right) => {
    const leftRank = signalRank(cardSignal(left, states, childCardsByParent.get(left.id) ?? []))
    const rightRank = signalRank(cardSignal(right, states, childCardsByParent.get(right.id) ?? []))
    const rank = leftRank - rightRank
    if (rank !== 0) return rank
    if (left.sortOrder !== right.sortOrder) {
      if (left.sortOrder === undefined) return 1
      if (right.sortOrder === undefined) return -1
      return left.sortOrder - right.sortOrder
    }
    const activity = (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
    if (activity !== 0) return activity
    return (left.number ?? 0) - (right.number ?? 0)
  })
}

/**
 * done 卡按完成时间倒序（折叠区展示序）。
 *
 * @param {readonly object[]} cards - 卡片列表
 * @returns {object[]} 排好序的卡片
 */
export function sortDoneCards(cards) {
  return [...cards].sort((left, right) => {
    const activity = (right.doneAt ?? right.updatedAt ?? 0) - (left.doneAt ?? left.updatedAt ?? 0)
    if (activity !== 0) return activity
    return (left.number ?? 0) - (right.number ?? 0)
  })
}

/**
 * done 折叠区分页：默认露出一页，点「展开其余」再加一页。
 *
 * 页大小比宿主会话列表（5 条）大：已完成卡是历史浏览，30 张一页更省点击。
 */
export const DONE_PAGE_SIZE = 30

/**
 * 按水位切出 done 折叠区的可见卡片。
 *
 * 口径与项目树的会话折叠共用 `session-watermark.js` 的 `foldRows`：默认露出
 * 一页，点「展开其余」再加一页，剩余不超过一页时一次放完；展开到最后一页后
 * 按钮变成「收起」，收起回落到基线。已完成卡没有运行中 / 完成未读这类注意力
 * 状态，基线就是一页。
 *
 * @param {readonly object[]} cards - 已排序的 done 卡
 * @param {number} watermark - 用户展开出来的水位（0 表示没展开过）
 * @param {(key: string, params?: Record<string, unknown>) => string} t - 当前语言的翻译函数
 * @returns {{ rows: object[], hiddenCount: number, expanded: boolean, expandLabel: string }} 视图
 */
export function foldDoneCards(cards, watermark, t) {
  return foldRows(cards, watermark, {
    pageSize: DONE_PAGE_SIZE,
    expandLabel: (hiddenCount) => t('board.fold.expand', { count: hiddenCount }),
  })
}

/**
 * 点「展开其余」之后的新水位。
 *
 * 共享口径见 `nextRowWatermark`：剩余不超过一整页时一次放完（Infinity），
 * 否则在当前可见数上再加一页。
 *
 * @param {number} hiddenCount - 当前被藏起来的张数
 * @param {number} visibleCount - 当前可见张数
 * @returns {number} 新水位
 */
export function nextDoneWatermark(hiddenCount, visibleCount) {
  return nextRowWatermark(hiddenCount, visibleCount, DONE_PAGE_SIZE)
}

/**
 * 把一次改卡的结果合进看板列表。
 *
 * 只替换同 id 的那张，其余保持原引用——列表每 2 秒换一次，整份重建会让所有
 * 卡面跟着重渲染。
 *
 * @param {readonly object[]} cards - 当前列表
 * @param {object} updated - 宿主返回的新卡片
 * @returns {object[]} 合并后的列表
 */
export function mergeCardUpdate(cards, updated) {
  if (updated === null || typeof updated !== 'object') return cards
  return cards.map((card) => (card.id === updated.id ? updated : card))
}

/**
 * 从看板列表里摘掉一张卡。
 *
 * 删除成功后立刻本地摘除，不等下一轮轮询：2 秒的间隔里卡面还在，用户会以为
 * 删除没生效。按 id 比较，保留其余卡片的引用。
 *
 * @param {readonly object[]} cards - 当前列表
 * @param {string} id - 要摘掉的卡片 id
 * @returns {object[]} 摘除后的列表
 */
export function removeCardFromList(cards, id) {
  if (!Array.isArray(cards)) return []
  return cards.filter((card) => card?.id !== id)
}

/**
 * 把一次改卡的结果合进详情浮层。
 *
 * 浮层里的卡片是打开瞬间的快照；保存返回时浮层可能已经关掉、又点开了另一张
 * 卡。只有浮层仍停在同一张卡上时才替换，否则 A 的保存结果会显示成 B 的内容。
 *
 * @param {{ card: object, anchor?: unknown } | null} current - 当前详情状态
 * @param {object} updated - 宿主返回的新卡片
 * @returns {{ card: object, anchor?: unknown } | null} 合并后的详情状态
 */
export function mergeDetailCard(current, updated) {
  if (current === null || current === undefined) return null
  if (updated === null || typeof updated !== 'object') return current
  return current.card?.id === updated.id ? { ...current, card: updated } : current
}

/**
 * 把详情与删除确认对账到当前列表：浮层指向的卡已经不在列表里（另一个窗口删掉了），
 * 两者都不能再留着。
 *
 * 空列表的提前 return 不会渲染浮层，但状态留着会在下一张卡到达时把旧确认框重新
 * 弹出来、取消后还会重开已删卡的详情。对账放在渲染前，任何提前 return 都绕不过它。
 * 保留时返回原引用，调用方不用额外比较。
 *
 * @param {readonly object[]} cards - 当前卡片列表
 * @param {{ card: object, anchor?: unknown } | null} detail - 详情状态
 * @param {object | null} pendingDelete - 待删卡
 * @returns {{ detail: object | null, pendingDelete: object | null }} 对账后的浮层状态
 */
export function reconcileBoardOverlays(cards, detail, pendingDelete) {
  const ids = new Set(Array.isArray(cards) ? cards.map((card) => card?.id) : [])
  return {
    detail: detail !== null && detail !== undefined && ids.has(detail.card?.id) ? detail : null,
    pendingDelete: pendingDelete !== null && pendingDelete !== undefined && ids.has(pendingDelete.id)
      ? pendingDelete
      : null,
  }
}

/**
 * 把一轮轮询结果合进看板列表。
 *
 * 本地刚回填过的卡片版本更高（保存链接后立刻回填，而在途的取数请求是保存之前
 * 发出的）：它的响应晚到时不能把内容打回旧值。同版本以宿主快照为准。
 *
 * @param {readonly object[]} current - 当前列表
 * @param {readonly object[]} next - 宿主快照
 * @returns {object[]} 合并后的列表
 */
export function mergeCardSnapshot(current, next) {
  const byId = new Map(current.map((card) => [card.id, card]))
  return next.map((card) => {
    const kept = byId.get(card.id)
    return kept !== undefined && (kept.revision ?? 0) > (card.revision ?? 0) ? kept : card
  })
}

/**
 * 停滞判定：名下有会话、会话都不在跑、且超过阈值没有更新。
 *
 * 没有绑定会话的卡不参与停滞计时——那是「没开始」不是「卡住」。会话正在跑的卡
 * 同样不算停滞——它正在干活，只是 leader 没更新卡片。
 *
 * 状态不可知的会话也不算停滞：读不到运行态不等于它停了，断言「卡住」同样是
 * 撒谎。这与信号灯的口径一致——状态不可知显示「状态未知」，不冒充空闲。
 *
 * 活动的度量只能用卡片自己的 `updatedAt`：dsh 会话列表的 `updatedAt` 是「最后一次
 * 被提示的时间」（`packages/api/session-controller/src/list.ts:360`），不是会话的
 * 最后活动时间，拿它当活动度量会把「在跑」误判成「卡住」。
 *
 * @param {object} card - 卡片
 * @param {ReadonlyMap<string, BoardSessionState>} states - 会话 id 到状态
 * @param {number} now - 当前时间戳
 * @returns {boolean} 是否停滞
 */
export function isCardStalled(card, states, now) {
  if (card?.status !== 'active') return false
  const bound = slotBindingsOf(card).filter((binding) => binding.sessionId !== '')
  if (bound.length === 0) return false
  const boundStates = bound.map((binding) => states.get(binding.sessionId))
  if (boundStates.some((state) => state === undefined || state.known !== true)) return false
  if (boundStates.some((state) => state.running === true)) return false
  return now - (card.updatedAt ?? 0) > STALLED_THRESHOLD_MS
}

/**
 * 时长展示（Xd / Xh）。
 *
 * 差值钳制非负：完成瞬间 `doneAt` 可能领先渲染层的 `now`，负数一律显示 0h。
 *
 * @param {number} since - 起始时间戳
 * @param {number} now - 当前时间戳
 * @returns {string} 时长文案
 */
export function formatDuration(since, now) {
  const hours = Math.floor(Math.max(0, now - since) / (60 * 60 * 1000))
  return hours >= 24 ? `${Math.floor(hours / 24)}d` : `${hours}h`
}

/**
 * 一行放得下几个链接 chip。
 *
 * 宽度没量出来时返回全部：测量发生在布局之后，首帧还没有布局数据，此时全量展示
 * 而不是藏链接。只有「放不下全部」才为「+N」预留一格；预留后连第一个都放不下
 * 则返回 0，让唯一可见入口是自己。
 *
 * @param {object} input - 输入
 * @param {number} input.availableWidth - 链接行可用宽度（已扣掉左侧缩进）
 * @param {readonly number[]} input.chipWidths - 各 chip 的实测宽度，按渲染顺序
 * @param {number} input.overflowWidth - 「+N」chip 的实测宽度
 * @param {number} input.gap - 相邻 chip 间距
 * @returns {number} 可见 chip 数
 */
export function fitLinkChips({ availableWidth, chipWidths, overflowWidth, gap }) {
  const total = chipWidths.length
  if (total === 0) return 0
  const usable = (value) => Number.isFinite(value) && value > 0
  if (
    !usable(availableWidth)
    || !Number.isFinite(overflowWidth)
    || overflowWidth < 0
    || !Number.isFinite(gap)
    || gap < 0
    || chipWidths.some((width) => !usable(width))
  ) {
    return total
  }
  let used = 0
  let visible = 0
  for (const [index, width] of chipWidths.entries()) {
    const next = used + (index > 0 ? gap : 0) + width
    // 这一格放下之后，若还有剩余 chip，还得容得下「间距 + +N」
    const fitsOverflowAfter = index === chipWidths.length - 1 || next + gap + overflowWidth <= availableWidth
    if (next > availableWidth || !fitsOverflowAfter) break
    used = next
    visible = index + 1
  }
  return visible
}
