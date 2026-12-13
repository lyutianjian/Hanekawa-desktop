import assert from 'node:assert/strict'
import test from 'node:test'
import { checkCondition } from '../src/desktop/computer/wait.js'
import type { ObservationSample } from '../src/desktop/computer/wait.js'

const bounds = { x: 0, y: 0, width: 800, height: 600 }
const windows = [{ id: 'w1', title: 'Test A', role: 'AXWindow', bounds }, { id: 'w2', title: 'Test B', role: 'AXWindow', bounds }]
const button = { index: 0, identity: 'n1', depth: 0, role: 'AXButton', label: 'Save', value: '', actions: ['AXPress'], settable: false, writableAttributes: [], enabled: true }
const sample: ObservationSample = { windows, observation: {
  scope: 'window', sampledAt: 1, revision: 1, processId: 123, windowId: 'w1', windows, bounds, truncated: false,
  nodes: [button, { ...button, index: 1, identity: 'n2', role: 'AXStaticText', label: 'Status', value: 'Ready 😀' }],
} }

test('element conditions require all matchers on the same node and preserve case', () => {
  assert.equal(checkCondition({ kind: 'element', state: 'present', role: 'AXStaticText', labelIncludes: 'tatu', valueIncludes: '😀' }, sample), 'matched')
  assert.equal(checkCondition({ kind: 'element', state: 'present', labelIncludes: 'Save', valueIncludes: 'Ready' }, sample), undefined)
  assert.equal(checkCondition({ kind: 'element', state: 'present', valueIncludes: 'ready' }, sample), undefined)
  assert.equal(checkCondition({ kind: 'element', state: 'absent', labelIncludes: 'Missing' }, sample), 'matched')
})
test('incomplete or unselected AX trees cannot prove element conditions', () => {
  const condition = { kind: 'element', state: 'absent', labelIncludes: 'Missing' } as const
  assert.equal(checkCondition(condition, { windows }), 'unsupported')
  assert.equal(checkCondition(condition, { windows, observation: { ...sample.observation!, truncated: true } }), 'unsupported')
})
test('window conditions work without a selected AX window, including closed handles', () => {
  assert.equal(checkCondition({ kind: 'window', state: 'present', titleIncludes: 'B' }, { windows }), 'matched')
  assert.equal(checkCondition({ kind: 'window', state: 'absent', windowId: 'w1' }, { windows: [] }), 'matched')
  assert.equal(checkCondition({ kind: 'window', state: 'absent', windowId: 'w2' }, { windows }), undefined)
})

test('a visible match in a truncated tree proves presence', () => {
  const incomplete = { windows, observation: { ...sample.observation!, truncated: true } }
  assert.equal(checkCondition({ kind: 'element', state: 'present', labelIncludes: 'Save' }, incomplete), 'matched')
  assert.equal(checkCondition({ kind: 'element', state: 'absent', labelIncludes: 'Other' }, incomplete), 'unsupported')
})

test('an active loading indicator extends settling until a normal quiet window', async () => {
  const { pollObservation, stableObservation } = await import('../src/desktop/computer/wait.js')
  const start = performance.now()
  const result = await pollObservation(async () => {
    if (performance.now() - start > 1050) return sample
    return { windows, observation: { ...sample.observation!, nodes: [{ ...button, role: 'AXBusyIndicator', value: '1' }] } }
  }, stableObservation(), 1000, new AbortController().signal, 2500)
  assert.equal(result.wait.status, 'settled')
  assert.ok(result.wait.elapsedMs > 1000)
})

test('an explicit AX busy web area cannot settle until it clears, even with no loading indicator', async () => {
  const { pollObservation, stableObservation } = await import('../src/desktop/computer/wait.js')
  const busy: ObservationSample = { windows, observation: { ...sample.observation!,
    nodes: [{ ...button, role: 'AXWebArea', hints: { busy: true } }] } }
  const result = await pollObservation(async () => busy, stableObservation(), 100, new AbortController().signal, 400)
  assert.equal(result.wait.status, 'timed_out')
  assert.ok(result.wait.elapsedMs >= 300)
})

test('a clipped text cannot prove its suffix absent or its content stable, but unrelated roles remain decidable', async () => {
  const { stableObservation } = await import('../src/desktop/computer/wait.js')
  const clipped = { windows, observation: { ...sample.observation!, nodes: [{ ...button,
    clipped: { title: { shown: 4, total: 247, readable: true } } }] } }
  const absent = { kind: 'element', state: 'absent' } as const
  assert.equal(checkCondition({ ...absent, labelIncludes: 'unseen' }, clipped), 'unsupported')
  assert.equal(checkCondition({ ...absent, valueIncludes: 'unseen' }, clipped), 'matched')
  assert.equal(checkCondition({ ...absent, role: 'AXTextArea', labelIncludes: 'unseen' }, clipped), 'matched')
  assert.equal(checkCondition({ ...absent, state: 'present', labelIncludes: 'Save' }, clipped), 'matched')
  assert.equal(stableObservation()(clipped), 'unsupported')
  const merged = { windows, observation: { ...clipped.observation, nodes: [{ ...clipped.observation.nodes[0]!, label: 'Save now' }] } }
  assert.equal(checkCondition({ ...absent, state: 'present', labelIncludes: 'Save now' }, merged), undefined)
  assert.equal(checkCondition({ ...absent, state: 'present', labelIncludes: 'now' }, merged), 'matched')
  assert.equal(checkCondition({ ...absent, labelIncludes: 'unseen', valueIncludes: 'nope' }, merged), 'matched')
})

test('web readiness distinguishes a busy document from nested frames, foreign panels and native controls', async () => {
  const { webState } = await import('../src/desktop/computer/wait.js')
  const ready = { ...button, role: 'AXWebArea' }
  const busy = { ...ready, hints: { busy: true as const } }
  const observe = (...nodes: NonNullable<ObservationSample['observation']>['nodes']) => webState({ ...sample.observation!, nodes })
  assert.equal(observe(busy), 'web_busy')
  assert.equal(observe(busy, { ...ready, depth: 1 }), 'web_busy')
  assert.equal(observe(ready, { ...busy, depth: 1 }), 'web_partial')
  assert.equal(observe(busy, { ...button, depth: 0 }, { ...ready, depth: 1 }), 'web_partial')
  assert.equal(observe({ ...busy, windowId: 'w2' }), undefined)
  assert.equal(observe({ ...busy, hostedBy: 'open_save_panel' }), undefined)
  assert.equal(observe({ ...busy, secure: true }), undefined)
  assert.equal(observe({ ...busy, role: 'AXWindow' }), undefined)
  assert.equal(webState({ ...sample.observation!, scope: 'application', nodes: [busy] }), undefined)
  const shell = { windows, observation: { ...sample.observation!, webShell: 'ax_wake' as const } }
  assert.equal(checkCondition({ kind: 'element', state: 'absent', labelIncludes: 'Missing' }, shell), undefined)
  assert.equal(checkCondition({ kind: 'element', state: 'present', labelIncludes: 'Save' }, shell), 'matched')
})

test('web readiness rechecks the total deadline after sleeping and cancels before dispatch', async () => {
  const { sampleWebReadiness } = await import('../src/desktop/computer/wait.js')
  const controller = new AbortController()
  const unexpected = async () => assert.fail('late AX read')
  let calls = 0
  const result = await sampleWebReadiness(sample.observation!, 'web_busy', unexpected,
    () => ++calls === 1 ? 5000 : 500, controller.signal)
  assert.equal(result.readiness.resamples, 0)
  assert.equal(result.readiness.status, 'timed_out')
  const pending = sampleWebReadiness(sample.observation!, 'web_busy', unexpected, () => 5000, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
})

test('web readiness: a pending document cannot follow another owner or window during polling', async () => {
  const { pollObservation } = await import('../src/desktop/computer/wait.js')
  for (const replacement of [{ windowId: 'w2' }, { processId: 456 }]) {
    const busy = { ...sample, observation: { ...sample.observation!, webShell: 'ax_wake' as const } }
    const next = { ...sample, observation: { ...sample.observation!, ...replacement } }
    let count = 0
    const result = await pollObservation(async () => ++count === 1 ? busy : next,
      value => checkCondition({ kind: 'element', state: 'absent', labelIncludes: 'Missing' }, value),
      1000, new AbortController().signal)
    assert.equal(result.wait.status, 'matched')
    assert.equal(result.sample.pendingWeb, undefined)
    assert.equal(count, 2)
  }
})
