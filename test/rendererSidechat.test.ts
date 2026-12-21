import assert from 'node:assert/strict'
import test from 'node:test'
import { installDomStub } from './helpers/domStub.js'
import { SidechatThread, type SidechatClient } from '../src/desktop/renderer/model/sidechat.js'
import { createSidechatView } from '../src/desktop/renderer/dom/sidechatView.js'
import type { SidechatEvent, SidechatResult } from '../src/runtime/protocol/sidechat.js'
import { splitMessage, type SelectionQuote } from '../src/media/selectionQuotes.js'

const quote: SelectionQuote = { source: { kind: 'file', path: 'x.ts', startLine: 2, endLine: 2 }, text: 'unsaved' }
const request = { sessionId: 's', branchId: 'b', requestId: 'r' }
function setup() {
  let emit: (event: SidechatEvent) => void = () => {}
  let reject!: (error: Error) => void
  const calls: unknown[] = []
  const send = (action: unknown) => {
    calls.push(action)
    return new Promise<SidechatResult>((_, fail) => { reject = fail })
  }
  const client: SidechatClient = {
    onSidechat(fn) { emit = fn; return () => { emit = () => {} } },
    sendSidechat: send,
    async clearSidechat(target) { calls.push({ clear: target }) },
  }
  return { client, calls, emit: (e: SidechatEvent) => emit(e), fail: () => reject(new Error('offline')) }
}

test('only start consumes a question; a failed dispatch preserves the original draft and selection', async () => {
  const io = setup()
  const thread = new SidechatThread('s', io.client, () => {})
  thread.add(quote)
  thread.draft = 'Q'
  const first = thread.send()
  await thread.send()
  assert.equal(io.calls.length, 1)
  io.fail()
  await first
  assert.equal(thread.draft, 'Q')
  assert.deepEqual(thread.quotes, [quote])
  assert.equal(thread.error, 'offline')
  assert.ok(!thread.busy)
})

test('a new question after a failure keeps the failed turn and ignores stale events and RPC failure', async () => {
  const io = setup()
  const thread = new SidechatThread('s', io.client, () => {})
  thread.draft = 'Q'
  const first = thread.send()
  io.emit({ ...request, kind: 'start' })
  thread.draft = 'Q2'
  thread.add(quote)
  io.emit({ ...request, kind: 'failed', message: 'oops' })
  io.fail()
  await first
  assert.equal(thread.last?.notice?.text, 'oops')
  const followUp = thread.send()
  const next = { ...request, requestId: 'follow-up' }
  io.emit({ ...next, kind: 'start' })
  io.emit({ ...next, kind: 'delta', text: 'discard' })
  io.emit({ ...next, kind: 'reset-text' })
  for (const wrong of [request, { ...next, branchId: 'x' }, { ...next, sessionId: 'other' }]) {
    io.emit({ ...wrong, kind: 'delta', text: 'leak' })
  }
  io.emit({ ...next, kind: 'delta', text: 'fresh' })
  assert.equal(thread.last?.answer, 'fresh')
  assert.equal(thread.turns.length, 2)
  assert.deepEqual(splitMessage(thread.last!.user.text), { text: 'Q2', quotes: [quote], paths: [] })
  await thread.clear()
  io.emit({ ...next, kind: 'cleared', reason: 'clear' })
  io.fail()
  await followUp
  assert.ok(!thread.occupied && !thread.error)
})

test('source invalidation drops the fork, keeps unsent material and never hands it to another session', async () => {
  const io = setup()
  const thread = new SidechatThread('s', io.client, () => {})
  thread.draft = 'first'
  const first = thread.send()
  io.emit({ ...request, kind: 'start' })
  io.emit({ ...request, kind: 'done', reply: { content: 'old answer', trimmed: false } })
  io.fail()
  await first
  thread.draft = 'next'
  thread.add(quote)
  io.emit({ ...request, kind: 'cleared', reason: 'source' })
  assert.equal(thread.turns.length, 0)
  assert.equal(thread.branchId, undefined)
  assert.equal(thread.draft, 'next')
  assert.deepEqual(thread.quotes, [quote])
  assert.ok(thread.occupied)
  const next = thread.send()
  assert.deepEqual(io.calls.at(-1), { sessionId: 's', branchId: undefined, text: 'next', quotes: [quote] })
  const fresh = { ...request, branchId: 'fresh', requestId: 'r2' }
  io.emit({ ...fresh, kind: 'start' })
  thread.draft = 'belongs to s'
  thread.add(quote)
  io.emit({ ...request, kind: 'cleared', reason: 'session' })
  assert.equal(thread.draft, 'belongs to s')
  io.emit({ ...fresh, kind: 'cleared', reason: 'session' })
  io.fail()
  await next
  assert.ok(!thread.occupied)
  assert.deepEqual(thread.quotes, [])
})

test('independent panel: lazy first fork, Enter, collapse, stream reset, return quote and clear', t => {
  const stub = installDomStub()
  t.after(() => stub.uninstall())
  const io = setup()
  const root = stub.createContainer()
  const main: SelectionQuote[] = []
  const view = createSidechatView(root, 's', io.client, { quote: q => main.push(q), open() { view.activate(true) }, close() { view.activate(false) } })
  const panel = root.querySelector<HTMLElement>('.sidechat-panel')!
  const input = root.querySelector<HTMLTextAreaElement>('.sidechat-input')!
  view.activate(true)
  view.open(quote)
  assert.equal(input, document.activeElement)
  stub.dispatch(panel, 'keydown', { target: input, key: 'Backspace' })
  assert.equal(root.querySelector('.quote-excerpt')?.textContent, 'unsaved')
  input.value = 'why'
  stub.dispatch(input, 'input')
  const enter = { target: input, key: 'Enter' }
  for (const flags of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { repeat: true }]) {
    stub.dispatch(panel, 'keydown', { ...enter, ...flags })
  }
  assert.equal(io.calls.length, 0)
  assert.ok(stub.dispatch(panel, 'keydown', enter).defaultPrevented)
  assert.deepEqual(io.calls[0], { sessionId: 's', branchId: undefined, text: 'why', quotes: [quote] })
  io.emit({ ...request, kind: 'start' })
  assert.ok(root.querySelector('.user-bubble'))
  const mark = root.querySelector('.mark')
  assert.ok(mark)
  assert.ok(root.querySelector('.waiting')?.contains(mark))
  assert.equal(root.querySelector('.assistant'), null)
  stub.dispatch(panel, 'keydown', { target: input, key: 'Escape' })
  assert.equal(panel.hidden, true)
  io.emit({ ...request, kind: 'delta', text: '**partial**' })
  view.activate(false)
  assert.equal(io.calls.length, 1)
  view.activate(true)
  view.open()
  assert.equal(root.querySelector('.assistant')?.querySelector('strong')?.textContent, 'partial')
  assert.ok(root.querySelector('.waiting')?.contains(mark))
  io.emit({ ...request, kind: 'reset-text' })
  assert.equal(root.querySelector('.assistant'), null)
  assert.ok(root.querySelector('.waiting')?.contains(mark))
  io.emit({ ...request, kind: 'delta', text: 'partial' })
  assert.equal(root.querySelector('.sidechat-stop'), null)
  assert.equal(root.querySelector('.sidechat-sync'), null)
  assert.equal(root.querySelector('.sidechat-quote'), null)
  io.emit({ ...request, kind: 'done', reply: { content: 'answer', trimmed: true } })
  assert.equal(root.querySelector('.waiting'), null)
  assert.equal(root.querySelector('.sidechat-retry'), null)
  assert.equal(root.querySelector<HTMLElement>('.assistant')?.dataset.quoteMessage, 'r')
  const quoteButton = root.querySelector('.sidechat-quote')
  assert.ok(quoteButton?.closest('.item-meta'))
  stub.click(quoteButton)
  assert.deepEqual(main, [{ text: 'answer', source: { kind: 'sidechat', sessionId: 's', messageId: 'r' } }])
  assert.equal(io.calls.length, 1)
  assert.ok(view.reveal('r'))
  stub.click(root.querySelector('.sidechat-clear'))
  assert.equal(io.calls.length, 1)
  stub.click(root.querySelector('.sidechat-cancel'))
  assert.ok(view.reveal('r'))
  stub.click(root.querySelector('.sidechat-clear'))
  stub.click(root.querySelector('.sidechat-delete'))
  assert.deepEqual(io.calls.at(-1), { clear: { sessionId: 's', branchId: 'b' } })
  io.emit({ ...request, kind: 'cleared', reason: 'clear' })
  assert.ok(!view.reveal('r'))
  assert.equal(root.querySelector('.user-bubble'), null)
  view.dispose()
  assert.equal(root.querySelector('.sidechat-panel'), null)
})

test('transport rejection after start without a terminal event does not strand the panel', async () => {
  const io = setup()
  const thread = new SidechatThread('s', io.client, () => {})
  thread.draft = 'Q'
  const sent = thread.send()
  io.emit({ ...request, kind: 'start' })
  io.fail()
  await sent
  assert.ok(!thread.busy)
  assert.equal(thread.last?.notice?.text, 'offline')
})
