import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCardStore } from '../src/host/cards/store.js'

/**
 * 建一个临时 home 下的卡片存储。
 * @returns {Promise<{ store: object, home: string }>} 存储与 home 目录
 */
async function createStore() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-leader-agent-cards-'))
  return { store: createCardStore({ home }), home }
}

test('建卡分配编号，编号逐张递增且不复用', async () => {
  const { store, home } = await createStore()
  try {
    const first = await store.create({ title: '第一张' })
    const second = await store.create({ title: '第二张' })
    assert.equal(first.number, 1)
    assert.equal(second.number, 2)
    assert.equal(first.revision, 0)
    assert.equal(first.status, 'active')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('改卡递增内容版本，版本不符即冲突且不落盘', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '标题' })
    const updated = await store.update({ id: card.id, title: '新标题', expectedRevision: 0 })
    assert.equal(updated.revision, 1)
    assert.equal(updated.title, '新标题')
    await assert.rejects(
      () => store.update({ id: card.id, title: '再改', expectedRevision: 0 }),
      /版本冲突/,
    )
    const current = await store.get(card.id)
    assert.equal(current.title, '新标题')
    assert.equal(current.revision, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('状态流转：切 done 记 doneAt，回到 active 清除', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务' })
    const done = await store.update({ id: card.id, status: 'done' })
    assert.equal(done.status, 'done')
    assert.equal(typeof done.doneAt, 'number')
    const active = await store.update({ id: card.id, status: 'active' })
    assert.equal(active.status, 'active')
    assert.equal(active.doneAt, undefined)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('归档是终态，归档后不可再改', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务' })
    const archived = await store.update({ id: card.id, status: 'archived' })
    assert.equal(archived.status, 'archived')
    await assert.rejects(() => store.update({ id: card.id, title: '再改' }), /已归档/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('删卡从卡片库移除并返回被删卡片，编号不复用', async () => {
  const { store, home } = await createStore()
  try {
    await store.create({ title: '一' })
    const second = await store.create({ title: '二' })
    const removed = await store.remove({ id: second.id })
    assert.deepEqual(removed, second)
    assert.equal(await store.get(second.id), undefined)
    assert.deepEqual((await store.list()).map((card) => card.title), ['一'])

    // 编号是用户引用卡片的标识：删掉的 #2 不能分给下一张卡。
    const third = await store.create({ title: '三' })
    assert.equal(third.number, 3)
    assert.deepEqual((await store.list()).map((card) => card.number), [1, 3])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('删卡同步摘掉卡片上的槽位绑定索引', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({
      title: '带槽位',
      slots: { dev: { sessionId: 'worker-1' } },
    })
    assert.equal(store.slotIndex.has('worker-1'), true)
    await store.remove({ id: card.id })
    assert.equal(store.slotIndex.has('worker-1'), false)
    assert.deepEqual(await store.bindingsOf('worker-1'), [])
    assert.equal(store.cardIndex.has(card.id), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('删不存在的卡片返回 undefined，不落盘', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '还在' })
    const before = await readFile(join(home, 'dsh-leader-agent', 'cards.json'), 'utf8')
    assert.equal(await store.remove({ id: 'missing' }), undefined)
    assert.equal(await store.get(card.id) !== undefined, true)
    const after = await readFile(join(home, 'dsh-leader-agent', 'cards.json'), 'utf8')
    assert.equal(after, before)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('列表按编号升序，可按状态过滤', async () => {
  const { store, home } = await createStore()
  try {
    const first = await store.create({ title: '一' })
    await store.create({ title: '二' })
    await store.update({ id: first.id, status: 'done' })
    const all = await store.list()
    assert.deepEqual(all.map((card) => card.number), [1, 2])
    const done = await store.list({ status: 'done' })
    assert.equal(done.length, 1)
    assert.equal(done[0].number, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('改不存在的卡片报错', async () => {
  const { store, home } = await createStore()
  try {
    await assert.rejects(() => store.update({ id: 'nope', title: 'x' }), /卡片不存在/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('卡片库损坏时备份原文件并以空库继续', async () => {
  const { store, home } = await createStore()
  try {
    await store.create({ title: '一张' })
    await writeFile(store.file, '{ 坏掉的 json', 'utf8')
    const cards = await store.list()
    assert.deepEqual(cards, [])
    const raw = await readFile(store.file, 'utf8')
    assert.deepEqual(JSON.parse(raw).cards, [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('卡片库结构非法时按损坏处理：合法 JSON 但缺 cards 数组', async () => {
  const { store, home } = await createStore()
  try {
    await store.create({ title: '一张' })
    await writeFile(store.file, JSON.stringify({ version: 1, counter: 7 }), 'utf8')
    assert.deepEqual(await store.list(), [])
    assert.deepEqual(JSON.parse(await readFile(store.file, 'utf8')).cards, [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('改卡传非法状态时拒绝，不把坏状态写进卡片库', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '一张' })
    await assert.rejects(() => store.update({ id: card.id, status: 'doing' }), /卡片状态非法/)
    assert.equal((await store.list()).find((item) => item.id === card.id).status, 'active')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('并发建卡不丢卡、编号不重复', async () => {
  const { store, home } = await createStore()
  try {
    const created = await Promise.all(
      Array.from({ length: 5 }, (_, index) => store.create({ title: `卡 ${index}` })),
    )
    const numbers = created.map((card) => card.number).sort((a, b) => a - b)
    assert.deepEqual(numbers, [1, 2, 3, 4, 5])
    const cards = await store.list()
    assert.equal(cards.length, 5)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('counter 丢失或落后时以存量卡片的最大编号续号，不重号', async () => {
  const { store, home } = await createStore()
  try {
    await store.create({ title: '一' })
    await store.create({ title: '二' })
    const raw = JSON.parse(await readFile(store.file, 'utf8'))
    delete raw.counter
    await writeFile(store.file, JSON.stringify(raw), 'utf8')
    const third = await store.create({ title: '三' })
    assert.equal(third.number, 3)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('零字段更新不递增版本，也不刷新更新时间与落盘', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务' })
    const before = await readFile(store.file, 'utf8')
    const same = await store.update({ id: card.id })
    assert.equal(same.revision, 0)
    assert.equal(same.updatedAt, card.updatedAt)
    assert.equal(await readFile(store.file, 'utf8'), before)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('一次读盘按会话分组全部绑定，与逐个反查同口径', async () => {
  const { store, home } = await createStore()
  try {
    const first = await store.create({ title: '实现登录', slots: { dev: { sessionId: 's1' } } })
    const second = await store.create({ title: '审查登录', slots: { review: { sessionId: 's1' }, dev: { sessionId: 's2' } } })
    await store.create({ title: '没人挂' })

    const grouped = await store.bindingsBySession()
    assert.deepEqual([...grouped.keys()].sort(), ['s1', 's2'])
    assert.deepEqual(grouped.get('s1'), [
      { cardId: first.id, number: first.number, title: '实现登录', status: 'active', slot: 'dev' },
      { cardId: second.id, number: second.number, title: '审查登录', status: 'active', slot: 'review' },
    ])
    assert.deepEqual(grouped.get('s2'), [
      { cardId: second.id, number: second.number, title: '审查登录', status: 'active', slot: 'dev' },
    ])
    // 与逐个反查同口径：名册分类不能和投递门禁看到不同的绑定。
    assert.deepEqual(grouped.get('s1'), await store.bindingsOf('s1'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('按会话反查它挂在哪些卡上，带卡号、状态与槽位名', async () => {
  const { store, home } = await createStore()
  try {
    const first = await store.create({ title: '实现登录', slots: { dev: { sessionId: 's1' } } })
    const second = await store.create({ title: '审查登录', slots: { review: { sessionId: 's1' }, dev: { sessionId: 's2' } } })

    // 一个会话可以同时被多张卡绑到不同槽位：投递门禁要看到全部，不能只挑最新那张。
    assert.deepEqual(await store.bindingsOf('s1'), [
      { cardId: first.id, number: first.number, title: '实现登录', status: 'active', slot: 'dev' },
      { cardId: second.id, number: second.number, title: '审查登录', status: 'active', slot: 'review' },
    ])
    assert.deepEqual(await store.bindingsOf('s2'), [
      { cardId: second.id, number: second.number, title: '审查登录', status: 'active', slot: 'dev' },
    ])

    // 关闭第二张卡即释放执行者：s1 只剩第一张卡，s2 不再挂卡。
    await store.update({ id: second.id, status: 'done' })
    assert.deepEqual(await store.bindingsOf('s1'), [
      { cardId: first.id, number: first.number, title: '实现登录', status: 'active', slot: 'dev' },
    ])
    assert.deepEqual(await store.bindingsOf('s2'), [])
    assert.deepEqual(await store.bindingsOf('没挂卡的会话'), [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('状态没变不算内容更新，不递增版本', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务' })
    const same = await store.update({ id: card.id, status: 'active' })
    assert.equal(same.revision, 0)
    assert.equal(same.updatedAt, card.updatedAt)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('按项目列卡：无归属的存量卡不进任何项目', async () => {
  const { store, home } = await createStore()
  try {
    await store.create({ title: '项目一的卡', projectId: 'p1' })
    await store.create({ title: '项目二的卡', projectId: 'p2' })
    await store.create({ title: '存量卡' })
    const mine = await store.list({ projectId: 'p1' })
    assert.deepEqual(mine.map((card) => card.title), ['项目一的卡'])
    // 空串是「无归属」这一档：存量卡没有 projectId 字段，算在里头
    const orphan = await store.list({ projectId: '' })
    assert.deepEqual(orphan.map((card) => card.title), ['存量卡'])
    const all = await store.list()
    assert.equal(all.length, 3)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('改卡不改变归属：卡片始终留在建卡时的项目里', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务', projectId: 'p1' })
    const updated = await store.update({ id: card.id, title: '改了' })
    assert.equal(updated.projectId, 'p1')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('摘会话：删掉指向它的槽位，同卡其它槽位与其它卡不动', async () => {
  const { store, home } = await createStore()
  try {
    const bound = await store.create({
      title: '绑了两个槽位',
      slots: { builder: { sessionId: 's1' }, reviewer: { sessionId: 's2' } },
    })
    const other = await store.create({ title: '别的卡', slots: { builder: { sessionId: 's9' } } })
    await store.loadIndexes()

    const result = await store.detachSession('s1')
    assert.deepEqual(result, { cards: [bound.id], slots: 1 })

    const after = await store.get(bound.id)
    assert.deepEqual(after.slots, { reviewer: { sessionId: 's2' } })
    // 内容变了就要 bump 版本：否则别的会话拿着旧 revision 改卡会被误判成并发冲突。
    assert.equal(after.revision, 1)
    const untouched = await store.get(other.id)
    assert.deepEqual(untouched.slots, { builder: { sessionId: 's9' } })
    assert.equal(untouched.revision, 0)
    // 槽位反查索引必须同步：不然归档的会话下一轮 turn 仍会被注入角色。
    assert.equal(store.slotIndex.has('s1'), false)
    assert.equal(store.slotIndex.get('s2'), 'reviewer')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('摘会话：没有绑定时不改任何卡、不落盘', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '没绑槽位' })
    assert.deepEqual(await store.detachSession('s1'), { cards: [], slots: 0 })
    assert.equal((await store.get(card.id)).revision, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('归档卡片在归档时就释放槽位，摘会话时没有可摘的', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '已归档', slots: { builder: { sessionId: 's1' } } })
    await store.update({ id: card.id, status: 'archived' })
    await store.loadIndexes()

    const after = await store.get(card.id)
    assert.deepEqual(after.slots, {})
    assert.equal(after.status, 'archived')
    assert.equal(store.slotIndex.has('s1'), false)
    assert.equal(store.cardIndex.has('s1'), false)
    assert.deepEqual(await store.detachSession('s1'), { cards: [], slots: 0 })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('关闭卡片（done）释放槽位上的执行者，重新打开不会恢复绑定', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务', slots: { dev: { sessionId: 'worker-1' } } })
    assert.equal(store.slotIndex.get('worker-1'), 'dev')

    const done = await store.update({ id: card.id, status: 'done' })
    assert.deepEqual(done.slots, {})
    assert.equal(done.revision, 1)
    assert.equal(store.slotIndex.has('worker-1'), false)
    assert.equal(store.cardIndex.has('worker-1'), false)

    // 重新打开是新的工作周期，执行者要重新指派。
    const active = await store.update({ id: card.id, status: 'active' })
    assert.deepEqual(active.slots, {})
    assert.equal(store.slotIndex.has('worker-1'), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('关闭没绑槽位的卡片不额外递增版本', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务' })
    const done = await store.update({ id: card.id, status: 'done' })
    // 只有状态变化这一次 bump；清空本就不存在的 slots 不该再算一次内容变化。
    assert.equal(done.revision, 1)
    assert.equal(done.slots, undefined)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('addLinks 追加链接并保留原有条目', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({
      title: '任务',
      links: [{ id: 'issue', label: 'Issue', url: 'https://example.test/1' }],
    })
    const updated = await store.update({
      id: card.id,
      addLinks: [{ label: 'PR', url: 'https://example.test/pr/2' }],
    })
    assert.deepEqual(updated.links, [
      { id: 'issue', label: 'Issue', url: 'https://example.test/1' },
      { label: 'PR', url: 'https://example.test/pr/2' },
    ])
    assert.equal(updated.revision, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('addLinks 同 id 原位更新字段，不产生重复条目', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({
      title: '任务',
      links: [{ id: 'pr', label: 'PR', url: 'https://example.test/draft' }],
    })
    const updated = await store.update({
      id: card.id,
      addLinks: [{ id: 'pr', label: 'PR', url: 'https://example.test/pr/2', purpose: '交付' }],
    })
    assert.equal(updated.links.length, 1)
    assert.equal(updated.links[0].url, 'https://example.test/pr/2')
    assert.equal(updated.links[0].purpose, '交付')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('addLinks 没带 id 时按 label+url 去重，重复调用不长出重复链接', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务' })
    const link = { label: 'PR', url: 'https://example.test/pr/2' }
    await store.update({ id: card.id, addLinks: [link] })
    const again = await store.update({ id: card.id, addLinks: [link] })
    assert.equal(again.links.length, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('addLinks 与 links 互斥：同次传会覆盖别人刚写的链接，必须拒绝', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务' })
    await assert.rejects(
      () => store.update({
        id: card.id,
        links: [{ label: 'PR', url: 'https://example.test/pr/2' }],
        addLinks: [{ label: 'Issue', url: 'https://example.test/1' }],
      }),
      /不能同时传/,
    )
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('addLinks 没有实质变化时不递增版本', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务' })
    const added = await store.update({ id: card.id, addLinks: [{ label: 'PR' }] })
    const same = await store.update({ id: card.id, addLinks: [{ label: 'PR' }] })
    assert.equal(same.revision, added.revision)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('bindSlot 把槽位绑到指定会话并同步索引', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务' })
    const updated = await store.bindSlot({ cardId: card.id, slot: 'dev', sessionId: 'worker-1' })
    assert.deepEqual(updated.slots, { dev: { sessionId: 'worker-1' } })
    assert.equal(updated.revision, 1)
    assert.equal(store.slotIndex.get('worker-1'), 'dev')
    assert.equal(store.cardIndex.get('worker-1')[0].cardId, card.id)
    // 幂等：同一个会话再绑一次不改版本。
    const again = await store.bindSlot({ cardId: card.id, slot: 'dev', sessionId: 'worker-1' })
    assert.equal(again.revision, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('bindSlot 拒绝顶替已绑到别的会话的槽位', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务', slots: { dev: { sessionId: 'worker-1' } } })
    await assert.rejects(
      () => store.bindSlot({ cardId: card.id, slot: 'dev', sessionId: 'worker-2' }),
      /已绑到会话 worker-1/,
    )
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('bindSlot 拒绝已关闭（done）的卡，不静默跳过', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务', slots: { dev: { sessionId: 'worker-old' } } })
    await store.update({ id: card.id, status: 'done' })

    // 关闭即释放执行者：再绑上去会让门禁（按 active 过滤）看不见它，cardIndex
    // 却照旧给会话注入卡片事实。
    await assert.rejects(
      () => store.bindSlot({ cardId: card.id, slot: 'dev', sessionId: 'worker-new' }),
      /已关闭（done）/,
    )
    const after = await store.get(card.id)
    assert.deepEqual(after.slots, {})
    assert.equal(store.slotIndex.has('worker-new'), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('bindSlot 拒绝已归档的卡', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务' })
    await store.update({ id: card.id, status: 'archived' })

    await assert.rejects(
      () => store.bindSlot({ cardId: card.id, slot: 'dev', sessionId: 'worker-new' }),
      /已归档/,
    )
    assert.deepEqual((await store.get(card.id)).slots, undefined)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('整卡替换 slots 同样拒绝 done 卡，但允许同次重开再绑', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务' })
    await store.update({ id: card.id, status: 'done' })

    // 写 slots 的另一条路径，同样不能绕过「关闭即释放」。
    await assert.rejects(
      () => store.update({ id: card.id, slots: { dev: { sessionId: 'worker-new' } } }),
      /已关闭（done）/,
    )
    // 同一次把状态改回 active 是新的显式指派，允许。
    const reopened = await store.update({
      id: card.id,
      status: 'active',
      slots: { dev: { sessionId: 'worker-new' } },
    })
    assert.equal(reopened.status, 'active')
    assert.deepEqual(reopened.slots, { dev: { sessionId: 'worker-new' } })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('卡片事实索引随建卡、改卡、摘绑定同步', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({
      title: '任务',
      spec: '第一版规格',
      slots: { dev: { sessionId: 'worker-1' } },
    })
    const before = store.cardIndex.get('worker-1')
    assert.equal(before[0].spec, '第一版规格')
    assert.equal(before[0].revision, 0)

    await store.update({ id: card.id, spec: '第二版规格', addLinks: [{ label: 'PR' }] })
    const after = store.cardIndex.get('worker-1')
    assert.equal(after[0].spec, '第二版规格')
    assert.equal(after[0].revision, 1)
    assert.deepEqual(after[0].links, [{ label: 'PR' }])

    await store.detachSession('worker-1')
    assert.equal(store.cardIndex.has('worker-1'), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('分类落盘：建卡写入，改卡可换可清，清除后字段消失', async () => {
  const { store, home } = await createStore()
  try {
    const card = await store.create({ title: '任务', kind: '研发' })
    assert.equal(card.kind, '研发')

    const changed = await store.update({ id: card.id, kind: '文档' })
    assert.equal(changed.kind, '文档')

    // 幂等：同一个分类再写一次不是内容更新，不递增版本（否则会作废别人持有的 expectedRevision）
    const same = await store.update({ id: card.id, kind: '文档' })
    assert.equal(same.revision, changed.revision)

    // 空串是显式清除：字段从落盘对象里消失，不留一个空字符串冒充分类
    const cleared = await store.update({ id: card.id, kind: '' })
    assert.equal('kind' in cleared, false)

    // 不传 kind 的改卡不动分类：清除之后仍然没有
    const renamed = await store.update({ id: card.id, title: '新标题' })
    assert.equal('kind' in renamed, false)
    assert.equal(renamed.title, '新标题')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('父子卡：建子卡落 parentId，子卡列表反向派生', async () => {
  const { store, home } = await createStore()
  try {
    const parent = await store.create({ title: '父任务', projectId: 'p1' })
    const child = await store.create({ title: '子任务', parentId: parent.id, projectId: 'p1' })
    assert.equal(child.parentId, parent.id)
    const all = await store.list({ projectId: 'p1' })
    assert.deepEqual(all.filter((card) => card.parentId === parent.id).map((card) => card.number), [2])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('父子卡：父卡引用校验覆盖自引用、不存在、跨项目与一层', async () => {
  const { store, home } = await createStore()
  try {
    const parent = await store.create({ title: '父', projectId: 'p1' })
    const other = await store.create({ title: '别项目', projectId: 'p2' })
    const child = await store.create({ title: '子', parentId: parent.id, projectId: 'p1' })
    await assert.rejects(
      () => store.update({ id: parent.id, parentId: parent.id }),
      /不能作为自己的父卡/,
    )
    await assert.rejects(
      () => store.create({ title: 'x', parentId: 'missing', projectId: 'p1' }),
      /父卡不存在/,
    )
    await assert.rejects(
      () => store.create({ title: 'x', parentId: other.id, projectId: 'p1' }),
      /父卡必须属于同一项目/,
    )
    // 子卡本身不能再当父卡：只支持一层
    await assert.rejects(
      () => store.create({ title: '孙', parentId: child.id, projectId: 'p1' }),
      /只支持一层子任务/,
    )
    // 已有子卡的父卡不能再挂到别的卡下
    const sameProjectOther = await store.create({ title: '同项目另一张', projectId: 'p1' })
    await assert.rejects(
      () => store.update({ id: parent.id, parentId: sameProjectOther.id }),
      /只支持一层子任务/,
    )
    // 存量环：A→B 后再把 A 挂到 B
    const second = await store.create({ title: '第二父', projectId: 'p1' })
    const secondChild = await store.create({ title: '第二子', parentId: second.id, projectId: 'p1' })
    await assert.rejects(
      () => store.update({ id: second.id, parentId: secondChild.id }),
      /父子关系成环/,
    )

    // 与 candyapp 一致：父卡自身状态不阻断挂子卡（done / archived 父卡都允许）
    const doneParent = await store.create({ title: '已完成父卡', projectId: 'p1' })
    await store.update({ id: doneParent.id, status: 'done' })
    const underDone = await store.create({ title: '已完成父卡下的子卡', parentId: doneParent.id, projectId: 'p1' })
    assert.equal(underDone.parentId, doneParent.id)
    const archivedParent = await store.create({ title: '归档父卡', projectId: 'p1' })
    await store.update({ id: archivedParent.id, status: 'archived' })
    const underArchived = await store.create({ title: '归档父卡下的子卡', parentId: archivedParent.id, projectId: 'p1' })
    assert.equal(underArchived.parentId, archivedParent.id)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('父子卡：先绑执行者后挂子卡允许，但含子卡的父卡不能再新绑槽位', async () => {
  const { store, home } = await createStore()
  try {
    // 与 candyapp 的 assertCardAcceptsSlot 同口径：只在「往已含子卡的卡上绑槽位」
    // 时拒绝；先绑槽位、后挂子卡的卡允许存在。
    const bound = await store.create({ title: '已派工', slots: { dev: { sessionId: 's1' } } })
    const child = await store.create({ title: '子', parentId: bound.id })
    assert.equal(child.parentId, bound.id)

    const parent = await store.create({ title: '父' })
    await store.create({ title: '子', parentId: parent.id })
    await assert.rejects(
      () => store.bindSlot({ cardId: parent.id, slot: 'dev', sessionId: 's2' }),
      /父卡是聚合容器、不直接派工/,
    )
    await assert.rejects(
      () => store.update({ id: parent.id, slots: { dev: { sessionId: 's3' } } }),
      /父卡是聚合容器、不直接派工/,
    )

    // 先绑卡再挂子卡：与 candyapp 一致，不阻断
    const lateParent = await store.create({ title: '晚父', slots: { dev: { sessionId: 's4' } } })
    const lateChild = await store.create({ title: '晚子', parentId: lateParent.id })
    assert.equal(lateChild.parentId, lateParent.id)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('父子卡：parentId 三态，设置与解除都计入内容版本', async () => {
  const { store, home } = await createStore()
  try {
    const parent = await store.create({ title: '父' })
    const card = await store.create({ title: '卡' })
    const attached = await store.update({ id: card.id, parentId: parent.id })
    assert.equal(attached.parentId, parent.id)
    assert.equal(attached.revision, 1)

    const detached = await store.update({ id: card.id, parentId: null })
    assert.equal('parentId' in detached, false)
    assert.equal(detached.revision, 2)

    await assert.rejects(
      () => store.update({ id: card.id, parentId: 42 }),
      /parentId 必须是非空字符串或 null/,
    )
    await assert.rejects(
      () => store.update({ id: card.id, parentId: '  ' }),
      /parentId 必须是非空字符串或 null/,
    )
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('父子卡：全部直接子卡 done 才允许完成父卡，归档子卡同样阻塞', async () => {
  const { store, home } = await createStore()
  try {
    const parent = await store.create({ title: '父' })
    const first = await store.create({ title: '子一', parentId: parent.id })
    const second = await store.create({ title: '子二', parentId: parent.id })
    await assert.rejects(
      () => store.update({ id: parent.id, status: 'done' }),
      /还有 2 张直接子卡未完成：#2、#3/,
    )

    await store.update({ id: first.id, status: 'done' })
    await store.update({ id: second.id, status: 'archived' })
    await assert.rejects(
      () => store.update({ id: parent.id, status: 'done' }),
      /还有 1 张直接子卡未完成：#3/,
    )

    // 归档子卡是终态，不能改成 done；删掉它才能完成父卡
    await store.remove({ id: second.id })
    const done = await store.update({ id: parent.id, status: 'done' })
    assert.equal(done.status, 'done')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('父子卡：done 父卡下的子卡可以单独重开，父子关系保留', async () => {
  const { store, home } = await createStore()
  try {
    const parent = await store.create({ title: '父' })
    const child = await store.create({ title: '子', parentId: parent.id })
    await store.update({ id: child.id, status: 'done' })
    await store.update({ id: parent.id, status: 'done' })

    // candyapp 不拦子卡单独重开：看板投影会把 active 子卡提升为根卡
    const reopened = await store.update({ id: child.id, status: 'active' })
    assert.equal(reopened.status, 'active')
    assert.equal(reopened.parentId, parent.id)

    const detached = await store.update({ id: child.id, parentId: null })
    assert.equal('parentId' in detached, false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('父子卡：归档只约束完成门禁，不级联归档子卡', async () => {
  const { store, home } = await createStore()
  try {
    const activeParent = await store.create({ title: '活动父' })
    const activeChild = await store.create({ title: '活动子', parentId: activeParent.id })
    const archivedParent = await store.update({ id: activeParent.id, status: 'archived' })
    assert.equal(archivedParent.status, 'archived')
    const childAfterParentArchive = await store.get(activeChild.id)
    assert.equal(childAfterParentArchive.status, 'active')
    assert.equal(childAfterParentArchive.parentId, activeParent.id)

    const doneParent = await store.create({ title: '完成父' })
    const doneChild = await store.create({ title: '完成子', parentId: doneParent.id })
    await store.update({ id: doneChild.id, status: 'done' })
    await store.update({ id: doneParent.id, status: 'done' })
    assert.equal((await store.update({ id: doneChild.id, status: 'archived' })).status, 'archived')
    assert.equal((await store.get(doneParent.id)).status, 'done')
    assert.equal((await store.update({ id: doneParent.id, status: 'archived' })).status, 'archived')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('父子卡：含直接子卡的父卡不能删除，先删子卡后放行', async () => {
  const { store, home } = await createStore()
  try {
    const parent = await store.create({ title: '父' })
    const child = await store.create({ title: '子', parentId: parent.id })
    await assert.rejects(
      () => store.remove({ id: parent.id }),
      /卡片含 1 张直接子卡，请先删除或移动子卡/,
    )
    await store.remove({ id: child.id })
    assert.equal((await store.remove({ id: parent.id })).id, parent.id)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('父子卡：卡片事实索引带直接父卡与直接子卡摘要', async () => {
  const { store, home } = await createStore()
  try {
    // 存量盘上可能已有「父卡绑了执行者且有子卡」的坏状态；索引读取要如实带出
    // 父子摘要，提示词才能告诉会话它挂在哪张父卡下、还有哪些子卡没完成。
    await mkdir(store.directory, { recursive: true })
    await writeFile(store.file, JSON.stringify({
      version: 1,
      counter: 2,
      cards: [
        {
          id: 'parent',
          number: 1,
          revision: 1,
          title: '父',
          status: 'active',
          slots: { review: { sessionId: 'reviewer' } },
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'child',
          number: 2,
          revision: 1,
          title: '子',
          status: 'active',
          parentId: 'parent',
          slots: { dev: { sessionId: 'worker' } },
          createdAt: 2,
          updatedAt: 2,
        },
      ],
    }))
    await store.loadIndexes()

    const parentFacts = store.cardIndex.get('reviewer')
    assert.equal(parentFacts[0].children[0].cardId, 'child')
    assert.equal(parentFacts[0].children[0].number, 2)

    const childFacts = store.cardIndex.get('worker')
    assert.equal(childFacts[0].parent.cardId, 'parent')
    assert.equal(childFacts[0].parent.title, '父')
    assert.deepEqual(childFacts[0].children, [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('父子卡：只给子卡绑槽位时父卡不进入事实索引', async () => {
  const { store, home } = await createStore()
  try {
    const parent = await store.create({ title: '父', projectId: 'p1' })
    const child = await store.create({ title: '子', parentId: parent.id, projectId: 'p1' })
    await store.bindSlot({ cardId: child.id, slot: 'dev', sessionId: 'worker-1' })

    // 只给子卡绑槽位时，cardIndex 里只有子卡会话；子卡事实带父卡摘要。
    assert.equal(store.cardIndex.size, 1)
    const childFacts = store.cardIndex.get('worker-1')
    assert.equal(childFacts[0].parent.cardId, parent.id)
    assert.deepEqual(childFacts[0].children, [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})


test('父子卡：先绑槽位后挂子卡的父卡进入事实索引并带子卡列表', async () => {
  const { store, home } = await createStore()
  try {
    const parent = await store.create({ title: '父', slots: { review: { sessionId: 'reviewer' } } })
    const child = await store.create({ title: '子', parentId: parent.id, slots: { dev: { sessionId: 'worker' } } })

    const parentFacts = store.cardIndex.get('reviewer')
    assert.equal(parentFacts[0].children[0].cardId, child.id)
    assert.deepEqual(parentFacts[0].parent, undefined)
    assert.equal(store.cardIndex.get('worker')[0].parent.cardId, parent.id)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
