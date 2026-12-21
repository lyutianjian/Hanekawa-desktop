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

export function quoteNode(quote: SelectionQuote, reveal?: (quote: SelectionQuote) => void, remove?: () => void): HTMLElement {
  const label = quoteLabel(quote.source)
  const summary = button('quote-summary', '', '回到引用来源：' + label, () => reveal?.(quote))
  summary.appendChild(el('span', 'quote-excerpt', quote.text.trim().slice(0, 120).replace(/\s+/g, ' ')))
  const row = el('span', 'selection-quote', summary)
  if (remove) {
    row.setAttribute('role', 'listitem')
    row.appendChild(button('quote-remove', '', '移除引用：' + label, remove, { icon: 'close' }))
  }
  return row
}
