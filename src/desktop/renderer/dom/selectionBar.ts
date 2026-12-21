import type { SelectionQuote } from '../../../media/selectionQuotes.js'
import { button } from './controls.js'
import { el } from './dom.js'

interface Anchor { left: number; right: number; top: number; bottom: number }
interface Capture { quote: SelectionQuote; anchor: Anchor }
interface Actions {
  session(): string | undefined
  add(quote: SelectionQuote): void
  ask?(quote: SelectionQuote): void
  stale(): void
}

// The shell must not import CodeMirror (the files panel is lazy-loaded).
const editors = new WeakMap<Element, () => Capture | undefined>()
export function registerEditorSelection(content: HTMLElement, read: () => Capture | undefined): void {
  editors.set(content, read)
}

function parent(node: Node): Element | null {
  return node instanceof Element ? node : node.parentElement
}

function region(node: Node): HTMLElement | undefined {
  const element = parent(node)
  if (!element || element.closest('input,textarea,select,button,[contenteditable],[hidden],.item-meta,.md-code-lang')) return
  return element.closest<HTMLElement>('[data-quote-message],.file-markdown') ?? undefined
}

/** Resolve inside the actual source block, rather than searching the file for a possibly repeated phrase. */
function previewLine(node: Node, offset: number, end: boolean): number | undefined {
  const block = parent(node)?.closest<HTMLElement>('[data-start-line]')
  if (!block) return
  const start = Number(block.dataset.startLine)
  const last = Number(block.dataset.endLine)
  if (start === last) return start
  const row = parent(node)?.closest('tr')
  if (row && block.classList.contains('md-table-scroll')) {
    const index = (row as HTMLTableRowElement).rowIndex
    return index > 0 ? Math.min(last, start + index + 1) : start
  }
  const range = document.createRange()
  const code = block.querySelector('pre')
  range.selectNodeContents(code?.contains(node) ? code : block)
  range.setEnd(node, offset)
  const prefix = range.toString()
  const rows = (end ? prefix.replace(/\n$/, '') : prefix).match(/\n/g)?.length ?? 0
  return Math.min(last, start + rows)
}

export function captureDOM(selection: Selection, sessionId: string): Capture | undefined {
  if (selection.isCollapsed || selection.rangeCount !== 1) return
  const range = selection.getRangeAt(0)
  const root = region(range.startContainer)
  if (!root || root !== region(range.endContainer)) return
  // Never capture a language badge/copy affordance between prose and fenced code.
  const code = parent(range.startContainer)?.closest('.md-code')
  if (code !== parent(range.endContainer)?.closest('.md-code')) return
  if (!code && range.startContainer !== range.endContainer) {
    for (const block of root.querySelectorAll('.md-code')) if (range.intersectsNode(block)) return
  }
  const text = selection.toString()
  if (!text.trim()) return
  const rects = range.getClientRects()
  const backwards = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset
  const anchor = rects[backwards ? 0 : rects.length - 1] ?? range.getBoundingClientRect()
  // Count DOM text, including inline formatting and repeated passages.
  const location: { textOffset?: number } = {}
  if (root.textContent) {
    const prefix = range.cloneRange()
    prefix.selectNodeContents(root)
    prefix.setEnd(range.startContainer, range.startOffset)
    location.textOffset = prefix.toString().length
  }
  const messageId = root.dataset.quoteMessage
  if (messageId && root.closest('.sidechat-log')) {
    return { quote: { text, source: { kind: 'sidechat', sessionId, messageId, ...location } }, anchor }
  }
  if (messageId && root.closest('.pane')) return { quote: { text, source: { kind: 'message', sessionId, messageId, ...location } }, anchor }
  const path = root.dataset.quotePath
  if (!path) return
  const startLine = previewLine(range.startContainer, range.startOffset, false)
  const endLine = previewLine(range.endContainer, range.endOffset, true)
  if (startLine && endLine) return { quote: { text, source: { kind: 'file', path, startLine, endLine, ...location } }, anchor }
}

export function barPosition(rect: Anchor, width: number, height: number, viewportWidth: number, viewportHeight: number) {
  const margin = 8
  const above = rect.top - margin - height
  return {
    left: Math.max(margin, Math.min(viewportWidth - margin - width, (rect.left + rect.right - width) / 2)),
    top: Math.max(margin, Math.min(viewportHeight - margin - height, above >= margin ? above : rect.bottom + margin)),
  }
}

/** One listener set for the lifetime of the renderer, not one per tab or streaming row. */
export function installSelectionBar(actions: Actions): void {
  let pending: { quote: SelectionQuote; sessionId: string; origin: Node } | undefined
  let frame: number | undefined
  const apply = (callback: Actions['add']) => {
    const saved = pending
    close()
    if (!saved) return
    if (actions.session() !== saved.sessionId) return actions.stale()
    callback(saved.quote)
  }
  const add = () => apply(actions.add)
  const action = button('selection-add', '引用', '引用到主对话（Alt + Enter）', add, { icon: 'plus' })
  action.setAttribute('aria-keyshortcuts', 'Alt+Enter')
  const bar = el('div', 'selection-bar', action)
  const ask = actions.ask
  const side = ask && button('selection-ask', '侧聊', '添加到侧边聊天', () => apply(ask), { icon: 'message-circle' })
  if (side) bar.appendChild(side)
  bar.setAttribute('role', 'group')
  bar.setAttribute('aria-label', '选中文字')
  bar.addEventListener('mousedown', event => event.preventDefault())

  function close(): void {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    if (pending) bar.remove()
    pending = undefined
  }

  function show(sessionId: string, origin: Node, capture?: Capture): void {
    close()
    if (!capture?.quote.text.trim() || actions.session() !== sessionId) return
    pending = { quote: capture.quote, sessionId, origin }
    if (side) side.hidden = capture.quote.source.kind === 'sidechat'
    document.body.appendChild(bar)
    const { left, top } = barPosition(capture.anchor, bar.offsetWidth, bar.offsetHeight, window.innerWidth, window.innerHeight)
    bar.style.setProperty('--selection-x', left + 'px')
    bar.style.setProperty('--selection-y', top + 'px')
  }

  function capture(target: EventTarget | null, keyboard = false): void {
    if (!(target instanceof Element) || bar.contains(target) || target.closest('input,textarea,select,button')) return
    const sessionId = actions.session()
    if (!sessionId) return
    const content = target.closest('.cm-content') ?? (target.closest('.cm-editor') && document.activeElement)
    const editor = content && editors.get(content)
    if (content && editor) {
      close()
      // CodeMirror finishes a pointer selection on mouseup, after pointerup.
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (content.isConnected && content === document.activeElement) show(sessionId, content, editor())
      })
      return
    }
    const selection = window.getSelection()
    if (selection?.anchorNode && !selection.isCollapsed && (keyboard || region(target) === region(selection.anchorNode))) {
      show(sessionId, selection.anchorNode, captureDOM(selection, sessionId))
    }
  }

  // A drag can end in the gutter even when the entire range is in one
  // message. Match its anchor to the source where the drag began.
  let dragStart: Element | undefined
  document.addEventListener('pointerdown', event => {
    if (!bar.contains(event.target as Node)) close()
    if (event.button !== 0) return
    const target = event.target
    dragStart = target instanceof Element && (region(target) || target.closest('.cm-editor')) ? target : undefined
  }, true)
  document.addEventListener('pointerup', event => {
    if (event.button !== 0) return
    const target = dragStart ?? event.target
    dragStart = undefined
    capture(target)
  }, true)
  document.addEventListener('pointercancel', () => { dragStart = undefined }, true)
  document.addEventListener('keyup', event => {
    if (event.isComposing) return
    if ((event.shiftKey && /^(Arrow|Home|End|Page)/.test(event.key))
      || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a')) capture(event.target, true)
  }, true)
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return
    if (!pending) {
      if (frame !== undefined) close()
      return
    }
    if (event.key === 'Escape' || (event.key === 'Enter' && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey)) {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') close()
      else add()
    } else if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key !== 'Shift') close()
  }, true)
  document.addEventListener('selectionchange', () => {
    // A growing Markdown block can detach the selected text. Keep the captured
    // snapshot until the next interaction; never re-read a different sentence.
    if (pending && pending.origin.isConnected && window.getSelection()?.isCollapsed) close()
  })
  document.addEventListener('scroll', event => {
    if (pending && (!pending.origin.isConnected || (event.target instanceof Node && event.target.contains(pending.origin)))) close()
  }, true)
  document.addEventListener('focusin', event => {
    if (!bar.contains(event.target as Node)) close()
  }, true)
  window.addEventListener('resize', close)
  window.addEventListener('blur', () => {
    dragStart = undefined
    close()
  })
}
