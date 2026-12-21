import type { SelectionQuote } from '../../../media/selectionQuotes.js'
import { SidechatThread, type SidechatClient } from '../model/sidechat.js'
import { createRepaint } from '../frame.js'
import { copyText } from './clipboard.js'
import { button, confirmationButton } from './controls.js'
import { icon } from './icons.js'
import { el, replace } from './dom.js'
import type { OpenReference } from './fileLink.js'
import { createTranscriptView, type TranscriptView } from './transcriptView.js'
import { quoteNode } from './quoteView.js'

interface Actions {
  onFileReference?: OpenReference
  onOccupiedChanged?(): void
  quote(quote: SelectionQuote): void
  revealQuote?(quote: SelectionQuote): void
  open(): void
  close(): void
  onBusyChanged?(): void
}

export function createSidechatView(parent: HTMLElement, sessionId: string, client: SidechatClient, actions: Actions) {
  const thread = new SidechatThread(sessionId, client, paint)
  let active = false
  let busy = false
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
    void thread.clear()
    input.focus()
  })
  const confirm = el('div', 'sidechat-confirm', '清空问答和草稿？', cancel, remove)
  confirm.hidden = true
  const header = el('div', 'sidechat-header', el('h2', 'tasks-title', '侧边聊天'), clear)
  const intro = el('div', 'sidechat-intro', icon('message-circle'),
    el('span', 'sidechat-prompt', '顺便问一句'), el('span', '', '沿用主对话上下文，不打断当前任务'))
  const log = el('div', 'transcript sidechat-log')
  log.setAttribute('aria-label', '侧聊记录')
  log.setAttribute('aria-live', 'polite')
  log.tabIndex = -1
  const body = el('div', 'sidechat-body', intro, log)
  const error = el('div', 'sidechat-error')
  error.setAttribute('role', 'alert')
  const selections = el('div', 'sidechat-selections')
  selections.setAttribute('role', 'list')
  const input = el('textarea', 'sidechat-input')
  input.rows = 1
  input.placeholder = '在这里提问…'
  input.setAttribute('aria-label', '侧聊问题')
  const send = button('sidechat-send', '', '发送侧聊问题', submit, { icon: 'arrow-down' })
  const panel = el('section', 'sidechat-panel')
  panel.setAttribute('aria-label', '侧边聊天')
  panel.hidden = true
  panel.appendChild(header)
  panel.appendChild(confirm)
  panel.appendChild(body)
  panel.appendChild(error)
  panel.appendChild(el('div', 'sidechat-editor', selections, el('div', 'sidechat-entry', input, send)))
  parent.appendChild(panel)
  panel.addEventListener('keydown', event => {
    // The global shell keymap also owns Escape, Enter and permission replies.
    // Keep keys local while focus is in this independent editor.
    event.stopPropagation()
    if (event.isComposing || event.keyCode === 229) return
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
    clear.disabled = !thread.occupied || thread.starting || thread.clearing
    if (clear.disabled) confirm.hidden = true
    input.readOnly = thread.starting || thread.clearing
    send.disabled = thread.busy || !thread.draft.trim() || thread.clearing
    if (busy !== thread.busy) {
      busy = thread.busy
      actions.onBusyChanged?.()
    }
  }

  let transcript: TranscriptView | undefined
  const disclosure = new Map<string, boolean>()
  const repaint = createRepaint(renderTranscript)

  function renderTranscript(): void {
    if (!active || document.hidden) return
    transcript ??= createTranscriptView(log, body, {
      onToggle(id, expanded) {
        disclosure.set(id, !expanded)
        renderTranscript()
      },
      onRevealQuote: actions.revealQuote,
      onOpenPath: (path, line) => actions.onFileReference?.({ path, line }),
      onFileReference: actions.onFileReference,
      onViewImage() {},
      imageThumbUrl: () => undefined,
      imageViewUrl: () => undefined,
      onCopy: copyText,
      assistantAction: item => button('sidechat-quote', '引用到主对话', '添加到主对话草稿', () => {
        if (active && thread.turns.some(turn => turn.assistant === item)) {
          actions.quote({ text: item.text, source: { kind: 'sidechat', sessionId, messageId: item.id } })
        }
      }, { icon: 'arrow-left' }),
    })
    const { state, activity } = thread.transcript()
    transcript.render(state, disclosure, activity)
  }

  function syncMotion(): void {
    const hidden = !active || document.hidden
    repaint.cancel()
    if (!hidden) renderTranscript()
    transcript?.syncMotion(hidden)
  }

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
      replace(selections, ...thread.quotes.map((quote, index) => quoteNode(quote, actions.revealQuote, () => removeQuote(index))))
    }
    error.hidden = !thread.error
    error.textContent = thread.error ?? ''
    const last = thread.last
    intro.hidden = !!last || thread.busy
    log.hidden = !intro.hidden
    if (!last) disclosure.clear()
    if (!active || document.hidden) return
    if (last?.status === 'running' && last.answer) repaint.request()
    else {
      repaint.cancel()
      renderTranscript()
    }
  }
  paint()
  return {
    sessionId, open, syncMotion,
    occupied: () => thread.occupied,
    busy: () => busy,
    activate(value: boolean) {
      if (active === value) return
      active = value
      panel.hidden = !active
      if (!active) confirm.hidden = true
      syncMotion()
    },
    reveal(id: string, text?: string, offset?: number) {
      const turn = thread.turns.find(turn => turn.request.requestId === id || turn.user.id === id)
      if (!turn) return false
      actions.open()
      return transcript?.revealMessage(turn.answer ? id : turn.user.id, text, offset) ?? false
    },
    dispose() {
      active = false
      repaint.cancel()
      transcript?.dispose()
      thread.dispose()
      panel.remove()
    },
  }
}
