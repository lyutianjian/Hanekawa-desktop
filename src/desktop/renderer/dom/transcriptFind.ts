import { findTranscript, type TranscriptMatch, type TranscriptTurn } from '../model/transcript.js'
import { el } from './dom.js'
import { button } from './controls.js'
import { dismissable } from './dismiss.js'

export function openTranscriptFind(
  host: HTMLElement,
  turns: () => readonly TranscriptTurn[],
  locate: (match?: TranscriptMatch) => void,
  onClose: () => void,
) {
  const previous = document.activeElement
  const input = el('input')
  input.placeholder = '查找对话'
  input.setAttribute('aria-label', input.placeholder)
  const count = el('span', 'transcript-find-count')
  count.setAttribute('aria-live', 'polite')
  let current: TranscriptMatch | undefined
  function move(delta: number): void {
    const matches = findTranscript(turns(), input.value)
    const prior = matches.findIndex(match => match.id === current?.id)
    const index = prior < 0 || delta === 0 ? 0 : (prior + delta + matches.length) % matches.length
    current = matches[index]
    count.textContent = input.value ? `${current ? index + 1 : 0}/${matches.length}` : ''
    locate(current)
  }
  function close(restore = false): void {
    unregister()
    onClose()
    bar.remove()
    locate()
    if (restore && previous instanceof HTMLElement) previous.focus({ preventScroll: true })
  }
  const bar = el('div', 'transcript-find', input, count,
    button('transcript-find-button', '', '上一条', () => move(-1), { icon: 'chevron-up' }),
    button('transcript-find-button', '', '下一条', () => move(1), { icon: 'chevron-down' }),
    button('transcript-find-button', '', '关闭查找', () => close(true), { icon: 'close' }))
  const unregister = dismissable([bar], { isOpen: () => bar.isConnected, close, swallowOutsidePress: () => false })
  input.addEventListener('input', () => move(0))
  bar.addEventListener('focusout', event => {
    if (event.relatedTarget instanceof Node && !bar.contains(event.relatedTarget)) close()
  })
  bar.addEventListener('keydown', event => {
    if (event.isComposing) return
    if (event.key === 'Escape') close(true)
    else if (event.key === 'Enter' && event.target === input) move(event.shiftKey ? -1 : 1)
    else return
    event.preventDefault()
    event.stopPropagation()
  })
  host.appendChild(bar)
  input.focus()
  return { close, select: () => input.select() }
}
