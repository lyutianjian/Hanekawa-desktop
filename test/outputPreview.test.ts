import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { wrapMcpTool } from '../src/services/mcp/toolWrapper.js'
import { applyToolResultBudget, outputPreview } from '../src/harness/outputPreview.js'
import { PermissionGate } from '../src/harness/permissions.js'
import { prepareRecordsForRequestWithDiagnostics } from '../src/harness/requestPrep.js'
import { buildOversizeReplacement, ToolResultTrimState } from '../src/harness/toolResultTrimState.js'
import { ToolRunner } from '../src/harness/toolRunner.js'
import type { SessionRecord, ToolResultRecord } from '../src/harness/types.js'
import { bashTool } from '../src/tools/BashTool/BashTool.js'
import { readFileTool } from '../src/tools/FileReadTool/FileReadTool.js'
import { getToolResultSpillDir } from '../src/utils/paths.js'
import { makeImageAttachmentRef } from './helpers/imageFixtures.js'

test('foreground Bash keeps the redacted report beyond 1 MB, including failures in the middle', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'report-'))
  const context = { cwd, sessionId: 'report', readFiles: new Set<string>() }
  const spillDir = getToolResultSpillDir(cwd, context.sessionId)
  const successes = ('✔ pass ' + 'x'.repeat(180) + '\n').repeat(3000)
  const report = successes + '✖ broken\n  Error: missing field {"apiKey":"secret-fixture-value"}\n    at src/a.ts:23:1\n' +
    '✖ other\n  Error: bad input\n    at src/b.ts:1:3\n' + successes + 'ℹ pass 6000\nℹ fail 2\nℹ skipped 3\n'
  await writeFile(path.join(cwd, 'report.txt'), report)
  const records: SessionRecord[] = []
  const runner = new ToolRunner([bashTool, readFileTool], new PermissionGate(async () => true), {
    onRecord: async record => { records.push(record) },
  })
  const command = process.platform === 'win32' ? 'Get-Content -Raw report.txt; exit 1' : 'cat report.txt; exit 1'
  const result = await runner.run({ id: 'report', name: 'Bash', input: { command } }, context)
  assert.equal(result.errorCode, 'command_failed')
  assert.match(result.display!.summary, /1/)
  assert.match(result.content, /exit 1.*full output saved/)
  assert.match(result.content, /pass 6000, fail 2, skipped 3/)
  assert.match(result.content, /missing field.*REDACTED[\s\S]*src\/a.ts:23:1[\s\S]*bad input[\s\S]*src\/b.ts:1:3/)
  assert.doesNotMatch(JSON.stringify(records), /secret-fixture-value/)
  const filePath = result.content.match(/saved to (.+) —/)![1]!
  const saved = await readFile(filePath, 'utf8')
  assert.equal(saved.replaceAll('\r\n', '\n').trimEnd(), report.replace('secret-fixture-value', '[REDACTED]').trimEnd())
  const options = { spillDir, trimState: new ToolResultTrimState() }
  const first = prepareRecordsForRequestWithDiagnostics(records, {}, new Date(), options)
  const replay = prepareRecordsForRequestWithDiagnostics(records, {}, new Date(), {
    spillDir, trimState: ToolResultTrimState.fromRecords(records),
  })
  assert.deepEqual(first, replay)
  const page = await runner.run({ id: 'page', name: 'Read', input: { filePath, offset: 3001, limit: 4 } }, context)
  assert.match(page.content, /3002\t  Error: missing field/)
  assert.doesNotMatch(page.content, /Large result/)
  assert.deepEqual(await readdir(spillDir), [path.basename(filePath)])
})

test('unknown, partial and unsaved outputs describe exactly what the preview omits', () => {
  const content = 'A'.repeat(20_000) + 'end'
  const record = { tool: 'Bash', ok: false, content }
  const preview = buildOversizeReplacement(record, path.join(import.meta.filename, 'blocked'), { partial: true })
  assert.match(preview, /partial output.*could not be saved/)
  assert.doesNotMatch(preview, /full output saved/)
  const [, head, first, last, tail] = preview.match(/\n(A+)\n\[omitted characters (\d+)–(\d+)\]\n(A+end)$/)!
  assert.equal(Number(first), head!.length + 1)
  assert.equal(Number(last), content.length - tail!.length)
  assert.ok(tail!.length > head!.length)
  assert.ok(preview.endsWith('end'))
  const paged = buildOversizeReplacement({ ...record, tool: 'Grep', content: content + '\n[Showing results 1..10 of 20 total matches]' })
  assert.match(paged, /partial output/)
})

test('diagnostics are grouped by file and build errors survive noisy logs', () => {
  const noise = 'transforming module\n'.repeat(3000)
  const output = (content: string) => buildOversizeReplacement({ tool: 'Bash', ok: false, content: noise + content + noise })
  const summary = output('a.ts(1,2): error TS2322: first\nb.ts:4:5 - error TS2339: second\na.ts(7,8): error TS1005: third\n')
  assert.match(summary, /a.ts[\s\S]*1:2 error TS2322[\s\S]*7:8 error TS1005[\s\S]*b.ts[\s\S]*4:5 error TS2339/)
  assert.match(output('✘ [ERROR] missing import\nsrc/main.ts:9:4\n'), /missing import\nsrc\/main.ts:9:4/)
  assert.match(output('not ok 12 - api\n  location: api.ts:4:1\n  error: mismatch\n# pass 11\n# fail 1\n# skipped 0\n'), /api.ts:4:1[\s\S]*mismatch/)
})

test('oversize text replacement retains images, references and display on replay', () => {
  const record: ToolResultRecord = {
    type: 'tool_result', id: 'record', toolUseId: 'call', tool: 'fixture', createdAt: '',
    ok: false, content: 'x'.repeat(100_000), errorCode: 'execution_failed',
    images: [makeImageAttachmentRef()], display: { summary: 'detail' },
    apiResultBlock: { type: 'tool_result', tool_use_id: 'call', content: [{ type: 'tool_reference', tool_name: 'Read' }] },
  }
  const trimState = new ToolResultTrimState()
  const prepare = (state: ToolResultTrimState) => prepareRecordsForRequestWithDiagnostics(
    [record], {}, new Date(), { trimState: state, repairToolPairing: false },
  ).records[0]
  const first = prepare(trimState)
  assert.ok(first?.type === 'tool_result')
  assert.deepEqual(first, { ...record, content: first.content, _tokens: undefined })
  assert.ok(first.content.length < 5000)
  assert.deepEqual(prepare(ToolResultTrimState.fromRecords([record, ...trimState.takePendingRecords()])), first)
})

test('git previews give line numbers for files and hunks inside the omitted range', () => {
  const diff = 'diff --git a/f b/f\n@@ -1 +1 @@\n' + '+line\n'.repeat(5000) + 'diff --git a/g b/g\n@@ -3 +4 @@\n'
  const output = buildOversizeReplacement({ tool: 'Bash', content: diff, ok: true })
  assert.match(output, /L5003 diff --git a\/g b\/g\nL5004 @@ -3 \+4 @@/)
})

test('aggregate trimming keeps a recovery path and freezes it before replay', async () => {
  const spillDir = await mkdtemp(path.join(os.tmpdir(), 'batch-'))
  const record: ToolResultRecord = {
    type: 'tool_result', id: 'result', toolUseId: 'call', tool: 'Bash', createdAt: '',
    ok: true, content: 'output\n'.repeat(1500),
  }
  const trimState = new ToolResultTrimState()
  const prepare = () => prepareRecordsForRequestWithDiagnostics([record], { contextWindow: 4000, summaryOutputTokens: 0 },
    new Date(), { spillDir, trimState, repairToolPairing: false }).records[0]
  const result = prepare()
  assert.ok(result?.type === 'tool_result')
  assert.match(result.content, /saved to/)
  assert.deepEqual(prepare(), result)
  assert.equal((await readdir(spillDir)).length, 1)
})

test('MCP spills a complete redacted 60k single line, readable in pages without leaking through a second channel', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'mcp-spill-'))
  const context = { cwd, sessionId: 'mcp', readFiles: new Set<string>() }
  const records: SessionRecord[] = []
  const content = ('START' + 'x'.repeat(30_000) + 'HIDDEN-MIDDLE SECRET').padEnd(59_990, 'y') + 'TAIL ERROR'
  const tool = wrapMcpTool('sample', { name: 'large', description: 'test', inputSchema: { type: 'object' } }, {
    callTool: async () => ({ content: [{ type: 'text', text: content }] }),
  })
  const runner = new ToolRunner([tool, readFileTool], new PermissionGate(async () => true), {
    onRecord: async record => { records.push(record) },
  }, {}, text => text.replaceAll('SECRET', 'MASKED'))
  const result = await runner.run({ id: 'mcp', name: tool.name, input: {} }, context)
  const prepared = prepareRecordsForRequestWithDiagnostics(records, {}, new Date())
  const sent = prepared.records.find(record => record.type === 'tool_result')
  assert.equal(sent?.type, 'tool_result')
  assert.equal(content.length, 60_000)
  assert.ok(result.ok)
  assert.equal(sent.content.length, result.content.length)
  assert.ok(result.content.length < 5000, 'runner and request characters: ' + result.content.length)
  assert.match(result.content, /START[\s\S]*omitted characters[\s\S]*TAIL ERROR$/)
  assert.doesNotMatch(JSON.stringify(records), /SECRET|HIDDEN-MIDDLE/)
  const resumed = prepareRecordsForRequestWithDiagnostics(records, {}, new Date(), { trimState: ToolResultTrimState.fromRecords(records) })
  assert.deepEqual(resumed.records, prepared.records)
  const filePath = result.content.match(/saved to (.+) —/)![1]!
  const rows = (await readFile(filePath, 'utf8')).split('\n')
  let recovered = ''
  for (let offset = 1; offset <= rows.length; offset += 8) {
    const page = await runner.run({ id: 'read' + offset, name: 'Read', input: { filePath, offset, limit: 8 } }, context)
    assert.ok(page.ok)
    assert.doesNotMatch(page.content, /line truncated|SECRET/)
    for (const line of page.content.split('\n')) {
      if (/^\s*\d+\t/.test(line)) recovered += JSON.parse(line.split('\t')[1]!)
    }
  }
  assert.equal(recovered, content.replace('SECRET', 'MASKED'))
})

test('MCP spill failure never falls back to full protocol, display or hook metadata; images survive replay', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'mcp-failure-'))
  const context = { cwd, sessionId: 'failure', readFiles: new Set<string>() }
  const spillDir = getToolResultSpillDir(cwd, context.sessionId)
  await mkdir(path.dirname(spillDir), { recursive: true })
  await writeFile(spillDir, 'blocked')
  const content = '🧪'.repeat(5000) + 'NEVER-COPY' + 'y'.repeat(8000) + 'end'
  const images = [makeImageAttachmentRef()]
  const tool = wrapMcpTool('sample', { name: 'mirror', description: 'test', inputSchema: { type: 'object' } }, {
    callTool: async () => ({ content: [] }),
  })
  tool.execute = async () => ({
    ok: false, content, images, errorDetails: { content },
    metadata: { display: { summary: content, detail: content }, assistantMessageContent: content },
  })
  tool.mapToolResultToToolResultBlockParam = () => ({ type: 'tool_result', tool_use_id: 'mirror', content })
  const records: SessionRecord[] = []
  const runner = new ToolRunner([tool], new PermissionGate(async () => true), {
    onRecord: async record => { records.push(record) },
  })
  const result = await runner.run({ id: 'mirror', name: tool.name, input: {} }, context)
  assert.match(result.content, /could not be saved[\s\S]*end$/)
  assert.ok(!/[\uD800-\uDFFF]/u.test(result.content))
  assert.doesNotMatch(JSON.stringify(records), /NEVER-COPY/)
  assert.deepEqual(result.images, images)
  assert.equal(result.apiResultBlock, undefined)
  const prepare = (trimState: ToolResultTrimState) => prepareRecordsForRequestWithDiagnostics(
    records, { contextWindow: 4000 }, new Date(), { trimState, spillDir },
  ).records
  assert.deepEqual(prepare(new ToolResultTrimState()), prepare(ToolResultTrimState.fromRecords(records)))
})

test('tiny and large text budgets include markers and never split a Unicode code point', () => {
  const source = '🚲'.repeat(5000)
  for (const limit of [0, 1, 2, 3, 4, 5, 44, 79, 100, 135, 2000]) {
    const preview = applyToolResultBudget(source, limit)
    assert.ok(!/[\uD800-\uDFFF]/u.test(preview) && preview.length <= limit)
  }
  for (const command of [true, false]) {
    const preview = outputPreview(source, command)
    assert.ok(!/[\uD800-\uDFFF]/u.test(preview) && preview.length <= 4000)
  }
})

test('test and compiler failure excerpts keep file locations even without node counters', () => {
  const noise = 'building\n'.repeat(3000)
  for (const [fixture, location] of [
    ['FAILED tests/test_api.py::test_list - AssertionError: assert 1 == 2', 'tests/test_api.py::test_list'],
    ['error[E0308]: mismatched types\n  --> src/main.rs:9:5', 'src/main.rs:9:5'],
    ["thread 'tests::case' panicked at src/lib.rs:3:7:\nassertion failed: valid", 'src/lib.rs:3:7'],
    ['--- FAIL: TestList (0.00s)\n    list_test.go:31: unexpected item', 'list_test.go:31'],
    [' FAIL  src/test.js\n  ● list\n    at Object.test (src/test.js:3:7)', 'src/test.js:3:7'],
    [' FAIL  test/a.test.ts > adds\nAssertionError: expected 2 to be 3\n ❯ test/a.test.ts:7:9', 'test/a.test.ts:7:9'],
  ] as const) {
    const output = outputPreview(noise + fixture + '\n' + noise, true)
    assert.ok(output.includes(location), output)
    assert.ok(output.length <= 4000)
  }
})

test('the MCP threshold is exclusive; small output does not create spill files', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'mcp-boundary-'))
  const context = { cwd, sessionId: 'sample', readFiles: new Set<string>() }
  let content = 'a'.repeat(16_000)
  const tool = wrapMcpTool('sample', { name: 'boundary', description: 'test', inputSchema: { type: 'object' } }, {
    callTool: async () => ({ content: [{ type: 'text', text: content }] }),
  })
  const runner = new ToolRunner([tool], new PermissionGate(async () => true), { onRecord: async () => {} })
  const small = await runner.run({ id: 'small', name: tool.name, input: {} }, context)
  assert.equal(small.content, content)
  assert.equal(small.outputPreview, undefined)
  content += 'b'
  const large = await runner.run({ id: 'large', name: tool.name, input: {} }, context)
  assert.equal(large.outputPreview, true)
  assert.ok(large.content.endsWith('b'))
  assert.equal((await readdir(getToolResultSpillDir(cwd, context.sessionId))).length, 1)
})

test('aggregate trim without writable storage keeps structured ReadSession continuation and freezes it', () => {
  const page = { hasMore: true, nextCursor: 'cursor', direction: 'later', truncated: true }
  const record: ToolResultRecord = {
    type: 'tool_result', id: 'page', toolUseId: 'read', createdAt: '', tool: 'ReadSession', ok: true,
    content: JSON.stringify({
      schemaVersion: 1, session: { title: 'A', sessionId: 's', uri: 'uri' }, diagnostics: [], page,
      items: [{ messageId: 'm', role: 'user', content: 'z'.repeat(12_000) }],
    }),
  }
  const trimState = new ToolResultTrimState()
  const prepare = (state: ToolResultTrimState) => prepareRecordsForRequestWithDiagnostics([record],
    { contextWindow: 4000, summaryOutputTokens: 0 }, new Date(), { trimState: state, repairToolPairing: false }).records[0]
  const first = prepare(trimState)
  assert.ok(first?.type === 'tool_result')
  const parsed = JSON.parse(first.content)
  assert.deepEqual(parsed.page, page)
  assert.equal(parsed.session.sessionId, 's')
  assert.match(parsed.preview.error, /could not be saved/)
  assert.deepEqual(prepare(ToolResultTrimState.fromRecords([record, ...trimState.takePendingRecords()])), first)
})
