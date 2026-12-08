/**
 * 任务看板卡片的落盘存储。
 *
 * 卡片是任务管理单元（会话是执行单元）：标题、规格、状态、链接与槽位绑定都落盘；
 * 信号灯（等你/需注意/推进/停滞）不落盘，由看板按名下会话状态纯投影。
 *
 * 三条领域规则，任何改动都必须保持：
 *
 * - **编号不复用**：卡片编号全局递增，归档或删除都不回收，用户可用 `@#n` 引用。
 * - **乐观并发**：带 `expectedRevision` 时校验版本，版本不符即冲突，不落盘。
 * - **archived 是终态**：归档后不可再改；`active ⇄ done` 可逆。
 *
 * 卡片归属项目：一个项目一个看板，看板按项目取卡。归属由宿主按建卡会话判定
 * （leader 会话 → 它的项目；其它会话 → cwd 与项目目录相同者），模型不传参。
 * 存量卡片没有归属，不出现在任何项目看板里。
 *
 * 落盘位置在 dsh home 下的自有目录，不占用 session 事件流——仓外插件不得新增
 * session event 类型。
 *
 * @module dsh-leader-agent/host/cards/store
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const STORE_VERSION = 1

/**
 * 卡片状态的合法取值。
 * @type {readonly ['active', 'done', 'archived']}
 */
export const CARD_STATUSES = Object.freeze(['active', 'done', 'archived'])

/**
 * 落盘用的文件系统调用。
 *
 * 抽成可替换的依赖是为了让测试能构造确定的读写交错——索引重建与写卡同时发生时，
 * 谁先谁后靠真实文件系统是排不出来的。
 */
const defaultIo = Object.freeze({ mkdir, readFile, rename, writeFile })

/**
 * 读取卡片库；文件缺失返回空库。
 * @param {string} file - 卡片库文件路径
 * @param {() => Promise<void>} [onCorrupt] - 库损坏且已备份后的补救动作
 * @param {object} [io] - 文件系统调用
 * @returns {Promise<{ version: number, counter: number, cards: object[] }>} 卡片库快照
 */
async function readStore(file, onCorrupt, io = defaultIo) {
  const raw = await io.readFile(file, 'utf8').catch(() => undefined)
  if (raw === undefined) return { version: STORE_VERSION, counter: 0, cards: [] }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cards)) {
      throw new Error('卡片库结构非法：缺少 cards 数组')
    }
    const counter = Math.max(
      Number.isInteger(parsed.counter) && parsed.counter >= 0 ? parsed.counter : 0,
      // counter 可能丢失或被外部改写而小于存量卡片的最大编号；此时必须以存量
      // 编号为准，否则新卡会与存量卡重号，违反「编号不复用」。
      parsed.cards.reduce(
        (highest, card) => (Number.isInteger(card?.number) && card.number > highest ? card.number : highest),
        0,
      ),
    )
    return { version: STORE_VERSION, counter, cards: parsed.cards }
  } catch {
    const backup = `${file}.corrupt-${Date.now()}`
    await rename(file, backup).catch(() => undefined)
    // 备份后必须写回空库：否则存储文件就此消失，下次启动连"库是空的"都读不出来。
    await onCorrupt?.()
    return { version: STORE_VERSION, counter: 0, cards: [] }
  }
}

/**
 * 创建卡片存储。
 *
 * @param {object} options - 存储选项
 * @param {string} options.home - dsh home 目录
 * @param {object} [options.io] - 文件读写实现（测试可替换）
 * @param {() => number} [options.clock] - 取当前时间的函数：排序依赖卡片更新时间戳，
 *   同一毫秒内的两次写入会退回插入序，测试可注入可控时钟避免这种巧合
 * @returns {object} 卡片存储接口
 */
export function createCardStore({ home, io = defaultIo, clock = Date.now } = {}) {
  const directory = join(home, 'dsh-leader-agent')
  const file = join(directory, 'cards.json')
  const temporary = join(directory, 'cards.json.tmp')

  /** 所有写操作的串行链，保证读-改-写不交错。 */
  let tail = Promise.resolve()

  /**
   * 会话 id 到槽位名的反查索引。
   *
   * 槽位绑定只存在于卡片库（异步落盘），而提示词组装是同步的——组装函数里
   * `await` 不了。因此这里维护一份内存镜像。卡片库仍是真源，进程启动时用
   * `loadIndexes` 重建。
   */
  const slotIndex = new Map()

  /**
   * 会话 id 到挂卡事实的反查索引。
   *
   * 与 `slotIndex` 的区别：槽位索引一个会话只留一个槽位名（后绑的卡胜出），
   * 这里保留**全部**绑定与渲染需要的卡片事实（编号、状态、revision、spec、链接）。
   * 卡片上下文注入在提示词组装时同步求值，读的就是这份镜像。
   */
  const cardIndex = new Map()

  /**
   * 原子写回卡片库。
   * @param {{ version: number, counter: number, cards: object[] }} store - 卡片库快照
   * @returns {Promise<void>} 写盘完成
   */
  async function writeStore(store) {
    await io.mkdir(directory, { recursive: true })
    await io.writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, 'utf8')
    await io.rename(temporary, file)
  }

  /**
   * 库损坏后的补救：写回空库，避免存储文件就此消失。
   * @returns {Promise<void>} 写盘完成
   */
  async function recoverFromCorruption() {
    await writeStore({ version: STORE_VERSION, counter: 0, cards: [] })
  }

  /**
   * 串行执行写操作。
   * @template T
   * @param {() => Promise<T>} operation - 写操作
   * @returns {Promise<T>} 操作结果
   */
  function serialize(operation) {
    const run = tail.then(operation, operation)
    tail = run.then(() => undefined, () => undefined)
    return run
  }

  return {
    directory,
    file,

    slotIndex,
    cardIndex,

    /**
     * 建卡。编号在此分配，之后永不复用。
     * @param {object} input - 建卡输入
     * @param {string} input.title - 任务标题
     * @param {string} [input.spec] - 任务规格
     * @param {string} [input.kind] - 分类标签；省略表示未分类
     * @param {object[]} [input.links] - 链接条目
     * @param {object} [input.slots] - 槽位绑定
     * @param {string} [input.parentId] - 父卡 id；只允许一层子任务
     * @param {string} [input.projectId] - 所属项目 id；宿主按调用方会话判定
     * @param {string} [input.createdBy] - 建卡会话 id
     * @returns {Promise<object>} 新建的卡片
     */
    async create({ title, spec, kind, links, slots, parentId, projectId, createdBy }) {
      return serialize(async () => {
        const store = await readStore(file, recoverFromCorruption, io)
        const now = clock()
        const card = {
          id: randomUUID(),
          number: store.counter + 1,
          revision: 0,
          title,
          ...spec === undefined ? {} : { spec },
          ...kind === undefined ? {} : { kind },
          status: 'active',
          ...links === undefined ? {} : { links },
          ...slots === undefined ? {} : { slots },
          ...parentId === undefined ? {} : { parentId },
          ...projectId === undefined ? {} : { projectId },
          ...createdBy === undefined ? {} : { createdBy },
          createdAt: now,
          updatedAt: now,
        }
        if (parentId !== undefined) {
          assertValidParent(store.cards, card, parentId, projectId)
        }
        store.counter = card.number
        store.cards.push(card)
        await writeStore(store)
        rebuildIndexes(store.cards, slotIndex, cardIndex)
        return card
      })
    },

    /**
     * 改卡。带 `expectedRevision` 时做乐观并发校验。
     * @param {object} input - 改卡输入
     * @param {string} input.id - 卡片 id
     * @param {number} [input.expectedRevision] - 期望的内容版本
     * @param {string} [input.title] - 新标题
     * @param {string} [input.spec] - 新规格
     * @param {string} [input.kind] - 新分类；空串表示清除分类
     * @param {string} [input.status] - 新状态
     * @param {object[]} [input.links] - 新链接条目（整体替换）
     * @param {object[]} [input.addLinks] - 追加的链接条目（按 id 合并，与 `links` 互斥）
     * @param {object} [input.slots] - 新槽位绑定
     * @param {string | null} [input.parentId] - 父卡 id；null 解除父子关系，省略表示不动
     * @param {number} [input.sortOrder] - 手动排序序号
     * @returns {Promise<object>} 更新后的卡片
     */
    async update({
      id,
      expectedRevision,
      title,
      spec,
      kind,
      status,
      links,
      addLinks,
      slots,
      parentId,
      sortOrder,
    }) {
      return serialize(async () => {
        const store = await readStore(file, recoverFromCorruption, io)
        const card = store.cards.find((item) => item.id === id)
        if (card === undefined) throw new Error(`卡片不存在：${id}`)
        // 整体替换与增量追加是两种意图，同次传会让「保留别人刚写的链接」这个
        // 承诺落空——调用方以为在追加，实际把整份列表换掉了。
        if (links !== undefined && addLinks !== undefined) {
          throw new Error('卡片更新：links 与 addLinks 不能同时传（整体替换与增量追加互斥）')
        }
        const current = card.revision ?? 0
        if (expectedRevision !== undefined && expectedRevision !== current) {
          throw new Error(
            `卡片版本冲突：期望 ${expectedRevision}，当前 ${current}；请重新读取卡片后判断`,
          )
        }
        if (card.status === 'archived') {
          throw new Error(`卡片 ${id} 已归档，归档是终态，不可再改`)
        }
        if (status !== undefined && !CARD_STATUSES.includes(status)) {
          throw new Error(`卡片状态非法：${String(status)}`)
        }
        const children = store.cards.filter((item) => item.parentId === id)
        // parentId 三态：字符串设置/替换父卡、null 解除、不传不动。校验放在写入前，
        // 与建卡共用同一套规则（同项目、一层子任务、父卡可接子任务）。
        if (parentId !== undefined && parentId !== null) {
          if (typeof parentId !== 'string' || parentId.trim() === '') {
            throw new Error('卡片更新：parentId 必须是非空字符串或 null')
          }
          assertValidParent(store.cards, card, parentId.trim(), card.projectId)
        }
        // 完成父卡前必须全部直接子卡 done：归档子卡也算未完成，父卡不能假装验收。
        if (status === 'done' && card.status !== 'done') {
          assertChildrenDone(store.cards, card)
        }
        // 反向也收口：父卡已关闭时子卡不能单独重开，否则「done 父卡 + active 子卡」
        // 会把看板投影成孤儿子卡，父子关系名存实亡。同次解除父子关系时按新关系判。
        const nextParentId = parentId === null
          ? undefined
          : typeof parentId === 'string' ? parentId.trim() : card.parentId
        if (status === 'active' && card.status === 'done' && typeof nextParentId === 'string') {
          const parent = store.cards.find((item) => item.id === nextParentId)
          if (parent !== undefined && parent.status !== 'active') {
            throw new Error(
              `父卡 #${parent.number} 已${parent.status === 'done' ? '完成' : '归档'}，子卡不能单独重开；请先 update_card 把父卡改回 active`,
            )
          }
        }
        // 父卡是聚合容器，不直接派工：含子卡的卡不能再挂执行者。新建子卡时父卡
        // 已绑执行者的写路径也在这里拦住（见 assertValidParent）。
        if (slots !== undefined && Object.keys(slots).length > 0 && children.length > 0) {
          throw new Error(
            `卡片 #${card.number} 含 ${children.length} 张直接子卡，父卡是聚合容器、不直接派工；请把执行者绑到具体子卡`,
          )
        }
        // 释放只由状态变更触发：卡仍 active 时清掉某个角色会丢掉「谁在服务」，
        // 而这张卡之后还要靠槽位找回执行者；换人只能把该角色替换成新会话。
        // 同次把状态改成 done / archived 是关闭卡片，下面的自动释放照常生效。
        const nextStatus = typeof status === 'string' ? status : card.status
        if (nextStatus === 'active'
          && slots !== undefined
          && slots !== null
          && typeof slots === 'object'
          && !Array.isArray(slots)) {
          const currentSlots = card.slots !== null && typeof card.slots === 'object' && !Array.isArray(card.slots)
            ? card.slots
            : {}
          const removed = Object.keys(currentSlots).filter((name) => !Object.hasOwn(slots, name))
          if (removed.length > 0) {
            throw new Error(
              `卡片 #${card.number} 仍是 active：卡未关闭时槽位不能清空（移除 ${removed.join('、')}）；要换人请把该角色替换为新会话，done / archived 会自动释放执行者`,
            )
          }
        }
        // 写 slots 的另一条路径：done 卡整卡替换 slots 同样会绕过投递门禁。
        // 同次把状态改回 active 是合法的重新指派，放行。
        if (slots !== undefined && Object.keys(slots).length > 0) {
          assertActiveForBinding(
            typeof status === 'string' ? { ...card, status } : card,
            '绑执行者',
          )
        }
        const now = clock()
        const next = { ...card }
        if (title !== undefined) next.title = title
        if (spec !== undefined) next.spec = spec
        // 空串是「清除分类」——卡片字段省略即未分类，不留空字符串占位
        if (kind !== undefined) {
          if (kind === '') delete next.kind
          else next.kind = kind
        }
        if (links !== undefined) next.links = links
        if (addLinks !== undefined) next.links = mergeLinks(card.links, addLinks)
        if (slots !== undefined) next.slots = slots
        if (parentId !== undefined) {
          if (parentId === null) delete next.parentId
          else next.parentId = parentId.trim()
        }
        if (sortOrder !== undefined) next.sortOrder = sortOrder
        if (status !== undefined && status !== card.status) {
          next.status = status
          if (status === 'done') next.doneAt = now
          if (status === 'active') delete next.doneAt
          // 关闭卡片即释放执行者：槽位绑定跟着失效，worker 不再挂卡、可以接新活。
          // 重新打开卡片不会恢复绑定——那是新的指派，要显式再绑一次。
          if ((status === 'done' || status === 'archived')
            && next.slots !== undefined && Object.keys(next.slots).length > 0) {
            next.slots = {}
          }
        }
        // 内容没有实质变化时不 bump revision、不落盘：零字段调用不是内容更新，
        // 无谓的版本递增会作废其他会话持有的 expectedRevision，人为制造冲突。
        if (isSameContent(card, next)) return card
        // checkpoint 已废弃：旧记录里的字段在下一次实质更新时顺带清掉，不为它
        // 单独 bump revision。
        delete next.checkpoint
        next.revision = current + 1
        next.updatedAt = now
        store.cards[store.cards.indexOf(card)] = next
        await writeStore(store)
        // 改卡后必须同步索引：否则「槽位改绑后下一轮 turn 仍注入旧角色」，
        // 恰好破坏「变更在下一轮生效」这条结构性保证。卡片事实索引同理——
        // 自己挂上的链接要能在下一轮上下文里看到。
        rebuildIndexes(store.cards, slotIndex, cardIndex)
        return next
      })
    },

    /**
     * 从卡片库删除一张卡。
     *
     * 删除是破坏性操作，没有 tombstone 可恢复；编号原样保留在 `counter` 里，
     * 不分配给下一张卡。索引同步重建，避免已删卡继续给会话注入角色与卡片事实。
     *
     * 卡片不存在时返回 `undefined`：调用方（看板的人工删除）按幂等成功收尾，
     * 不把「别人已经删了」报成失败。
     *
     * @param {object} input - 删除输入
     * @param {string} input.id - 卡片 id
     * @returns {Promise<object | undefined>} 被删卡片；不存在时 undefined
     */
    async remove({ id }) {
      return serialize(async () => {
        const store = await readStore(file, recoverFromCorruption, io)
        const index = store.cards.findIndex((item) => item.id === id)
        if (index === -1) return undefined
        const kids = store.cards.filter((item) => item.parentId === id)
        // 删除父卡不级联：子卡是执行单元，删父卡时静默删子卡会连产物与绑定一起丢掉。
        if (kids.length > 0) {
          throw new Error(`卡片含 ${kids.length} 张直接子卡，请先删除或移动子卡`)
        }
        const [card] = store.cards.splice(index, 1)
        // counter 原样保留：删掉的编号不能被下一张卡复用（`@#n` 引用不能换人）。
        await writeStore(store)
        rebuildIndexes(store.cards, slotIndex, cardIndex)
        return card
      })
    },

    /**
     * 把某个槽位绑到一个会话上（派工时用，会话 id 事先已知）。
     *
     * 与 `update` 的槽位替换不同，这里只动一个槽位，并且在槽位已被**别的**
     * 会话占用时拒绝——静默顶替会让原来的 worker 失去角色注入而不自知。
     * 换人必须先 `update_card` 显式改派。
     *
     * 读-改-写整段在写链上，天然不会与并发的改卡互相覆盖，不需要额外的
     * `expectedRevision` 重试。
     *
     * @param {object} input - 绑卡输入
     * @param {string} input.cardId - 卡片 id
     * @param {string} input.slot - 槽位名
     * @param {string} input.sessionId - 要绑的会话 id
     * @returns {Promise<object>} 更新后的卡片
     */
    async bindSlot({ cardId, slot, sessionId }) {
      return serialize(async () => {
        const store = await readStore(file, recoverFromCorruption, io)
        const card = store.cards.find((item) => item.id === cardId)
        if (card === undefined) throw new Error(`卡片不存在：${cardId}`)
        // 父卡是聚合容器，不直接派工。这条必须落在唯一绑卡入口上：派工、改卡、
        // 建卡三条路径最终都走这里，漏一条就会给父卡挂上执行者。
        const childCount = store.cards.filter((item) => item.parentId === cardId).length
        if (childCount > 0) {
          throw new Error(
            `卡片 #${card.number} 含 ${childCount} 张直接子卡，父卡是聚合容器、不直接派工；请把 worker 绑到具体子卡`,
          )
        }
        // 关闭即释放执行者：绑定一个 done 卡会让它绕过投递门禁（门禁按 active
        // 过滤）、却仍然通过 cardIndex 继续给会话注入卡片事实。
        assertActiveForBinding(card, '绑执行者')
        const slots = card.slots !== null && typeof card.slots === 'object' && !Array.isArray(card.slots)
          ? card.slots
          : {}
        const existing = slots[slot]
        if (existing !== null && typeof existing === 'object' && existing.sessionId !== undefined
          && existing.sessionId !== sessionId) {
          throw new Error(
            `卡片 #${card.number} 的槽位 ${slot} 已绑到会话 ${existing.sessionId}；要换人请先 update_card 把该槽位改派到新会话`,
          )
        }
        if (existing !== null && typeof existing === 'object' && existing.sessionId === sessionId) {
          return card
        }
        const next = {
          ...card,
          slots: { ...slots, [slot]: { sessionId } },
          revision: (card.revision ?? 0) + 1,
          updatedAt: clock(),
        }
        store.cards[store.cards.indexOf(card)] = next
        await writeStore(store)
        rebuildIndexes(store.cards, slotIndex, cardIndex)
        return next
      })
    },

    /**
     * 摘掉所有卡片上指向某个会话的槽位绑定。
     *
     * 会话归档或宿主销毁后它的绑定就是死引用：卡片还在看板上挂着「执行者」，点开却没有去处；
     * 槽位索引也仍会把这个会话的角色注入下一轮 turn。归档是「这个会话收工了」的
     * 声明，绑定理应一起失效。这是唯一允许在 active 卡上摘槽位的路径——它不是
     * 人工释放，`update_card` 的 active 移除拦截不覆盖归档清理。
     *
     * 已归档的卡片一起摘：它们不再出现在看板上，槽位索引却不区分卡片状态，留着
     * 就是留一条继续注入的残留。
     *
     * @param {string} sessionId - 会话 id
     * @returns {Promise<{cards: string[], slots: number}>} 被改的卡片 id 与摘掉的槽位数
     */
    async detachSession(sessionId) {
      return serialize(async () => {
        const store = await readStore(file, recoverFromCorruption, io)
        const touched = []
        let removed = 0
        const now = clock()
        store.cards = store.cards.map((card) => {
          const slots = card?.slots
          if (slots === null || typeof slots !== 'object' || Array.isArray(slots)) return card
          const kept = {}
          let changed = false
          for (const [name, binding] of Object.entries(slots)) {
            if (binding?.sessionId === sessionId) {
              changed = true
              removed += 1
              continue
            }
            kept[name] = binding
          }
          if (!changed) return card
          touched.push(card.id)
          return {
            ...card,
            slots: kept,
            revision: (card.revision ?? 0) + 1,
            updatedAt: now,
          }
        })
        if (touched.length === 0) return { cards: [], slots: 0 }
        await writeStore(store)
        rebuildIndexes(store.cards, slotIndex, cardIndex)
        return { cards: touched, slots: removed }
      })
    },

    /**
     * 读单张卡片。
     * @param {string} id - 卡片 id
     * @returns {Promise<object | undefined>} 卡片，不存在时 undefined
     */
    async get(id) {
      const store = await readStore(file, recoverFromCorruption, io)
      return store.cards.find((item) => item.id === id)
    },

    /**
     * 从卡片库重建两份反查索引（槽位与卡片事实）。
     *
     * 进程启动时调用：内存索引是进程内的，崩溃后不会留下，索引必须从卡片库恢复。
     *
     * 必须排在写链上：读盘与重建之间若插进一次写卡，重建会用旧快照覆盖索引，
     * 丢掉刚落盘的槽位绑定，直到下一次改卡才恢复。
     *
     * @returns {Promise<{ slotIndex: Map<string, string>, cardIndex: Map<string, object[]> }>} 重建后的索引
     */
    async loadIndexes() {
      return serialize(async () => {
        const store = await readStore(file, recoverFromCorruption, io)
        rebuildIndexes(store.cards, slotIndex, cardIndex)
        return { slotIndex, cardIndex }
      })
    },

    /**
     * 列出卡片，按编号升序。
     * @param {object} [filter] - 过滤条件
     * @param {string} [filter.status] - 只返回该状态的卡片
     * @param {string} [filter.projectId] - 只返回该项目的卡片；空串表示无归属的卡片
     * @returns {Promise<object[]>} 卡片列表
     */
    async list({ status, projectId } = {}) {
      const store = await readStore(file, recoverFromCorruption, io)
      const cards = [...store.cards].sort((a, b) => (a.number ?? 0) - (b.number ?? 0))
      return cards
        .filter((card) => status === undefined || card.status === status)
        .filter((card) => projectId === undefined || projectIdOf(card) === projectId)
    },

    /**
     * 列出某个会话挂在哪些卡片的哪些槽位上。
     *
     * 一个会话可以被多张卡同时绑定（槽位是投影，不是排他归属），所以这里返回
     * 全部匹配项而不是挑一个——投递门禁要按「任一 active 卡」判断，只看最新的
     * 那张会漏判。
     *
     * @param {string} sessionId - 会话 id
     * @returns {Promise<{ cardId: string, number: number, title: string, status: string, slot: string }[]>} 绑定列表
     */
    async bindingsOf(sessionId) {
      const store = await readStore(file, recoverFromCorruption, io)
      return groupBindings(store.cards).get(sessionId) ?? []
    },

    /**
     * 一次读盘，按会话分组列出全部绑定。
     *
     * 名册分类要一次看全部 worker 的绑定。逐 worker 调 `bindingsOf` 每次都读完整
     * 份 `cards.json`（spec 全文落盘，文件比 worker 数增长得更快），一次派工就是
     * O(N × 文件体积)。写链之外的读不需要串行化，这里只读一次。
     *
     * @returns {Promise<Map<string, { cardId: string, number: number, title: string, status: string, slot: string }[]>>} 会话 id 到绑定的映射
     */
    async bindingsBySession() {
      const store = await readStore(file, recoverFromCorruption, io)
      return groupBindings(store.cards)
    },
  }
}

/**
 * 把卡片库里的槽位绑定按会话分组。
 *
 * 排序规则与展示一致：按卡片编号升序，同一会话的绑定按卡片新旧排列。
 *
 * @param {object[]} cards - 卡片数组
 * @returns {Map<string, { cardId: string, number: number, title: string, status: string, slot: string }[]>} 会话 id 到绑定的映射
 */
function groupBindings(cards) {
  /** @type {Map<string, object[]>} */
  const bySession = new Map()
  for (const card of [...cards].sort((a, b) => (a.number ?? 0) - (b.number ?? 0))) {
    const slots = card?.slots
    if (slots === null || typeof slots !== 'object' || Array.isArray(slots)) continue
    for (const [slot, binding] of Object.entries(slots)) {
      if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) continue
      if (typeof binding.sessionId !== 'string' || binding.sessionId === '') continue
      const list = bySession.get(binding.sessionId) ?? []
      list.push({
        cardId: String(card.id),
        number: typeof card.number === 'number' ? card.number : 0,
        title: String(card.title ?? ''),
        status: String(card.status ?? 'active'),
        slot,
      })
      bySession.set(binding.sessionId, list)
    }
  }
  return bySession
}

/**
 * 按卡片库重建两份反查索引。
 *
 * 槽位索引一个会话只留一个槽位名：一个会话可能同时被多张卡片绑到不同槽位上，
 * 按编号升序遍历、后者覆盖前者，使编号更大的卡片（更新的意图）胜出。
 *
 * 卡片事实索引保留全部绑定：提示词里要照实渲染这个会话挂着的每一张卡，
 * 多绑是异常但不能静默裁掉。两份索引都按编号升序，规则与卡片新旧顺序一致。
 *
 * @param {object[]} cards - 卡片数组
 * @param {Map<string, string>} slotTarget - 槽位索引
 * @param {Map<string, object[]>} cardTarget - 卡片事实索引
 * @returns {void}
 */
function rebuildIndexes(cards, slotTarget, cardTarget) {
  slotTarget.clear()
  cardTarget.clear()
  const ordered = [...cards].sort((a, b) => (a.number ?? 0) - (b.number ?? 0))
  const byId = new Map(cards.map((card) => [card.id, card]))
  /** @type {Map<string, object[]>} */
  const childrenByParent = new Map()
  for (const card of ordered) {
    if (typeof card?.parentId !== 'string' || card.parentId === '') continue
    const list = childrenByParent.get(card.parentId) ?? []
    list.push(card)
    childrenByParent.set(card.parentId, list)
  }
  for (const card of ordered) {
    const slots = card?.slots
    if (slots === null || typeof slots !== 'object' || Array.isArray(slots)) continue
    const parent = typeof card.parentId === 'string' ? byId.get(card.parentId) : undefined
    const children = childrenByParent.get(card.id) ?? []
    for (const [name, binding] of Object.entries(slots)) {
      if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) continue
      const sessionId = binding.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') continue
      slotTarget.set(sessionId, name)
      const list = cardTarget.get(sessionId) ?? []
      list.push({
        cardId: String(card.id),
        number: typeof card.number === 'number' ? card.number : 0,
        title: String(card.title ?? ''),
        status: String(card.status ?? 'active'),
        slot: name,
        revision: typeof card.revision === 'number' ? card.revision : 0,
        spec: typeof card.spec === 'string' ? card.spec : '',
        links: Array.isArray(card.links) ? card.links : [],
        ...parent === undefined ? {} : { parent: cardRelationSummary(parent) },
        children: children.map(cardRelationSummary),
      })
      cardTarget.set(sessionId, list)
    }
  }
}

/**
 * 父子关系摘要：只给模型与提示词需要的身份字段，不带 spec / links。
 *
 * @param {object} card - 卡片
 * @returns {{ cardId: string, number: number, title: string, status: string }} 摘要
 */
function cardRelationSummary(card) {
  return {
    cardId: String(card.id),
    number: typeof card.number === 'number' ? card.number : 0,
    title: String(card.title ?? ''),
    status: String(card.status ?? 'active'),
  }
}

/**
 * 父卡引用校验：父卡存在、同项目、只支持一层子任务、父卡可接子任务。
 *
 * 「一层子任务」是产品规则，也是看板投影的下限：行投影、完成约束、派工门禁与
 * 信号聚合都只覆盖一层，更深的卡会从看板消失。错误文本写给模型读——说清规则与
 * 下一步改法，模型据此自己改正。
 *
 * @param {object[]} cards - 卡片库
 * @param {object} card - 待写入的卡片（建卡时已有 id）
 * @param {string} parentId - 目标父卡 id
 * @param {string | undefined} projectId - 卡片所属项目
 * @returns {void}
 */
function assertValidParent(cards, card, parentId, projectId) {
  if (parentId === card.id) {
    throw new Error(`卡片 #${card.number} 不能作为自己的父卡`)
  }
  const parent = cards.find((item) => item.id === parentId)
  if (parent === undefined) throw new Error(`父卡不存在：${parentId}`)
  if ((parent.projectId ?? '') !== (projectId ?? '')) {
    throw new Error('父卡必须属于同一项目')
  }
  if (typeof parent.parentId === 'string' && parent.parentId !== '') {
    // 存量数据可能已有环，这一支同时兜住「父卡是子卡」与「A→B→A」
    if (parent.parentId === card.id) {
      throw new Error(
        `父子关系成环：${parentId} 的父卡链上已经包含 ${card.id}，已拒绝写入；请改用顶层卡作为 parentId`,
      )
    }
    throw new Error(
      `任务只支持一层子任务：${parentId} 本身已经挂在 ${parent.parentId} 下，不能当父卡。`
      + `要在同一层建任务，请把 parentId 设为 ${parent.parentId}（或另一张没有父卡的卡）`,
    )
  }
  const childCount = cards.filter((item) => item.parentId === card.id).length
  if (childCount > 0) {
    throw new Error(
      `任务只支持一层子任务：${card.id} 已有 ${childCount} 张直接子卡，不能再挂到别的卡下。`
      + '若确实要它成为子任务，请先把这些子卡的 parentId 改到目标父卡、或删除后再试',
    )
  }
  if (parent.status !== 'active') {
    throw new Error(
      `父卡 #${parent.number} 已${parent.status === 'done' ? '完成' : '归档'}，不能再挂子任务；`
      + '请先 update_card 把父卡改回 active，或改用另一张进行中的卡',
    )
  }
  if (hasSlotBindings(parent)) {
    throw new Error(
      `卡片 #${parent.number} 已绑执行者，不能作为父卡：父卡是聚合容器、不直接派工。`
      + '请先把执行者改派到子卡，或关闭卡片释放槽位',
    )
  }
}

/**
 * 完成父卡前的子卡门禁：全部直接子卡必须 done。
 *
 * 归档是终态、不是完成，同样阻塞——父卡不能靠归档子卡假装验收。子卡全部 done
 * 也不会自动完成父卡，验收仍是 leader 的显式动作。
 *
 * @param {object[]} cards - 卡片库
 * @param {object} card - 待完成的父卡
 * @returns {void}
 */
function assertChildrenDone(cards, card) {
  const pending = cards.filter((item) => item.parentId === card.id && item.status !== 'done')
  if (pending.length === 0) return
  const labels = pending
    .map((item) => (typeof item.number === 'number' ? `#${item.number}` : `「${item.title}」`))
    .join('、')
  throw new Error(`还有 ${pending.length} 张直接子卡未完成：${labels}；全部直接子卡 done 后才能完成父卡`)
}

/**
 * 卡片是否有槽位绑定。
 *
 * @param {object} card - 卡片
 * @returns {boolean} 是否已绑执行者
 */
function hasSlotBindings(card) {
  const slots = card?.slots
  return slots !== null && typeof slots === 'object' && !Array.isArray(slots) && Object.keys(slots).length > 0
}


/**
 * 写槽位绑定前的状态闸：只有 active 卡能挂执行者。
 *
 * archived 是终态；done 卡挂上执行者会被投递门禁漏掉（门禁按 `active` 过滤），
 * 而卡片事实索引不区分状态，worker 仍会读到卡的事实——这正是「关闭即释放」要
 * 堵的洞。
 *
 * @param {object} card - 卡片（或它的待写入副本）
 * @param {string} action - 报错里的动作名
 * @returns {void}
 */
function assertActiveForBinding(card, action) {
  if (card.status === 'archived') {
    throw new Error(`卡片 #${card.number} 已归档，归档是终态，不能再${action}`)
  }
  if (card.status === 'done') {
    throw new Error(`卡片 #${card.number} 已关闭（done），关闭即释放执行者，不能再${action}；要重新指派请先 update_card 把状态改回 active`)
  }
}

/**
 * 把增量链接合并进现有列表。
 *
 * 带 `id` 的条目视为同一条链接：存在则原位更新字段，不存在则追加。没带 `id`
 * 的按「label + url」判重，完全相同就跳过——这样同一轮里重复调用不会长出
 * 重复链接，也不需要调用方先读整卡。
 *
 * @param {object[] | undefined} current - 现有链接
 * @param {object[]} additions - 要追加的链接
 * @returns {object[]} 合并后的链接列表
 */
function mergeLinks(current, additions) {
  /** @type {object[]} */
  const merged = Array.isArray(current) ? current.map((link) => ({ ...link })) : []
  /** @type {Map<string, number>} 带 id 条目在结果里的位置 */
  const positions = new Map()
  merged.forEach((link, index) => {
    if (typeof link?.id === 'string' && link.id !== '') positions.set(link.id, index)
  })
  for (const addition of additions) {
    const id = typeof addition?.id === 'string' && addition.id !== '' ? addition.id : undefined
    if (id !== undefined && positions.has(id)) {
      const index = positions.get(id)
      merged[index] = { ...merged[index], ...addition }
      continue
    }
    if (id === undefined && merged.some(
      (link) => link?.label === addition?.label && (link?.url ?? '') === (addition?.url ?? ''),
    )) continue
    if (id !== undefined) positions.set(id, merged.length)
    merged.push({ ...addition })
  }
  return merged
}

/**
 * 取卡片的项目归属。
 *
 * 存量卡片没有 `projectId` 字段，一律算无归属（空串）——它们的创建会话没被
 * 记下来，无法可靠反推是哪个项目的。
 *
 * @param {object} card - 卡片
 * @returns {string} 项目 id；无归属时是空串
 */
function projectIdOf(card) {
  return typeof card?.projectId === 'string' ? card.projectId : ''
}

/**
 * 判断两次更新之间卡片内容是否相同。版本与时间戳不参与比较。
 * @param {object} current - 更新前的卡片
 * @param {object} next - 待落盘的卡片
 * @returns {boolean} 内容是否相同
 */
function isSameContent(current, next) {
  const { revision: _currentRevision, updatedAt: _currentUpdatedAt, ...currentRest } = current
  const { revision: _nextRevision, updatedAt: _nextUpdatedAt, ...nextRest } = next
  return JSON.stringify(currentRest) === JSON.stringify(nextRest)
}

