import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { nodeSchema } from '../src/desktop/computer/nativeSchema.js'
import { renderObservation } from '../src/desktop/computer/observation.js'
import { checkCondition } from '../src/desktop/computer/wait.js'

const { copyComputerAssets } = await import(new URL('../scripts/copy-computer-assets.mjs', import.meta.url).href)
const run = promisify(execFile)
const macTest = process.platform === 'darwin' ? test : test.skip

macTest('native helper verifies mouse dispatch and projects synthetic AX values through the actual wire schema', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'computer-mouse-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  copyComputerAssets(scratch)
  // The actual helper runs injected check/post closures before NSApplication
  // initialization. No events are posted, windows opened or targets activated.
  const { stdout } = await run(join(scratch, 'desktop/computer/native/hanekawa-computer'), ['--self-test'], { timeout: 15_000 })
  const { observationSamples, ...checks } = JSON.parse(stdout)
  assert.deepEqual(checks, { passed: true, protocol: 'hanekawa-computer/14',
    scope: 'protocol helpers only; no GUI access', mouseInputChecks: 8 })
  const nodes = nodeSchema.array().length(11).parse(observationSamples)
  assert.equal(nodes[4]?.secure, true)
  assert.equal(nodes[5]?.secure, undefined)
  assert.equal(nodes[5]?.role, 'AXStaticText')
  assert.equal(nodes[5]?.label, '[secure field]')
  assert.equal(nodes[5]?.value, '[redacted]')
  assert.equal(nodes[6]?.secure, true)
  const state = renderObservation('s11111111-1111-4111-8111-111111111111', 1, nodes)
  assert.match(state.text, /url="docs.example.org\/about"/)
  assert.match(state.text, /placeholder="搜文档 🔍"/)
  assert.match(state.text, /webArea "Title:播报" busy/)
  assert.doesNotMatch(stdout, /session123|ABC123456789DEF|private|secret|auth#|[?&]session=/)
  const observation = { nodes, revision: 1, processId: 1, scope: 'application' as const, sampledAt: 1, windows: [], truncated: false }
  for (const matcher of [{ labelIncludes: 'PR:123' }, { labelIncludes: 'Title:播报' }, { valueIncludes: '/r/swift' }])
    assert.equal(checkCondition({ kind: 'element', state: 'present', ...matcher }, { windows: [], observation }), 'matched')
})
