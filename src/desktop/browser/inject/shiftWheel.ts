/** Chromium may already deliver a horizontal delta for Shift+wheel. Leave
 * that path and site-handled gestures alone. Run only in the tab's isolated world. */
export const shiftWheelScript = `
window.addEventListener('wheel', event => {
  if (!event.shiftKey || event.ctrlKey || event.metaKey || event.altKey ||
      event.deltaX || !event.deltaY || event.defaultPrevented || !event.cancelable) return
  const root = document.scrollingElement
  for (const node of event.composedPath()) {
    if (!(node instanceof Element) || node.scrollWidth <= node.clientWidth) continue
    const overflow = getComputedStyle(node).overflowX
    if (overflow !== 'auto' && overflow !== 'scroll' && !(node === root && overflow === 'visible')) continue
    const unit = event.deltaMode === 2 ? node.clientWidth : event.deltaMode === 1 ? 16 : 1
    event.preventDefault()
    node.scrollBy({ left: event.deltaY * unit, behavior: 'instant' })
    return
  }
}, { passive: false })
`
