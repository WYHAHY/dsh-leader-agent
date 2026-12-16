/**
 * 看板父子卡交互：子任务嵌在父卡容器内、展开收起、点子卡开子卡详情，done 区
 * 父卡默认收起。
 *
 * 纯投影（子卡吸收、信号聚合、提升为根卡）由 `tests/board-projection.test.js`
 * 守着；这个场景守的是**接线**：看板把子卡真的塞进父卡容器、展开开关真的切换
 * 子卡区、点子卡打开的是子卡而不是父卡。种子直接写卡片库，不经过工具与派工。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { readSessionLogs } from './session-logs.mjs'
import { WORKTREE, startInstanceIn } from './instance.mjs'
import { startMockProvider } from './mock-llm.mjs'
import { openProject, scenarioTimeout, stopScenario, waitFor, waitForLocator, watchProblems } from './harness.mjs'

const PROJECT_ID = 'e2e-board-subtasks-project'
const ACTIVE_PARENT = 'e2e-parent-active'
const DONE_PARENT = 'e2e-parent-done'
const READY_PARENT = 'e2e-parent-ready'

/** 从数据根里取宿主启动时建的第一个会话。 */
function firstSession(home) {
  for (const text of readSessionLogs(home)) {
    const line = text.split('\n').find((item) => item !== '')
    if (line === undefined) continue
    try {
      const event = JSON.parse(line)
      if (event.type === 'session' && typeof event.id === 'string' && typeof event.cwd === 'string') {
        return { id: event.id, cwd: event.cwd }
      }
    } catch { continue }
  }
  return null
}

/** 把该会话登记成项目。 */
function seedProject(home, session) {
  mkdirSync(join(home, 'dsh-leader-agent'), { recursive: true })
  writeFileSync(join(home, 'dsh-leader-agent', 'projects.json'), `${JSON.stringify({
    version: 1,
    projects: [{
      id: PROJECT_ID,
      name: 'subtasks',
      directory: session.cwd,
      leaderSessionId: session.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }],
  }, null, 2)}\n`)
}

/**
 * 种两组父子卡：
 * - active 父卡 #1，子卡 #2（active）与 #3（done）：验证嵌层、进度与 done 子卡；
 * - done 父卡 #4，子卡 #5（done）：验证 done 区父卡默认收起、展开看子卡；
 * - active 父卡 #6，子卡 #7（done）：验证全部子卡 done 时父卡是「待验收」。
 */
function seedCards(home, leaderSessionId) {
  const now = Date.now()
  const card = (id, number, title, status, extra = {}) => ({
    id,
    number,
    revision: 1,
    title,
    status,
    projectId: PROJECT_ID,
    createdAt: now - 10_000 + number,
    updatedAt: now - 10_000 + number,
    ...status === 'done' ? { doneAt: now - 5_000 + number } : {},
    ...extra,
  })
  writeFileSync(join(home, 'dsh-leader-agent', 'cards.json'), `${JSON.stringify({
    version: 1,
    counter: 7,
    cards: [
      card(ACTIVE_PARENT, 1, '父任务：拆分交付', 'active', {
        kind: '研发',
        slots: { review: { sessionId: leaderSessionId } },
        links: [{ id: 'link-parent', label: 'Issue #42', url: 'https://example.com/issues/42' }],
      }),
      card('e2e-child-active', 2, '子任务：实现', 'active', {
        parentId: ACTIVE_PARENT,
        kind: '研发',
        slots: { dev: { sessionId: leaderSessionId } },
        links: [{ id: 'link-child', label: 'PR #43', url: 'https://example.com/pulls/43' }],
      }),
      card('e2e-child-done', 3, '子任务：调研', 'done', { parentId: ACTIVE_PARENT, kind: '调研' }),
      card(DONE_PARENT, 4, '父任务：已验收', 'done', { kind: '发布' }),
      card('e2e-done-child', 5, '子任务：收尾', 'done', { parentId: DONE_PARENT, kind: '发布' }),
      card(READY_PARENT, 6, '父任务：待验收', 'active', { kind: '发布' }),
      card('e2e-ready-child', 7, '子任务：已完成', 'done', { parentId: READY_PARENT, kind: '发布' }),
    ],
  }, null, 2)}\n`)
}

test('看板父子卡：子卡嵌在父卡内、可收起展开、点子卡开子卡详情', { timeout: scenarioTimeout() }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-leader-agent-e2e-board-subtasks-'))
  const mock = await startMockProvider({})
  const problems = []
  let browser = null
  let instance = null

  t.after(() => stopScenario({ browser, instance, mock, root }))

  const first = await startInstanceIn({ root, baseUrl: mock.url })
  browser = await chromium.launch()
  const bootstrap = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
  const bootstrapPage = await bootstrap.newPage()
  watchProblems(bootstrapPage, problems)
  await bootstrapPage.goto(first.url, { waitUntil: 'domcontentloaded' })
  await waitForLocator(bootstrapPage.locator('div[role="textbox"][contenteditable="true"]').first(), {
    description: '第一段实例的输入框可编辑',
    timeoutMs: 20_000,
  })
  const session = await waitFor({
    description: '宿主启动后落盘一个空会话',
    check: () => firstSession(first.home),
    timeoutMs: 5_000,
  })
  await bootstrap.close()
  await first.stop({ keepRoot: true })

  seedProject(first.home, session)
  seedCards(first.home, session.id)

  const second = await startInstanceIn({ root, baseUrl: mock.url })
  instance = second
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  watchProblems(page, problems)
  await page.goto(second.url, { waitUntil: 'domcontentloaded' })

  await openProject(page, { description: '项目行', timeoutMs: 20_000 })
  await waitForLocator(page.locator('[data-sidebar-right-expand="true"]').first(), {
    description: '右栏的展开按钮',
    timeoutMs: 15_000,
  })
  await page.locator('[data-sidebar-right-expand="true"]').first().click({ force: true })
  await waitFor({
    description: '右栏绑定到 leader 会话',
    check: async () => {
      const rightbar = page.locator('[data-sidebar-right-session]').first()
      return (await rightbar.getAttribute('data-sidebar-right-session').catch(() => null)) === session.id
    },
    timeoutMs: 15_000,
  })
  const guideEntry = page.locator(
    '.dsh-leader-agent-guide-entry[data-sidebar-right-guide-entry="dsh-leader-agent-board"]',
  )
  await waitForLocator(guideEntry, { description: '右栏 guide 页的看板入口', timeoutMs: 15_000 })
  await guideEntry.click()

  const activeParent = page.locator(`[data-board-parent="${ACTIVE_PARENT}"]`)
  await waitForLocator(activeParent, { description: 'active 父卡容器', timeoutMs: 15_000 })
  const activeChildren = activeParent.locator('[data-board-child]')
  await waitFor({
    description: 'active 父卡内出现两张子卡',
    check: async () => (await activeChildren.count()) === 2,
    timeoutMs: 10_000,
  })
  // 子卡不占根行：根级没有 data-board-child
  assert.equal(await page.locator('.dsh-leader-agent-board-group > [data-board-child]').count(), 0)
  // 父卡自己的执行者槽位也要渲染：父卡可以绑 worker，不只是聚合容器
  assert.equal(await activeParent.locator('.dsh-leader-agent-board-card-parent-head .dsh-leader-agent-board-slot').count(), 1)
  // 进度 1/2 与读屏文案「子任务」都要在
  assert.equal((await activeParent.innerText()).includes('1/2'), true, '父卡头部应显示完成进度 1/2')
  assert.equal((await activeParent.innerText()).includes('子任务'), true, '子卡应有读屏可见的归属文案')
  assert.equal((await activeParent.locator('[data-board-children-toggle]').getAttribute('aria-expanded')), 'true')
  // active 父卡里的 done 子卡只在这里出现一次，不能同时提升到 done 区
  assert.equal(await page.locator('[data-board-child="e2e-child-done"]').count(), 1)
  // 子卡完成行不显示耗时；父卡自己的完成行仍保留
  assert.equal(await page.locator('[data-board-child="e2e-child-done"] .dsh-leader-agent-board-done-time').count(), 0)

  // 收起：子卡区消失，aria-expanded 变 false；再展开回来
  await activeParent.locator('[data-board-children-toggle]').click()
  await waitFor({
    description: '父卡收起后子卡不再渲染',
    check: async () => (await activeChildren.count()) === 0,
    timeoutMs: 5_000,
  })
  assert.equal(await activeParent.locator('[data-board-children-toggle]').getAttribute('aria-expanded'), 'false')
  await activeParent.locator('[data-board-children-toggle]').click()
  await waitFor({
    description: '父卡重新展开后子卡出现',
    check: async () => (await activeChildren.count()) === 2,
    timeoutMs: 5_000,
  })

  // 点子卡开的是子卡详情，不是父卡详情
  await activeParent.locator('[data-board-child="e2e-child-active"]').click()
  const detail = page.locator('.dsh-leader-agent-card-detail')
  await waitForLocator(detail, { description: '子卡详情浮层', timeoutMs: 10_000 })
  assert.equal((await detail.locator('.dsh-leader-agent-card-detail-title').innerText()).includes('子任务：实现'), true)
  await detail.locator('.dsh-leader-agent-card-detail-close').click()

  // 全部子卡 done 的 active 父卡显示「待验收」，不是 done
  const readyParent = page.locator(`[data-board-parent="${READY_PARENT}"]`)
  await waitForLocator(readyParent, { description: '待验收父卡容器', timeoutMs: 10_000 })
  const readySignal = readyParent.locator('.dsh-leader-agent-board-signal-ready')
  assert.equal(await readySignal.count(), 1, '子卡全 done 的父卡应显示 ready 信号')
  assert.equal(await readySignal.getAttribute('title'), '待验收')

  // done 区：父卡默认收起为一行，展开后才看到 done 子卡
  await page.locator('.dsh-leader-agent-board-done-toggle').click()
  const doneParent = page.locator(`[data-board-parent="${DONE_PARENT}"]`)
  await waitForLocator(doneParent, { description: 'done 父卡行', timeoutMs: 10_000 })
  assert.equal(await doneParent.locator('[data-board-child]').count(), 0, 'done 父卡默认收起')
  await doneParent.locator('[data-board-children-toggle]').click()
  await waitFor({
    description: 'done 父卡展开后出现子卡',
    check: async () => (await doneParent.locator('[data-board-child]').count()) === 1,
    timeoutMs: 5_000,
  })
  assert.equal(await doneParent.locator('[data-board-child] .dsh-leader-agent-board-done-time').count(), 0)
  assert.equal(await doneParent.locator('.dsh-leader-agent-board-card-done-parent-row .dsh-leader-agent-board-done-time').count(), 1)

  const artifacts = join(WORKTREE, '.dev', 'e2e-artifacts', `board-subtasks-${process.pid}`)
  mkdirSync(artifacts, { recursive: true })
  await page.screenshot({ path: join(artifacts, 'subtasks.png') })
  console.log(`[e2e] 截图 ${join(artifacts, 'subtasks.png')}`)

  assert.deepEqual(problems, [], '页内不应有未处理的异常或 console 错误')
})
