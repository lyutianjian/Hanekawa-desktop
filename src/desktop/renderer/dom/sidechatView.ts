import type { SelectionQuote } from '../../../media/selectionQuotes.js'
import { SidechatThread, type SidechatClient, type SidechatTurn } from '../model/sidechat.js'
import { button, nameButton } from './controls.js'
import { el, replace } from './dom.js'
import { markdownNode } from './markdownView.js'
import { quoteNode } from './quoteView.js'

interface Actions {
  onOccupiedChanged?(): void
  quote(quote: SelectionQuote): void
  focusMain(): void
}

function resizeGrip(panel: HTMLElement, parent: HTMLElement): HTMLElement {
  const grip = el('div', 'sidechat-grip')
  grip.tabIndex = 0
  grip.setAttribute('role', 'separator')
  grip.setAttribute('aria-label', '调整侧聊高度')
  grip.setAttribute('aria-orientation', 'horizontal')
  function resize(px: number): void {
    const max = Math.round(parent.clientHeight * 0.85)
    const height = Math.min(max, Math.max(160, px))
    panel.style.height = height + 'px'
    grip.setAttribute('aria-valuenow', String(Math.round(height * 100 / (max || 1))))
  }
  grip.addEventListener('keydown', event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    resize(panel.offsetHeight + (event.key === 'ArrowUp' ? 24 : -24))
  })
  let drag: { start: number; height: number; pointer: number } | undefined
  grip.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return
    grip.setPointerCapture(event.pointerId)
    drag = { start: event.clientY, height: panel.offsetHeight, pointer: event.pointerId }
  })
  grip.addEventListener('pointermove', event => {
    if (drag?.pointer === event.pointerId) resize(drag.height + drag.start - event.clientY)
  })
  grip.addEventListener('lostpointercapture', () => { drag = undefined })
  return grip
}

/** A sibling of the main transcript, never a form inside the composer. Keep
 * both editors mounted: collapse must not cancel, steal focus or lose selection. */
export function createSidechatView(parent: HTMLElement, bar: HTMLElement, sessionId: string, client: SidechatClient, actions: Actions) {
  const thread = new SidechatThread(sessionId, client, paint)
  let active = false
  let expanded = false
  let follow = true
  const trigger = button('sidechat-trigger', '', '侧边聊天', () => expanded ? collapse() : open(), { icon: 'message-circle' })
  bar.appendChild(trigger)
  const stamp = el('span', 'sidechat-stamp')
  const clear = button('sidechat-clear', '清空', '清空侧聊历史和草稿', () => {
    void thread.control('clear')
    input.focus()
  })
  const hide = button('sidechat-hide', '', '收起侧聊', collapse, { icon: 'chevron-down' })
  const header = el('div', 'sidechat-header', el('strong', '', '侧聊'), stamp, clear, hide)
  const progress = el('span')
  progress.setAttribute('role', 'status')
  const sync = button('sidechat-sync', '', '同步最新上下文', () => {
    void thread.sync()
    input.focus()
  })
  const updates = el('div', 'sidechat-actions', progress, sync)
  const intro = el('div', 'sidechat-intro', '首次发送时继承主对话。仅供问答，不执行工具。')
  const log = el('div', 'sidechat-log', intro)
  log.setAttribute('aria-label', '侧聊记录')
  log.tabIndex = 0
  log.addEventListener('scroll', () => {
    if (!panel.hidden) follow = log.scrollHeight - log.scrollTop - log.clientHeight < 32
  })
  const error = el('div', 'sidechat-error')
  error.setAttribute('role', 'alert')
  const selections = el('div', 'sidechat-selections')
  selections.setAttribute('role', 'list')
  const input = el('textarea', 'sidechat-input')
  input.rows = 1
  input.placeholder = '问一个侧聊问题…'
  input.setAttribute('aria-label', '侧聊问题')
  const send = button('sidechat-send', '', '发送侧聊问题', submit, { icon: 'send' })
  const stop = button('sidechat-stop', '', '停止侧聊回答', () => void thread.control('stop'), { icon: 'stop' })
  const panel = el('section', 'sidechat-panel')
  panel.setAttribute('aria-label', '侧边聊天')
  panel.appendChild(resizeGrip(panel, parent))
  panel.appendChild(header)
  panel.appendChild(updates)
  panel.appendChild(log)
  panel.appendChild(error)
  panel.appendChild(selections)
  panel.appendChild(el('div', 'sidechat-editor', input, send, stop))
  parent.appendChild(panel)
  panel.addEventListener('keydown', event => {
    // The global shell keymap also owns Escape, Enter and permission replies.
    // Keep keys local while focus is in this independent editor.
    event.stopPropagation()
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') { event.preventDefault(); collapse() }
    else if (event.target === input && event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.preventDefault()
      if (!event.repeat) submit()
    }
  })
  input.addEventListener('input', () => { thread.draft = input.value; controls() })

  function submit(): void {
    if (!active || panel.hidden || thread.busy || !thread.draft.trim()) return
    follow = true
    void thread.send()
    input.focus()
  }

  function collapse(): void {
    expanded = false
    visibility()
    if (active) actions.focusMain()
  }

  function open(quote?: SelectionQuote): void {
    if (!active) return
    if (quote) thread.add(quote)
    expanded = true
    visibility()
    input.focus()
  }

  function visibility(): void {
    trigger.hidden = !active
    panel.hidden = !active || !expanded
    trigger.setAttribute('aria-expanded', String(expanded))
    if (!panel.hidden && follow) log.scrollTop = log.scrollHeight
  }

  let occupied = false
  function controls(): void {
    const next = thread.occupied
    if (next !== occupied) {
      occupied = next
      actions.onOccupiedChanged?.()
    }
    clear.disabled = !thread.occupied || thread.starting || thread.clearing || thread.syncing
    sync.disabled = thread.busy || thread.clearing || thread.syncing
    input.readOnly = thread.starting || thread.clearing
    send.hidden = thread.busy
    send.disabled = !thread.draft.trim() || thread.clearing || thread.syncing
    stop.hidden = !thread.busy
    stop.disabled = thread.stopping || thread.starting || thread.clearing
    trigger.classList.toggle('running', thread.busy)
  }

  function row(turn: SidechatTurn) {
    const answer = el('div', 'sidechat-answer')
    const footer = el('div', 'sidechat-actions')
    const previous = thread.turns.at(-2)
    const separator = previous && previous.request.branchId !== turn.request.branchId
      ? el('div', 'sidechat-intro', '新侧聊 · 不含上方旧问答') : undefined
    const node = el('article', 'sidechat-turn', separator, ...turn.quotes.map(q => quoteNode(q)),
      el('div', 'sidechat-question', turn.question), answer, footer)
    node.tabIndex = -1
    log.appendChild(node)
    return { turn, node, answer, footer, finished: false }
  }

  const rows: ReturnType<typeof row>[] = []
  let paintedQuotes: SelectionQuote[] | undefined
  function paint(): void {
    controls()
    if (input.value !== thread.draft) input.value = thread.draft
    if (thread.quotes !== paintedQuotes) {
      paintedQuotes = thread.quotes
      replace(selections, ...thread.quotes.map((quote, index) => quoteNode(quote, { remove() {
        thread.quotes = thread.quotes.filter((_, i) => i !== index)
        thread.error = undefined
        paint()
        input.focus()
      } })))
    }
    error.hidden = !thread.error
    error.textContent = thread.error ?? ''
    const last = thread.last
    intro.hidden = !!last
    const fresh = last && last.request.branchId !== thread.branchId
    updates.hidden = thread.progress === 'current' && !fresh
    const restart = thread.progress === 'disconnected' || thread.progress === 'oversized'
    const detail = fresh ? '下次提问时重新继承，旧问答仅供查看。'
      : thread.progress === 'oversized' ? '侧聊容量不足，可缩短问题或重新开始。'
      : restart ? '主对话上下文已变化，无法增量衔接。'
      : thread.progress === 'staged' ? '已暂存新进展，下次提问时带入。' : '主对话有新进展'
    if (progress.textContent !== detail) progress.textContent = detail
    sync.hidden = thread.progress !== 'available' && !restart
    const label = restart ? '从最新上下文新开侧聊' : '同步最新上下文'
    if (sync.textContent !== label) {
      sync.textContent = label
      nameButton(sync, label, label)
    }
    if (fresh) rows.at(-1)?.footer.querySelector('.sidechat-retry')?.remove()
    const time = thread.inherited ? new Date(thread.inherited).toTimeString().slice(0, 5) : ''
    const status = [time && '已继承主对话 · ' + time, thread.busy && '回答中…'].filter(Boolean).join(' · ')
    if (stamp.textContent !== status) stamp.textContent = stamp.title = status
    // Only the tail changes. Preserve expanded quotes and earlier answer DOM.
    while (rows.length && rows.at(-1)?.turn !== thread.turns[rows.length - 1]) rows.pop()?.node.remove()
    if (!last) { follow = true; return }
    if (rows.length < thread.turns.length) {
      rows.at(-1)?.footer.querySelector('.sidechat-retry')?.remove()
      rows.push(row(last))
    }
    const tail = rows.at(-1)!
    if (tail.finished) return
    if (last.status === 'running') tail.answer.textContent = last.answer || '…'
    else {
      tail.finished = true
      replace(tail.answer, last.answer && markdownNode(last.answer))
      if (last.notice) tail.footer.appendChild(el('span', 'sidechat-notice', last.notice))
      if (last.status !== 'done') tail.footer.appendChild(button('sidechat-retry', '重试', '重试这个问题', () => {
        follow = true
        void thread.send(true)
        input.focus()
      }))
      const text = last.answer.trim() ? last.answer : last.notice && last.status === 'done' ? last.question : ''
      if (text) tail.footer.appendChild(button('sidechat-quote', '引用到主对话', '只添加引用，不发送', () => {
        if (active && thread.turns.includes(last)) actions.quote({ text,
          source: { kind: 'sidechat', sessionId, messageId: last.request.requestId } })
      }))
    }
    if (!panel.hidden && follow) log.scrollTop = log.scrollHeight
  }
  visibility()
  paint()
  return {
    sessionId, open,
    occupied: () => thread.occupied,
    activate(value: boolean) { active = value; visibility() },
    reveal(id: string) {
      const found = rows.find(r => r.turn.request.requestId === id)
      if (!active || !found) return false
      open()
      found.node.scrollIntoView({ block: 'nearest' })
      found.node.focus()
      return true
    },
    dispose() { active = false; thread.dispose(); trigger.remove(); panel.remove() },
  }
}
