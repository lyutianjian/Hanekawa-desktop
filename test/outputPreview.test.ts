import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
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
  assert.match(preview, /omitted characters 2001–18003/)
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
