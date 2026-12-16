import type { SelectionQuote } from '../../../media/selectionQuotes.js'
import { SidechatThread, type SidechatClient, type SidechatTurn } from '../model/sidechat.js'
import { button, confirmationButton, nameButton } from './controls.js'
import { el, replace } from './dom.js'
import { markdownNode } from './markdownView.js'
import { deleteLastQuote, quoteNode } from './quoteView.js'

interface Actions {
  onOccupiedChanged?(): void
  quote(quote: SelectionQuote): void
  open(): void
  close(): void
  onBusyChanged?(): void
}

export function createSidechatView(parent: HTMLElement, sessionId: string, client: SidechatClient, actions: Actions) {
  const thread = new SidechatThread(sessionId, client, paint)
  let active = false
  let follow = true
  let busy = false
  const stamp = el('span', 'sidechat-stamp')
  const clear = button('sidechat-clear side-action', '', '清空侧聊历史和草稿', () => {
    confirm.hidden = false
    cancel.focus()
  }, { icon: 'trash' })
  const cancel = button('sidechat-cancel', '取消', '保留侧聊', () => {
    confirm.hidden = true
    input.focus()
  })
  const remove = confirmationButton('sidechat-delete', '清空', '清空侧聊历史和草稿', () => {
    confirm.hidden = true
    void thread.control('clear')
    input.focus()
  })
  const confirm = el('div', 'sidechat-actions sidechat-confirm', '清空问答和草稿？', cancel, remove)
  confirm.hidden = true
  const header = el('div', 'sidechat-header', el('h2', 'tasks-title', '侧边聊天'), stamp, clear)
  const progress = el('span')
  progress.setAttribute('role', 'status')
  const sync = button('sidechat-sync', '', '同步最新上下文', () => {
    void thread.sync()
    input.focus()
  })
  const updates = el('div', 'sidechat-actions', progress, sync)
  const intro = el('div', 'sidechat-intro', '沿用主对话的上下文，单独问个问题。')
  const log = el('div', 'sidechat-log', intro)
  log.setAttribute('aria-label', '侧聊记录')
  log.tabIndex = -1
  log.addEventListener('scroll', () => {
    if (!panel.hidden) follow = log.scrollHeight - log.scrollTop - log.clientHeight < 32
  })
  const error = el('div', 'sidechat-error')
  error.setAttribute('role', 'alert')
  const selections = el('div', 'sidechat-selections')
  selections.setAttribute('role', 'list')
  const input = el('textarea', 'sidechat-input')
  input.rows = 1
  input.setAttribute('aria-label', '侧聊问题')
  const send = button('sidechat-send', '', '发送侧聊问题', submit, { icon: 'send' })
  const stop = button('sidechat-stop', '', '停止侧聊回答', () => void thread.control('stop'), { icon: 'stop' })
  const panel = el('section', 'sidechat-panel')
  panel.setAttribute('aria-label', '侧边聊天')
  panel.hidden = true
  panel.appendChild(header)
  panel.appendChild(confirm)
  panel.appendChild(log)
  panel.appendChild(updates)
  panel.appendChild(error)
  panel.appendChild(el('div', 'sidechat-editor', selections, el('div', 'sidechat-entry', input, send, stop)))
  parent.appendChild(panel)
  panel.addEventListener('keydown', event => {
    // The global shell keymap also owns Escape, Enter and permission replies.
    // Keep keys local while focus is in this independent editor.
    event.stopPropagation()
    if (event.isComposing || event.keyCode === 229) return
    if (event.target === input && deleteLastQuote(event, input, thread.quotes.length, removeQuote)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      if (!confirm.hidden) cancel.click()
      else actions.close()
    } else if (event.target === input && event.key === 'Enter' && !event.shiftKey && !event.altKey) {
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

  function open(quote?: SelectionQuote): void {
    actions.open()
    if (!active) return
    confirm.hidden = true
    if (quote) thread.add(quote)
    input.focus()
  }

  let occupied = false
  function controls(): void {
    const next = thread.occupied
    if (next !== occupied) {
      occupied = next
      actions.onOccupiedChanged?.()
    }
    clear.disabled = !thread.occupied || thread.starting || thread.clearing || thread.syncing
    if (clear.disabled) confirm.hidden = true
    sync.disabled = thread.busy || thread.clearing || thread.syncing
    input.readOnly = thread.starting || thread.clearing
    send.hidden = thread.busy
    send.disabled = !thread.draft.trim() || thread.clearing || thread.syncing
    stop.hidden = !thread.busy
    stop.disabled = thread.stopping || thread.starting || thread.clearing
    if (busy !== thread.busy) {
      busy = thread.busy
      actions.onBusyChanged?.()
    }
  }

  function row(turn: SidechatTurn) {
    const answer = el('div', 'sidechat-answer')
    const footer = el('div', 'sidechat-actions')
    const previous = thread.turns.at(-2)
    const separator = previous && previous.request.branchId !== turn.request.branchId
      ? el('div', 'sidechat-intro', '新侧聊 · 不含上方旧问答') : undefined
    const node = el('article', 'sidechat-turn', separator, ...turn.quotes.map(q => quoteNode(q)),
      el('div', 'sidechat-question', turn.question), answer, footer)
    log.appendChild(node)
    return { turn, node, answer, footer, finished: false }
  }

  const rows: ReturnType<typeof row>[] = []
  let paintedQuotes: SelectionQuote[] | undefined
  function removeQuote(index: number): void {
    thread.quotes = thread.quotes.filter((_, i) => i !== index)
    thread.error = undefined
    paint()
    input.focus()
  }

  function paint(): void {
    controls()
    if (input.value !== thread.draft) input.value = thread.draft
    if (thread.quotes !== paintedQuotes) {
      paintedQuotes = thread.quotes
      input.placeholder = thread.quotes.length ? '' : '在这里提问…'
      replace(selections, ...thread.quotes.map((quote, index) => quoteNode(quote, { remove: () => removeQuote(index) })))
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
    const status = [time && '继承于 ' + time, thread.busy && '回答中…'].filter(Boolean).join(' · ')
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
      if (last.answer) tail.answer.dataset.quoteMessage = last.request.requestId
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
      }, { icon: 'arrow-left' }))
    }
    if (!panel.hidden && follow) log.scrollTop = log.scrollHeight
  }
  paint()
  return {
    sessionId, open,
    occupied: () => thread.occupied,
    busy: () => busy,
    activate(value: boolean) {
      if (active === value) return
      active = value
      panel.hidden = !active
      if (!active) confirm.hidden = true
      if (active && follow) log.scrollTop = log.scrollHeight
    },
    reveal(id: string) {
      const found = rows.find(r => r.turn.request.requestId === id)
      if (!found) return false
      actions.open()
      follow = false
      found.node.scrollIntoView({ block: 'center' })
      return true
    },
    dispose() { active = false; thread.dispose(); panel.remove() },
  }
}
