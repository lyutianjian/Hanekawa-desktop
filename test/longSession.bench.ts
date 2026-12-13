import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'
import { ContextBuilder } from '../src/harness/contextBuilder.js'
import { prepareRecordsForRequest } from '../src/harness/requestPrep.js'
import type { SessionRecord } from '../src/harness/types.js'

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
console.log(os.platform(), os.release(), os.arch(), process.version, git('rev-parse', '--short', 'HEAD'), git('status', '--short'))

test('10,000 messages, cold then two warmups and 30 appends with a model switch', async () => {
  const records: SessionRecord[] = []
  const builder = new ContextBuilder()
  const times = []
  for (let i = 0; i < 10032; i++) {
    records.push({ type: 'message', id: String(i), createdAt: '2026-01-01', role: i % 2 ? 'assistant' : 'user',
      content: 'Conversation history. '.repeat(12) })
    if (i < 9999) continue
    const start = performance.now()
    await builder.build({ records: prepareRecordsForRequest(records), tools: [],
      imageTokenStrategy: i < 10016 ? 'anthropic' : 'openai', contextManagement: { contextWindow: 1000000 } })
    times.push(performance.now() - start)
  }
  const sorted = times.slice(3).sort((a, b) => a - b)
  console.log({ cold: times[0], p50: sorted[14], p95: sorted[28], peakRSSKiB: process.resourceUsage().maxRSS })
})

test('Electron transcript, 10,000 messages, two warmups and 30 streamed frames', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'transcript-'))
  await build({ entryPoints: ['test/helpers/transcriptBench.mjs'], bundle: true, platform: 'browser',
    loader: { '.png': 'dataurl' }, alias: { 'node:crypto': './src/desktop/renderer/runtime/nodeCryptoShim.ts' }, outfile: path.join(dir, 'bench.js') })
  await writeFile(path.join(dir, 'index.html'), `<!doctype html><meta charset="utf-8">
    <link rel="stylesheet" href="${new URL('../src/desktop/renderer/styles.css', import.meta.url)}">
    <link rel="stylesheet" href="${new URL('../node_modules/katex/dist/katex.min.css', import.meta.url)}">
    <div class="transcript" style="height:650px;flex:none"></div><script src="bench.js"></script>`)
  execFileSync('node_modules/.bin/electron', ['test/helpers/transcriptElectron.cjs', dir], { stdio: 'inherit', timeout: 120000 })
})
