import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rename } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { z } from 'zod/v3'
import { createAgentTool } from '../src/tools/AgentTool/AgentTool.js'
import { buildOpenAIMessages } from '../src/config/providers/openaiPayload.js'
import { buildAnthropicMessages } from '../src/config/providers/anthropicPayload.js'
import { ResponsesProvider } from '../src/config/providers/responsesProvider.js'
import { ContextBuilder } from '../src/harness/contextBuilder.js'
import { AgentLoop } from '../src/harness/loop.js'
import { PermissionGate } from '../src/harness/permissions.js'
import { MemoryRecordStream, type RecordStream } from '../src/harness/recordStream.js'
import { ToolRunner, type ToolRunEvents } from '../src/harness/toolRunner.js'
import type { ModelProvider, ModelRequest, TokenUsage, Tool, ToolCall, ToolContext, SessionRecord } from '../src/harness/types.js'
import { JsonlRecordStream } from '../src/sessions/recordStream.js'
import { SessionStore } from '../src/sessions/service.js'
import { FileHistoryService } from '../src/services/fileHistory/fileHistoryService.js'
import { taskCreateTool } from '../src/tools/TaskCreateTool/TaskCreateTool.js'
import { editFileTool } from '../src/tools/FileEditTool/FileEditTool.js'
import { readFileTool } from '../src/tools/FileReadTool/FileReadTool.js'

function latch() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

const scratch = () => mkdtemp(path.join(os.tmpdir(), 'tool-wave-'))
const read = (id: string, filePath: string) => ({ id, name: 'Read', input: { filePath } })
const edit = (id: string, filePath: string, oldString = 'old', newString = 'new') =>
  ({ id, name: 'Edit', input: { filePath, oldString, newString } })

function probe(execute: Tool['execute']): Tool {
  return {
    name: 'Probe', description: 'probe', inputSchema: z.object({}), isConcurrencySafe: true,
    isReadOnly: true, riskLevel: 'safe', execute,
  }
}

function fixture(cwd: string, calls: ToolCall[], options: {
  provider?: ModelProvider
  tools?: Tool[]
  gate?: PermissionGate
  stream?: RecordStream
  onRecord?: ToolRunEvents['onRecord']
  onProgress?: ToolRunEvents['onProgress']
} = {}) {
  const context: ToolContext = { cwd, sessionId: 'test', readFiles: new Set() }
  const tools = options.tools ?? [readFileTool, editFileTool]
  const stream = options.stream ?? new MemoryRecordStream()
  const gate = options.gate ?? new PermissionGate(async () => false, [], { cwd, mode: 'auto' })
  const runner = new ToolRunner(tools, gate, {
    onRecord: options.onRecord ?? (record => stream.append(record)),
    onProgress: options.onProgress,
  })
  const requests: ModelRequest[] = []
  const usage: TokenUsage[] = []
  const batches: string[][] = []
  const loop = new AgentLoop({
    onUsage: event => usage.push(event.usage),
    onStreamEvent: event => { if (event.type === 'tool_batch') batches.push(event.ids) },
    provider: { name: options.provider?.name ?? 'fake', async createMessage(request) {
      requests.push(request)
      if (options.provider) return options.provider.createMessage(request)
      return requests.length === 1 ? { content: 'start', toolCalls: calls } : { content: 'done', toolCalls: [] }
    } },
    model: 'fake', tools, contextBuilder: new ContextBuilder(), toolRunner: runner,
    toolContext: context, recordStream: stream,
  })
  return { context, stream, loop, requests, usage, batches }
}

function checkReplay(request: ModelRequest, ids: string[]) {
  const items = request.contextItems ?? []
  assert.deepEqual(items.filter(i => i.kind === 'tool_use').map(i => i.id), ids)
  assert.deepEqual(items.filter(i => i.kind === 'tool_result').map(i => i.toolUseId), ids)
}

const probes = ['slow', 'fast'].map(id => ({ id, name: 'Probe', input: {} }))

test('progress and durable acknowledgements follow completion, provider replays in model order even after reopen', async () => {
  const cwd = await scratch()
  const store = new SessionStore(cwd)
  await store.init()
  const session = await store.create()
  const stream = new JsonlRecordStream(store, session.id)
  const release = latch()
  const events: string[] = []
  const tool = probe(async (_, context) => {
    const id = context.currentToolUseId!
    if (id === 'slow') await release.promise
    context.afterResultRecorded?.(() => {
      events.push('ack:' + id)
      if (id === 'fast') release.resolve()
    })
    return { ok: true, content: id }
  })
  const { loop, requests } = fixture(cwd, probes, {
    tools: [tool], stream,
    onRecord: async record => {
      await stream.append(record)
      if (record.type === 'tool_result') events.push('persist:' + record.toolUseId)
    },
    onProgress: event => { events.push(event.phase + ':' + event.call.id) },
  })
  await loop.run({ text: 'go' })
  assert.deepEqual(events.filter(e => !e.startsWith('started')), [
    'persist:fast', 'ack:fast', 'finished:fast', 'persist:slow', 'ack:slow', 'finished:slow',
  ])
  checkReplay(requests[1]!, ['slow', 'fast'])
  const reopened = new SessionStore(cwd)
  await reopened.init()
  const disk = new JsonlRecordStream(reopened, session.id)
  const records = await disk.load()
  const assistant = records.findIndex(r => r.type === 'message' && r.role === 'assistant')
  const results = records.filter(r => r.type === 'tool_result')
  assert.deepEqual(results.map(r => r.toolUseId), ['fast', 'slow'])
  for (const result of results) {
    const uses = records.filter(r => r.type === 'tool_use' && r.id === result.toolUseId)
    assert.equal(uses.length, 1)
    assert.ok(assistant >= 0 && assistant < records.indexOf(uses[0]!) && records.indexOf(uses[0]!) < records.indexOf(result))
  }
  const next = fixture(cwd, [], { tools: [tool], stream: disk })
  await next.loop.run({ text: 'continue' })
  checkReplay(next.requests[0]!, ['slow', 'fast'])
})

test('independent edits overlap, a blocked edit waits, both diffs and rewind survive', async () => {
  const cwd = await scratch()
  for (const file of ['a', 'b']) await writeFile(path.join(cwd, file), 'old')
  const history = new FileHistoryService(cwd, 'wave-test')
  await history.init()
  await history.makeSnapshot('before')
  const calls = [read('ra', 'a'), read('rb', 'b'), edit('a1', 'a'), edit('a2', 'a', 'new', 'last'), edit('b1', 'b')]
  const { loop, context, stream, requests, batches } = fixture(cwd, calls)
  const backups: string[] = []
  const approvals: string[] = []
  const both = latch()
  context.trackFileEdit = async file => {
    const records = await stream.load()
    const name = path.basename(file)
    const id = name === 'b' ? 'b1' : backups.includes('a') ? 'a2' : 'a1'
    if (records.some(r => r.type === 'tool_approval' && r.approved && r.toolUseId === id)) approvals.push(id)
    backups.push(name)
    if (backups.length === 2) both.resolve()
    await both.promise
    await history.trackEdit(file)
  }
  await loop.run({ text: 'edit' })
  assert.deepEqual(batches, [['ra', 'rb'], ['a1', 'b1']])
  assert.deepEqual(approvals.sort(), ['a1', 'a2', 'b1'])
  assert.deepEqual(backups.slice(0, 2).sort(), ['a', 'b'])
  const records = await stream.load()
  assert.deepEqual(records.filter(r => r.type === 'tool_use').map(r => r.id), ['ra', 'rb', 'a1', 'b1', 'a2'])
  const results = records.filter(r => r.type === 'tool_result')
  assert.ok(results.every(r => r.ok), JSON.stringify(results))
  assert.equal(results.filter(r => r.tool === 'Edit' && r.display?.detail).length, 3)
  checkReplay(requests[1]!, calls.map(call => call.id))
  assert.equal(context.readFileState?.size, 2)
  assert.equal(await readFile(path.join(cwd, 'a'), 'utf8'), 'last')
  assert.equal(await readFile(path.join(cwd, 'b'), 'utf8'), 'new')
  assert.ok((await history.rewindTo('before')).success)
  for (const file of ['a', 'b']) assert.equal(await readFile(path.join(cwd, file), 'utf8'), 'old')
})

test('interactive writes stay serial and a denial cannot approve or cancel its sibling', async () => {
  const cwd = await scratch()
  for (const file of ['a', 'b']) await writeFile(path.join(cwd, file), 'old')
  const events: string[] = []
  const gate = new PermissionGate(async request => {
    events.push('ask:' + request.toolUseId)
    return request.toolUseId === 'b'
  }, [], { cwd })
  const { loop, stream } = fixture(cwd, [read('ra', 'a'), read('rb', 'b'), edit('a', 'a'), edit('b', 'b')], {
    gate, onProgress: e => { if (e.call.name === 'Edit') events.push(e.phase + ':' + e.call.id) },
  })
  await loop.run({ text: 'edit' })
  assert.deepEqual(events, ['started:a', 'ask:a', 'finished:a', 'started:b', 'ask:b', 'finished:b'])
  const results = (await stream.load()).filter(r => r.type === 'tool_result').filter(r => r.tool === 'Edit')
  assert.deepEqual(results.map(r => r.errorCode), ['permission_denied', undefined])
  assert.equal(await readFile(path.join(cwd, 'a'), 'utf8'), 'old')
  assert.equal(await readFile(path.join(cwd, 'b'), 'utf8'), 'new')
})

test('run hooks serialize even safe calls and settle each blocked call once', async () => {
  const cwd = await scratch()
  const events: string[] = []
  const { loop, stream } = fixture(cwd, probes, {
    tools: [probe(async () => assert.fail('blocked'))],
    onProgress: e => { events.push(e.phase + ':' + e.call.id) },
  })
  await loop.run({ text: 'go' }, undefined, undefined, { hooks: {
    preToolUse: [{ command: JSON.stringify(process.execPath) + ' -e "process.exit(2)"' }],
  } })
  assert.deepEqual(events, ['started:slow', 'finished:slow', 'started:fast', 'finished:fast'])
  const results = (await stream.load()).filter(r => r.type === 'tool_result')
  assert.deepEqual(results.map(r => r.errorCode), ['precondition_failed', 'precondition_failed'])
})

test('cancellation during async planning dispatches nothing', async () => {
  const cwd = await scratch()
  const abort = new AbortController()
  const tool = probe(async () => assert.fail())
  tool.isConcurrencySafeInput = () => { queueMicrotask(() => abort.abort()); return true }
  const { loop, stream } = fixture(cwd, probes, { tools: [tool] })
  await assert.rejects(loop.run({ text: 'go' }, abort.signal), { name: 'AbortError' })
  assert.ok(!(await stream.load()).some(r => r.type === 'tool_use'))
})

test('abort drains started work, distinguishes execution failures and skips the next wave', async () => {
  const cwd = await scratch()
  const abort = new AbortController()
  const release = latch()
  const tool = probe(async (_, ctx) => {
    if (ctx.currentToolUseId === 'slow') {
      await release.promise
      throw new DOMException('cancel', 'AbortError')
    }
    abort.abort()
    release.resolve()
    throw new Error('failed')
  })
  const { loop, stream } = fixture(cwd, [...probes, read('later', 'a')], { tools: [tool] })
  await assert.rejects(loop.run({ text: 'go' }, abort.signal), { name: 'AbortError' })
  const results = (await stream.load()).filter(r => r.type === 'tool_result')
  assert.deepEqual(results.map(r => r.errorCode).sort(), ['aborted', 'execution_failed'])
})

test('failed result append wins over sibling cancellation with no retry or acknowledgement', async () => {
  const records: SessionRecord[] = []
  let ack = 0
  const tools = [probe(async (_, ctx) => {
    if (ctx.currentToolUseId === 'slow') throw new DOMException('cancel', 'AbortError')
    ctx.afterResultRecorded?.(() => { ack++ })
    return { ok: true, content: 'ok' }
  })]
  const { loop } = fixture(await scratch(), probes, { tools, onRecord: async r => {
    records.push(r)
    if (r.type === 'tool_result' && r.toolUseId === 'fast') throw new Error('disk failure')
  } })
  await assert.rejects(loop.run({ text: 'go' }), /disk failure/)
  assert.equal(ack, 0)
  assert.equal(records.filter(r => r.type === 'tool_result').length, 2)
})

test('a replaced file fails the batch identity check before the tool can write', async () => {
  const cwd = await scratch()
  for (const file of ['a', 'b', 'replacement']) await writeFile(path.join(cwd, file), 'old')
  const stream = new MemoryRecordStream()
  const { loop } = fixture(cwd, [read('ra', 'a'), read('rb', 'b'), edit('a', 'a'), edit('b', 'b')], {
    stream, onRecord: async r => {
      await stream.append(r)
      if (r.type === 'tool_approval' && r.toolUseId === 'a') await rename(path.join(cwd, 'replacement'), path.join(cwd, 'a'))
    },
  })
  await loop.run({ text: 'go' })
  const results = (await stream.load()).filter(r => r.type === 'tool_result')
  assert.match(results.find(r => r.toolUseId === 'a')!.content, /changed during scheduling/)
  assert.equal(await readFile(path.join(cwd, 'a'), 'utf8'), 'old')
  assert.equal(await readFile(path.join(cwd, 'b'), 'utf8'), 'new')
})

test('task mutations remain barriers and preserve shared read state across waves', async () => {
  const cwd = await scratch()
  for (const name of ['a', 'b']) await writeFile(path.join(cwd, name), 'old')
  const task = (id: string) => ({ id, name: 'TaskCreate', input: { tasks: [{ subject: id, description: id }] } })
  const calls = [task('one'), read('ra', 'a'), read('rb', 'b'), task('two'), edit('a', 'a'), read('b', 'b')]
  const { loop, context, requests, stream } = fixture(cwd, calls, { tools: [readFileTool, editFileTool, taskCreateTool] })
  await loop.run({ text: 'tasks' })
  assert.deepEqual([...context.taskState!.values()].map(task => task.subject), ['one', 'two'])
  assert.equal(context.readFileState?.size, 2)
  assert.equal(await readFile(path.join(cwd, 'a'), 'utf8'), 'new')
  const records = await stream.load()
  const start = records.findIndex(r => r.type === 'tool_use' && r.id === 'b')
  const finish = records.findIndex(r => r.type === 'tool_result' && r.toolUseId === 'a')
  assert.ok(start >= 0 && start < finish, 'independent read and edit overlapped')
  checkReplay(requests[1]!, calls.map(call => call.id))
})

test('cancelling while permission is pending settles as aborted and never starts the following write', async () => {
  const cwd = await scratch()
  const controller = new AbortController()
  const shown = latch()
  const gate = new PermissionGate(request => new Promise<boolean>(resolve => {
    request.signal!.addEventListener('abort', () => resolve(false), { once: true })
    shown.resolve()
  }), [], { cwd })
  const { loop, stream } = fixture(cwd, [edit('a', 'a'), edit('b', 'b')], { gate })
  const pending = loop.run({ text: 'edit' }, controller.signal)
  await shown.promise
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  const records = await stream.load()
  assert.deepEqual(records.filter(r => r.type === 'tool_use').map(r => r.id), ['a'])
  assert.deepEqual(records.filter(r => r.type === 'tool_result').map(r => r.errorCode), ['aborted'])
})

// A completed item is only a candidate. Even a long tail cannot pay back more
// than the isolated I/O, and Read publishes proofs and memory notifications.
// Keep the stream-end barrier until a cancellable, measured alternative exists.
for (const outcome of ['retry', 'abort'] as const) {
  test(`Responses: ${outcome} after output_item.done leaves no speculative tool state`, async () => {
    const cwd = await scratch()
    const file = path.join(cwd, 'a')
    await writeFile(file, 'old')
    const controller = new AbortController()
    const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'fake', apiKey: 'test' })
    const started: string[] = []
    const notifications: string[] = []
    const { loop, context, stream, requests, usage } = fixture(cwd, [], {
      provider, onProgress: event => { if (event.phase === 'started') started.push(event.call.id) },
    })
    context.noteMemoryFile = (_, op) => notifications.push(op)
    async function assertUncommitted() {
      assert.deepEqual(started, [])
      assert.deepEqual(notifications, [])
      assert.equal(context.readFiles.size, 0)
      assert.equal(context.readFileState?.size ?? 0, 0)
      assert.equal(await readFile(file, 'utf8'), 'old')
      const records = await stream.load()
      assert.ok(!records.some(r => r.type.startsWith('tool_') || (r.type === 'message' && r.role === 'assistant')))
    }

    // Reuse the same call IDs across attempts. A failed attempt must neither
    // suppress the retry nor furnish a stale proof for its Edit.
    const calls = [read('before', 'a'), edit('change', 'a', 'updated', 'replacement'), read('after', 'a')]
    let attempts = 0
    async function* events() {
      const attempt = ++attempts
      if (attempt === 2) await assertUncommitted()
      const output = attempt <= 2 ? calls.map(call => ({
        type: 'function_call', id: 'fc_' + call.id, call_id: call.id, name: call.name, arguments: JSON.stringify(call.input),
      })) : [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }]
      for (const [index, item] of output.entries()) {
        const done = { type: 'response.output_item.done', output_index: index, item }
        yield done
        if (index === 0 && attempt === 2) yield done // duplicate notification, one final call
      }
      if (attempt === 1) {
        if (outcome === 'abort') {
          controller.abort()
          controller.signal.throwIfAborted()
        }
        return // EOF without response.completed triggers the provider's own retry
      }
      if (attempt === 2) {
        await assertUncommitted()
        await writeFile(file, 'updated')
      }
      yield { type: 'response.completed', response: {
        id: 'response_' + attempt, status: 'completed', output, usage: { input_tokens: 10, output_tokens: attempt },
      } }
    }
    ;(provider as unknown as { client: unknown }).client = {
      baseURL: 'https://example.invalid/v1',
      responses: { create: () => ({ withResponse: async () => ({
        data: { controller: new AbortController(), [Symbol.asyncIterator]: events }, response: new Response(),
      }) }) },
    }

    const run = loop.run({ text: 'go' }, controller.signal)
    if (outcome === 'abort') {
      await assert.rejects(run, { name: 'AbortError' })
      await assertUncommitted()
      assert.equal(attempts, 1)
      return
    }
    await run
    assert.equal(attempts, 3)
    assert.deepEqual(usage.map(u => u.cost?.incomplete ? 'missing' : u.outputTokens), ['missing', 2, 3])
    const ids = calls.map(call => call.id)
    assert.deepEqual(started, ids)
    checkReplay(requests[1]!, ids)
    const records = await stream.load()
    const results = records.filter(r => r.type === 'tool_result')
    assert.deepEqual(records.filter(r => r.type === 'tool_use').map(r => r.id), ids)
    assert.deepEqual(results.map(r => r.toolUseId), ids)
    assert.ok(results.every(r => r.ok), JSON.stringify(results))
    assert.match(results[0]!.content, /updated/)
    assert.match(results[2]!.content, /replacement/)
    assert.equal(await readFile(file, 'utf8'), 'replacement')
  })
}

test('duplicate terminal IDs cannot persist reasoning or dispatch even on max_tokens recovery', async () => {
  for (const stopReason of ['tool_calls', 'max_tokens']) {
    let attempts = 0
    const { loop, stream } = fixture(await scratch(), [], {
      provider: { name: 'fake', async createMessage() {
        attempts++
        if (stopReason === 'max_tokens' && attempts === 1) return { content: '', toolCalls: [], stopReason }
        if (attempts > 2) return { content: 'done', toolCalls: [] }
        return {
          content: 'ambiguous', stopReason, toolCalls: [read('same', 'a'), edit('same', 'a')],
          responseItems: [{ type: 'reasoning', summary: [] }], reasoningContent: 'do not replay',
        }
      } },
    })
    await assert.rejects(loop.run({ text: 'start' }), /Duplicate tool call ID/)
    const records = await stream.load()
    assert.ok(!records.some(r => r.type.startsWith('tool_') || (r.type === 'message' && r.role === 'assistant')))
  }
})

test('concurrent general agents replay both results before either assistant summary, including after reopen', async () => {
  const cwd = await scratch()
  const stream = new MemoryRecordStream()
  const release = latch()
  const agent = createAgentTool({
    cwd, model: 'fake', tools: () => [], permissionPrompt: async () => false,
    provider: { name: 'fake', async createMessage(request) {
      const slow = request.messages.some(m => m.content === 'slow')
      if (slow) await release.promise
      return { content: slow ? 'slow' : 'fast', toolCalls: [] }
    } },
  })
  const ids = ['slow', 'fast']
  const calls = ids.map(id => ({ id, name: 'Agent', input: { subagent_type: 'general', task: id } }))
  const first = fixture(cwd, calls, {
    tools: [agent], stream,
    async onRecord(record) {
      await stream.append(record)
      if (record.type === 'message' && record.content.startsWith('<subagent-summary')) release.resolve()
    },
  })
  await first.loop.run({ text: 'start' })
  const records = await stream.load()
  assert.deepEqual(records.filter(r => r.type === 'tool_result').map(r => r.toolUseId), ['fast', 'slow'])
  const next = fixture(cwd, [], { tools: [agent], stream })
  await next.loop.run({ text: 'continue' })
  for (const request of [first.requests[1]!, next.requests[0]!]) {
    checkReplay(request, ids)
    const chat = buildOpenAIMessages(request)
    const start = chat.findIndex(m => m.role === 'assistant' && m.tool_calls?.length)
    assert.deepEqual(chat.slice(start + 1, start + 3).map(m => m.role === 'tool' && m.tool_call_id), ids)
    assert.ok(chat.slice(start + 3, start + 5).every(m => m.role === 'assistant' && String(m.content).startsWith('<subagent-summary')))
    const messages = buildAnthropicMessages(request)
    const replies = messages.find(m => Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result'))
    assert.deepEqual((replies?.content as { tool_use_id: string }[]).map(b => b.tool_use_id), ids)
  }
})
