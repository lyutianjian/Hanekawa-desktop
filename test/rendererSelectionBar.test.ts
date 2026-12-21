import { quoteSpan } from '../src/desktop/renderer/dom/quoteHighlight.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDomStub } from './helpers/domStub.js'
import { barPosition, captureDOM, installSelectionBar } from '../src/desktop/renderer/dom/selectionBar.js'
import type { SelectionQuote } from '../src/media/selectionQuotes.js'

const first = { left: 5, right: 35, top: 10, bottom: 24 }
const last = { left: 420, right: 480, top: 82, bottom: 100 }
function range(start: HTMLElement, end: HTMLElement, text: string, reverse = false): Selection {
  return {
    anchorNode: reverse ? end : start, focusNode: reverse ? start : end, focusOffset: reverse ? 0 : 1,
    rangeCount: 1, isCollapsed: false, toString: () => text,
    getRangeAt: () => ({ startContainer: start, endContainer: end, startOffset: 0, endOffset: 1, getClientRects: () => [first, last] }),
  } as unknown as Selection
}

function message(id: string) {
  const root = document.createElement('div')
  root.setAttribute('data-quote-message', id)
  root.dataset.quoteMessage = id
  const p = document.createElement('p')
  root.appendChild(p)
  const pane = document.createElement('div')
  pane.className = 'pane'
  pane.appendChild(root)
  document.body.appendChild(pane)
  Object.defineProperty(p, 'isConnected', { get: () => root.contains(p) })
  return p
}

test('reverse selection anchors near its head, below when necessary; controls and mixed regions are rejected', t => {
  const stub = installDomStub()
  t.after(() => stub.uninstall())
  const p = message('a')
  const capture = captureDOM(range(p, p, '  原文 ', true), 's')
  assert.deepEqual(capture, { quote: { text: '  原文 ', source: { kind: 'message', messageId: 'a', sessionId: 's' } }, anchor: first })
  assert.deepEqual(barPosition(first, 110, 32, 480, 250), { left: 8, top: 32 })
  assert.deepEqual(barPosition(last, 110, 32, 480, 250), { left: 362, top: 42 })
  const input = document.createElement('textarea')
  p.appendChild(input)
  const code = document.createElement('pre')
  code.className = 'md-code'
  p.appendChild(code)
  for (const sel of [range(input, input, 'x'), range(p, message('b'), 'x'), range(p, code, 'x'), range(p, p, '\n  ')]) {
    assert.equal(captureDOM(sel, 's'), undefined)
  }
})

test('stream redraw keeps a snapshot; Escape, scroll, outside press, collapse and changing session cannot leak it', t => {
  const stub = installDomStub()
  t.after(() => stub.uninstall())
  const added: SelectionQuote[] = []
  let session = 'a'
  let stale = 0
  installSelectionBar({ session: () => session, add: quote => added.push(quote), stale: () => { stale++ } })
  const p = message('x')
  const action = () => document.body.querySelector('.selection-add')
  const show = () => {
    window.getSelection = () => range(p, p, 'original')
    stub.dispatchDocument('pointerup', { target: p })
    assert.ok(action())
  }
  show()
  stub.dispatchDocument('scroll', { target: document.body })
  assert.equal(action(), null)
  show()
  assert.equal(stub.dispatchDocument('keydown', { key: 'Escape' }).defaultPrevented, true)
  assert.equal(action(), null)
  show()
  stub.dispatchDocument('pointerdown', { target: document.body })
  assert.equal(action(), null)
  show()
  window.getSelection = () => ({ isCollapsed: true }) as Selection
  stub.dispatchDocument('selectionchange')
  assert.equal(action(), null)
  show()
  session = 'b'
  stub.click(action())
  assert.equal(stale, 1)
  assert.equal(added.length, 0)
  show()
  assert.equal(stub.dispatchDocument('copy').defaultPrevented, false)
  p.remove()
  window.getSelection = () => ({ isCollapsed: true }) as Selection
  stub.dispatchDocument('selectionchange')
  stub.click(action())
  assert.deepEqual(added, [{ text: 'original', source: { kind: 'message', messageId: 'x', sessionId: 'b' } }])
})

test('dragging into the margin keeps both actions available only for the selected message', t => {
  const stub = installDomStub()
  t.after(() => stub.uninstall())
  const received: string[] = []
  installSelectionBar({
    session: () => 's', stale: () => assert.fail(),
    add: q => received.push('add ' + q.text), ask: q => received.push('ask ' + q.text),
  })
  const p = message('m')
  const other = message('other')
  const drag = (start: HTMLElement, selection: Selection) => {
    stub.dispatchDocument('pointerdown', { target: start })
    window.getSelection = () => selection
    stub.dispatchDocument('pointerup', { target: document.body })
  }
  for (const action of ['add', 'ask']) {
    drag(p, range(p, p, 'whole line', action === 'ask'))
    const button = document.body.querySelector('.selection-' + action)
    assert.ok(button)
    stub.dispatchDocument('pointerdown', { target: button })
    stub.dispatchDocument('pointerup', { target: button })
    stub.click(button)
  }
  assert.deepEqual(received, ['add whole line', 'ask whole line'])
  drag(p, range(p, other, 'mixed'))
  assert.equal(document.body.querySelector('.selection-bar'), null)
  drag(other, range(p, p, 'old selection'))
  assert.equal(document.body.querySelector('.selection-bar'), null)
})

test('ask transfers exactly the captured selection without adding to the main draft', t => {
  const stub = installDomStub()
  t.after(() => stub.uninstall())
  const quotes: SelectionQuote[] = []
  installSelectionBar({ session: () => 's', add: () => assert.fail(), ask: q => quotes.push(q), stale: () => assert.fail() })
  const p = message('m')
  window.getSelection = () => range(p, p, 'selected')
  stub.dispatchDocument('pointerup', { target: p })
  stub.click(document.body.querySelector('.selection-ask'))
  assert.deepEqual(quotes, [{ text: 'selected', source: { kind: 'message', sessionId: 's', messageId: 'm' } }])
  assert.equal(document.body.querySelector('.selection-bar'), null)
})

test('a selected passage of a side answer only offers to quote back to the main draft', t => {
  const stub = installDomStub()
  t.after(() => stub.uninstall())
  const quotes: SelectionQuote[] = []
  installSelectionBar({ session: () => 's', add: q => quotes.push(q), ask: () => assert.fail(), stale: () => assert.fail() })
  const answer = document.createElement('div')
  answer.className = 'item assistant md'
  answer.setAttribute('data-quote-message', 'request')
  answer.dataset.quoteMessage = 'request'
  const log = document.createElement('div')
  log.className = 'transcript sidechat-log'
  log.appendChild(answer)
  document.body.appendChild(log)
  window.getSelection = () => range(answer, answer, 'one sentence')
  stub.dispatchDocument('pointerup', { target: answer })
  assert.ok(document.body.querySelector<HTMLElement>('.selection-ask')?.hidden)
  stub.click(document.body.querySelector('.selection-add'))
  assert.deepEqual(quotes, [{ text: 'one sentence', source: { kind: 'sidechat', sessionId: 's', messageId: 'request' } }])
})

test('quote navigation follows the selected occurrence across Markdown breaks and avoids ambiguous matches', () => {
  assert.deepEqual(quoteSpan('重复。重复。', '重复', 3), { from: 3, to: 5 })
  assert.equal(quoteSpan('重复。重复。', '重复'), undefined)
  assert.deepEqual(quoteSpan('标题第一段第二段', '第一段\n\n第二段', 2), { from: 2, to: 8 })
  assert.equal(quoteSpan('新内容', '旧内容', 0), undefined)
})
