import { motionPolicy } from './motion.js'

const QUOTE_FLASH_MS = 2000

/** Animate only the selection tint, so text and syntax colours stay readable. */
export function animateQuote(root: HTMLElement, clear: () => void): () => void {
  const animation = motionPolicy().animate ? root.animate([
    { '--quote-strength': '0%', easing: 'ease-out' },
    { '--quote-strength': '100%', offset: 0.1 },
    { '--quote-strength': '100%', offset: 0.7, easing: 'ease-in-out' },
    { '--quote-strength': '0%' },
  ], { duration: QUOTE_FLASH_MS, fill: 'both' }) : undefined
  const timer = setTimeout(() => {
    clear()
    animation?.cancel()
  }, QUOTE_FLASH_MS)
  return () => {
    clearTimeout(timer)
    animation?.cancel()
  }
}

/** Selection.toString() adds line breaks between Markdown blocks that
 * textContent omits. Keep the DOM offsets while matching across those breaks. */
export function quoteSpan(content: string, text: string, offset?: number) {
  if (offset !== undefined && content.startsWith(text, offset)) return { from: offset, to: offset + text.length }
  const needle = text.replace(/\s/g, '')
  if (!needle) return
  const flat = content.replace(/\s/g, '')
  let index = offset === undefined ? -1 : content.slice(0, offset).replace(/\s/g, '').length
  if (index < 0 || !flat.startsWith(needle, index)) {
    index = flat.indexOf(needle)
    if (index < 0 || flat.indexOf(needle, index + 1) >= 0) return
  }
  let from = 0
  let count = 0
  for (const match of content.matchAll(/\S/g)) {
    if (count === index) from = match.index
    if (++count === index + needle.length) return { from, to: match.index + 1 }
  }
}

/** A CSS highlight leaves the user's real selection and clipboard untouched. */
export function flashQuote(root: HTMLElement, scroller: HTMLElement, text: string, offset?: number): boolean {
  const span = quoteSpan(root.textContent ?? '', text, offset)
  if (!span) return false
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = new Range()
  let at = 0
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const end = at + (node.textContent?.length ?? 0)
    if (at <= span.from && span.from < end) range.setStart(node, span.from - at)
    if (span.to <= end) {
      range.setEnd(node, span.to - at)
      break
    }
    at = end
  }
  const start = range.startContainer.parentElement
  start?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  const rect = range.getClientRects()[0]
  if (rect) {
    scroller.scrollTop += rect.top - scroller.getBoundingClientRect().top - (scroller.clientHeight - rect.height) / 2
    const code = start?.closest('pre')
    if (code && code.scrollWidth > code.clientWidth) {
      code.scrollLeft += rect.left - code.getBoundingClientRect().left - code.clientWidth / 4
    }
  }
  const mark = new Highlight(range)
  CSS.highlights.set('quote-target', mark)
  animateQuote(root, () => {
    if (CSS.highlights.get('quote-target') === mark) CSS.highlights.delete('quote-target')
  })
  return true
}
