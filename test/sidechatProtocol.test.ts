import assert from 'node:assert/strict'
import { Socket } from 'node:net'
import test from 'node:test'
import { delayGate, protocolSetup } from './helpers/protocolSetup.js'
import { AnthropicProvider } from '../src/config/providers/anthropicProvider.js'
import type { ModelRequest } from '../src/harness/types.js'
import type { SidechatEvent } from '../src/runtime/protocol/sidechat.js'
import { sidechatFixture } from './helpers/sidechatFixture.js'

type Route = 'codex' | 'openai' | 'anthropic'
type Item = { role: string; content: unknown }
type Call = {
  headers: Headers
  body: { input?: Item[]; messages?: Item[]; tools: unknown[]; prompt_cache_key?: string }
}

function reply(route: Route, model: string, text: string, thread: string | null) {
  const usage = { input_tokens: 10, output_tokens: 2 }
  const events = route === 'anthropic' ? [
    { type: 'message_start', message: { id: 'msg_test', model, type: 'message', role: 'assistant', content: [], usage } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ] : route === 'codex' ? [
    { type: 'response.completed', response: { id: 'resp_test', status: 'completed', usage, output: [
      { type: 'message', id: 'msg_test', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }] },
    ] } },
  ] : [
    { choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
  ]
  const data = events.map(event => (route === 'anthropic' && 'type' in event ? 'event: ' + event.type + '\n' : '')
    + 'data: ' + JSON.stringify(event) + '\n\n').join('')
  return new Response(data + (route === 'anthropic' ? '' : 'data: [DONE]\n\n'), {
    headers: { 'content-type': 'text/event-stream', 'x-codex-turn-state': 'sticky:' + thread },
  })
}

function inspect(call: Call, route: Route, sessionId: string, expectedThread: string) {
  const { input, messages, ...body } = call.body
  const headers = new Headers(call.headers)
  if (route === 'codex') {
    assert.equal(body.prompt_cache_key, sessionId)
    assert.equal(headers.get('session-id'), sessionId)
    assert.equal(headers.get('thread-id'), expectedThread)
    assert.equal(headers.has('x-codex-turn-state'), false, 'new turns must not reuse sticky state')
    headers.delete('thread-id')
    headers.delete('x-client-request-id')
  }
  if (route === 'openai') assert.ok(body.prompt_cache_key)
  const anchors: number[] = []
  const items = (input ?? messages)!.map((item, index) => {
    if (route !== 'anthropic' || !Array.isArray(item.content)) return item
    return { ...item, content: item.content.map(block => {
      const { cache_control, ...rest } = block
      if (cache_control) {
        assert.equal(cache_control.type, 'ephemeral')
        anchors.push(index)
      }
      return rest
    }) }
  })
  if (route !== 'codex') {
    const notices = items.filter(i => JSON.stringify(i).includes('<available-deferred-tools>'))
    assert.deepEqual(notices, [items.at(-1)])
  }
  return { items, anchors, staticFields: { body, notice: route === 'codex' ? undefined : items.at(-1), headers: Object.fromEntries(headers) } }
}

for (const route of ['codex', 'openai', 'anthropic'] as const) {
  for (const state of ['streaming', 'completed'] as const) {
    test(route + ' client fork during ' + state, { timeout: 10000 }, async t => {
      const { parent, fork, followUp, answer } = sidechatFixture(state)
      const [initial, firstAnswer, question] = parent.messages.map(m => m.content)
      const side = fork.messages.at(-1)!.content
      const follow = followUp.messages.at(-1)!.content
      const sideAnswer = followUp.messages.at(-2)!.content
      const calls: Call[] = []
      const gate = delayGate()
      const started = delayGate()
      t.after(() => gate.release())
      // Block sockets first. SDKs may capture fetch during construction, not at request time.
      t.mock.method(Socket.prototype, 'connect', () => { throw new Error('No network in protocol tests') })
      t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
        const body: Call['body'] = JSON.parse(String(init.body))
        const headers = new Headers(init.headers)
        if (!body.tools?.length) return reply(route, parent.model, 'Title', null)
        const index = calls.push({ body, headers }) - 1
        if (index === 1) started.release()
        if (index === 1 && state === 'streaming') await gate.wait
        return reply(route, parent.model, [firstAnswer, answer, sideAnswer, 'Done', 'Now use A instead.', 'Still B.', 'Now A.'][index]!, headers.get('thread-id'))
      })
      const { project, client, save, store } = await protocolSetup(t, false, {
        getAuthorization: async () => ({ accessToken: 'fixture-token', workspaceId: 'fixture-workspace' }),
        getActiveSecrets: () => [],
      })
      if (route === 'codex') {
        project.config.setEndpoint('chatgpt', { provider: 'openai-responses', auth: { type: 'chatgpt-oauth', accountId: 'fixture' } })
        project.config.setModelConfig('first', { endpoint: 'chatgpt', model: parent.model })
      } else project.config.setModelConfig('first', { provider: route, model: parent.model, apiKey: 'fixture-key' })
      await save()
      const sessionId = client.getSession()!.id
      const metrics = t.mock.method(store, 'appendSessionMetric')
      await client.submit(initial!)
      const main = client.submit(question!)
      if (state === 'completed') await main
      else await started.wait
      const first = await client.sendSidechat({ sessionId, text: side }).finally(() => gate.release())
      await main
      const next = await client.sendSidechat({ sessionId, branchId: first.branchId, text: follow })
      assert.equal(first.content, sideAnswer)
      assert.equal(next.content, 'Done')
      assert.equal(calls.length, 4)
      assert.doesNotMatch(JSON.stringify(await store.loadRecords(sessionId)), /Lower latency|What does this mean/)
      assert.notEqual(first.branchId, sessionId)
      const settled = metrics.mock.calls.flatMap(({ arguments: [, metric] }) =>
        metric.event === 'request_usage' && metric.source === 'sidechat' ? [metric.usage.input_tokens] : [])
      assert.deepEqual(settled, [10, 10])
      const [p, f, q] = calls.slice(1).map((call, i) =>
        inspect(call, route, sessionId, i === 0 ? sessionId : first.branchId))
      assert.ok(p && f && q)
      assert.ok(p.staticFields.body.tools.length > 1)
      assert.deepEqual(f.staticFields, p.staticFields)
      assert.deepEqual(q.staticFields, p.staticFields)
      if (route === 'codex') {
        const ids = calls.slice(2).map(c => c.headers.get('x-client-request-id'))
        assert.ok(ids.every(id => id && id !== sessionId && id !== first.branchId))
        assert.notEqual(ids[0], ids[1])
      }
      // The parent can end in a transient reminder and tool notice. Its output is not input.
      const boundary = p.items.findIndex(item => JSON.stringify(item.content).includes(question!)) + 1
      assert.ok(boundary >= 3)
      assert.deepEqual(f.items.slice(0, boundary), p.items.slice(0, boundary))
      assert.notDeepEqual(f.items[boundary], p.items[boundary])
      const rule = boundary + Number(state === 'completed')
      if (state === 'completed') assert.ok(JSON.stringify(f.items[boundary]).includes(answer))
      else assert.ok(!JSON.stringify(q.items).includes(answer))
      assert.equal(f.items[rule]?.role, route === 'codex' ? 'developer' : 'user')
      assert.match(JSON.stringify(f.items[rule]), /只读侧聊/)
      assert.match(JSON.stringify(f.items[rule + 1]), /继承的主对话历史/)
      assert.ok(JSON.stringify(f.items[rule + 2]).includes('What does this mean?'))
      const end = rule + 3
      assert.equal(f.items.length, end + Number(route !== 'codex'))
      assert.equal(q.items.length, f.items.length + 2)
      assert.deepEqual(q.items.slice(0, end), f.items.slice(0, end))
      assert.notDeepEqual(q.items[end], f.items[end])
      assert.ok(JSON.stringify(q.items[end]).includes(sideAnswer))
      assert.ok(JSON.stringify(q.items[end + 1]).includes(follow))
      await client.submit('Reverse that decision: choose A, not B.')
      const beforeSync = await client.sendSidechat({ ...first, text: 'Which decision?' })
      assert.equal(beforeSync.content, 'Still B.')
      const before = inspect(calls[5]!, route, sessionId, first.branchId)
      assert.doesNotMatch(JSON.stringify(before.items), /Reverse that decision|Now use A/)
      await client.syncSidechat(first)
      await client.syncSidechat(first)
      assert.equal(calls.length, 6)
      const afterSync = await client.sendSidechat({ ...first, text: 'Which decision now?' })
      assert.equal(afterSync.content, 'Now A.')
      const after = inspect(calls[6]!, route, sessionId, first.branchId)
      const prefix = before.items.slice(0, before.items.length - Number(route !== 'codex'))
      assert.deepEqual(after.staticFields, before.staticFields)
      assert.deepEqual(after.items.slice(0, prefix.length), prefix)
      const appended = after.items.slice(prefix.length)
      assert.equal(appended[1]?.role, 'user')
      assert.match(JSON.stringify(appended), /Still B.*main-reference.*Reverse that decision.*Now use A.*Which decision now/)
      assert.equal(JSON.stringify(appended).match(/Reverse that decision/g)?.length, 1)
      assert.doesNotMatch(JSON.stringify(appended), /只读侧聊|developer|tool_use/)
      await client.syncSidechat(first)
      assert.equal(calls.length, 7)

      if (route === 'anthropic') {
        assert.deepEqual(p.anchors, [0, boundary - 1])
        assert.deepEqual(f.anchors, [boundary - 1, end - 1])
        assert.deepEqual(q.anchors, [end - 1, end + 1])
      }
    })
  }
}

test('stopped main stream stays in the transcript but never reaches fresh or synced sidechat SDK payloads', { timeout: 10000 }, async t => {
  const streamed = delayGate()
  const laterMain = delayGate()
  const releaseFinal = delayGate()
  t.after(() => releaseFinal.release())
  const sent = new Map<string, Call['body']>()
  t.mock.method(Socket.prototype, 'connect', () => { throw new Error('No network in protocol tests') })
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body: Call['body'] = JSON.parse(String(init.body))
    if (!body.tools?.length) return reply('openai', 'fixture', 'Title', null)
    const latest = body.messages?.filter(item => item.role === 'user' &&
      typeof item.content === 'string' && !item.content.startsWith('<')).at(-1)
    const question = String(latest?.content)
    sent.set(question, body)
    if (question === 'main to stop') {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const event = { choices: [{ index: 0, delta: { role: 'assistant', content: 'PARTIAL_MAIN' }, finish_reason: null }] }
          controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'))
          init.signal?.addEventListener('abort', () => controller.error(new DOMException('Stopped', 'AbortError')), { once: true })
        },
      }), { headers: { 'content-type': 'text/event-stream' } })
    }
    if (question === 'new main request') {
      laterMain.release()
      await releaseFinal.wait
    }
    return reply('openai', 'fixture', question === 'initial' ? 'FINAL_BEFORE' : question === 'new main request' ? 'FINAL_AFTER' : 'side reply', null)
  })
  const { project, client, save, store } = await protocolSetup(t)
  project.config.setModelConfig('first', { provider: 'openai', model: 'fixture', apiKey: 'fixture-key' })
  await save()
  const sources = new Map<string, string>()
  const unlisten = client.onEvent(event => {
    if (event.type !== 'stream' || event.event.type !== 'text_delta') return
    if (event.event.messageId) sources.set(event.event.text, event.event.messageId)
    if (event.event.text === 'PARTIAL_MAIN') streamed.release()
  })
  t.after(unlisten)
  const sessionId = client.getSession()!.id
  await client.submit('initial')
  const first = await client.sendSidechat({ sessionId, text: 'original side' })
  const stopped = client.submit('main to stop')
  await streamed.wait
  await client.interrupt()
  await stopped
  const records = await store.loadRecords(sessionId)
  assert.ok(records.some(r => r.type === 'message' && r.content === 'PARTIAL_MAIN' && r.interruptedStream))
  for (const text of ['FINAL_BEFORE', 'PARTIAL_MAIN']) {
    assert.ok(sources.has(text))
    assert.equal(sources.get(text), records.find(r => r.type === 'message' && r.content === text)?.id)
  }
  await client.syncSidechat(first)
  await client.sendSidechat({ ...first, text: 'sync after stop' })
  await client.clearSidechat(first)
  const fresh = await client.sendSidechat({ sessionId, text: 'fresh after stop' })
  await client.clearSidechat(fresh)

  const running = client.submit('new main request')
  try {
    await laterMain.wait
    assert.match(JSON.stringify(sent.get('new main request')), /PARTIAL_MAIN/, 'main request may retain its own partial context')
    const pending = await client.sendSidechat({ sessionId, text: 'fresh during next main' })
    await client.clearSidechat(pending)
  } finally {
    releaseFinal.release()
    await running
  }
  await client.sendSidechat({ sessionId, text: 'fresh after next main' })
  for (const question of ['sync after stop', 'fresh after stop', 'fresh during next main', 'fresh after next main']) {
    assert.ok(sent.has(question))
    const wire = JSON.stringify(sent.get(question))
    assert.doesNotMatch(wire, /PARTIAL_MAIN/, question)
    assert.match(wire, /main to stop/, question)
    assert.match(wire, /FINAL_BEFORE/, question)
  }
  assert.match(JSON.stringify(sent.get('sync after stop')), /main-reference/)
  assert.match(JSON.stringify(sent.get('fresh after next main')), /FINAL_AFTER/)
})

test('sidechat holds desktop activity independently and discards buffered output after cancellation', { timeout: 10000 }, async t => {
  t.mock.method(Socket.prototype, 'connect', () => { throw new Error('No network in protocol tests') })
  const started = delayGate()
  const release = delayGate()
  t.after(() => release.release())
  t.mock.method(AnthropicProvider.prototype, 'createMessage', async (request: ModelRequest) => {
    if (request.sidechat) {
      started.release()
      await release.wait
      request.onStreamEvent?.({ type: 'request_start' })
      request.onTextDelta?.('buffered after stop')
    }
    return { content: 'ok', toolCalls: [] }
  })
  const { pane, client, configure } = await protocolSetup(t)
  await configure()
  const sessionId = client.getSession()!.id
  const events: SidechatEvent[] = []
  const edges: boolean[] = []
  t.after(client.onSidechat(event => events.push(event)))
  t.after(pane.controller.onActivityChange(() => edges.push(pane.controller.isActive())))
  const pending = client.sendSidechat({ sessionId, text: 'side' })
  const rejection = assert.rejects(pending, /停止/)
  await started.wait
  assert.equal(client.getSnapshot().isStreaming, false)
  assert.deepEqual(edges, [true])
  await client.submit('main')
  assert.deepEqual(edges, [true])
  const start = events.find(event => event.kind === 'start')
  assert.ok(start)
  await client.stopSidechat(start)
  const before = events.length
  release.release()
  await rejection
  assert.deepEqual(events.slice(before).map(event => event.kind), ['stopped'])
  assert.deepEqual(edges, [true, false])
})
