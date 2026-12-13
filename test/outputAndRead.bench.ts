import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PermissionGate } from '../src/harness/permissions.js'
import { prepareRecordsForRequestWithDiagnostics } from '../src/harness/requestPrep.js'
import { ToolRunner } from '../src/harness/toolRunner.js'
import type { SessionRecord } from '../src/harness/types.js'
import { countTextTokens } from '../src/prompts/budget.js'
import { bashTool } from '../src/tools/BashTool/BashTool.js'
import { readFileTool } from '../src/tools/FileReadTool/FileReadTool.js'
import { getToolResultSpillDir } from '../src/utils/paths.js'

test('100k lines and large reports, milliseconds, two warmups and ten samples', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  console.log(os.platform(), os.release(), os.arch(), process.version, git('rev-parse', '--short', 'HEAD'), git('status', '--short'))
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'pages-'))
  const context = { cwd, sessionId: 'bench', readFiles: new Set<string>() }
  await writeFile(path.join(cwd, 'fixture'), '中文 example text\n'.repeat(100_000))
  const times = []
  for (let i = 0; i < 12; i++) {
    const offset = 8000 * i + 1
    const start = performance.now()
    const page = await readFileTool.execute({ filePath: 'fixture', offset, limit: 10 }, context)
    times.push(performance.now() - start)
    assert.ok(page.content.startsWith(String(offset).padStart(6) + '\t中文 example text'))
  }
  const sorted = times.slice(2).sort((a, b) => a - b)
  console.log({ cold: times[0], p50: sorted[4], p95: sorted[9], peakRSSKiB: process.resourceUsage().maxRSS })

  const passes = '✔ successful test case (0.50ms)\n'.repeat(3000)
  for (const [id, content, evidence] of [
    ['report', passes + '✖ broken test\n  Error: missing field\n    at test.ts:42:5\n' + passes + 'ℹ pass 6000\nℹ fail 1\nℹ skipped 0', 'missing field'],
    ['build', 'transforming module\n'.repeat(6000) + 'src/app.ts(4,2): error TS2322: bad type', 'TS2322'],
  ] as const) {
    const records: SessionRecord[] = []
    const runner = new ToolRunner([{ ...bashTool, execute: async () => ({ ok: false, content, errorCode: 'command_failed' }) }],
      new PermissionGate(async () => true), { onRecord: async record => { records.push(record) } })
    await runner.run({ id, name: 'Bash', input: { command: 'npm test' } }, context)
    const prepared = prepareRecordsForRequestWithDiagnostics(records, {}, new Date(), {
      spillDir: getToolResultSpillDir(cwd, context.sessionId),
    })
    const result = prepared.records.find(record => record.type === 'tool_result')
    assert.ok(result)
    const inputTokens = countTextTokens(result.content)
    let located = result.content.includes(evidence)
    let reads = 0
    let extraTokens = 0
    const filePath = /saved to (.+) —/.exec(result.content)?.[1]
    if (filePath && !located) {
      let offset = 1
      while (!located) {
        const page = await readFileTool.execute({ filePath, offset }, context)
        reads++
        extraTokens += countTextTokens(page.content)
        located = page.content.includes(evidence)
        const range = /Showing lines \d+-(\d+) of (\d+)/.exec(page.content)
        if (!range || range[1] === range[2]) break
        offset = Number(range[1]) + 1
      }
    }
    console.log({ id, inputTokens, reads, extraTokens, located })
  }
})
