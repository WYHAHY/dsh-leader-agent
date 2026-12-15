import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createCanonicalizer, groupSessionsByProject, orderSessionsByLastUsed } from '../src/host/projects/session-index.js'
import { createProjectStore } from '../src/host/projects/store.js'
import { createProjectService } from '../src/host/projects/service.js'
import { createWorkerRegistry } from '../src/host/worker-registry.js'
import { cleanupTempDirs, makeTempDir } from './helpers/temp-dir.js'

after(cleanupTempDirs)

/**
 * 造一套临时 home 与项目目录。
 * @returns {Promise<{ home: string, workspace: string }>} 路径
 */
async function makeWorkspace() {
  const home = await makeTempDir('dsh-leader-agent-index-')
  const workspace = await makeTempDir('dsh-leader-agent-dir-')
  return { home, workspace }
}

/**
 * 造一个按映射返回归一路径的假归一器。
 * @param {Record<string, string>} mapping - 原始路径到归一路径
 * @returns {(path: string) => Promise<string>} 归一器
 */
function createFakeCanonicalizer(mapping) {
  return async (path) => mapping[path] ?? path
}

/**
 * 造一个按调用方 id 建会话的替身。
 *
 * 与真实实现同一个契约：leader 身份在建会话之前就登记了，所以必须原样用传入的
 * id。id 记在 `ids` 里，供 `sessionQuery` 的会话列表引用。
 *
 * @returns {((directory: string, sessionId: string) => Promise<string>) & { ids: string[] }} 替身
 */
function createSessionFactory() {
  const ids = []
  const factory = async (directory, sessionId) => {
    ids.push(sessionId)
    return { sessionId }
  }
  factory.ids = ids
  return factory
}

test('worker 会话 cwd 等于项目目录时归属该项目', async () => {
  const grouped = await groupSessionsByProject({
    projects: [{ id: 'p1', directory: '/repo' }],
    sessions: [{ id: 's1', cwd: '/repo' }],
    canonicalize: createFakeCanonicalizer({}),
    isWorkerSession: () => true,
  })
  assert.deepEqual(grouped.get('p1'), ['s1'])
})

test('非 worker 会话不归属项目', async () => {
  // leader 会话的入口在项目行上，用户在项目目录里手动开的会话也不属于项目编排。
  const grouped = await groupSessionsByProject({
    projects: [{ id: 'p1', directory: '/repo' }],
    sessions: [
      { id: 'leader', cwd: '/repo' },
      { id: 'manual', cwd: '/repo' },
    ],
    canonicalize: createFakeCanonicalizer({}),
    isWorkerSession: () => false,
  })
  assert.equal(grouped.has('p1'), false)
})

test('同一物理目录的两种写法归到同一个项目', async () => {
  // macOS 的 /tmp 是 /private/tmp 的符号链接，两种写法指向同一目录
  const grouped = await groupSessionsByProject({
    projects: [{ id: 'p1', directory: '/tmp/demo' }],
    sessions: [
      { id: 'worker-a', cwd: '/tmp/demo' },
      { id: 'worker-b', cwd: '/private/tmp/demo' },
    ],
    canonicalize: createFakeCanonicalizer({
      '/tmp/demo': '/private/tmp/demo',
      '/private/tmp/demo': '/private/tmp/demo',
    }),
    isWorkerSession: () => true,
  })
  assert.deepEqual(grouped.get('p1'), ['worker-a', 'worker-b'])
})

test('子目录里的会话不归属项目', async () => {
  const grouped = await groupSessionsByProject({
    projects: [{ id: 'p1', directory: '/repo' }],
    sessions: [{ id: 's1', cwd: '/repo/sub' }],
    canonicalize: createFakeCanonicalizer({}),
    isWorkerSession: () => true,
  })
  assert.equal(grouped.has('p1'), false)
})

test('没有 cwd 的会话不归属任何项目', async () => {
  const grouped = await groupSessionsByProject({
    projects: [{ id: 'p1', directory: '/repo' }],
    sessions: [{ id: 's1' }],
    canonicalize: createFakeCanonicalizer({}),
    isWorkerSession: () => true,
  })
  assert.equal(grouped.has('p1'), false)
})

test('两个项目指向同一目录时先注册的那个持有会话', async () => {
  const grouped = await groupSessionsByProject({
    projects: [
      { id: 'p1', directory: '/repo' },
      { id: 'p2', directory: '/repo' },
    ],
    sessions: [{ id: 's1', cwd: '/repo' }],
    canonicalize: createFakeCanonicalizer({}),
    isWorkerSession: () => true,
  })
  assert.deepEqual(grouped.get('p1'), ['s1'])
  assert.equal(grouped.has('p2'), false)
})

test('归一器对同一路径只解析一次', async () => {
  let calls = 0
  const canonicalize = createCanonicalizer(async (path) => {
    calls += 1
    return path
  })
  await canonicalize('/repo')
  await canonicalize('/repo')
  assert.equal(calls, 1)
})

test('归一器在路径解析失败时回落原路径', async () => {
  const canonicalize = createCanonicalizer(async () => {
    throw new Error('路径不存在')
  })
  assert.equal(await canonicalize('/gone'), '/gone')
})

test('服务按项目聚合会话', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  const query = {
    listSessions: async () => [
      { header: { id: factory.ids[0], cwd: workspace } },
      { header: { id: 'session-worker', cwd: workspace, origin: 'subagent' } },
      { header: { id: 'session-elsewhere', cwd: join(workspace, '..'), origin: 'subagent' } },
    ],
  }
  const service = createProjectService({
    store,
    ctx: { get: (key) => (key === 'sessionQuery' ? query : undefined) },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: (id) => id === 'session-worker',
  })
  const project = await service.create({ directory: workspace, name: 'alpha' })

  const grouped = await service.sessionsByProject()
  // 保住判别力：会话没建成就拿不到 id，listSessions 里的 leader 条目会变成 undefined
  // 而被过滤掉，用例照样绿
  assert.equal(factory.ids.length, 1)
  assert.equal(grouped.length, 1)
  assert.equal(grouped[0].projectId, project.id)
  assert.deepEqual(grouped[0].sessionIds, ['session-worker'])
})

test('服务在没有 sessionQuery 时返回空映射', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const service = createProjectService({
    store,
    ctx: { get: () => undefined },
    createLeaderSession: createSessionFactory(),
    sessionExists: async () => true,
    isWorkerSession: () => true,
  })
  await service.create({ directory: workspace, name: 'alpha' })
  assert.deepEqual(await service.sessionsByProject(), [])
})

test('真实符号链接目录按 realpath 归一后归属同一项目', async (t) => {
  const { home, workspace } = await makeWorkspace()
  const link = join(home, 'link-to-workspace')
  // Windows 上建目录符号链接要开发者模式或管理员权限，受限 token 下是 EPERM/EACCES；
  // 那是环境限制，不是被测逻辑失败。
  try {
    await symlink(workspace, link)
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error
    t.skip(`本机建不了目录符号链接（${error.code}），跳过 realpath 归一验证`)
    return
  }
  const canonical = await realpath(workspace)

  const store = createProjectStore({ home })
  const service = createProjectService({
    store,
    ctx: {
      get: (key) => (key === 'sessionQuery'
        ? {
            listSessions: async () => [
              { header: { id: 'via-real', cwd: canonical } },
              { header: { id: 'via-link', cwd: link } },
            ],
          }
        : undefined),
    },
    createLeaderSession: createSessionFactory(),
    sessionExists: async () => true,
    isWorkerSession: () => true,
  })
  const project = await service.create({ directory: link, name: 'alpha' })

  const grouped = await service.sessionsByProject()
  assert.equal(grouped.length, 1)
  assert.equal(grouped[0].projectId, project.id)
  assert.deepEqual(grouped[0].sessionIds.sort(), ['via-link', 'via-real'])
})

test('项目目录下新建的子目录不改变归属', async () => {
  const { home, workspace } = await makeWorkspace()
  await mkdir(join(workspace, 'nested'), { recursive: true })
  const store = createProjectStore({ home })
  const service = createProjectService({
    store,
    ctx: {
      get: (key) => (key === 'sessionQuery'
        ? { listSessions: async () => [{ header: { id: 's1', cwd: join(workspace, 'nested') } }] }
        : undefined),
    },
    createLeaderSession: createSessionFactory(),
    sessionExists: async () => true,
    isWorkerSession: () => true,
  })
  await service.create({ directory: workspace, name: 'alpha' })

  assert.deepEqual(await service.sessionsByProject(), [])
})

test('给了 worker 判定时按判定收会话，不看会话头的 origin', async () => {
  // worker 现在是普通根会话，会话头没有 origin 标记，只能按登记判定。
  const grouped = await groupSessionsByProject({
    projects: [{ id: 'p1', directory: '/repo' }],
    sessions: [
      { id: 'worker-root', cwd: '/repo' },
      { id: 'subagent-legacy', cwd: '/repo', origin: 'subagent' },
    ],
    canonicalize: createFakeCanonicalizer({}),
    isWorkerSession: (id) => id === 'worker-root',
  })
  assert.deepEqual(grouped.get('p1'), ['worker-root'])
})

test('服务把 worker 判定透传给分组', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  const service = createProjectService({
    store,
    ctx: {
      get: (key) => (key === 'sessionQuery'
        ? {
            listSessions: async () => [
              { header: { id: factory.ids[0], cwd: workspace } },
              { header: { id: 'worker-root', cwd: workspace } },
            ],
          }
        : undefined),
    },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: (id) => id === 'worker-root',
  })
  const project = await service.create({ directory: workspace, name: 'alpha' })

  const grouped = await service.sessionsByProject()
  assert.equal(factory.ids.length, 1)
  assert.deepEqual(grouped, [{ projectId: project.id, sessionIds: ['worker-root'] }])
})

test('换下的 leader 列在项目下，与 worker 同列', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  const sessions = []
  const service = createProjectService({
    store,
    ctx: {
      get: (key) => (key === 'sessionQuery'
        ? { listSessions: async () => sessions.map((id) => ({ header: { id, cwd: workspace } })) }
        : undefined),
    },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: (id) => id === 'worker-root',
  })
  const project = await service.create({ directory: workspace, name: 'alpha' })
  sessions.push(factory.ids[0], 'worker-root')
  const updated = await service.replaceLeader(project.id)
  sessions.push(updated.leaderSessionId)

  const grouped = await service.sessionsByProject()
  // 当前 leader 仍不列（入口在项目行上），换下的那个跟着 worker 走
  assert.deepEqual(grouped, [{
    projectId: project.id,
    sessionIds: ['worker-root', factory.ids[0]],
  }])
})

test('worker 会话按最后使用时间倒序排，没有时间时保持原顺序', () => {
  const ids = ['worker-old', 'worker-new', 'worker-mid', 'worker-unknown']
  const at = new Map([['worker-old', 10], ['worker-new', 30], ['worker-mid', 20]])
  assert.deepEqual(
    orderSessionsByLastUsed(ids, at),
    ['worker-new', 'worker-mid', 'worker-old', 'worker-unknown'],
  )
  // 登记表读不到或没有这条记录时不能把列表打乱：稳定排序保持会话库顺序。
  assert.deepEqual(orderSessionsByLastUsed(ids, new Map()), ids)
  // 非数字时间按 0 处理，不让 NaN 污染比较结果。
  assert.deepEqual(
    orderSessionsByLastUsed(['worker-a', 'worker-b'], new Map([['worker-a', 'oops'], ['worker-b', 5]])),
    ['worker-b', 'worker-a'],
  )
  // 相同时间保持会话库里的相对顺序：每次重取不能因为排序实现换成不稳定排序而换位。
  assert.deepEqual(
    orderSessionsByLastUsed(
      ['first', 'second', 'third', 'fourth'],
      new Map([['first', 7], ['second', 9], ['third', 7], ['fourth', 9]]),
    ),
    ['second', 'fourth', 'first', 'third'],
  )
})

test('服务按 lastUsedAt 倒序列出 worker，退役 leader 接在后面', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  const sessions = []
  const service = createProjectService({
    store,
    ctx: {
      get: (key) => (key === 'sessionQuery'
        ? { listSessions: async () => sessions.map((id) => ({ header: { id, cwd: workspace } })) }
        : undefined),
    },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: (id) => id.startsWith('worker-'),
    // 会话库顺序是 worker-old → worker-new；最近使用时间反过来，排序必须按时间。
    workerLastUsedAt: async () => new Map([['worker-old', 100], ['worker-new', 300]]),
  })
  const project = await service.create({ directory: workspace, name: 'alpha' })
  sessions.push(factory.ids[0], 'worker-old', 'worker-new')
  const updated = await service.replaceLeader(project.id)
  sessions.push(updated.leaderSessionId)

  assert.deepEqual(await service.sessionsByProject(), [{
    projectId: project.id,
    sessionIds: ['worker-new', 'worker-old', factory.ids[0]],
  }])
})

test('服务没注入 workerLastUsedAt 时保持会话库顺序', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  const sessions = []
  const service = createProjectService({
    store,
    ctx: {
      get: (key) => (key === 'sessionQuery'
        ? { listSessions: async () => sessions.map((id) => ({ header: { id, cwd: workspace } })) }
        : undefined),
    },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: (id) => id.startsWith('worker-'),
  })
  const project = await service.create({ directory: workspace, name: 'alpha' })
  sessions.push(factory.ids[0], 'worker-old', 'worker-new')

  // 可选注入缺失时行为与改动前一致：不排序、不报错。
  assert.deepEqual(await service.sessionsByProject(), [{
    projectId: project.id,
    sessionIds: ['worker-old', 'worker-new'],
  }])
})

test('连续换 leader：退役列表只增不重，当前 leader 不在其中', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  const service = createProjectService({
    store,
    ctx: { get: () => undefined },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: () => false,
  })
  const project = await service.create({ directory: workspace, name: 'alpha' })
  await service.replaceLeader(project.id)
  const updated = await service.replaceLeader(project.id)

  assert.deepEqual(updated.retiredLeaderSessionIds, factory.ids.slice(0, 2))
  assert.equal(updated.leaderSessionId, factory.ids[2])
  assert.equal(updated.retiredLeaderSessionIds.includes(updated.leaderSessionId), false)
})

test('退役会话已从会话库消失时不再列出', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  let sessions = []
  const service = createProjectService({
    store,
    ctx: {
      get: (key) => (key === 'sessionQuery'
        ? { listSessions: async () => sessions.map((id) => ({ header: { id, cwd: workspace } })) }
        : undefined),
    },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: () => false,
  })
  const project = await service.create({ directory: workspace, name: 'alpha' })
  const updated = await service.replaceLeader(project.id)
  // 退役那条的会话记录被宿主清掉了，只剩当前 leader
  sessions = [updated.leaderSessionId]

  assert.deepEqual(await service.sessionsByProject(), [])
})

test('同一目录下两个项目按派工的 leader 分开 worker', async () => {
  // 目录判据在这里只能判给先注册的项目——两个项目的 worker 都跑在同一个目录里，
  // 只有登记表的父会话指针分得清谁派了谁。
  const grouped = await groupSessionsByProject({
    projects: [
      { id: 'p1', directory: '/repo', leaderSessionId: 'leader-1' },
      { id: 'p2', directory: '/repo', leaderSessionId: 'leader-2' },
    ],
    sessions: [
      { id: 'worker-1', cwd: '/repo' },
      { id: 'worker-2', cwd: '/repo' },
    ],
    canonicalize: createFakeCanonicalizer({}),
    isWorkerSession: () => true,
    workerParents: new Map([['worker-1', 'leader-1'], ['worker-2', 'leader-2']]),
  })
  assert.deepEqual(grouped.get('p1'), ['worker-1'])
  assert.deepEqual(grouped.get('p2'), ['worker-2'])
})

test('父会话是退役 leader 时仍归该项目', async () => {
  // 换 leader 之前派出去的工仍属这个项目；改绑动作没跑完时父会话还指着退役者。
  const grouped = await groupSessionsByProject({
    projects: [{
      id: 'p1',
      directory: '/repo',
      leaderSessionId: 'leader-new',
      retiredLeaderSessionIds: ['leader-old'],
    }],
    sessions: [{ id: 'worker-1', cwd: '/repo' }],
    canonicalize: createFakeCanonicalizer({}),
    isWorkerSession: () => true,
    workerParents: new Map([['worker-1', 'leader-old']]),
  })
  assert.deepEqual(grouped.get('p1'), ['worker-1'])
})

test('父会话不属于任何项目时按目录兜底', async () => {
  // 登记表里有记录但父会话已不在任何项目上（项目被删后重建等）：目录仍能兜住归属。
  const grouped = await groupSessionsByProject({
    projects: [{ id: 'p1', directory: '/repo', leaderSessionId: 'leader-1' }],
    sessions: [{ id: 'worker-1', cwd: '/repo' }],
    canonicalize: createFakeCanonicalizer({}),
    isWorkerSession: () => true,
    workerParents: new Map([['worker-1', 'leader-gone']]),
  })
  assert.deepEqual(grouped.get('p1'), ['worker-1'])
})

test('服务按父会话把同一目录下的两个项目分开', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  const sessions = []
  const service = createProjectService({
    store,
    ctx: {
      get: (key) => (key === 'sessionQuery'
        ? { listSessions: async () => sessions.map((id) => ({ header: { id, cwd: workspace } })) }
        : undefined),
    },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: (id) => id.startsWith('worker-'),
    workerParents: async () => new Map([
      ['worker-alpha', factory.ids[0]],
      ['worker-beta', factory.ids[1]],
    ]),
  })
  const alpha = await service.create({ directory: workspace, name: 'alpha' })
  const beta = await service.create({ directory: workspace, name: 'beta' })
  sessions.push(factory.ids[0], factory.ids[1], 'worker-alpha', 'worker-beta')

  assert.deepEqual(await service.sessionsByProject(), [
    { projectId: alpha.id, sessionIds: ['worker-alpha'] },
    { projectId: beta.id, sessionIds: ['worker-beta'] },
  ])
})

test('worker 卡片按派它的项目解析归属，不看目录', async () => {
  // 建卡时按调用方会话判项目：同目录两个项目，worker 必须落到派它的那个。
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  const service = createProjectService({
    store,
    ctx: { get: () => undefined },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: (id) => id.startsWith('worker-'),
    workerParents: async () => new Map([['worker-beta', factory.ids[1]]]),
  })
  await service.create({ directory: workspace, name: 'alpha' })
  const beta = await service.create({ directory: workspace, name: 'beta' })

  assert.equal((await service.resolveProjectOfSession('worker-beta'))?.id, beta.id)
})

test('worker 的父会话是退役 leader 时，建卡归属仍解析到该项目', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  const service = createProjectService({
    store,
    ctx: {
      get: (key) => (key === 'sessions'
        ? { get: (id) => (id === 'worker-beta' ? { header: { cwd: workspace } } : undefined) }
        : undefined),
    },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: (id) => id === 'worker-beta',
    workerParents: async () => new Map([['worker-beta', factory.ids[1]]]),
  })
  await service.create({ directory: workspace, name: 'alpha' })
  const beta = await service.create({ directory: workspace, name: 'beta' })
  await service.loadIndex()
  const retiredBetaLeader = factory.ids[1]
  const currentBetaLeader = (await service.replaceLeader(beta.id)).leaderSessionId

  // 退役者仍在 worker 归属表里，但不能重新变成 leader。
  assert.equal(service.isLeaderSession(retiredBetaLeader), false)
  assert.equal(service.isLeaderSession(currentBetaLeader), true)
  const resolved = await service.resolveProjectOfSession('worker-beta')
  assert.equal(resolved?.name, 'beta')
  assert.equal(resolved?.id, beta.id)
})

test('worker 登记表回调失败时，建卡归属与项目树回落目录且不 reject', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  const warnings = []
  const service = createProjectService({
    store,
    ctx: {
      get: (key) => {
        if (key === 'sessionQuery') {
          return { listSessions: async () => [{ header: { id: 'worker-1', cwd: workspace } }] }
        }
        if (key === 'sessions') {
          return { get: (id) => (id === 'worker-1' ? { header: { cwd: workspace } } : undefined) }
        }
        return undefined
      },
    },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: (id) => id === 'worker-1',
    workerParents: async () => { throw new Error('登记表读取失败') },
    workerLastUsedAt: async () => { throw new Error('登记表读取失败') },
    logger: (message) => warnings.push(message),
  })
  const alpha = await service.create({ directory: workspace, name: 'alpha' })
  await service.create({ directory: workspace, name: 'beta' })

  assert.equal((await service.resolveProjectOfSession('worker-1'))?.id, alpha.id)
  assert.deepEqual(await service.sessionsByProject(), [
    { projectId: alpha.id, sessionIds: ['worker-1'] },
  ])
  assert.equal(warnings.filter((message) => message.includes('worker 登记表读取失败')).length, 1)
})

test('worker 登记表含非对象记录时，归属与汇总回落目录且不 reject', async () => {
  const { home, workspace } = await makeWorkspace()
  const store = createProjectStore({ home })
  const factory = createSessionFactory()
  const registry = createWorkerRegistry({ home })
  await mkdir(join(home, 'dsh-leader-agent'), { recursive: true })
  await writeFile(
    join(home, 'dsh-leader-agent', 'workers.json'),
    JSON.stringify({ version: 1, workers: [null, null] }),
    'utf8',
  )
  const warnings = []
  const service = createProjectService({
    store,
    ctx: {
      get: (key) => {
        if (key === 'sessionQuery') {
          return { listSessions: async () => [{ header: { id: 'worker-1', cwd: workspace } }] }
        }
        if (key === 'sessions') {
          return { get: (id) => (id === 'worker-1' ? { header: { cwd: workspace } } : undefined) }
        }
        return undefined
      },
    },
    createLeaderSession: factory,
    sessionExists: async () => true,
    isWorkerSession: (id) => id === 'worker-1',
    workerParents: async () => new Map(
      (await registry.list()).map((record) => [record.childId, record.parentSessionId]),
    ),
    workerLastUsedAt: async () => new Map(
      (await registry.list()).map((record) => [record.childId, record.lastUsedAt]),
    ),
    logger: (message) => warnings.push(message),
  })
  const alpha = await service.create({ directory: workspace, name: 'alpha' })
  await service.create({ directory: workspace, name: 'beta' })

  assert.equal((await service.resolveProjectOfSession('worker-1'))?.id, alpha.id)
  assert.deepEqual(await service.sessionsByProject(), [
    { projectId: alpha.id, sessionIds: ['worker-1'] },
  ])
  assert.equal(warnings.filter((message) => message.includes('worker 登记表读取失败')).length, 1)
})
