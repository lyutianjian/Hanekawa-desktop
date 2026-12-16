import { quoteLabel, type SelectionQuote } from '../../../media/selectionQuotes.js'
import { button } from './controls.js'
import { el } from './dom.js'

/** Plain, selectable text in both places. Never treat a quotation as live Markdown. */
export function quoteNode(quote: SelectionQuote, actions?: { remove(): void; reveal?: () => void }): HTMLElement {
  const label = quoteLabel(quote.source)
  const source = el('span', 'quote-source', label)
  source.title = label
  const summary = el('summary', 'quote-summary', source, el('span', 'quote-excerpt', quote.text.trim().slice(0, 120)))
  const details = el('details', 'quote-details', summary, el('div', 'quote-text', quote.text))
  const row = el('div', 'selection-quote', details)
  if (actions) {
    row.setAttribute('role', 'listitem')
    if (actions.reveal) row.appendChild(button('quote-reveal', '来源', '回到引用来源', actions.reveal))
    row.appendChild(button('quote-remove', '', '移除引用：' + label, actions.remove, { icon: 'close' }))
  }
  return row
}
