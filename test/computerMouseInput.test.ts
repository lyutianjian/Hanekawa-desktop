import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { nodeSchema } from '../src/desktop/computer/nativeSchema.js'
import { renderObservation } from '../src/desktop/computer/observation.js'
import { checkCondition, stableObservation } from '../src/desktop/computer/wait.js'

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
  assert.deepEqual(checks, { passed: true, protocol: 'hanekawa-computer/28',
    scope: 'protocol helpers only; no GUI access', mouseInputChecks: 8 })
  const nodes = nodeSchema.array().length(23).parse(observationSamples)
  assert.deepEqual(nodes.filter(n => n.exactState).map(n => [n.index, n.role, n.value]), [
    [3, 'AXTextField', ''], [21, 'AXSwitch', ''],
  ])
  assert.equal(nodes[22]?.hints?.checked, true)
  assert.equal(nodes[22]?.exactState, undefined)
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
  // Raw semantic attributes, including sanitized identifiers and two
  // different clipped titles, reach the renderer as only a preservation bit.
  const [plain, item, row, form, region, icon, caption, clippedText, clippedButton] = nodes.slice(11)
  assert.equal(plain!.preserve, undefined)
  assert.ok(nodes.slice(12, 20).every(n => n.preserve && !n.hints))
  assert.equal(clippedText!.label.length, 99)
  assert.equal(clippedText!.label, clippedButton!.label)
  assert.deepEqual(clippedText!.clipped?.title, { shown: 99, total: 251, readable: true })
  assert.deepEqual(clippedButton!.clipped?.title, { shown: 99, total: 101, readable: true })
  assert.match(state.text, /\[title 99\/251\]/)
  assert.match(state.text, /\[title 99\/101\]/)
  const window = { ...plain!, role: 'AXWindow', index: 0, identity: 'n1' }
  const button = { ...clippedButton!, clipped: undefined, depth: 1, actions: ['AXPress'], label: 'Save', preserve: undefined }
  const text = { ...caption!, depth: 2, preserve: undefined }
  const view = (...children: typeof nodes) => renderObservation('s11111111-1111-4111-8111-111111111111', 1, [window, ...children]).text
  assert.doesNotMatch(view({ ...plain!, depth: 1 }, text), /e11 group/)
  for (const group of [item!, row!, form!, region!]) assert.ok(view({ ...group, depth: 1 }, text).includes('e' + group.index + ' group'))
  assert.match(view(button, { ...icon!, depth: 2 }, text), /e16 image/)
  assert.match(view(button, { ...caption!, depth: 2 }), /e17 text/)
  assert.match(view({ ...button, label: clippedText!.label }, { ...clippedText!, depth: 2 }), /e18 text/)
  assert.match(view({ ...clippedButton!, depth: 1, actions: ['AXPress'] }, { ...text, value: clippedButton!.label }), /e17 text/)
  assert.doesNotMatch(state.text, /preserve|private|exactState/)
  const observation = { nodes, revision: 1, processId: 1, scope: 'application' as const, sampledAt: 1, windows: [], truncated: false }
  const document = nodes[20]!
  assert.equal(document.value, '')
  assert.equal(document.clipped?.value?.readable, false)
  assert.equal(document.clipped?.value?.shown, 0)
  assert.match(state.text, /e20 AXDocument .*\[value 0\/\d+ unavailable\]/)
  const hidden = { windows: [], observation: { ...observation, nodes: [document] } }
  assert.equal(checkCondition({ kind: 'element', state: 'absent', valueIncludes: '正文' }, hidden), 'unsupported')
  assert.equal(stableObservation(hidden, 500), 'unsupported')
  const previous = { snapshotId: 's11111111-1111-4111-8111-111111111111', revision: 1, nodes: [] }
  const current = renderObservation('s22222222-2222-4222-8222-222222222222', 2, hidden.observation.nodes, previous)
  assert.equal(current.mode, 'full')
  assert.ok(current.fieldTruncated)
  for (const matcher of [{ labelIncludes: 'PR:123' }, { labelIncludes: 'Title:播报' }, { valueIncludes: '/r/swift' }])
    assert.equal(checkCondition({ kind: 'element', state: 'present', ...matcher }, { windows: [], observation }), 'matched')
})
