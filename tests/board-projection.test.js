import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DONE_PAGE_SIZE,
  STALLED_THRESHOLD_MS,
  cardKind,
  cardSignal,
  childrenByParent,
  fitLinkChips,
  isRootCard,
  foldDoneCards,
  formatDuration,
  isCardStalled,
  mergeCardSnapshot,
  mergeCardUpdate,
  mergeDetailCard,
  removeCardFromList,
  mergeSessionState,
  nextDoneWatermark,
  reconcileBoardOverlays,
  slotBindingsOf,
  slotViewsForCard,
  sortActiveCards,
  sortDoneCards,
} from '../src/client/board-projection.js'
import { translator } from './helpers/locale.js'

const t = translator('zh')

/**
 * 造一张带槽位绑定的卡。
 * @param {object} [overrides] - 覆盖字段
 * @returns {object} 卡片
 */
function card(overrides = {}) {
  return { id: 'c', number: 1, title: '标题', status: 'active', ...overrides }
}

/**
 * 造一份会话状态表。
 * @param {Array<[string, object]>} entries - 会话 id 到状态
 * @returns {Map<string, object>} 状态表
 */
function states(entries) {
  return new Map(entries)
}

/**
 * 构造一份会话状态，字段与 `mergeSessionState` 的产出同形。
 *
 * @param {object} overrides - 覆盖的字段
 * @returns {object} 会话状态
 */
function sessionState(overrides = {}) {
  return {
    known: true,
    running: false,
    waiting: false,
    unread: false,
    failed: false,
    ...overrides,
  }
}

test('槽位绑定取 sessionId，结构非法的条目被跳过', () => {
  const bindings = slotBindingsOf(card({
    slots: {
      dev: { sessionId: 's1' },
      review: {},
      broken: 'nope',
      arr: [],
    },
  }))
  assert.deepEqual(bindings, [
    { name: 'dev', sessionId: 's1' },
    { name: 'review', sessionId: '' },
  ])
  assert.deepEqual(slotBindingsOf(card({ slots: null })), [])
  assert.deepEqual(slotBindingsOf(card({ slots: [] })), [])
  assert.deepEqual(slotBindingsOf(card()), [])
})

test('槽位状态按会话状态映射，读不到状态时是 unknown 而不是空闲', () => {
  const views = slotViewsForCard(card({
    slots: {
      dev: { sessionId: 's1' },
      review: { sessionId: 's2' },
      idleSlot: { sessionId: 's3' },
      failedSlot: { sessionId: 's4' },
      freeSlot: {},
    },
  }), states([
    ['s1', sessionState({ running: true })],
    ['s3', sessionState()],
    ['s4', sessionState({ failed: true })],
  ]))
  assert.deepEqual(
    views.map((view) => [view.name, view.state]),
    [
      ['dev', 'running'],
      ['review', 'unknown'],
      ['idleSlot', 'idle'],
      ['failedSlot', 'attention'],
      ['freeSlot', 'empty'],
    ],
  )
})

test('卡片信号按等你输入 > 需注意 > 推进中 > 未读 > 空闲 > 未知 > 未派工聚合', () => {
  assert.equal(cardSignal(card({ slots: { a: { sessionId: 's1' } } }), states([
    ['s1', sessionState({ running: true })],
  ])), 'running')
  assert.equal(cardSignal(card({ slots: {
    a: { sessionId: 's1' },
    b: { sessionId: 's2' },
  } }), states([
    ['s1', sessionState({ running: true })],
    ['s2', sessionState({ failed: true })],
  ])), 'attention')
  assert.equal(cardSignal(card({ slots: { a: { sessionId: 's1' } } }), states([
    ['s1', sessionState()],
  ])), 'idle')
  assert.equal(cardSignal(card({ slots: { a: { sessionId: 's1' } } }), new Map()), 'unknown')
  assert.equal(cardSignal(card({ slots: { a: {} } }), new Map()), 'none')
  assert.equal(cardSignal(card(), new Map()), 'none')
  assert.equal(cardSignal(card({ status: 'done', slots: { a: { sessionId: 's1' } } }), states([
    ['s1', sessionState({ running: true, failed: true })],
  ])), 'none')
})

test('等你输入压过需注意，未读压过空闲', () => {
  assert.equal(cardSignal(card({ slots: { a: { sessionId: 's1' } } }), states([
    ['s1', sessionState({ waiting: true, failed: true })],
  ])), 'waiting')
  assert.equal(cardSignal(card({ slots: { a: { sessionId: 's1' } } }), states([
    ['s1', sessionState({ unread: true })],
  ])), 'unread')
  assert.equal(cardSignal(card({ slots: {
    a: { sessionId: 's1' },
    b: { sessionId: 's2' },
  } }), states([
    ['s1', sessionState({ running: true })],
    ['s2', sessionState({ unread: true })],
  ])), 'running')
})

test('未派工的槽位不抬高卡片信号', () => {
  assert.equal(cardSignal(card({ slots: {
    a: { sessionId: 's1' },
    b: {},
  } }), states([
    ['s1', sessionState()],
  ])), 'idle')
})

test('会话状态合并：宿主状态优先，未建立基线不谎称空闲', () => {
  // 既有口径：slotSessionState 的 running/failed 互斥只在槽位层；这里仍固定
  // 宿主 running + 快照 failed 同时为 true，看板 pane 当前不注入 useSessionStatus。
  assert.deepEqual(
    mergeSessionState(
      { running: true, pendingInteraction: undefined, completionUnread: false },
      { running: false, failed: true },
    ),
    { known: true, running: true, waiting: false, unread: false, failed: true },
  )
  assert.deepEqual(
    mergeSessionState(
      { running: false, pendingInteraction: { key: 'k', kind: 'approval', sessionId: 's1' }, completionUnread: true },
      undefined,
    ),
    { known: true, running: false, waiting: true, unread: true, failed: false },
  )
  // 宿主给了条目但运行态还没建立基线：判未知，不拿快照里的兜底值说空闲
  assert.deepEqual(
    mergeSessionState(
      { running: undefined, pendingInteraction: undefined, completionUnread: false },
      { running: false, failed: false },
    ),
    { known: false, running: false, waiting: false, unread: false, failed: false },
  )
  // 宿主没给状态（未挂 ui-session）：退回快照，等你输入与未读无从表达
  assert.deepEqual(
    mergeSessionState(undefined, { running: true, failed: false }),
    { known: true, running: true, waiting: false, unread: false, failed: false },
  )
  assert.deepEqual(
    mergeSessionState(undefined, undefined),
    { known: false, running: false, waiting: false, unread: false, failed: false },
  )
})

test('active 卡排序按信号档位、sortOrder、最后活动、编号依次决胜', () => {
  const table = states([
    ['running', sessionState({ running: true })],
    ['failed', sessionState({ failed: true })],
  ])
  const cards = [
    card({ id: 'idle', number: 1, slots: { a: { sessionId: 'idle' } } }),
    card({ id: 'none', number: 2 }),
    card({ id: 'attention', number: 3, slots: { a: { sessionId: 'failed' } } }),
    card({ id: 'running', number: 4, slots: { a: { sessionId: 'running' } } }),
  ]
  assert.deepEqual(
    sortActiveCards(cards, table).map((entry) => entry.id),
    ['attention', 'running', 'idle', 'none'],
  )
  const pinned = [
    card({ id: 'noOrder', number: 1, updatedAt: 100 }),
    card({ id: 'order2', number: 2, sortOrder: 2, updatedAt: 300 }),
    card({ id: 'order1', number: 3, sortOrder: 1, updatedAt: 200 }),
  ]
  assert.deepEqual(
    sortActiveCards(pinned, new Map()).map((entry) => entry.id),
    ['order1', 'order2', 'noOrder'],
  )
  const sameLevel = [
    card({ id: 'older', number: 1, updatedAt: 100 }),
    card({ id: 'newer', number: 2, updatedAt: 200 }),
  ]
  assert.deepEqual(
    sortActiveCards(sameLevel, new Map()).map((entry) => entry.id),
    ['newer', 'older'],
  )
  const sameActivity = [
    card({ id: 'b', number: 2, updatedAt: 100 }),
    card({ id: 'a', number: 1, updatedAt: 100 }),
  ]
  assert.deepEqual(
    sortActiveCards(sameActivity, new Map()).map((entry) => entry.id),
    ['a', 'b'],
  )
})

test('done 卡按完成时间倒序', () => {
  const cards = [
    card({ id: 'old', number: 1, status: 'done', doneAt: 100 }),
    card({ id: 'new', number: 2, status: 'done', doneAt: 300 }),
    card({ id: 'mid', number: 3, status: 'done', doneAt: 200 }),
  ]
  assert.deepEqual(
    sortDoneCards(cards).map((entry) => entry.id),
    ['new', 'mid', 'old'],
  )
})

test('看板已完成区一页 30 张', () => {
  assert.equal(DONE_PAGE_SIZE, 30)
})

test('done 折叠区按 30 张一页，剩余不超过一页一次放完，展开完可收起', () => {
  const many = Array.from({ length: DONE_PAGE_SIZE + 5 }, (_, index) => card({
    id: `c${index}`,
    number: index,
    status: 'done',
  }))

  // 没超过一页：全露出，不给「展开其余」
  const short = foldDoneCards(many.slice(0, DONE_PAGE_SIZE), 0, t)
  assert.equal(short.rows.length, DONE_PAGE_SIZE)
  assert.equal(short.hiddenCount, 0)
  assert.equal(short.expanded, false)

  // 超过一页：默认只露 30 张，剩余 5 张一页放完（不再分次点）
  const first = foldDoneCards(many, 0, t)
  assert.equal(first.rows.length, DONE_PAGE_SIZE)
  assert.equal(first.rows[0].id, 'c0')
  assert.equal(first.hiddenCount, 5)
  assert.equal(first.expanded, false)
  assert.equal(first.expandLabel, '展开其余 5 张卡')

  const next = nextDoneWatermark(first.hiddenCount, first.rows.length)
  assert.equal(next, Infinity)
  const last = foldDoneCards(many, next, t)
  assert.equal(last.rows.length, many.length)
  assert.equal(last.hiddenCount, 0)
  assert.equal(last.expanded, true)

  // 收起回基线：水位 0 时又只露一页
  assert.equal(foldDoneCards(many, 0, t).rows.length, DONE_PAGE_SIZE)

  // 超过两页：一次加一页，而不是一次放完
  const longer = Array.from({ length: DONE_PAGE_SIZE * 3 }, (_, index) => card({
    id: `d${index}`,
    number: index,
    status: 'done',
  }))
  assert.equal(nextDoneWatermark(60, 30), 60)
  assert.equal(foldDoneCards(longer, 60, t).rows.length, 60)
  assert.equal(foldDoneCards(longer, 60, t).hiddenCount, 30)
  assert.equal(nextDoneWatermark(30, 60), Infinity)
})

test('停滞判定要求有绑定会话且超过阈值，非 active 不计时', () => {
  const now = 100 * 60 * 60 * 1000
  const bound = { status: 'active', slots: { a: { sessionId: 's1' } } }
  const idle = { status: 'active', slots: { a: {} } }
  const states = new Map([['s1', sessionState()]])
  assert.equal(isCardStalled({ ...bound, updatedAt: now - STALLED_THRESHOLD_MS - 1 }, states, now), true)
  assert.equal(isCardStalled({ ...bound, updatedAt: now - STALLED_THRESHOLD_MS }, states, now), false)
  assert.equal(isCardStalled({ ...idle, updatedAt: 0 }, states, now), false)
  assert.equal(isCardStalled({ ...bound, status: 'done', updatedAt: 0 }, states, now), false)
  assert.equal(isCardStalled({ ...bound, updatedAt: now }, states, now), false)
})

test('停滞判定：会话状态不可知时不断言卡住', () => {
  const now = 100 * 60 * 60 * 1000
  const target = { status: 'active', slots: { a: { sessionId: 's1' } }, updatedAt: 0 }
  const unknown = new Map([['s1', sessionState({ known: false })]])
  assert.equal(isCardStalled(target, unknown, now), false)
  assert.equal(isCardStalled(target, new Map(), now), false)
})

test('停滞判定：名下会话正在跑不算停滞', () => {
  const now = 100 * 60 * 60 * 1000
  const card = { status: 'active', slots: { a: { sessionId: 's1' } }, updatedAt: 0 }
  const running = new Map([['s1', sessionState({ running: true })]])
  assert.equal(isCardStalled(card, running, now), false)
  const idle = new Map([['s1', sessionState()]])
  assert.equal(isCardStalled(card, idle, now), true)
})

test('时长文案按小时或天展示，负差值钳制为 0h', () => {
  const now = 100 * 60 * 60 * 1000
  assert.equal(formatDuration(now - 3 * 60 * 60 * 1000, now), '3h')
  assert.equal(formatDuration(now - 26 * 60 * 60 * 1000, now), '1d')
  assert.equal(formatDuration(now + 60 * 60 * 1000, now), '0h')
  assert.equal(formatDuration(now, now), '0h')
})

test('链接 chip 排布：宽度未量出时全量展示，放不下时为 +N 预留', () => {
  assert.equal(fitLinkChips({
    availableWidth: 0,
    chipWidths: [50, 60],
    overflowWidth: 30,
    gap: 6,
  }), 2)
  assert.equal(fitLinkChips({
    availableWidth: 200,
    chipWidths: [50, 50, 50],
    overflowWidth: 30,
    gap: 6,
  }), 3)
  assert.equal(fitLinkChips({
    availableWidth: 120,
    chipWidths: [50, 50, 50],
    overflowWidth: 30,
    gap: 6,
  }), 1)
  assert.equal(fitLinkChips({
    availableWidth: 40,
    chipWidths: [50],
    overflowWidth: 30,
    gap: 6,
  }), 0)
  assert.equal(fitLinkChips({
    availableWidth: 200,
    chipWidths: [],
    overflowWidth: 30,
    gap: 6,
  }), 0)
})

test('链接 chip 排布：间距非法时全量展示，不藏链接', () => {
  assert.equal(fitLinkChips({
    availableWidth: 100,
    chipWidths: [50, 50],
    overflowWidth: 20,
    gap: Number.NaN,
  }), 2)
  assert.equal(fitLinkChips({
    availableWidth: 100,
    chipWidths: [50, 50],
    overflowWidth: 20,
    gap: -1,
  }), 2)
})

test('改卡结果只替换同 id 的那张，其余保持原引用', () => {
  const first = { id: 'c1', revision: 0, links: [] }
  const second = { id: 'c2', revision: 0, links: [] }
  const updated = { id: 'c2', revision: 1, links: [{ label: 'PR' }] }

  const merged = mergeCardUpdate([first, second], updated)
  assert.equal(merged[0], first)
  assert.equal(merged[1], updated)
  // 不是对象（宿主异常返回）时原样返回同一份列表，不把列表打坏
  const cards = [first, second]
  assert.equal(mergeCardUpdate(cards, undefined), cards)
  assert.equal(mergeCardUpdate(cards, null), cards)
})

test('保存期间切到另一张卡，旧卡结果不落到新卡', () => {
  const cardA = { id: 'c1', revision: 1, links: [] }
  const cardB = { id: 'c2', revision: 1, links: [] }
  const detailB = { card: cardB, anchor: { x: 1 } }
  const savedA = { id: 'c1', revision: 2, links: [{ label: 'PR' }] }

  // A 的保存响应晚到，浮层已经是 B：原样保留 B，连对象引用都不变
  const kept = mergeDetailCard(detailB, savedA)
  assert.equal(kept, detailB)
  assert.equal(kept.card.id, 'c2')

  // 浮层仍是 A 时才替换卡片，anchor 跟着保留
  const detailA = { card: cardA, anchor: { x: 2 } }
  const merged = mergeDetailCard(detailA, savedA)
  assert.notEqual(merged, detailA)
  assert.equal(merged.card, savedA)
  assert.equal(merged.anchor, detailA.anchor)

  // 浮层已经关掉
  assert.equal(mergeDetailCard(null, savedA), null)
})

test('轮询快照不覆盖版本更高的本地回填', () => {
  const local = { id: 'c1', revision: 3, links: [{ label: '刚保存的' }] }
  const fresh = { id: 'c2', revision: 0, links: [] }

  // 在途请求是保存之前发出的，晚到时带回的是旧版本
  const merged = mergeCardSnapshot([local], [{ id: 'c1', revision: 2, links: [] }, fresh])
  assert.equal(merged[0], local)
  assert.equal(merged[1], fresh)

  // 同版本以宿主快照为准：别处（leader）的改动照样能落到看板
  const equal = mergeCardSnapshot([local], [{ id: 'c1', revision: 3, links: [{ label: '别处改的' }] }])
  assert.equal(equal[0].links[0].label, '别处改的')
})

test('分类判据：非空字符串才显示，脏数据一律按未分类', () => {
  assert.equal(cardKind(card({ kind: '研发' })), '研发')
  assert.equal(cardKind(card({ kind: '  文档  ' })), '文档')
  // cards.json 可手改：null、数字、纯空白都不该在卡面上渲染出一块空标签
  assert.equal(cardKind(card({ kind: null })), null)
  assert.equal(cardKind(card({ kind: 42 })), null)
  assert.equal(cardKind(card({ kind: '   ' })), null)
  assert.equal(cardKind(card({})), null)
})

test('删除后从看板列表摘掉同 id 的卡，其余保持原引用', () => {
  const first = { id: 'c1', title: '一' }
  const second = { id: 'c2', title: '二' }
  const next = removeCardFromList([first, second], 'c1')
  assert.deepEqual(next, [second])
  assert.equal(next[0], second)
  // 非数组也不把列表打坏；删除请求不会把空 id 传到这里。
  assert.deepEqual(removeCardFromList(undefined, 'c1'), [])
  assert.deepEqual(removeCardFromList([first], 'missing'), [first])
})

test('详情与删除确认只跟着列表里还在的卡', () => {
  const first = { id: 'c1', title: '一' }
  const second = { id: 'c2', title: '二' }
  const detail = { card: first, anchor: { left: 1 } }

  // 卡还在：返回原引用，调用方不需要重建状态。
  const kept = reconcileBoardOverlays([first, second], detail, first)
  assert.equal(kept.detail, detail)
  assert.equal(kept.pendingDelete, first)

  // 轮询把列表清空（另一窗口删掉最后一张卡）：两个浮层一起收掉。空列表的提前
  // return 不渲染它们，状态留着会在下一张卡到达时把旧确认框重新弹出来。
  const emptied = reconcileBoardOverlays([], detail, first)
  assert.equal(emptied.detail, null)
  assert.equal(emptied.pendingDelete, null)

  // 列表里还有别的卡，但浮层指向的那张已经没了：只收掉指向它的那个。
  const missing = reconcileBoardOverlays([second], detail, first)
  assert.equal(missing.detail, null)
  assert.equal(missing.pendingDelete, null)
  const present = reconcileBoardOverlays([first], detail, second)
  assert.equal(present.detail, detail)
  assert.equal(present.pendingDelete, null)

  // 没有浮层时不去造新对象。
  assert.deepEqual(reconcileBoardOverlays([first], null, null), { detail: null, pendingDelete: null })
  assert.deepEqual(reconcileBoardOverlays(undefined, null, null), { detail: null, pendingDelete: null })
})

test('父子投影：直接子卡按编号升序，父卡同状态时子卡不占根行', () => {
  const parent = card({ id: 'p', number: 1 })
  const kids = [card({ id: 'c2', number: 3, parentId: 'p' }), card({ id: 'c1', number: 2, parentId: 'p' })]
  const map = childrenByParent([parent, ...kids])
  assert.deepEqual(map.get('p').map((item) => item.id), ['c1', 'c2'])
  const byId = new Map([[parent.id, parent], ...kids.map((item) => [item.id, item])])
  assert.equal(isRootCard(kids[0], byId), false)
  assert.equal(isRootCard(parent, byId), true)
})

test('父子投影：父卡不在可见列表时子卡提升为根卡', () => {
  const doneParent = card({ id: 'p', number: 1, status: 'done' })
  const activeChild = card({ id: 'c', number: 2, parentId: 'p' })
  const byId = new Map([['p', doneParent], ['c', activeChild]])
  assert.equal(isRootCard(activeChild, byId), true)

  const archivedChild = card({ id: 'c2', number: 3, parentId: 'missing' })
  assert.equal(isRootCard(archivedChild, byId), true)
  assert.equal(
    isRootCard(card({ id: 'c3', number: 6, status: 'archived', parentId: 'p' }), byId),
    true,
  )

  // active 父卡里的 done 子卡由父卡容器渲染（进度），不能再出现在 done 区
  const activeParent = card({ id: 'ap', number: 4, status: 'active' })
  const doneChild = card({ id: 'dc', number: 5, status: 'done', parentId: 'ap' })
  assert.equal(isRootCard(doneChild, new Map([['ap', activeParent], ['dc', doneChild]])), false)
})

test('父子投影：父卡信号由直接子卡聚合，全部 done 是 ready 而非 done', () => {
  const parent = card({ id: 'p' })
  const doneKid = card({ id: 'd', status: 'done', parentId: 'p' })
  const runKid = card({ id: 'r', parentId: 'p', slots: { dev: { sessionId: 's1' } } })
  const running = states([['s1', sessionState({ running: true })]])
  assert.equal(cardSignal(parent, running, [doneKid, runKid]), 'running')
  assert.equal(cardSignal(parent, new Map(), [doneKid]), 'ready')
  assert.equal(cardSignal(parent, new Map(), [doneKid, card({ id: 'a', parentId: 'p' })]), 'none')
  assert.equal(cardSignal(card({ id: 'p', status: 'done' }), new Map(), [doneKid]), 'none')
})

test('父子投影：父卡取 active 子卡里最差的信号，done 子卡不参与', () => {
  const parent = card({ id: 'p' })
  const waitingKid = card({ id: 'w', parentId: 'p', slots: { dev: { sessionId: 'w1' } } })
  const attentionKid = card({ id: 'a', parentId: 'p', slots: { dev: { sessionId: 'a1' } } })
  const doneKid = card({ id: 'd', status: 'done', parentId: 'p' })
  const sessionStates = states([
    ['w1', sessionState({ waiting: true })],
    ['a1', sessionState({ failed: true })],
  ])
  assert.equal(cardSignal(parent, sessionStates, [waitingKid, attentionKid, doneKid]), 'waiting')
  assert.equal(cardSignal(parent, new Map([['a1', sessionState({ failed: true })]]), [attentionKid, doneKid]), 'attention')
})

test('父子投影：active 卡排序用父卡的聚合信号', () => {
  const parent = card({ id: 'p', number: 1 })
  const runKid = card({ id: 'r', parentId: 'p', slots: { dev: { sessionId: 's1' } } })
  const idle = card({ id: 'i', number: 2 })
  const sessionStates = states([['s1', sessionState({ running: true })]])
  const sorted = sortActiveCards(
    [idle, parent],
    sessionStates,
    childrenByParent([parent, runKid]),
  )
  assert.deepEqual(sorted.map((item) => item.id), ['p', 'i'])
})

test('父子投影：父卡自己的槽位与直接子卡一起聚合', () => {
  const parent = card({ id: 'p', slots: { dev: { sessionId: 'own' } } })
  const doneKid = card({ id: 'd', status: 'done', parentId: 'p' })
  const runKid = card({ id: 'r', parentId: 'p', slots: { dev: { sessionId: 'kid' } } })

  // 子卡全 done：父卡自己的活跃状态优先；idle / unknown / none 回落 ready
  assert.equal(cardSignal(parent, states([['own', sessionState({ running: true })]]), [doneKid]), 'running')
  assert.equal(cardSignal(parent, states([['own', sessionState({ waiting: true })]]), [doneKid]), 'waiting')
  assert.equal(cardSignal(parent, states([['own', sessionState({ failed: true })]]), [doneKid]), 'attention')
  assert.equal(cardSignal(parent, states([['own', sessionState({})]]), [doneKid]), 'ready')
  assert.equal(cardSignal(parent, states([['own', sessionState({ running: false })]]), [doneKid]), 'ready')

  // 子卡未全 done：父卡与子卡取最差信号
  assert.equal(cardSignal(parent, states([['own', sessionState({})], ['kid', sessionState({ running: true })]]), [runKid]), 'running')
  assert.equal(cardSignal(parent, states([['own', sessionState({ waiting: true })], ['kid', sessionState({ running: true })]]), [runKid]), 'waiting')
})
