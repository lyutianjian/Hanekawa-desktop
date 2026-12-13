/**
 * The side panel's 「线程」 section: a project's coordination threads, one line
 * each, grouped under foldable bands. A row opens the thread's page; its
 * actions live in a menu behind the trailing ⋯, shown on hover.
 *
 * The list reconciles keyed groups and rows: it can repaint on every
 * coordination push, and a button rebuilt under the pointer would swallow the
 * click that is on its way. The row menu is one persistent node beside the list,
 * anchored to the open row by the stylesheet, so a push that redraws the list
 * leaves the menu the user is aiming at alone.
 */

import type { ThreadPanelGroup, ThreadPanelIntent, ThreadPanelMenu, ThreadPanelRow, ThreadPanelView } from '../model/threadPanel.js'
import type { ThreadTone } from '../model/coordinationStatus.js'
import { button, nameButton } from './controls.js'
import { dismissable } from './dismiss.js'
import { focusByKey, followPointer, heldFocusKey, rovingFocus } from './focus.js'
import { icon, type IconName } from './icons.js'
import { el, reconcile, replace } from './dom.js'
import { createPresence } from './presence.js'

export interface ThreadPanelDom {
  render(view: ThreadPanelView): void
  /** For a list going off screen: a menu must not outlive the rows it hangs from. */
  closeMenu(): void
}

export const TONE_ICON: Readonly<Record<ThreadTone, IconName>> = {
  running: 'spinner',
  attention: 'alert-circle',
  danger: 'x-circle',
  neutral: 'circle',
  muted: 'check-circle',
}

export function createThreadPanelView(root: HTMLElement, onIntent: (intent: ThreadPanelIntent) => void): ThreadPanelDom {
  const list = el('div', 'thread-panel-list')
  const menu = el('div', 'thread-menu')
  menu.setAttribute('role', 'menu')
  menu.hidden = true
  const enabledItems = (): HTMLButtonElement[] =>
    Array.from(menu.querySelectorAll<HTMLButtonElement>('.thread-menu-item')).filter((item) => !item.disabled)
  menu.addEventListener('keydown', (event) => rovingFocus(event, enabledItems(), true, () => {}))
  followPointer(menu, '.thread-menu-item')
  const menuPresence = createPresence(menu, { direction: 'drop', onClosed: () => replace(menu) })
  replace(root, list, menu)

  let drawn: string | undefined
  let menuDrawn: string | undefined
  let menuOpen: ThreadPanelMenu | undefined

  const closeMenu = (): void => onIntent({ kind: 'menu', threadId: undefined })
  // The trigger is kept as well as the menu: its own click toggles.
  dismissable(['.thread-menu', '.thread-row-more'], { isOpen: () => menuOpen !== undefined, close: closeMenu })
  root.addEventListener('focusout', (event) => {
    const next = event.relatedTarget
    // `null` is this view's own repaint, not the user leaving.
    if (next === null || menuOpen === undefined) return
    if (next instanceof Node && root.contains(next)) return
    closeMenu()
  })

  const panel = el('div', 'thread-panel')
  const groups = new Map<string, ReturnType<typeof createGroup>>()
  const rows = new Map<string, ReturnType<typeof createRow>>()

  function createRow(threadId: string, sessionId: string) {
    const mark = el('span', 'thread-row-mark')
    const title = el('span', 'thread-row-title')
    const line = el('span', 'thread-row-line')
    const dot = el('span', 'thread-row-dot', icon('dot'))
    const time = el('span', 'thread-row-time')
    const main = button('thread-row-main', '', '查看线程', () => onIntent({ kind: 'view', threadId }))
    main.dataset.focusKey = `v:${threadId}`
    const more = button('thread-row-more', '', '线程操作', () => {
      onIntent({ kind: 'menu', threadId: menuOpen?.threadId === threadId ? undefined : threadId })
    }, { icon: 'more' })
    more.dataset.focusKey = `m:${threadId}`
    more.setAttribute('aria-haspopup', 'menu')
    const node = el('div', 'thread-row', main, time, more)
    return { node, sessionId, main, mark, title, line, dot, more, time }
  }

  function row(item: ThreadPanelRow, menuThreadId: string | undefined): HTMLElement {
    let entry = rows.get(item.threadId)
    if (entry?.sessionId !== item.sessionId) {
      entry = createRow(item.threadId, item.sessionId)
      rows.set(item.threadId, entry)
    }
    const { node, main, mark, title, line, dot, more, time } = entry
    if (!mark.classList.contains(`tone-${item.tone}`)) {
      mark.className = `thread-row-mark tone-${item.tone}`
      replace(mark, icon(TONE_ICON[item.tone]))
    }
    mark.title = item.statusLabel
    nameButton(main, '', `查看线程 ${item.title}（${item.statusLabel}）`)
    title.textContent = item.title
    line.textContent = item.statusLine ?? ''
    time.textContent = item.lastActivity
    reconcile(main, [mark, title, item.statusLine === undefined ? null : line, item.unread && dot])
    if (item.current) main.setAttribute('aria-current', 'true')
    else main.removeAttribute('aria-current')
    const menuHere = item.threadId === menuThreadId
    more.setAttribute('aria-expanded', String(menuHere))
    node.classList.toggle('current', item.current)
    node.classList.toggle('unread', item.unread)
    node.classList.toggle('pending', item.pending)
    node.classList.toggle('menu-open', menuHere)
    return node
  }

  function createGroup(group: ThreadPanelGroup['group']) {
    const head = button('thread-group-head', '', '线程分组', () => onIntent({ kind: 'toggle-group', group }))
    const label = el('span', 'thread-group-label')
    const count = el('span', 'thread-group-count')
    replace(head, label, count, icon('chevron-down'))
    head.dataset.focusKey = `g:${group}`
    const node = el('section', `thread-group ${group}`)
    const body = el('div', 'thread-group-body')
    return { node, head, label, count, body }
  }

  function group(section: ThreadPanelGroup, menuThreadId: string | undefined): HTMLElement {
    const entry = groups.get(section.group) ?? createGroup(section.group)
    groups.set(section.group, entry)
    const { node, head, label, count, body } = entry
    nameButton(head, '', `${section.label}（${section.folded ? '展开' : '收起'}）`)
    head.setAttribute('aria-expanded', String(!section.folded))
    label.textContent = section.label
    count.textContent = String(section.rows.length)
    reconcile(body, section.folded ? [] : section.rows.map((item) => row(item, menuThreadId)))
    reconcile(node, [head, !section.folded && body])
    return node
  }

  const noticeNode = (view: ThreadPanelView): HTMLElement | undefined =>
    view.notice === undefined ? undefined : el('div', view.noticeTone === 'error' ? 'thread-panel-notice error' : 'thread-panel-notice', view.notice)

  const emptyState = (): HTMLElement => el('div', 'thread-panel-empty',
    el('h2', 'thread-panel-empty-title', '线程'),
    el('p', 'thread-panel-empty-lead', '线程开始后，这里会跟踪它们的进展：哪些正在进行、哪些在等你处理、哪些已经完成。'),
    el('div', 'thread-panel-empty-hint', icon('overview'), el('p', undefined, '协调会话开始工作后，线程会显示在这里。')),
  )

  function renderMenu(next: ThreadPanelMenu | undefined): void {
    const signature = next === undefined ? undefined : JSON.stringify(next)
    if (signature === menuDrawn) return
    const opening = menuOpen === undefined && next !== undefined
    menuDrawn = signature
    menuOpen = next
    if (next === undefined) {
      menuPresence.set(false)
      return
    }
    const items = [
      button('thread-menu-item', '在主画布打开', '在主画布打开这个线程', () => {
        closeMenu()
        onIntent({ kind: 'open', sessionId: next.sessionId })
      }),
      next.canStop
        ? button('thread-menu-item danger', '停止', '停止这个线程', () => {
          closeMenu()
          onIntent({ kind: 'stop', threadId: next.threadId })
        }, { enabled: !next.pending })
        : undefined,
      next.canResolve
        ? button('thread-menu-item', '标为完成', '把这个线程标为已完成（之后不能再发消息）', () => {
          closeMenu()
          onIntent({ kind: 'resolve', threadId: next.threadId })
        }, { enabled: !next.pending })
        : undefined,
    ]
    replace(menu, ...items)
    menuPresence.set(true)
    if (opening) enabledItems()[0]?.focus()
  }

  return {
    render(view) {
      const menuThreadId = view.menu?.threadId
      const signature = JSON.stringify({ ...view, menu: menuThreadId })
      if (signature !== drawn) {
        drawn = signature
        const held = heldFocusKey(list)
        const visible = view.available ? view.groups : []
        const ids = new Set(visible.flatMap((section) => section.folded ? [] : section.rows.map((item) => item.threadId)))
        for (const key of rows.keys()) if (!ids.has(key)) rows.delete(key)
        for (const key of groups.keys()) if (!visible.some((section) => section.group === key)) groups.delete(key)
        if (!view.available) {
          reconcile(panel, [])
          replace(list, noticeNode(view), emptyState())
        } else {
          reconcile(panel, [noticeNode(view), ...visible.map((section) => group(section, menuThreadId))])
          reconcile(list, [panel])
        }
        if (held !== undefined && !list.contains(document.activeElement)) focusByKey(list, held)
      }
      // A closing menu hands the keyboard back to the row it hung from.
      const returning = menuOpen !== undefined && view.menu === undefined && menu.contains(document.activeElement)
      const trigger = menuOpen?.threadId
      renderMenu(view.menu)
      if (returning && trigger !== undefined) focusByKey(list, `m:${trigger}`)
    },
    closeMenu: () => renderMenu(undefined),
  }
}
