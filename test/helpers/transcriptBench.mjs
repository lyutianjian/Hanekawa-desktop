import thumbnail from '../fixtures/images/transparent.png'
import { createTranscriptView } from '../../src/desktop/renderer/dom/transcriptView.ts'
import { createTranscriptState } from '../../src/desktop/renderer/model/transcript.ts'

window.benchmark = async () => {
  const container = document.querySelector('.transcript')
  const check = (pass, message) => { if (!pass) throw new Error(message) }
  const disclosure = new Map()
  let generation = 0
  let request
  let copied
  let preview
  const view = createTranscriptView(container, document.body, {
    onToggle(id, expanded) {
      disclosure.set(id, !expanded)
      render()
    },
    onFocusRequest(kind) { request = kind },
    onOpenPath() {},
    onViewImage() {},
    imageThumbUrl() { return preview },
    imageViewUrl() {},
    async onCopy(text) {
      copied = text
      return true
    },
  })
  const items = Array.from({ length: 10000 }, (_, i) => ({
    id: String(i), turnId: String(i >> 1), kind: i % 2 ? 'assistant' : 'user', text: 'Message ' + i,
  }))
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const times = []
  const frames = []
  const state = createTranscriptState()
  const render = (asking) => view.render({ ...state, generation, items: [...items] }, disclosure,
    { isStreaming: true, turnId: '4999', asking })
  for (let i = 0; i < 33; i++) {
    frames.push(await frame())
    items[9999] = { ...items[9999], text: items[9999].text + ' streamed' }
    const start = performance.now()
    render()
    void container.scrollHeight
    times.push(performance.now() - start)
  }
  const sorted = times.slice(3).sort((a, b) => a - b)
  frames.push(await frame())
  const intervals = frames.slice(4).map((at, index) => at - frames[index + 3]).sort((a, b) => a - b)
  const result = { frameP50: intervals[14], frameP95: intervals[28], cold: times[0], p50: sorted[14], p95: sorted[28], nodes: container.querySelectorAll('*').length,
    offset: container.scrollHeight - container.clientHeight - container.scrollTop }
  check(result.nodes < 1000 && Math.abs(result.offset) < 2, 'unbounded transcript or lost tail')
  check(container.textContent.includes(items[9999].text), 'streamed text missing')
  const settle = async () => { for (let i = 0; i < 6; i++) await frame() }
  items[4100] = { ...items[4100], createdAt: '2026-01-01T00:00:00Z' }
  render()
  view.openFind()
  const input = document.querySelector('.transcript-find input')
  input.value = 'Message 4101'
  input.dispatchEvent(new Event('input'))
  await settle()
  const hit = container.querySelector('.find-match')
  check(hit?.textContent.includes('4101') && hit.getBoundingClientRect().top < 650 && hit.getBoundingClientRect().top >= 0,
    'offscreen match was not located')
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  const top = hit.getBoundingClientRect().top
  const control = hit.closest('.transcript-turn').querySelector('.item-copy')
  control.focus({ preventScroll: true })
  control.click()
  check(copied === 'Message 4100', 'wrong copy source')
  items[9999] = { ...items[9999], text: items[9999].text + ' more' }
  render()
  await settle()
  result.drift = hit.getBoundingClientRect().top - top
  check(Math.abs(result.drift) < 2 && document.activeElement === control, `stream drift ${result.drift} focus ${document.activeElement.className}`)
  const selection = window.getSelection()
  selection.setBaseAndExtent(hit, 0, hit, 1)
  container.scrollTop += 2200
  await settle()
  const other = [...container.querySelectorAll('.assistant')].find(node => node.getBoundingClientRect().top > 0 &&
    node.getBoundingClientRect().top < 650)
  check(other && hit.isConnected && document.activeElement === control, 'scroll lost interaction')
  selection.extend(other, 1)
  render()
  await settle()
  check(selection.toString().includes('Message 4103'), 'selection skipped intervening messages')
  selection.removeAllRanges()
  control.blur()
  const beforeResize = other.getBoundingClientRect().top
  container.style.width = '600px'
  container.style.fontSize = '18px'
  await settle()
  check(container.querySelectorAll('.transcript-turn').length < 60, 'old selection retained')
  result.resizeDrift = other.getBoundingClientRect().top - beforeResize
  check(other.isConnected && Math.abs(result.resizeDrift) < 40, 'resize drift ' + result.resizeDrift)
  const user = other.closest('.transcript-turn').querySelector('.user')
  const id = Number(user.closest('.transcript-turn').dataset.turn)
  items[id] = { ...items[id], text: 'wrapped content '.repeat(160) }
  render()
  await settle()
  const more = user.querySelector('.user-more')
  const collapsed = user.offsetHeight
  more.click()
  await settle()
  check(user.offsetHeight > collapsed, 'disclosure did not expand')
  user.querySelector('.user-more').click()
  await settle()
  check(user.offsetHeight === collapsed, 'disclosure did not collapse')
  items[id] = { ...items[id], images: [{ id: 'thumb', width: 64, height: 64, name: 'fixture.png' }] }
  items[id + 1] = { ...items[id + 1], text: 'Equation $x^2$' }
  render()
  preview = thumbnail
  render()
  await settle()
  check(container.querySelector('.user-image-thumb')?.naturalWidth > 0 && container.querySelector('.katex'),
    'image or equation failed to render')
  render('choose')
  document.querySelector('.scroll-bottom').click()
  await new Promise(resolve => setTimeout(resolve, 1000))
  check(request === 'ask-user-question' && Math.abs(container.scrollHeight - container.scrollTop - container.clientHeight) < 2,
    'return to pending request failed')
  generation++
  items.splice(0, items.length, { id: '0', kind: 'user', text: 'replacement' })
  render()
  await settle()
  check(!container.querySelector('.transcript-gap') && container.textContent.includes('replacement'), 'session reset')
  view.dispose()
  return result
}
