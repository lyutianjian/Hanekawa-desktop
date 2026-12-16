import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildAnthropicPayload } from '../src/config/providers/anthropicPayload.js'
import { buildOpenAIPayload } from '../src/config/providers/openaiPayload.js'
import { buildResponsesPayload } from '../src/config/providers/responsesPayload.js'
import { FileHistoryService } from '../src/services/fileHistory/fileHistoryService.js'
import { ContextBuilder, type BuildContextInput } from '../src/harness/contextBuilder.js'
import { AgentLoop } from '../src/harness/loop.js'
import { PermissionGate } from '../src/harness/permissions.js'
import { MemoryRecordStream } from '../src/harness/recordStream.js'
import { ToolRunner } from '../src/harness/toolRunner.js'
import type { ModelRequest, ToolCall, ToolContext } from '../src/harness/types.js'
import { countTextTokens } from '../src/prompts/budget.js'
import { readFileTool } from '../src/tools/FileReadTool/FileReadTool.js'

const text = Array.from({ length: 400 }, (_, i) => `第${i + 1}行🌸 abcdefghij`).join('\r\n')
const read = (id: string, offset = 1, limit = 400, filePath = 'f') => ({
  id, name: 'Read', input: { filePath, offset, limit },
})

async function fixture(content = text, builder = new ContextBuilder()) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'read-wire-'))
  const file = path.join(cwd, 'f')
  await writeFile(file, content)
  const stream = new MemoryRecordStream()
  const requests: ModelRequest[] = []
  const tools = [readFileTool]
  let queue: ToolCall[][] = []
  let notifications = 0
  const toolContext: ToolContext = {
    cwd, sessionId: 'test', readFiles: new Set(), noteMemoryFile: () => { notifications++ },
  }
  const loop = new AgentLoop({
    provider: {
      name: 'fake', async createMessage(request) {
        requests.push(request)
        return { content: '', toolCalls: queue.shift() ?? [] }
      },
    },
    model: 'fake', getCompactFailureCount: async () => 99, tools, toolContext, contextBuilder: builder, recordStream: stream,
    toolRunner: new ToolRunner(tools, new PermissionGate(async () => true), {
      onRecord: record => stream.append(record),
    }),
  })
  async function run(...batches: ToolCall[][]) {
    queue = batches
    await loop.run({ text: 'read' })
    return requests.at(-1)!
  }
  return { run, loop, requests, stream, file, toolContext, notifications: () => notifications }
}

const payloads = [
  (r: ModelRequest) => buildOpenAIPayload(r),
  (r: ModelRequest) => buildResponsesPayload(r),
  (r: ModelRequest) => buildAnthropicPayload(r),
]

// The log reflects completion order. The model must see the requested order.
function contentsByCall(records: Awaited<ReturnType<MemoryRecordStream['load']>>) {
  const results = new Map(records.filter(r => r.type === 'tool_result').map(r => [r.toolUseId, r.content]))
  return (id: string) => {
    const content = results.get(id)
    assert.ok(content, `missing Read ${id}`)
    return content
  }
}

function wire(request: ModelRequest, expected: string[]) {
  for (const build of payloads) {
    const body = JSON.stringify(build(request))
    const actual: string[] = []
    JSON.parse(body, (_, block) => {
      if (block?.role === 'tool' || block?.type === 'tool_result') actual.push(block.content)
      if (block?.type === 'function_call_output') actual.push(block.output)
      return block
    })
    assert.deepEqual(actual, expected)
  }
}

test('all wire formats: previous complete rows, stable replay, retry delivers full text', async () => {
  const f = await fixture()
  const request = await f.run([read('a')], [read('b')], [read('c')])
  const results = (await f.stream.load()).filter(r => r.type === 'tool_result')
  const full = results[0]!.content
  assert.ok(full.includes('第400行🌸'))
  assert.deepEqual(results.map(r => r.content), [full, full, full])
  assert.equal(f.notifications(), 3)
  const ref = '[Unchanged: lines 1-400 of 400 are in Read a above.]'
  wire(f.requests[1]!, [full])
  wire(f.requests[2]!, [full, ref])
  wire(request, [full, ref, full])
  const repeat = f.requests[2]!
  const baseline = { ...repeat, contextItems: repeat.contextItems!.map(item =>
    item.kind === 'tool_result' ? { ...item, content: full } : item) }
  for (const build of payloads) {
    const before = JSON.stringify(build(baseline))
    const after = JSON.stringify(build(repeat))
    assert.ok(Buffer.byteLength(before) - Buffer.byteLength(after) > 10000)
    assert.ok(countTextTokens(before) - countTextTokens(after) > 3000)
  }
})

test('same batch stays full; a later contained range can reference one page, partial overlap cannot', async () => {
  const f = await fixture()
  const req = await f.run([read('a', 10, 30)], [read('b', 13, 10), read('c', 35, 10), read('d', 35, 10)])
  const content = contentsByCall(await f.stream.load())
  wire(req, [content('a'), '[Unchanged: lines 13-22 of 400 are in Read a above.]', content('c'), content('d')])
})

test('long lines and pages cut at the token ceiling are never evidence', async () => {
  for (const content of ['🌸'.repeat(1200), ('x'.repeat(1800) + '\n').repeat(120)]) {
    const f = await fixture(content)
    const req = await f.run([read('a')], [read('b')])
    const result = (await f.stream.load()).find(r => r.type === 'tool_result')!
    assert.match(result.content, /line truncated|Showing lines/)
    wire(req, [result.content, result.content])
  }
})

test('identical replacement, edit and real history rewind all invalidate the file version', async () => {
  const f = await fixture()
  await f.run([read('a')])
  const history = new FileHistoryService(f.toolContext.cwd, 'test')
  await history.init()
  await history.makeSnapshot('before')
  await history.trackEdit(f.file)
  await writeFile(f.file + '.tmp', text)
  await rename(f.file + '.tmp', f.file)
  await f.run([read('b')])
  await writeFile(f.file, text.replace('第400行', '第XXX行'))
  await f.run([read('c', 1, 300)])
  assert.ok((await history.rewindTo('before')).success)
  const req = await f.run([read('d')])
  const results = (await f.stream.load()).filter(r => r.type === 'tool_result')
  assert.equal(results[0]!.content, results[3]!.content)
  wire(req, results.map(r => r.content))
})

test('model/provider switch and a new live session use original records, not stale references', async () => {
  const f = await fixture()
  await f.run([read('a')], [read('b')])
  const full = (await f.stream.load()).find(r => r.type === 'tool_result')!.content
  let sent: ModelRequest | undefined
  await f.loop.run({ text: 'switch' }, undefined, undefined, { model: {
    model: 'next', provider: { name: 'another', async createMessage(request) {
      sent = request
      return { content: 'done', toolCalls: [] }
    } },
  } })
  wire(sent!, [full, full])
  const other = await fixture()
  wire(await other.run([read('a')]), [full])
})

test('a compact boundary and even an exact file restore are not a previous Read', async () => {
  const f = await fixture()
  await f.run([read('a')])
  const full = (await f.stream.load()).find(r => r.type === 'tool_result')!.content
  await f.stream.append({ type: 'compact_boundary', id: 'boundary', summary: 'done',
    restoredFiles: full, preTokens: 8000, createdAt: new Date().toISOString() })
  f.loop.invalidateRecordsCache()
  wire(await f.run([read('b')]), [full])
})

test('replacing the original during microcompaction expands an existing reference', async () => {
  const f = await fixture()
  await f.run([read('a')], [read('b')], [read('c', 1, 1), read('d', 2, 1), read('e', 3, 1), read('f', 4, 1)])
  const records = await f.stream.load()
  for (const record of records) {
    if (record.type === 'message' && record.role === 'assistant') {
      await f.stream.update(record.id, old => ({ ...old, createdAt: '2001-01-01T00:00:00Z' }))
    }
  }
  f.loop.invalidateRecordsCache()
  const request = await f.run()
  const expected = ['[Old tool result content cleared]', ...['b', 'c', 'd', 'e', 'f'].map(contentsByCall(records))]
  wire(request, expected)

  // A provider can start numbering calls over in the next response.
  await writeFile(f.file, 'fresh text')
  const next = await f.run([read('a')])
  wire(next, [...expected, '     1\tfresh text'])
})

test('final budget drops the original: keep the remaining result in full', async () => {
  class NarrowBuilder extends ContextBuilder {
    narrow = false
    override async build(input: BuildContextInput) {
      const result = await super.build(input)
      if (!this.narrow) return result
      return super.build({ ...input, contextManagement: { contextWindow: result.overhead.total + 6500, summaryOutputTokens: 0 } })
    }
  }
  const builder = new NarrowBuilder()
  const f = await fixture(text, builder)
  await f.run([read('a')], [read('b')])
  builder.narrow = true
  const full = (await f.stream.load()).find(r => r.type === 'tool_result')!.content
  const request = await f.run()
  wire(request, [full])
})

test('an API replacement overrides original text; a later result cannot refer to it', async () => {
  const f = await fixture()
  await f.run([read('a')], [read('b')])
  const first = (await f.stream.load()).find(r => r.type === 'tool_result')!
  await f.stream.update(first.id, record => ({
    ...record, apiResultBlock: { type: 'tool_result' as const, tool_use_id: 'a', content: 'alternate' },
  }))
  f.loop.invalidateRecordsCache()
  wire(await f.run(), ['alternate', first.content])
})

test('no projection for a changed display or identical rows in another file', async () => {
  const f = await fixture(text + '\n{"apiKey":"fixture-only"}')
  const masked = await f.run([read('a', 1, 401)], [read('b', 1, 401)])
  const first = (await f.stream.load()).find(r => r.type === 'tool_result')!
  assert.match(first.content, /\[REDACTED\]/)
  wire(masked, [first.content, first.content])
  const other = await fixture()
  await writeFile(path.join(other.toolContext.cwd, 'other'), text)
  const req = await other.run([read('a')], [read('b', 1, 400, 'other')])
  const full = (await other.stream.load()).find(r => r.type === 'tool_result')!.content
  wire(req, [full, full])
})

test('a sidechat fork retains projected Read references without mutating or confirming parent decisions', async () => {
  const f = await fixture()
  const request = await f.run([read('first')], [read('again')])
  const fork = await f.loop.sidechatSnapshot()
  assert.deepEqual(fork.contextItems.slice(0, fork.stableInputCount),
    request.contextItems!.filter(item => item.kind !== 'message' || !item.message.transient))
  assert.match(JSON.stringify(fork), /Unchanged: lines 1-400 of 400 are in Read first above/)
  assert.deepEqual(await f.loop.sidechatSnapshot(), fork)
  const next = await f.run([read('third')])
  const last = next.contextItems!.filter(item => item.kind === 'tool_result').at(-1)!
  assert.match(last.content, /第400行/)
})
