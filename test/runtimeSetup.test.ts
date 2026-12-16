import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { UsageScanner } from '../src/desktop/usageStats.js'
import { getSessionsDir } from '../src/utils/paths.js'
import { delayGate, protocolSetup as setup } from './helpers/protocolSetup.js'
import { AnthropicProvider } from '../src/config/providers/anthropicProvider.js'
import type { CommandEffect } from '../src/runtime/protocol/wire.js'
import type { ModelRequest, ModelResponse } from '../src/harness/types.js'

const response: ModelResponse = {
  content: 'Configured and ready.',
  toolCalls: [],
  usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0 },
}

/** The session's own turn requests, not the side ones (session title, tool-use summary). */
function turnRequests(provider: { mock: { calls: ReadonlyArray<{ arguments: readonly unknown[] }> } }): number {
  return provider.mock.calls.filter((call) => (call.arguments[0] as ModelRequest).cacheSource?.startsWith('agent:')).length
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(check(), 'the runtime did not settle')
}

test('an unconfigured protocol session can use commands, switch sessions and later send its saved queue', async (t) => {
  const provider = t.mock.method(AnthropicProvider.prototype, 'createMessage', async () => response)
  const h = await setup(t, true)
  assert.equal(h.client.getRuntimeSnapshot()?.status, 'needs_configuration')
  assert.equal(h.client.getQueuedMessages().length, 1)
  assert.equal(provider.mock.callCount(), 0)

  const effects: CommandEffect[] = []
  h.client.onCommandEffect((effect) => effects.push(effect))
  await h.client.runCommand('/provider')
  await h.client.runCommand('/help')
  assert.ok(effects.some((effect) => effect.kind === 'open-surface' && effect.surface === 'provider-panel'))
  await assert.rejects(() => h.client.submit('keep my draft'), /\/provider/)
  assert.equal(h.client.getSnapshot().isStreaming, false)

  const previousSession = h.client.getSession()!.id
  await h.client.createSession()
  assert.notEqual(h.client.getSession()!.id, previousSession)
  assert.equal(h.client.getRuntimeSnapshot()?.status, 'needs_configuration')
  assert.equal(h.client.getQueuedMessages().length, 1, 'switching preserves the queued prompt')

  await h.configure()
  await until(() => turnRequests(provider) === 1 && !h.client.getSnapshot().isStreaming)
  assert.equal(h.client.getQueuedMessages().length, 0)
  const records = await h.store.loadRecords(h.pane.getSession().id)
  assert.ok(records.some((record) => record.type === 'message' && record.role === 'assistant' && record.content === response.content))
  assert.equal(h.client.getRuntimeSnapshot()?.status, 'ready')
})

test('a message enqueued mid-turn is steered into that turn at its next step', async (t) => {
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  let started!: () => void
  const entered = new Promise<void>((resolve) => { started = resolve })
  const turnRequests: ModelRequest[] = []
  t.mock.method(AnthropicProvider.prototype, 'createMessage', async (request: ModelRequest) => {
    // Side requests (session title, tool-use summary) are not the turn's own.
    if (!request.cacheSource?.startsWith('agent:')) return { content: 'Side', toolCalls: [] }
    turnRequests.push(request)
    if (turnRequests.length > 1) return response
    started()
    await released
    return { content: '', toolCalls: [{ id: 'glob-1', name: 'Glob', input: { pattern: '*.none' } }] }
  })
  const h = await setup(t)
  await h.configure()
  const turn = h.client.submit('look for files')
  await entered
  await h.client.enqueueMessage('only in src')
  release()
  await turn

  assert.equal(turnRequests.length, 2)
  assert.ok(JSON.stringify(turnRequests[1]!.messages).includes('only in src'))
  assert.equal(h.client.getQueuedMessages().length, 0)
  const records = await h.store.loadRecords(h.pane.getSession().id)
  const users = records.filter((record) => record.type === 'message' && record.role === 'user')
  assert.deepEqual(users.map((record) => record.type === 'message' && record.content), ['look for files', 'only in src'])
  assert.equal(new Set(users.map((record) => record.type === 'message' && record.turnId)).size, 1)
})

test('configuration refresh waits for the running turn and then installs the updated model', async (t) => {
  let finish!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  const entered = new Promise<void>((resolve) => { started = resolve })
  t.mock.method(AnthropicProvider.prototype, 'createMessage', async () => {
    started()
    await gate
    return response
  })
  const h = await setup(t)
  await h.configure()
  const current = h.pane.runtimeSlot.requireCurrent()
  const turn = h.client.submit('finish this turn')
  await entered
  try {
    h.project.config.setModelConfig('first', { provider: 'anthropic', model: 'updated-model', apiKey: 'test-key' })
    const result = await h.save()
    assert.equal(result.rebuilt, false)
    assert.equal(h.pane.runtimeSlot.current, current)
  } finally {
    finish()
  }
  await turn
  assert.notEqual(h.pane.runtimeSlot.current, current)
  assert.equal(h.pane.runtimeSlot.requireCurrent().modelConfig.model, 'updated-model')
})

type SideEvent = import('../src/runtime/protocol/sidechat.js').SidechatEvent

async function sidechatSetup(t: TestContext, answer: (request: ModelRequest) => Promise<ModelResponse>) {
  t.mock.method(AnthropicProvider.prototype, 'createMessage', answer)
  const h = await setup(t)
  await h.configure()
  const events: SideEvent[] = []
  h.client.onSidechat(event => events.push(event))
  const sessionId = h.client.getSession()!.id
  return { ...h, events, sessionId }
}

test('sidechat-only spend survives clear without creating a transcript or double counting the first main turn', { timeout: 10000 }, async t => {
  const gate = delayGate()
  const started = delayGate()
  t.after(() => gate.release())
  let attempts = 0
  const { project, store, client, sessionId } = await sidechatSetup(t, async req => {
    if (req.sidechat && ++attempts === 2) {
      started.release()
      await gate.wait
    }
    return response
  })
  const dir = getSessionsDir(project.cwd)
  const sidechatLogs = async () => {
    const dashboard = await new UsageScanner().scanDashboard([project.cwd])
    return dashboard.logs.filter(log => log.source === 'sidechat').map(log => log.inputTokens)
  }
  const fork = await client.sendSidechat({ sessionId, text: 'private side question' })
  assert.equal(client.getSnapshot().usage.total.inputTokens, 10)
  assert.equal(store.loadSessionUsage(sessionId)?.total.inputTokens, 10)
  assert.deepEqual(await sidechatLogs(), [10])
  const metrics = readFileSync(path.join(dir, sessionId + '.metrics.jsonl'), 'utf8')
  assert.doesNotMatch(metrics, /private side question|Configured and ready/)
  assert.ok(!existsSync(path.join(dir, sessionId + '.jsonl')))
  assert.deepEqual(await store.list(), [])

  const pending = client.sendSidechat({ ...fork, text: 'late usage' })
  await started.wait
  await client.createSession()
  gate.release()
  await assert.rejects(pending)
  assert.equal(client.getSnapshot().usage.total.inputTokens, 0)
  assert.equal(store.loadSessionUsage(sessionId)?.total.inputTokens, 20)
  assert.deepEqual(await sidechatLogs(), [10, 10])
  assert.ok(!existsSync(path.join(dir, sessionId + '.jsonl')))
  assert.deepEqual(await store.list(), [])

  const next = client.getSession()!.id
  await client.sendSidechat({ sessionId: next, text: 'just once' })
  await client.submit('first main question')
  assert.deepEqual(await sidechatLogs(), [10, 10, 10])
  assert.doesNotMatch(JSON.stringify(await store.loadRecords(next)), /just once/)
})

test('sidechat streams separately from a foreground turn, settles attempts once and leaves no transcript', async t => {
  const main = delayGate()
  const side = delayGate()
  const requests: ModelRequest[] = []
  const { client, store, sessionId, events } = await sidechatSetup(t, async req => {
    if (req.sidechat) {
      requests.push(req)
      req.onStreamEvent?.({ type: 'request_start' })
      req.onStreamEvent?.({ type: 'thinking_delta', thinking: 'private details' })
      req.onStreamEvent?.({ type: 'text_delta', text: 'side answer' })
      req.onTextDelta?.('side answer')
      await side.wait
      req.onUsage?.({ inputTokens: 80, outputTokens: 1, cacheReadInputTokens: 0 })
      req.onUsage?.({ inputTokens: 90, outputTokens: 2, cacheReadInputTokens: 0 })
      return { ...response, content: 'side answer' }
    }
    if (req.cacheSource?.startsWith('agent:')) {
      req.onStreamEvent?.({ type: 'text_delta', text: 'main text' })
      await main.wait
    }
    return response
  })
  const metrics = t.mock.method(store, 'appendSessionMetric')
  const foreground: unknown[] = []
  client.onEvent(event => foreground.push(event))
  const turn = client.submit('main question')
  await until(() => JSON.stringify(foreground).includes('main text'))
  const pending = client.sendSidechat({ sessionId, text: 'private question' })
  await until(() => events.some(event => event.kind === 'delta'))
  assert.equal(client.getSnapshot().isStreaming, true)
  main.release()
  await turn
  const before = client.getSnapshot().usage
  side.release()
  const result = await pending
  assert.equal(result.content, 'side answer')
  assert.equal(result.branchId, requests[0]!.sidechat!.transport.id)
  assert.equal(events.filter(e => e.kind === 'delta').length, 1)
  assert.doesNotMatch(JSON.stringify(events), /private details/)
  assert.doesNotMatch(JSON.stringify(foreground), /side answer|private question/)
  assert.doesNotMatch(JSON.stringify(await store.loadRecords(sessionId)), /side answer|private question/)
  const after = client.getSnapshot().usage
  assert.deepEqual(after.lastRequest, before.lastRequest)
  assert.equal(after.total.inputTokens - before.total.inputTokens, 170)
  assert.equal(after.total.outputTokens - before.total.outputTokens, 3)
  const settled = metrics.mock.calls.flatMap(({ arguments: [id, metric] }) =>
    id === sessionId && metric.event === 'request_usage' && metric.source === 'sidechat' ? [metric.usage.input_tokens] : [])
  assert.deepEqual(settled, [80, 90])
  assert.equal(store.loadSessionUsage(sessionId)!.total.inputTokens, after.total.inputTokens)
})

test('sidechat stops independently, retries only the failed request, and ignores invalidated streams', async t => {
  const gate = delayGate()
  const main = delayGate()
  const requests: ModelRequest[] = []
  const { client, sessionId, events } = await sidechatSetup(t, async req => {
    if (!req.sidechat) {
      if (req.cacheSource?.startsWith('agent:')) await main.wait
      return response
    }
    requests.push(req)
    if (requests.length === 1) await gate.wait
    if (requests.length === 2) throw new Error('429 offline')
    req.onTextDelta?.('visible')
    return response
  })
  const turn = client.submit('main')
  await until(() => client.getSnapshot().isStreaming)
  const pending = client.sendSidechat({ sessionId, text: 'retry me' })
  await until(() => requests.length === 1)
  const first = events.find(e => e.kind === 'start')!
  await client.stopSidechat(first)
  assert.equal(requests[0]!.retry!.signal!.aborted, true)
  assert.equal(client.getSnapshot().isStreaming, true)
  gate.release()
  await assert.rejects(pending, /已停止/)
  await assert.rejects(client.retrySidechat(first), /429 offline/)
  const failed = events.find(e => e.kind === 'failed')!
  await assert.rejects(client.retrySidechat(first), /无法重试/)
  const ok = await client.retrySidechat(failed)
  assert.deepEqual(requests.map(req => req.messages.at(-1)!.content), ['retry me', 'retry me', 'retry me'])
  assert.equal(ok.branchId, first.branchId)
  await client.clearSidechat(ok)
  assert.equal(requests[0]!.sidechat!.transport.closed, true)
  const next = await client.sendSidechat({ sessionId, text: 'new conversation' })
  assert.notEqual(next.branchId, first.branchId)
  await assert.rejects(client.clearSidechat(first), /已变化/)
  assert.equal(events.filter(e => e.kind === 'delta').length, 2)
  main.release()
  await turn
})

test('rebuild cancels the old branch but charges its late usage to the original session, never the next', async t => {
  const gates = [delayGate(), delayGate()]
  const requests: ModelRequest[] = []
  const { client, sessionId, events, save, store } = await sidechatSetup(t, async req => {
    if (!req.sidechat) return response
    requests.push(req)
    await gates[requests.length - 1]!.wait
    req.onTextDelta?.('late')
    return { ...response, usage: { inputTokens: 123, outputTokens: 3, cacheReadInputTokens: 0 } }
  })
  await client.submit('materialize')
  const before = client.getSnapshot().usage
  const first = client.sendSidechat({ sessionId, text: 'first' })
  await until(() => requests.length === 1)
  await save()
  assert.equal(requests[0]!.sidechat!.transport.closed, true)
  gates[0]!.release()
  await assert.rejects(first, /已停止/)
  assert.equal(client.getSnapshot().usage.total.inputTokens, before.total.inputTokens + 123)
  const second = client.sendSidechat({ sessionId, text: 'second' })
  await until(() => requests.length === 2)
  await client.createSession()
  assert.equal(requests[1]!.sidechat!.transport.closed, true)
  gates[1]!.release()
  await assert.rejects(second, /已停止/)
  assert.equal(client.getSnapshot().usage.total.inputTokens, 0)
  assert.equal(store.loadSessionUsage(sessionId)!.total.inputTokens, before.total.inputTokens + 246)
  assert.equal(events.some(e => e.kind === 'delta'), false)
  await assert.rejects(client.sendSidechat({ sessionId, text: 'stale' }), /所属会话/)
})

test('clear during snapshot preparation cannot resurrect the old branch, and rewind invalidates the new one', async t => {
  const requests: ModelRequest[] = []
  const { client, sessionId, events, pane, store } = await sidechatSetup(t, async req => {
    if (req.sidechat) requests.push(req)
    return response
  })
  await client.submit('before rewind')
  const loop = pane.runtimeSlot.requireCurrent().loop
  const gate = delayGate()
  const original = loop.sidechatSnapshot.bind(loop)
  const snapshot = t.mock.method(loop, 'sidechatSnapshot', async () => {
    const previous = await original()
    await gate.wait
    return previous
  })
  const first = client.sendSidechat({ sessionId, text: 'never goes out' })
  await until(() => events.some(e => e.kind === 'start'))
  const opening = events.find(e => e.kind === 'start')!
  await client.clearSidechat(opening)
  snapshot.mock.restore()
  const next = await client.sendSidechat({ sessionId, text: 'new question' })
  gate.release()
  await assert.rejects(first, /已停止/)
  assert.equal(requests.length, 1)
  assert.notEqual(next.branchId, opening.branchId)
  const record = (await store.loadRecords(sessionId)).find(r => r.type === 'message' && r.role === 'user')!
  await client.truncateSession(record.id)
  assert.equal(requests[0]!.sidechat!.transport.closed, true)
  await assert.rejects(client.sendSidechat({ ...next, text: 'stale fork' }), /已变化/)
  await assert.rejects(client.sendSidechat({ sessionId, text: 'wrong reference',
    quotes: [{ text: 'no', source: { kind: 'message', sessionId: 'another', messageId: 'wrong' } }] }), /不属于/)
  assert.equal(requests.length, 1)
})

test('closing the owner releases the branch and ignores late text but retains the original spend', async t => {
  const gate = delayGate()
  let request: ModelRequest | undefined
  const { client, sessionId, events, pane, store } = await sidechatSetup(t, async req => {
    if (!req.sidechat) return response
    request = req
    await gate.wait
    req.onTextDelta?.('discard me')
    return response
  })
  await client.submit('durable parent')
  const before = store.loadSessionUsage(sessionId)!.total.inputTokens
  const pending = client.sendSidechat({ sessionId, text: 'late' })
  await until(() => !!request)
  pane.close()
  assert.equal(request!.sidechat!.transport.closed, true)
  gate.release()
  await assert.rejects(pending, /已停止/)
  assert.equal(store.loadSessionUsage(sessionId)!.total.inputTokens, before + 10)
  assert.equal(events.some(e => e.kind === 'delta' || e.kind === 'done'), false)
})

test('an active sidechat neither blocks the main queue nor receives a main-only interrupt', async t => {
  const side = delayGate()
  let running: ModelRequest | undefined
  let mainTurns = 0
  const { client, sessionId } = await sidechatSetup(t, async req => {
    if (req.sidechat) {
      running = req
      await side.wait
    } else if (req.cacheSource?.startsWith('agent:') && ++mainTurns === 2) {
      const signal = req.retry!.signal!
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      signal.throwIfAborted()
    }
    return response
  })
  const pending = client.sendSidechat({ sessionId, text: 'stay open' })
  await until(() => !!running)
  await client.enqueueMessage('queued main turn')
  await until(() => mainTurns === 1 && !client.getSnapshot().isStreaming && !client.getQueuedMessages().length)
  const turn = client.submit('interrupt me')
  await until(() => mainTurns === 2)
  // Unlike a synthetic user rollback, this stop does not rewrite parent history.
  await client.interrupt('exit')
  await turn
  assert.equal(running!.retry!.signal!.aborted, false)
  side.release()
  assert.equal((await pending).content, response.content)
})

test('manual sync: opposite decisions, retry, then /compact requires an explicit fresh fork', async t => {
  const side: ModelRequest[] = []
  const { client, sessionId, events } = await sidechatSetup(t, async req => {
    if (!req.sidechat) return { ...response, content: 'settled main decision' }
    side.push(req)
    if (side.length === 3) throw new Error('offline failure')
    const updated = req.messages.some(m => m.content.includes('change to blue'))
    return { ...response, content: updated ? 'blue' : 'red' }
  })
  await client.submit('Use red')
  const first = await client.sendSidechat({ sessionId, text: 'what color?' })
  await client.submit('Correction: change to blue')
  assert.ok(events.some(e => e.kind === 'progress' && e.state === 'available'))
  assert.equal((await client.sendSidechat({ ...first, text: 'still red?' })).content, 'red')
  await client.syncSidechat(first)
  await client.syncSidechat(first)
  assert.equal(events.filter(e => e.kind === 'progress' && e.state === 'staged').length, 1)
  await assert.rejects(client.sendSidechat({ ...first, text: 'updated color?' }), /offline failure/)
  const failure = events.find(e => e.kind === 'failed')!
  await client.syncSidechat(first)
  assert.equal((await client.retrySidechat(failure)).content, 'blue')
  assert.deepEqual(side[2]!.messages.at(-2), side[3]!.messages.at(-2))
  assert.equal(JSON.stringify(side[3]!.messages).match(/change to blue/g)?.length, 1)
  await client.syncSidechat(first)
  assert.equal(side.length, 4)
  await client.runCommand('/compact')
  assert.ok(events.some(e => e.kind === 'progress' && e.state === 'disconnected'))
  await client.syncSidechat(first, 'restart')
  const restart = events.find(e => e.kind === 'restarted')!
  assert.notEqual(restart.nextBranchId, first.branchId)
  assert.ok(side[0]!.sidechat!.transport.closed)
  assert.equal(side.length, 4)
  await assert.rejects(client.syncSidechat(first), /已变化/)
  await client.sendSidechat({ sessionId, branchId: restart.nextBranchId, text: 'fresh question' })
  assert.doesNotMatch(JSON.stringify(side.at(-1)!.messages), /updated color|still red|what color/)
  assert.match(JSON.stringify(side.at(-1)!.messages), /settled main decision.*fresh question/)
})

test('oversized staged input cannot silently drop the new decision or trap the branch', async t => {
  const requests: ModelRequest[] = []
  const { client, sessionId, pane, events } = await sidechatSetup(t, async req => {
    if (req.sidechat) requests.push(req)
    return response
  })
  await client.submit('Decision A')
  const first = await client.sendSidechat({ sessionId, text: 'first question' })
  await client.submit('Decision B')
  await client.syncSidechat(first)
  const loop = pane.runtimeSlot.requireCurrent().loop
  const budget = loop.getContextBudget()
  const override = t.mock.method(loop, 'getContextBudget', () => ({ ...budget, usableContextWindow: 1 }))
  await assert.rejects(client.sendSidechat({ ...first, text: 'latest?' }), /容量不足/)
  assert.ok(events.some(e => e.kind === 'progress' && e.state === 'oversized'))
  assert.equal(requests.length, 1)
  override.mock.restore()
  await client.syncSidechat(first, 'restart')
  const restart = events.find(e => e.kind === 'restarted')!
  await client.sendSidechat({ sessionId, branchId: restart.nextBranchId, text: 'latest?' })
  assert.match(JSON.stringify(requests[1]!.messages), /Decision B.*只读侧聊.*latest/)
})
