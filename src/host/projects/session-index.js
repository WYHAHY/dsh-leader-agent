/**
 * 项目下的会话索引：把 worker 会话归到派出它的项目。
 *
 * 归组的首选判据是**派它的 leader 会话**（worker 登记表里的 `parentSessionId`），
 * 目录只作兜底。会话头没有项目字段，而 worker 的目录跟着 leader 走：一个目录挂
 * 多个项目时，目录判据会把所有项目的 worker 都判给先注册的那个，登记表里的
 * 父会话指针才分得清谁派了谁。
 *
 * **项目下只列 worker 会话**。worker 是普通根会话，会话头里没有身份标记，谁是
 * worker 只能由调用方传入的登记判定（`isWorkerSession`）说了算。同一目录里还可能
 * 有别的会话：leader 自己（入口在项目行上）、用户在项目目录里手动开的（那是用户
 * 自己的会话，不属于项目编排）。把它们混进项目会让「项目下有哪些 worker」失真。
 *
 * **目录必须按 realpath 归一后再比**。同一物理目录在会话头里有多种写法：macOS 的
 * `/tmp` 是指向 `/private/tmp` 的符号链接，项目记录里存的是用户给的原始路径，会话
 * 头里存的是宿主创建会话时的写法，两者字符串不等但目录相同。按字符串比会把同一个
 * 项目拆成两组，worker 会话与 leader 会话分家。官方 workspace 注册表也是这么做的
 * （`realpathNormalize`），第三方没有理由发明另一套。
 *
 * @module dsh-leader-agent/host/projects/session-index
 */

/**
 * 创建路径归一器：realpath 解析 + 进程内缓存。
 *
 * 缓存的是「原始路径 → 归一路径」，因为会话头里的 cwd 高度重复（同一目录的多个
 * 会话共用一个字符串），而归一结果对同一进程内不变。解析失败（目录已删）时回落
 * 解析后的绝对路径——此时会话就是「孤儿会话」，不归属任何项目，但也不能因此
 * 让整个聚合失败。
 *
 * @param {(path: string) => Promise<string>} realpath - realpath 实现
 * @returns {(path: string) => Promise<string>} 归一器
 */
export function createCanonicalizer(realpath) {
  /** @type {Map<string, string>} 原始路径到归一路径 */
  const cache = new Map()
  return async (path) => {
    const cached = cache.get(path)
    if (cached !== undefined) return cached
    let canonical
    try {
      canonical = await realpath(path)
    } catch {
      canonical = path
    }
    cache.set(path, canonical)
    return canonical
  }
}

/**
 * 按项目给 worker 会话归组。
 *
 * 纯函数：路径归一由调用方注入，便于测试。
 *
 * @param {object} options - 选项
 * @param {object[]} options.projects - 项目记录，每条至少有 `id` 与 `directory`；
 *   有 `leaderSessionId` / `retiredLeaderSessionIds` 时按父会话指针归组
 * @param {object[]} options.sessions - 会话摘要，每条至少有 `id` 与 `cwd`
 * @param {(path: string) => Promise<string>} options.canonicalize - 路径归一器
 * @param {(sessionId: string) => boolean} options.isWorkerSession - worker 会话判定。
 *   会话头看不出身份（根会话没有 `origin` 标记），只能按登记表判，所以这里是必需的。
 * @param {Map<string, string>} [options.workerParents] - worker 会话 id 到派它的父会话
 *   id（登记表的 `parentSessionId`）。给了就优先按父会话归组
 * @returns {Promise<Map<string, string[]>>} 项目 id 到 worker 会话 id 列表；没有 worker 的项目不在映射里
 */
export async function groupSessionsByProject({
  projects,
  sessions,
  canonicalize,
  isWorkerSession,
  workerParents,
}) {
  /** @type {Map<string, string>} 归一后的项目目录到项目 id */
  const projectIdByDirectory = new Map()
  /** @type {Map<string, string>} leader 会话 id（含退役）到项目 id */
  const projectIdByLeader = new Map()
  for (const project of projects) {
    const canonical = await canonicalize(project.directory)
    // 两个项目指向同一目录时，先注册的那个保留归属——项目是显式注册实体，重叠是
    // 用户的误操作，不该让后注册的项目悄悄接管前者的会话。
    if (!projectIdByDirectory.has(canonical)) {
      projectIdByDirectory.set(canonical, project.id)
    }
    // 父会话指针是 worker 归属的首选判据：同一目录下多个项目的 worker 只靠目录分不开。
    // 退役 leader 也认——换人之前派出去的工仍属这个项目。
    const leaderIds = [
      project.leaderSessionId,
      ...(Array.isArray(project.retiredLeaderSessionIds) ? project.retiredLeaderSessionIds : []),
    ]
    for (const leaderId of leaderIds) {
      if (typeof leaderId !== 'string' || leaderId === '') continue
      if (!projectIdByLeader.has(leaderId)) projectIdByLeader.set(leaderId, project.id)
    }
  }

  /** @type {Map<string, string[]>} 项目 id 到会话 id 列表 */
  const grouped = new Map()
  for (const session of sessions) {
    // 只有本 bundle 派出的 worker 属于项目：leader 会话的入口在项目行上，用户在项目
    // 目录里手动开的会话也不该混进项目的编排视图。身份只能按登记表判——worker 是
    // 普通根会话（由 `agents.create` 建），会话头没有 `origin` 标记。
    if (!isWorkerSession(session.id)) continue
    const parentId = workerParents?.get(session.id)
    let projectId = typeof parentId === 'string' ? projectIdByLeader.get(parentId) : undefined
    // 兜底走目录：登记表里查不到父会话（旧记录、换 leader 前的落盘、或登记表读不到）
    // 时仍按 cwd 归属，比直接判成孤儿少丢会话。
    if (projectId === undefined) {
      if (typeof session.cwd !== 'string' || session.cwd === '') continue
      const canonical = await canonicalize(session.cwd)
      projectId = projectIdByDirectory.get(canonical)
    }
    if (projectId === undefined) continue
    const bucket = grouped.get(projectId)
    if (bucket === undefined) {
      grouped.set(projectId, [session.id])
      continue
    }
    bucket.push(session.id)
  }
  return grouped
}

/**
 * 按「最近被使用」排一个项目下的 worker 会话。
 *
 * 时间来自 worker 登记表的 `lastUsedAt`：派工投递成功与回合结算都会更新它，人
 * 下钻聊天不更新。它表达的是「最近被 leader 使用」，不是会话创建顺序。没有时间
 * 的会话取 0，靠稳定排序保持原有相对位置——登记表读不到时列表仍按会话库顺序，
 * 不会整列乱跳。
 *
 * @param {readonly string[]} sessionIds - 项目下的 worker 会话 id
 * @param {Map<string, number>} lastUsedAt - 会话 id 到最后使用时刻
 * @returns {string[]} 最近使用的排在前面
 */
export function orderSessionsByLastUsed(sessionIds, lastUsedAt) {
  const at = (sessionId) => {
    const value = lastUsedAt.get(sessionId)
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  }
  return [...sessionIds].sort((left, right) => at(right) - at(left))
}
