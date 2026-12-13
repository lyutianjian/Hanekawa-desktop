import assert from 'node:assert/strict'
import test from 'node:test'

import { checkStaticReplay, replayRecords } from './helpers/readOnlyReplay.js'
import { installDomStub, type StubView } from './helpers/domStub.js'
import { createThreadPanelView } from '../src/desktop/renderer/dom/threadPanelView.js'
import { threadPanelView } from '../src/desktop/renderer/model/threadPanel.js'
import { threadPage } from '../src/desktop/renderer/model/threadDetail.js'
import { createThreadDetailView } from '../src/desktop/renderer/dom/threadDetailView.js'
import type { ThreadPage } from '../src/desktop/renderer/model/threadDetail.js'
import type { WireShellThreadTranscriptResult, WireThreadInfo } from '../src/desktop/shellProtocol.js'

/**
 * The thread page's timer and controls: it re-reads a running thread, leaves
 * nothing behind when the page goes, and the needs-you notice opens the thread
 * in the main canvas. Checked by `tsconfig.domtest.json`.
 */

type Detail = Extract<ThreadPage, { kind: 'detail' }>

function page(overrides: Partial<Detail> = {}): Detail {
  return {
    kind: 'detail',
    threadId: 't1',
    sessionId: 's1',
    title: 'T',
    statusLabel: '运行中',
    tone: 'running',
    poll: true,
    needsYou: false,
    canStop: true,
    stopPending: false,
    ...overrides,
  }
}

function mount(t: { after(fn: () => void): void; mock: { timers: { enable(options: { apis: ['setInterval'] }): void } } }) {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const stub = installDomStub()
  t.after(() => stub.uninstall())
  const root = stub.createContainer('thread-detail')
  const loads: Array<string | undefined> = []
  const calls: string[] = []
  const reply: { next: WireShellThreadTranscriptResult; fail?: Error } = { next: { unchanged: false, token: '1', records: [] } }
  const view = createThreadDetailView(root, {
    onBack: () => calls.push('back'),
    onOpen: (sessionId) => calls.push(`open:${sessionId}`),
    onStop: (threadId) => calls.push(`stop:${threadId}`),
    loadTranscript: async (_threadId, since) => {
      loads.push(since)
      if (reply.fail) throw reply.fail
      return reply.next
    },
    onOpenPath: () => {},
  })
  const find = (className: string): StubView[] => {
    const hits: StubView[] = []
    const walk = (node: StubView): void => {
      if (node.classes.includes(className)) hits.push(node)
      node.children.forEach(walk)
    }
    walk(stub.inspect(root))
    return hits
  }
  return { stub, root, view, loads, calls, reply, find }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

test('the title and status share a row while the full title stays available on hover', (t) => {
  const m = mount(t)
  const title = '扩展面盘点：config / MCP / skills / hooks / memories'
  m.view.render(page({ title, statusLabel: '空闲', tone: 'neutral', poll: false, canStop: false }))
  const row = m.find('thread-detail-title')[0]!
  assert.deepEqual(row.children.map((child) => child.classes[0]), ['thread-row-mark', 'thread-detail-name', 'subagent-meta'])
  assert.equal(m.find('thread-detail-name')[0]!.text, title)
  assert.equal((m.find('thread-detail-name')[0]!.node as HTMLElement).title, title)
  assert.equal(row.children.at(-1)?.text, '空闲')
  assert.equal(m.find('subagent-meta').length, 1)
})

test('a running thread is re-read on the timer with the last token; leaving the page stops it', async (t) => {
  const m = mount(t)
  m.view.render(page())
  assert.equal(m.find('waiting').length, 1, 'a running thread shows feedback before its first read')
  await flush()
  assert.deepEqual(m.loads, [undefined])
  assert.equal(m.find('transcript-column')[0]?.children.at(-1)?.classes.includes('waiting'), true)
  assert.equal(m.find('mark').length, 1)

  t.mock.timers.tick(1500)
  await flush()
  assert.deepEqual(m.loads, [undefined, '1'])

  m.view.render(undefined)
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(m.loads.length, 2, 'no read after the page is gone')
})

test('a failed read says so with a way to ask again, instead of leaving the page blank', async (t) => {
  const m = mount(t)
  m.reply.fail = new Error('文件被占用')
  m.view.render(page({ poll: false, canStop: false }))
  await flush()

  const [failure] = m.find('thread-detail-error')
  assert.equal(failure?.hidden, false)
  assert.equal(failure?.text, '无法读取线程对话：文件被占用重试')
  assert.equal(m.find('subagent-empty')[0]?.hidden, true, 'a thread that could not be read is not an empty one')

  m.reply.fail = undefined
  m.stub.click(m.find('thread-detail-retry')[0]!.node)
  await flush()
  assert.equal(m.loads.length, 2)
  assert.equal(m.find('thread-detail-error')[0]?.hidden, true, 'a good read withdraws it')
  assert.equal(m.find('thread-detail-retry').length, 0)
})

test('a failure that repeats on the timer keeps the same button under the pointer', async (t) => {
  const m = mount(t)
  m.reply.fail = new Error('x')
  m.view.render(page())
  await flush()
  const before = m.find('thread-detail-retry')[0]!.node
  t.mock.timers.tick(1500)
  await flush()
  assert.equal(m.loads.length, 2)
  assert.equal(m.find('thread-detail-retry')[0]!.node, before)
})

test('a settled thread is read once and has no timer', async (t) => {
  const m = mount(t)
  m.view.render(page({ poll: false, canStop: false }))
  await flush()
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(m.loads.length, 1)
  assert.equal(m.find('thread-detail-stop').length, 0)
  assert.equal(m.find('waiting').length, 0)
})

test('the controls and the needs-you notice reach the host', (t) => {
  const m = mount(t)
  m.view.render(page({ needsYou: true, poll: false }))
  m.stub.click(m.find('thread-detail-back')[0]!.node)
  m.stub.click(m.find('thread-detail-open')[0]!.node)
  m.stub.click(m.find('thread-detail-stop')[0]!.node)
  m.stub.click(m.find('thread-detail-needs-you')[0]!.node)
  assert.deepEqual(m.calls, ['back', 'open:s1', 'stop:t1', 'open:s1'])
  assert.equal(m.find('thread-detail-needs-you')[0]!.text, '需要你处理 · 去处理')

  m.view.render(page({ needsYou: false, poll: false }))
  assert.equal(m.find('thread-detail-needs-you').length, 0)
})

test('a refresh follows the tail for a reader at the bottom and leaves a reader who scrolled up', async (t) => {
  const m = mount(t)
  m.view.render(page())
  await flush()

  m.stub.setMetrics(m.find('thread-detail-body')[0]!.node, { scrollTop: 0, scrollHeight: 1000, clientHeight: 500 })
  m.reply.next = { unchanged: false, token: '2', records: [] }
  t.mock.timers.tick(1500)
  await flush()
  assert.equal(m.find('thread-detail-body')[0]!.scrollTop, 0, 'scrolled up: kept')

  m.stub.setMetrics(m.find('thread-detail-body')[0]!.node, { scrollTop: 490 })
  m.reply.next = { unchanged: false, token: '3', records: [] }
  t.mock.timers.tick(1500)
  await flush()
  assert.equal(m.find('thread-detail-body')[0]!.scrollTop, 1000, 'at the bottom: follows')
})

test('the head is pinned outside the scrolling body, and back leads to a list whose rows still open', async (t) => {
  const stub = installDomStub()
  t.after(() => stub.uninstall())
  const listRoot = stub.createContainer('list')
  const detailRoot = stub.createContainer('detail')
  const threads: WireThreadInfo[] = ['a', 'b'].map((id) => ({ threadId: id, sessionId: `s-${id}`, title: id, status: 'idle', lastActivityAt: '2026-10-10T00:00:00Z' }))
  const coordination = { projectRoot: '/repo', threads }
  let viewed: { projectRoot: string; threadId: string } | undefined
  const opened: string[] = []
  const list = createThreadPanelView(listRoot, (intent) => {
    if (intent.kind === 'view') viewed = { projectRoot: '/repo', threadId: intent.threadId }
    paint()
  })
  const detail = createThreadDetailView(detailRoot, {
    onBack: () => { viewed = undefined; paint() },
    onOpen: () => {},
    onStop: () => {},
    loadTranscript: async (threadId) => {
      opened.push(threadId)
      return { unchanged: false, token: '1', records: [] }
    },
    onOpenPath: () => {},
  })
  function paint(): void {
    const current = threadPage(viewed, coordination, new Set())
    const page = current.kind === 'detail' ? current : undefined
    listRoot.hidden = page !== undefined
    detailRoot.hidden = page === undefined
    detail.render(page)
    if (page === undefined) {
      list.render(threadPanelView({ state: coordination, now: Date.now(), activeSessionId: undefined, toggled: new Set(), pending: new Set(), seen: new Map() }))
    }
  }
  const all = (root: HTMLElement, className: string): StubView[] => {
    const hits: StubView[] = []
    const walk = (node: StubView): void => {
      if (node.classes.includes(className)) hits.push(node)
      node.children.forEach(walk)
    }
    walk(stub.inspect(root))
    return hits
  }

  paint()
  stub.click(all(listRoot, 'thread-row-main')[0]!.node)
  await flush()
  assert.deepEqual(opened, ['a'])
  const head = all(detailRoot, 'thread-detail-head')[0]!
  const body = all(detailRoot, 'thread-detail-body')[0]!
  assert.equal(all(detailRoot, 'thread-detail-back').length, 1)
  assert.ok(head)
  assert.equal(all(body.node as HTMLElement, 'thread-detail-back').length, 0, 'the back button is not inside the scrolling body')
  assert.equal(listRoot.hidden, true)

  stub.click(all(detailRoot, 'thread-detail-back')[0]!.node)
  assert.equal(listRoot.hidden, false)
  assert.equal(detailRoot.hidden, true)

  stub.click(all(listRoot, 'thread-row-main')[1]!.node)
  await flush()
  assert.deepEqual(opened, ['a', 'b'])
  assert.equal(detailRoot.hidden, false)
})

test('the kickoff and follow-up stay in order with thread replies in the conversation', async (t) => {
  const m = mount(t)
  m.reply.next = {
    unchanged: false,
    token: '1',
    records: [
      { type: 'message', id: 'u1', role: 'user', content: 'Background:\nbuild it', createdAt: '2026-10-10T00:00:00Z', turnId: 't1' },
      { type: 'message', id: 'a1', role: 'assistant', content: 'working on it', createdAt: '2026-10-10T00:00:01Z', turnId: 't1' },
      { type: 'message', id: 'u2', role: 'user', content: 'also check the tests', createdAt: '2026-10-10T00:00:02Z', turnId: 't2' },
      { type: 'message', id: 'a2', role: 'assistant', content: 'checking the tests', createdAt: '2026-10-10T00:00:03Z', turnId: 't2' },
    ],
  }
  m.view.render(page())
  await flush()
  assert.equal(m.find('thread-brief').length, 0)
  assert.deepEqual(m.find('user-text').map((item) => item.text), ['Background:\nbuild it', 'also check the tests'])
  const messages = m.find('transcript-column')[0]!.children.filter((item) => item.classes.includes('user') || item.classes.includes('assistant'))
  assert.equal(messages.length, 4)
  for (const [index, text] of ['Background:', 'working on it', 'also check the tests', 'checking the tests'].entries()) {
    assert.ok(messages[index]?.text.includes(text), `message ${index} is in its original place`)
  }
  assert.equal(m.find('assistant').at(-1)?.children.some((item) => item.classes.includes('item-meta')), false, 'the current reply has not settled')
})

test('a thread replay keeps the plan and agent name without promising a navigation target', async (t) => {
  const m = mount(t)
  m.reply.next = { unchanged: false, token: '1', records: replayRecords() }
  m.view.render(page({ poll: false, tone: 'neutral', canStop: false }))
  await flush()
  checkStaticReplay((name) => m.find(name)[0], (node) => m.stub.click(node))
})
