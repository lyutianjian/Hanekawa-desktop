import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { SearchQuery, replaceAll, replaceNext, setSearchQuery } from '@codemirror/search'
import { button } from './controls.js'
import { dismissable } from './dismiss.js'
import { el } from './dom.js'
import type { IconName } from './icons.js'

/** Search visible Markdown across inline formatting, without changing its DOM. */
function previewText(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: { start: number; node: Text }[] = []
  let text = ''
  let block: Element | null = null
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text) || !node.length) continue
    const parent = node.parentElement?.closest('p,li,pre,td,th,h1,h2,h3,h4,h5,h6') ?? null
    if (parent !== block && text) text += '\n'
    block = parent
    nodes.push({ start: text.length, node })
    text += node.data
  }
  function position(offset: number): [Text, number] {
    let low = 0, high = nodes.length
    while (low + 1 < high) {
      const mid = (low + high) >> 1
      if (nodes[mid].start <= offset) low = mid
      else high = mid
    }
    const { node, start } = nodes[low]
    return [node, Math.min(node.length, offset - start)]
  }
  return {
    state: EditorState.create({ doc: text }),
    locate(from: number, to: number) {
      if (!nodes.length) return
      const range = new Range()
      range.setStart(...position(from))
      range.setEnd(...position(to))
      CSS.highlights.set('file-hit', new Highlight(range))
      root.scrollTop += range.getBoundingClientRect().top - root.getBoundingClientRect().top - root.clientHeight / 2
      return range
    },
  }
}

function field(label: string) {
  const input = el('input')
  input.placeholder = label
  input.setAttribute('aria-label', label)
  input.spellcheck = false
  return input
}

export function openFileFind(host: HTMLElement, target: HTMLElement | EditorView, closed: () => void) {
  const editor = target instanceof EditorView ? target : undefined
  const input = field('查找')
  const replacement = field('替换')
  const count = el('span', 'file-find-count')
  count.setAttribute('aria-live', 'polite')
  const tool = (title: string, glyph: IconName, run: () => void) => button('file-find-tool', '', title, run, { icon: glyph })
  const flag = (title: string, glyph: IconName) => {
    const toggle = tool(title, glyph, () => {
      toggle.ariaPressed = String(toggle.ariaPressed !== 'true')
      refresh()
      input.focus()
    })
    toggle.ariaPressed = 'false'
    return toggle
  }
  const sensitive = flag('区分大小写', 'case-sensitive')
  const word = flag('全词匹配', 'whole-word')
  const regex = flag('使用正则表达式', 'regex')
  const previous = tool('上一个（Shift+Enter）', 'send', () => move(-1))
  const next = tool('下一个（Enter）', 'arrow-down', () => move(1))
  const single = tool('替换', 'replace', () => apply(false))
  const all = tool('全部替换', 'replace-all', () => apply(true))
  const second = el('div', 'file-find-row', el('div', 'file-find-field', replacement), single, all)
  second.hidden = true
  const expand = tool('切换替换', 'chevron-right', () => {
    second.hidden = !second.hidden
    expand.ariaExpanded = String(!second.hidden)
    if (second.hidden) input.focus()
    else replacement.focus()
  })
  expand.ariaExpanded = 'false'
  const first = el('div', 'file-find-row', el('div', 'file-find-field', input, sensitive, word, regex),
    count, previous, next, tool('关闭查找（Esc）', 'close', () => close(true)))
  const bar = el('div', 'file-find', editor && expand, el('div', 'file-find-rows', first, editor && second))
  const unregister = dismissable([bar], { isOpen: () => bar.isConnected, close, swallowOutsidePress: () => false })
  let preview = target instanceof HTMLElement ? previewText(target) : undefined
  let index = -1
  const starts: number[] = []
  const ends: number[] = []

  function query() {
    return new SearchQuery({
      search: input.value, replace: replacement.value, literal: true,
      caseSensitive: sensitive.ariaPressed === 'true', wholeWord: word.ariaPressed === 'true', regexp: regex.ariaPressed === 'true',
    })
  }

  function refresh(start = 0) {
    const spec = query()
    starts.length = ends.length = 0
    if (spec.valid) {
      const cursor = spec.getCursor(editor?.state ?? preview!.state)
      for (let hit = cursor.next(); !hit.done; hit = cursor.next()) {
        starts.push(hit.value.from)
        ends.push(hit.value.to)
      }
    }
    for (const control of [previous, next, single, all]) control.disabled = !starts.length
    index = starts.findIndex(from => from >= start)
    if (index < 0 && starts.length) index = 0
    input.setAttribute('aria-invalid', String(!!input.value && !spec.valid))
    move(0)
  }

  let frame = 0
  function move(delta: number) {
    cancelAnimationFrame(frame)
    CSS.highlights.delete('file-hit')
    if (!starts.length) {
      host.classList.remove('below-match')
      count.title = ''
      count.textContent = !input.value ? '' : input.getAttribute('aria-invalid') === 'true' ? '无效' : '无结果'
      return
    }
    index = (index + delta + starts.length) % starts.length
    count.textContent = `${index + 1}/${starts.length}`
    count.title = count.textContent
    const from = starts[index], to = ends[index]
    if (editor) editor.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: 'center' }) })
    const range = preview?.locate(from, to)
    frame = requestAnimationFrame(() => {
      const hit = range?.getBoundingClientRect() ?? editor?.coordsAtPos(to)
      const top = host.parentElement!.getBoundingClientRect().top
      const box = bar.getBoundingClientRect()
      // Reserve the second row for collision detection so expanding never moves
      // the controls away from the pointer.
      const height = editor && second.hidden ? box.height + first.offsetHeight + 4 : box.height
      const overlaps = hit && hit.right >= box.left && hit.left <= box.right && hit.top < top + height + 12
      host.classList.toggle('below-match', !!overlaps)
    })
  }

  function apply(every: boolean) {
    if (!editor || !starts.length) return
    editor.dispatch({ effects: setSearchQuery.of(query()) })
    if (every) replaceAll(editor)
    else replaceNext(editor)
    refresh(every ? 0 : editor.state.selection.main.from)
  }

  function close(restore = false) {
    cancelAnimationFrame(frame)
    host.classList.remove('below-match')
    unregister()
    CSS.highlights.delete('file-hit')
    closed()
    bar.remove()
    if (restore) target.focus()
  }

  bar.addEventListener('focusout', event => {
    if (event.relatedTarget instanceof Node && !bar.contains(event.relatedTarget)) close()
  })
  bar.addEventListener('keydown', event => {
    if (event.isComposing) return
    if (event.key === 'Escape') close(true)
    else if (event.key === 'Enter' && event.target === input) move(event.shiftKey ? -1 : 1)
    else if (event.key === 'Enter' && event.target === replacement) apply(false)
    else return
    event.preventDefault()
    event.stopPropagation()
  })
  input.addEventListener('input', () => refresh())
  host.append(bar)
  refresh()
  input.focus()
  return {
    close,
    select: () => input.select(),
    refresh: () => {
      if (target instanceof HTMLElement) preview = previewText(target)
      refresh()
    },
  }
}
