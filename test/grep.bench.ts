import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { grepTool, multilineHits } from '../src/tools/GrepTool/GrepTool.js'

async function measure(run: () => unknown) {
  const times = []
  for (let i = 0; i < 12; i++) {
    const start = performance.now()
    await run()
    times.push(performance.now() - start)
  }
  const cold = times[0]
  const sorted = times.slice(2).sort((a, b) => a - b)
  return { cold, p50: sorted[4], p95: sorted[9] }
}

test('Grep fallback, milliseconds, two warmups and ten samples', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  console.log(os.platform(), os.release(), os.arch(), process.version, git('rev-parse', '--short', 'HEAD'), git('status', '--short'))
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'grep-bench-'))
  const original = process.env.PATH
  try {
    process.env.PATH = cwd
    for (const size of [100, 1000, 5000]) {
      const raw = 'alpha\nbeta\n'.repeat(size)
      await writeFile(path.join(cwd, 'fixture'), raw)
      const regex = /alpha\nbeta/gms
      const scan = await measure(() => assert.equal(multilineHits(raw, regex).length, 2 * size))
      const full = await measure(async () => {
        const result = await grepTool.execute({ pattern: regex.source, path: 'fixture', multiline: true, headLimit: 0 },
          { cwd, sessionId: 'bench', readFiles: new Set() })
        assert.equal(result.content.split('\n').length, 2 * size)
      })
      console.log({ size, scan, full, peakRSSKiB: process.resourceUsage().maxRSS })
    }
  } finally {
    process.env.PATH = original
    await rm(cwd, { recursive: true, force: true })
  }
})
