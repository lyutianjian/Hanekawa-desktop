import { quoteLabel, type SelectionQuote } from '../../../media/selectionQuotes.js'
import { button } from './controls.js'
import { el } from './dom.js'

/** Only an intentional, unmodified press in an empty editor removes a quote. */
export function deleteLastQuote(event: KeyboardEvent, input: HTMLTextAreaElement, count: number, remove: (index: number) => void): boolean {
  if (event.key !== 'Backspace' || event.repeat || event.isComposing || event.keyCode === 229
    || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey
    || !count || input.readOnly || input.disabled || input.value !== '') return false
  event.preventDefault()
  remove(count - 1)
  return true
}

/** Plain, selectable text in both places. Never treat a quotation as live Markdown. */
export function quoteNode(quote: SelectionQuote, actions?: { remove(): void; reveal?: () => void }): HTMLElement {
  const label = quoteLabel(quote.source)
  const shortLabel = quote.source.kind === 'file' ? label.split(/[\\/]/).at(-1)! : label
  const source = el('span', 'quote-source', shortLabel)
  source.title = label
  const summary = el('summary', 'quote-summary', source, el('span', 'quote-excerpt', quote.text.trim().slice(0, 120).replace(/\s+/g, ' ')))
  summary.title = label
  const text = el('div', 'quote-text', quote.text)
  text.tabIndex = -1
  const details = el('details', 'quote-details', summary, text)
  const row = el('div', 'selection-quote', details)
  if (actions) {
    row.setAttribute('role', 'listitem')
    if (actions.reveal) row.appendChild(button('quote-reveal', '', '回到引用来源', actions.reveal, { icon: 'external' }))
    row.appendChild(button('quote-remove', '', '移除引用：' + label, actions.remove, { icon: 'close' }))
  }
  return row
}
