/**
 * 看板卡片行。
 *
 * 卡面零操作铬：只做信息与导航，不放操作按钮。active 卡按
 * 「编号 / 分类 + 信号灯 → 标题 → 链接 → 已挂载会话」组织；done 卡单行轻量
 * 变体。点卡面开详情，点链接跳目标，点会话打开该会话。
 *
 * 父子关系只展开一层：父卡是白卡容器，子卡是容器内的浅灰块。父卡也可以绑定
 * 执行者，信号由自己的槽位与直接子卡聚合；全部子卡 done 显示待验收（ready），
 * 不自动完成父卡。子卡的归属用行首 `↳` 表达，文字只留给读屏（sr-only），
 * 右上角让给状态与进度。
 *
 * 信息层级：编号与分类是只读元信息（纯文本、不进 Tab 序），主信号独占右上；
 * 标题最多两行、与下方内容共用左缘。链接放不下时「+N」**就地展开**，不再借
 * 开详情——入口位置与导航目标保持一致。会话入口全部直出并自然换行，不收进
 * 「+N」：状态点与角色名一眼可扫，才是「谁在这张卡上」的完整答案。
 *
 * 停滞不显示时长：卡面只由空心灯表达「停了」，时长不进卡面（不与状态争头部）。
 * 完成时间仍显示在 done 行——那是历史浏览的排序参考。
 *
 * 卡面根是 `role="button"` 且内嵌可聚焦控件，严格说这违反 ARIA 的「button 不含
 * 可聚焦后代」。这是刻意的取舍：整卡热区与嵌套控件并存，子控件保留独立
 * 按钮语义优先，键盘可达性由子控件自己保证。
 *
 * @module dsh-leader-agent/client/board-card
 */

import { createElement, memo, useLayoutEffect, useRef, useState } from 'react'
import {
  cardKind,
  cardSignal,
  fitLinkChips,
  formatDuration,
  isCardStalled,
  slotViewsForCard,
} from './board-projection.js'
import { isJumpableLink, linkRowKey, planLinkRow } from './link-row.js'
import { slotDisplayName } from './locales.js'
import { productIcon } from './icons.js'

/** 没有子卡时共用的空数组：默认参数每次建新数组会让 memo 失去意义。 */
const NO_CHILDREN = Object.freeze([])

/**
 * 键盘触发详情。
 *
 * 只在事件来自卡面根本身时触发：链接与会话是嵌套控件，它们的 Enter/Space 归自己。
 *
 * @param {object} event - 键盘事件
 * @param {object} card - 卡片
 * @param {(card: object, anchor: HTMLElement) => void} onOpenDetail - 开详情
 * @returns {void}
 */
function openDetailOnKey(event, card, onOpenDetail) {
  if (event.target !== event.currentTarget) return
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    onOpenDetail(card, event.currentTarget)
  }
}

/**
 * 链接内容：只留标签文本。
 *
 * 卡面一行可能排到七八条链接，每条都前置一个链图标会连成一片点阵，比文字本身
 * 更抢眼——链接的类型识别留给详情浮层，卡面只表达「这里有哪些产物」。
 *
 * @param {object} link - 链接
 * @returns {object} React 元素
 */
function linkContent(link) {
  return createElement(
    'span',
    { className: 'dsh-leader-agent-board-link-body' },
    createElement('span', { className: 'dsh-leader-agent-board-link-label' }, link.label ?? ''),
  )
}

/**
 * 链接行：可见链接按实测宽度算，放不下的收进「+N」。
 *
 * 测量层是全量链接的不可见副本（`visibility: hidden` 仍参与布局），宽度变化
 * 后重排——收缩后仍能量到被收起的条目。展开态不再测量：全部直出并换行，
 * 行宽不再影响可见集合。
 *
 * @param {object} props - 组件属性
 * @param {object[]} props.links - 链接列表
 * @param {(anchor: HTMLElement) => void} props.onOpenDetail - 开详情
 * @param {(key: string, params?: Record<string, unknown>) => string} props.t - 当前语言的翻译函数
 * @returns {object} React 元素
 */
function BoardLinks({ links, onOpenDetail, t }) {
  const row = useRef(null)
  const measure = useRef(null)
  const [visibleCount, setVisibleCount] = useState(links.length)
  const [expanded, setExpanded] = useState(false)

  useLayoutEffect(() => {
    const rowElement = row.current
    const measureElement = measure.current
    if (rowElement === null || measureElement === null) return undefined
    const fit = () => {
      if (expanded) return
      const widths = Array.from(measureElement.children)
        .map((element) => element.getBoundingClientRect().width)
      // 测量层最后一个固定是「+N」，取的是被收起链接数的上界（links.length）：
      // 实际收起几个要等排布结果出来才知道，只能按最坏情况留位——宁可少露一个
      // 条目，也不能让「+N」被挤出可视区。结构被改坏时 fitLinkChips 把非有限值当
      // 未测量，全量展示
      const overflowWidth = widths.pop() ?? 0
      // 间距取 CSS 的真值：JS 里再写一份常量，改样式时就会算错
      const gap = Number.parseFloat(getComputedStyle(rowElement).columnGap)
      setVisibleCount(fitLinkChips({
        availableWidth: rowElement.getBoundingClientRect().width,
        chipWidths: widths,
        overflowWidth,
        gap: Number.isFinite(gap) ? gap : 0,
      }))
    }
    fit()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(fit)
    observer.observe(rowElement)
    return () => observer.disconnect()
  }, [links, expanded])

  const plan = planLinkRow(links, expanded ? links.length : visibleCount)
  const indexed = links.map((link, index) => ({ link, index }))
  const shown = expanded ? indexed : indexed.slice(0, plan.visible.length)
  const overflow = expanded ? null : plan.overflow
  const remaining = links.slice(plan.visible.length)

  return createElement(
    'div',
    {
      ref: row,
      className: expanded
        ? 'dsh-leader-agent-board-card-links dsh-leader-agent-board-card-links-expanded'
        : 'dsh-leader-agent-board-card-links',
    },
    createElement(
      'div',
      { ref: measure, 'aria-hidden': 'true', className: 'dsh-leader-agent-board-links-measure' },
      links.map((link, index) => (isJumpableLink(link)
        ? createElement('a', {
            key: linkRowKey(link, index),
            href: link.url,
            tabIndex: -1,
            className: 'dsh-leader-agent-board-link',
          }, linkContent(link))
        : createElement('button', {
            key: linkRowKey(link, index),
            type: 'button',
            tabIndex: -1,
            className: 'dsh-leader-agent-board-link',
          }, linkContent(link)))),
      createElement(
        'button',
        { type: 'button', tabIndex: -1, className: 'dsh-leader-agent-board-link dsh-leader-agent-board-link-overflow' },
        plan.measureOverflow,
      ),
    ),
    shown.map(({ link, index }) => (isJumpableLink(link)
      ? createElement('a', {
          key: linkRowKey(link, index),
          href: link.url,
          target: '_blank',
          rel: 'noreferrer',
          title: link.purpose || link.url,
          className: 'dsh-leader-agent-board-link',
          onClick: (event) => { event.stopPropagation() },
        }, linkContent(link))
      : createElement('button', {
          key: linkRowKey(link, index),
          type: 'button',
          title: link.purpose || link.label,
          className: 'dsh-leader-agent-board-link',
          onClick: (event) => {
            event.stopPropagation()
            onOpenDetail(event.currentTarget)
          },
        }, linkContent(link)))),
    overflow !== null || expanded
      ? createElement('button', {
          type: 'button',
          'aria-expanded': expanded,
          title: expanded ? undefined : remaining.map((link) => link.label).join(' · '),
          className: 'dsh-leader-agent-board-link dsh-leader-agent-board-link-overflow',
          onClick: (event) => {
            event.stopPropagation()
            setExpanded((value) => !value)
          },
        }, expanded ? t('common.collapse') : overflow)
      : null,
  )
}

/**
 * 状态档位到字典键。
 *
 * 信号灯是纯图形，档位名只出现在 title 里。`unknown` 与 `none` 不是同义：
 * 前者是「读不到这个会话」，后者是「没有会话可读」。`ready` 是父卡专属的
 * 待验收档，不是 done。
 */
const STATE_LABEL_KEYS = {
  waiting: 'board.state.waiting',
  attention: 'board.state.attention',
  running: 'board.state.running',
  unread: 'board.state.unread',
  idle: 'board.state.idle',
  ready: 'board.state.ready',
  empty: 'board.state.empty',
  unknown: 'board.state.unknown',
  none: 'board.state.none',
}

/**
 * 子卡归属标识：行首折角 + 只给读屏的「子任务」。
 *
 * 层级不能只靠浅灰块：done 子卡是紧凑行，没有块面差时仍要能看出它属于哪张
 * 父卡。`↳` 是纯视觉，文字留在 sr-only 里供读屏与回归断言使用。
 *
 * @param {(key: string) => string} t - 当前语言的翻译函数
 * @returns {object[]} React 元素
 */
function childBadge(t) {
  return [
    createElement(
      'span',
      { key: 'mark', className: 'dsh-leader-agent-board-card-child-mark', 'aria-hidden': 'true' },
      '↳',
    ),
    createElement(
      'span',
      { key: 'label', className: 'dsh-leader-agent-board-sr-only' },
      t('board.child.badge'),
    ),
  ]
}

/**
 * 父卡的展开 / 收起开关。
 *
 * 只切换子卡区，不打开详情；`stopPropagation` 避免冒泡成整卡点击。
 *
 * @param {object} props - 组件属性
 * @param {boolean} props.expanded - 是否展开
 * @param {() => void} props.onToggle - 切换
 * @param {string} [props.className] - 追加类名
 * @param {(key: string) => string} props.t - 翻译函数
 * @returns {object} React 元素
 */
function ChildrenToggle({ expanded, onToggle, className, t }) {
  return createElement(
    'button',
    {
      type: 'button',
      className: className === undefined
        ? 'dsh-leader-agent-board-children-toggle'
        : `dsh-leader-agent-board-children-toggle ${className}`,
      'aria-label': t('board.children.toggle'),
      'aria-expanded': expanded,
      'data-board-children-toggle': '',
      onClick: (event) => {
        event.stopPropagation()
        onToggle()
      },
    },
    createElement(
      'span',
      {
        className: expanded
          ? 'dsh-leader-agent-board-children-chevron dsh-leader-agent-board-children-chevron-open'
          : 'dsh-leader-agent-board-children-chevron',
      },
      productIcon('chevron-right-outline', { size: 12 }),
    ),
  )
}

/**
 * 卡片头部：只读身份在左，进度与主信号在右。
 *
 * @param {object} props - 组件属性
 * @param {object} props.card - 卡片
 * @param {string} props.signal - 信号档位
 * @param {boolean} props.stalled - 是否停滞
 * @param {string | null} props.kind - 分类
 * @param {object[]} props.childCards - 直接子卡
 * @param {boolean} props.expanded - 子卡区是否展开
 * @param {() => void} props.onToggle - 切换子卡区
 * @param {'default' | 'parent' | 'child'} props.variant - 卡面变体
 * @param {(key: string) => string} props.t - 翻译函数
 * @returns {object} React 元素
 */
function CardHead({ card, signal, stalled, kind, childCards, expanded, onToggle, variant, t }) {
  const doneChildren = childCards.filter((child) => child?.status === 'done').length
  const idChildren = []
  if (childCards.length > 0) {
    idChildren.push(createElement(ChildrenToggle, {
      key: 'toggle',
      expanded,
      onToggle,
      t,
    }))
  }
  if (variant === 'child') idChildren.push(...childBadge(t))
  idChildren.push(createElement(
    'span',
    { key: 'number', className: 'dsh-leader-agent-board-card-number' },
    `#${card.number ?? '?'}`,
  ))
  if (kind !== null) {
    idChildren.push(
      createElement(
        'span',
        { key: 'separator', className: 'dsh-leader-agent-board-card-kind-separator' },
        '/',
      ),
      createElement(
        'span',
        { key: 'kind', className: 'dsh-leader-agent-board-card-kind', title: kind },
        kind,
      ),
    )
  }
  return createElement(
    'div',
    { className: 'dsh-leader-agent-board-card-head' },
    createElement('div', { className: 'dsh-leader-agent-board-card-id' }, idChildren),
    createElement(
      'div',
      { className: 'dsh-leader-agent-board-card-head-status' },
      childCards.length > 0
        ? createElement(
            'span',
            { className: 'dsh-leader-agent-board-children-progress' },
            `${doneChildren}/${childCards.length}`,
          )
        : null,
      createElement(
        'span',
        { className: 'dsh-leader-agent-board-signal-slot' },
        createElement('span', {
          className: `dsh-leader-agent-board-signal dsh-leader-agent-board-signal-${signal}${stalled ? ' dsh-leader-agent-board-signal-hollow' : ''}`,
          title: STATE_LABEL_KEYS[signal] === undefined ? signal : t(STATE_LABEL_KEYS[signal]),
        }),
      ),
    ),
  )
}

/**
 * 会话入口：状态点 + 角色名，方向箭头只在 hover 与键盘焦点时出现。
 *
 * 显示名优先取项目 `SLOTS.md` 的 `label:`，其次内置槽位的 locale 翻译，最后
 * 是槽位名本身。槽位键仍是机器标识，不随显示名变化。
 *
 * @param {object} props - 组件属性
 * @param {object} props.slot - 槽位视图（已绑定会话）
 * @param {(sessionId: string) => void} props.onOpenSession - 打开会话
 * @param {Record<string, string> | undefined} props.labels - 项目下发的槽位显示名
 * @param {(key: string) => string} props.t - 当前语言的翻译函数
 * @returns {object} React 元素
 */
function BoardSlot({ slot, onOpenSession, labels, t }) {
  const stateKey = STATE_LABEL_KEYS[slot.state]
  const stateLabel = stateKey === undefined ? slot.state : t(stateKey)
  const name = slotDisplayName(slot.name, labels, t)
  return createElement(
    'button',
    {
      type: 'button',
      className: 'dsh-leader-agent-board-slot',
      title: t('board.slot.title', { name, state: stateLabel }),
      onClick: (event) => {
        event.stopPropagation()
        onOpenSession(slot.sessionId)
      },
    },
    createElement('span', {
      className: `dsh-leader-agent-board-slot-dot dsh-leader-agent-board-slot-dot-${slot.state}`,
    }),
    createElement('span', { className: 'dsh-leader-agent-board-slot-name' }, name),
    createElement(
      'span',
      { className: 'dsh-leader-agent-board-slot-arrow', 'aria-hidden': 'true' },
      productIcon('chevron-right-outline', { size: 12 }),
    ),
  )
}

/**
 * 线路图模式下的执行者圆点。
 *
 * 窄栏里放不下「状态点 + 角色名 + 箭头」，只留一个首字圆点；完整名字与状态在
 * `title` 里，同时并进 `aria-label`——状态不能只挂在 `title` 上，读屏用户拿不到
 * 悬停提示。点击仍然打开该会话。它不是另一套语义，只是同一个入口的紧凑形态。
 *
 * @param {object} props - 组件属性
 * @param {object} props.slot - 槽位视图（已绑定会话）
 * @param {(sessionId: string) => void} props.onOpenSession - 打开会话
 * @param {Record<string, string> | undefined} props.labels - 项目下发的槽位显示名
 * @param {(key: string) => string} props.t - 当前语言的翻译函数
 * @returns {object} React 元素
 */
function BoardRailSlot({ slot, onOpenSession, labels, t }) {
  const stateKey = STATE_LABEL_KEYS[slot.state]
  const stateLabel = stateKey === undefined ? slot.state : t(stateKey)
  const name = slotDisplayName(slot.name, labels, t)
  const label = t('board.slot.title', { name, state: stateLabel })
  return createElement(
    'button',
    {
      type: 'button',
      className: `dsh-leader-agent-board-rail-slot dsh-leader-agent-board-rail-slot-${slot.state}`,
      'data-rail-slot': '',
      'data-rail-state': slot.state,
      title: label,
      'aria-label': label,
      onClick: (event) => {
        event.stopPropagation()
        onOpenSession(slot.sessionId)
      },
    },
    name.slice(0, 1),
  )
}

/**
 * 看板卡片行。
 *
 * @param {object} props - 组件属性
 * @param {object} props.card - 卡片
 * @param {object[]} [props.childCards] - 直接子卡；父卡时非空
 * @param {'default' | 'parent' | 'child'} [props.variant] - 卡面变体；子卡与父卡头部共用同一组件
 * @param {Map<string, object>} props.states - 会话 id 到状态
 * @param {number} props.now - 当前时间戳
 * @param {(card: object, anchor: HTMLElement) => void} props.onOpenDetail - 开详情
 * @param {(sessionId: string) => void} props.onOpenSession - 打开会话
 * @param {Record<string, string> | undefined} props.slotLabels - 项目下发的槽位显示名
 * @param {(key: string) => string} props.t - 当前语言的翻译函数（槽位显示名）
 * @returns {object} React 元素
 */
function BoardCardView({
  card,
  childCards = NO_CHILDREN,
  states,
  now,
  onOpenDetail,
  onOpenSession,
  slotLabels,
  t,
  cinema,
  variant = 'default',
}) {
  const links = Array.isArray(card.links) ? card.links : []
  const done = card.status === 'done'
  const hasChildren = childCards.length > 0
  // active 父卡默认展开（记录的是「被收起」），done 父卡默认收起为一行。
  const [activeCollapsed, setActiveCollapsed] = useState(false)
  const [doneExpanded, setDoneExpanded] = useState(false)
  const expanded = done ? doneExpanded : !activeCollapsed
  const toggle = () => {
    if (done) setDoneExpanded((value) => !value)
    else setActiveCollapsed((value) => !value)
  }
  const signal = cardSignal(card, states, childCards)
  // 停滞只看卡片自己的槽位，与 `cardSignal` 一致：父卡若没有自己的槽位就是未派活，
  // 不计停滞；先绑槽位后挂子卡的存量卡按自己的会话判。
  const stalled = isCardStalled(card, states, now)
  const kind = cardKind(card)
  const slots = slotViewsForCard(card, states).filter((slot) => slot.sessionId !== '')

  const openCard = (event) => onOpenDetail(card, event.currentTarget)
  const onKeyDown = (event) => openDetailOnKey(event, card, onOpenDetail)

  if (done) {
    if (hasChildren) {
      const doneChildren = childCards.filter((child) => child.status === 'done')
      return createElement(
        'div',
        { className: 'dsh-leader-agent-board-card-done-parent', 'data-board-parent': card.id },
        createElement(
          'div',
          {
            className: 'dsh-leader-agent-board-card-done dsh-leader-agent-board-card-done-parent-row',
            role: 'button',
            tabIndex: 0,
            onClick: openCard,
            onKeyDown,
          },
          createElement(ChildrenToggle, {
            expanded,
            onToggle: toggle,
            className: 'dsh-leader-agent-board-card-done-children-toggle',
            t,
          }),
          createElement(
            'span',
            { className: 'dsh-leader-agent-board-done-check' },
            productIcon('check-circle-outline', { size: 14 }),
          ),
          createElement(
            'span',
            { className: 'dsh-leader-agent-board-card-number' },
            `#${card.number ?? '?'}`,
          ),
          createElement(
            'span',
            { className: 'dsh-leader-agent-board-done-title', title: card.title },
            card.title ?? '',
          ),
          createElement(
            'span',
            { className: 'dsh-leader-agent-board-children-progress' },
            `${doneChildren.length}/${childCards.length}`,
          ),
          typeof card.doneAt === 'number'
            ? createElement('span', { className: 'dsh-leader-agent-board-done-time' }, formatDuration(card.doneAt, now))
            : null,
        ),
        expanded
          ? createElement(
              'div',
              { className: 'dsh-leader-agent-board-children dsh-leader-agent-board-children-done' },
              doneChildren.map((child) => createElement(BoardCard, {
                key: child.id,
                card: child,
                variant: 'child',
                states,
                now,
                slotLabels,
                t,
                onOpenDetail,
                onOpenSession,
              })),
            )
          : null,
      )
    }
    return createElement(
      'div',
      {
        className: variant === 'child'
          ? 'dsh-leader-agent-board-card-done dsh-leader-agent-board-card-done-child'
          : 'dsh-leader-agent-board-card-done',
        role: 'button',
        tabIndex: 0,
        'data-board-child': variant === 'child' ? card.id : undefined,
        onClick: openCard,
        onKeyDown,
      },
      createElement(
        'span',
        { className: 'dsh-leader-agent-board-done-check' },
        productIcon('check-circle-outline', { size: 14 }),
      ),
      variant === 'child' ? childBadge(t) : null,
      createElement('span', { className: 'dsh-leader-agent-board-card-number' }, `#${card.number ?? '?'}`),
      createElement('span', { className: 'dsh-leader-agent-board-done-title', title: card.title }, card.title ?? ''),
      // 子卡完成行不展示耗时：父卡里的子卡密度已经很高，doneAt 不是验收依据
      variant !== 'child' && typeof card.doneAt === 'number'
        ? createElement('span', { className: 'dsh-leader-agent-board-done-time' }, formatDuration(card.doneAt, now))
        : null,
    )
  }

  const cardClass = hasChildren
    ? 'dsh-leader-agent-board-card dsh-leader-agent-board-card-parent-head'
    : variant === 'child'
      ? 'dsh-leader-agent-board-card dsh-leader-agent-board-card-child'
      : cinema
        ? 'dsh-leader-agent-board-card dsh-leader-agent-board-card-rail'
        : 'dsh-leader-agent-board-card'

  const cardElement = createElement(
    'div',
    {
      className: cardClass,
      role: 'button',
      tabIndex: 0,
      'data-board-child': variant === 'child' ? card.id : undefined,
      onClick: openCard,
      onKeyDown,
    },
    createElement(CardHead, {
      card,
      signal,
      stalled,
      kind,
      childCards,
      expanded,
      onToggle: toggle,
      variant,
      t,
    }),
    createElement('span', { className: 'dsh-leader-agent-board-card-title', title: card.title }, card.title ?? ''),
    links.length > 0
      ? createElement(BoardLinks, { links, onOpenDetail: (anchor) => onOpenDetail(card, anchor), t })
      : null,
    // 线路图模式把执行者移到卡面右侧的竖槽：它要成为图上的独立节点，留在卡里
    // 就画不出支线（SVG 垫在卡面下面）
    cinema
      ? null
      : slots.length > 0
        ? createElement(
            'div',
            { className: 'dsh-leader-agent-board-card-slots' },
            slots.map((slot) => createElement(BoardSlot, {
              key: slot.name,
              slot,
              onOpenSession,
              labels: slotLabels,
              t,
            })),
          )
        : null,
  )

  // 父卡：白卡容器 + 展开时的浅灰子卡块。子卡区在父卡头之外，点父卡头才开
  // 父卡详情，点子卡块开子卡详情。
  const content = hasChildren
    ? createElement(
        'div',
        { className: 'dsh-leader-agent-board-card-parent', 'data-board-parent': card.id },
        cardElement,
        expanded
          ? createElement(
              'div',
              { className: 'dsh-leader-agent-board-children' },
              childCards
                .filter((child) => child.status !== 'archived')
                .map((child) => createElement(BoardCard, {
                  key: child.id,
                  card: child,
                  variant: 'child',
                  states,
                  now,
                  slotLabels,
                  t,
                  onOpenDetail,
                  onOpenSession,
                })),
            )
          : null,
      )
    : cardElement

  if (!cinema) return content

  // 执行者全部展示，不折叠：竖槽高于卡面时行跟着长高，卡片居中，支线自然散开
  return createElement(
    'div',
    {
      className: 'dsh-leader-agent-board-rail-row',
      'data-rail-row': '',
      'data-rail-status': signal,
    },
    content,
    slots.length > 0
      ? createElement(
          'div',
          { className: 'dsh-leader-agent-board-rail-slots' },
          slots.map((slot) => createElement(BoardRailSlot, {
            key: slot.name,
            slot,
            onOpenSession,
            labels: slotLabels,
            t,
          })),
        )
      : null,
  )
}

/**
 * 看板卡片行。
 *
 * 记忆化：会话状态表与卡片对象在两轮之间引用不变时不必重渲染整棵卡面——流式
 * 输出期间看板会频繁收到新事件，没有这道闸，卡面上的链接测量会跟着一起跑。
 */
export const BoardCard = memo(BoardCardView)
