import assert from 'node:assert/strict'
import test from 'node:test'
import { checkCondition, pollObservation, stableObservation } from '../src/desktop/computer/wait.js'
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
  const start = performance.now()
  const result = await pollObservation(async () => {
    if (performance.now() - start > 1050) return sample
    return { windows, observation: { ...sample.observation!, nodes: [{ ...button, role: 'AXBusyIndicator', value: '1' }] } }
  }, stableObservation, 1000, new AbortController().signal, 2500)
  assert.equal(result.wait.status, 'settled')
  assert.ok(result.wait.elapsedMs > 1000)
})

test('an explicit AX busy web area cannot settle until it clears, even with no loading indicator', async () => {
  const busy: ObservationSample = { windows, observation: { ...sample.observation!,
    nodes: [{ ...button, role: 'AXWebArea', hints: { busy: true } }] } }
  const result = await pollObservation(async () => busy, stableObservation, 100, new AbortController().signal, 400)
  assert.equal(result.wait.status, 'timed_out')
  assert.ok(result.wait.elapsedMs >= 300)
})

test('a clipped text cannot prove its suffix absent or its content stable, but unrelated roles remain decidable', async () => {
  const clipped = { windows, observation: { ...sample.observation!, nodes: [{ ...button,
    clipped: { title: { shown: 4, total: 247, readable: true } } }] } }
  const absent = { kind: 'element', state: 'absent' } as const
  assert.equal(checkCondition({ ...absent, labelIncludes: 'unseen' }, clipped), 'unsupported')
  assert.equal(checkCondition({ ...absent, valueIncludes: 'unseen' }, clipped), 'matched')
  assert.equal(checkCondition({ ...absent, role: 'AXTextArea', labelIncludes: 'unseen' }, clipped), 'matched')
  assert.equal(checkCondition({ ...absent, state: 'present', labelIncludes: 'Save' }, clipped), 'matched')
  assert.equal(stableObservation(clipped, 500), 'unsupported')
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

// Deliberately independent of timers, AX sampling timestamps and real CPU
// load. Every request gets a different revision even on an identical tree.
function simulatedClock() {
  let now = 0
  const requests: number[] = []
  const controller = new AbortController()
  return {
    requests, controller,
    now: () => now,
    advance(ms: number) { now += ms },
    async sleep(ms: number, signal: AbortSignal) {
      signal.throwIfAborted()
      assert.ok(ms > 0)
      now += ms
    },
    read(get: (at: number, attempt: number) => ObservationSample) {
      return async () => {
        requests.push(now)
        assert.ok(requests.length < 1000, 'unbounded polling')
        const frame = get(now, requests.length)
        return !frame.observation ? frame : { ...frame, observation: {
          ...frame.observation, revision: requests.length, sampledAt: now,
        } }
      }
    },
  }
}
const signal = () => new AbortController().signal
const missing = (frame: ObservationSample) =>
  checkCondition({ kind: 'element', state: 'present', role: 'AXButton', labelIncludes: 'Done' }, frame)
const gone = (frame: ObservationSample) =>
  checkCondition({ kind: 'element', state: 'absent', labelIncludes: 'Gone' }, frame)
const frame = (...nodes: NonNullable<ObservationSample['observation']>['nodes']) =>
  ({ windows, observation: { ...sample.observation!, nodes } })
const spinner = frame({ ...button, role: 'AXBusyIndicator', value: '1' })

test('target checks never publish the first walk or conceal a late change or cancellation', async () => {
  const first: ObservationSample = { ...sample, observation: { ...sample.observation!, probeReady: true } }
  const changed = frame({ ...button, label: 'Late change' })
  const clock = simulatedClock()
  const settled = await pollObservation(clock.read((_, n) => n === 1 ? first : changed),
    stableObservation, 1000, signal(), 2500, clock, async () => true)
  assert.deepEqual(clock.requests, [40, 242, 322, 444])
  assert.equal(settled.sample.observation?.nodes[0]?.label, 'Late change')
  assert.equal(settled.wait.status, 'settled')

  const late = simulatedClock()
  const timeout = await pollObservation(late.read((_, n) => n === 1 ? first : sample),
    stableObservation, 1000, signal(), 2500, late, async () => { late.advance(900); return true })
  assert.equal(timeout.wait.status, 'timed_out')
  assert.equal(timeout.sample.observation?.revision, 2)

  const aborted = simulatedClock()
  await assert.rejects(pollObservation(aborted.read(() => first), stableObservation, 1000,
    aborted.controller.signal, 2500, aborted, async () => { aborted.controller.abort(); return true }), { name: 'AbortError' })
  assert.deepEqual(aborted.requests, [40])
})

test('adaptive quiet uses three samples, resets for late footer and grid edits, never compares owners', async () => {
  const quiet = simulatedClock()
  const result = await pollObservation(quiet.read(() => sample), stableObservation, 1000, signal(), 2500, quiet)
  assert.deepEqual(quiet.requests, [40, 120, 242])
  assert.deepEqual(result.wait, { status: 'settled', elapsedMs: 242 })
  assert.equal(result.sample.observation?.revision, 3)
  const rows = Array.from({ length: 700 }, (_, index) => ({
    ...button, role: 'AXRow', index: index + 1, depth: 1, identity: 'n' + (index + 2),
  }))
  const grid = { ...button, role: 'AXGrid' }
  const footer = { ...button, role: 'AXStaticText', label: 'Footer', index: 701, identity: 'n702' }
  const before = frame(grid, ...rows, footer)
  const changed = [
    frame(grid, ...rows, { ...footer, value: 'Updated' }),
    frame(grid, ...rows.map(row => row.index === 401 ? { ...row, hints: { selected: true as const } } : row), footer),
    ...[{ windowId: 'w2' }, { processId: 456 }, { scope: 'focused' as const },
      { bounds: { ...bounds, width: 801 } }].map(change => ({ windows, observation: { ...before.observation, ...change } })),
  ]
  for (const after of changed) {
    const time = simulatedClock()
    const settled = await pollObservation(time.read(at => at < 200 ? before : after), stableObservation, 1000, signal(), 2500, time)
    assert.deepEqual(time.requests, [40, 120, 242, 322, 444])
    assert.equal(settled.wait.status, 'settled')
    assert.equal(settled.sample.observation?.revision, 5)
  }
})

test('adaptive unanswered and busy polls back off, but still catch late and changing evidence', async () => {
  const idle = simulatedClock()
  const miss = await pollObservation(idle.read(() => sample), missing, 5000, signal(), undefined, idle)
  assert.deepEqual(miss.wait, { status: 'timed_out', elapsedMs: 5000 })
  assert.deepEqual(idle.requests.slice(0, 5), [0, 100, 225, 425, 625])
  assert.equal(idle.requests.length, 27)
  assert.equal(idle.requests.at(-1), 4975)
  const late = simulatedClock()
  const found = await pollObservation(late.read(at => at < 4950 ? sample : frame({ ...button, label: 'Done' })),
    missing, 5000, signal(), undefined, late)
  assert.deepEqual(found.wait, { status: 'matched', elapsedMs: 4975 })
  const busy = simulatedClock()
  const timeout = await pollObservation(busy.read(() => spinner), stableObservation, 1000, signal(), 2500, busy)
  assert.deepEqual(timeout.wait, { status: 'timed_out', elapsedMs: 2500 })
  assert.equal(busy.requests.length, 14)
  assert.equal(gone(spinner), undefined)
  const delayed = simulatedClock()
  const ready = await pollObservation(delayed.read(at => at < 1100 ? spinner : sample),
    stableObservation, 1000, signal(), 2500, delayed)
  assert.deepEqual(delayed.requests.slice(-3), [1245, 1325, 1447])
  assert.equal(ready.wait.status, 'settled')
  const catalogue = simulatedClock()
  const opened = await pollObservation(catalogue.read(at => ({ windows: at < 410 ? [] : windows })),
    state => checkCondition({ kind: 'window', state: 'present', windowId: 'w2' }, state), 1000, signal(), undefined, catalogue)
  assert.deepEqual(opened.wait, { status: 'matched', elapsedMs: 425 })
})

test('adaptive settling never bridges a transient busy interval, a document gap or a partial tree', async () => {
  const transient = simulatedClock()
  const result = await pollObservation(transient.read((_, i) => i === 2 ? spinner : sample),
    stableObservation, 1000, signal(), 2500, transient)
  assert.deepEqual(transient.requests, [40, 120, 200, 280, 402])
  assert.equal(result.wait.status, 'settled')
  const web = { ...button, role: 'AXWebArea', windowId: 'w1' }
  const busy = { ...web, hints: { busy: true as const } }
  const other = { ...web, identity: 'n2', windowId: 'w2' }
  for (const check of [stableObservation, gone]) {
    const time = simulatedClock()
    const response = await pollObservation(time.read((at, i) => {
      const nodes = i === 1 ? [busy, other] : at < 500 ? [other] : [web, other]
      return { windows, observation: { ...sample.observation!, nodes, scope: 'application', windowId: undefined, bounds: undefined } }
    }), check, 1000, signal(), check === gone ? undefined : 2500, time)
    assert.equal(response.wait.status, check === gone ? 'matched' : 'settled')
    assert.ok(response.wait.elapsedMs >= (check === gone ? 500 : 700))
    assert.equal(response.sample.pendingWeb, undefined)
  }
  const partial = simulatedClock()
  const invalid = await pollObservation(partial.read((_, i) => i < 3 ? sample :
    { windows, observation: { ...sample.observation!, truncated: true, nativeReasons: ['time_limit'] } }),
    stableObservation, 1000, signal(), 2500, partial)
  assert.equal(invalid.wait.status, 'unsupported')
  assert.equal(gone(invalid.sample), 'unsupported')
})

test('adaptive polls count read time against the deadline, not as evidence of quiet; abort and IPC loss are terminal', async () => {
  const slow = simulatedClock()
  const response = await pollObservation(slow.read((_, i) => {
    if (i === 2) slow.advance(260)
    return sample
  }), stableObservation, 1000, signal(), 2500, slow)
  assert.equal(response.wait.status, 'settled')
  assert.equal(slow.requests.length, 3)
  const over = simulatedClock()
  const timedOut = await pollObservation(over.read((_, i) => {
    if (i === 3) over.advance(900)
    return sample
  }), stableObservation, 1000, signal(), 2500, over)
  assert.deepEqual(timedOut.wait, { status: 'timed_out', elapsedMs: 1142 })
  const expired = simulatedClock()
  await assert.rejects(pollObservation(expired.read(() => sample), stableObservation, 1000, signal(), 2500,
    { ...expired, sleep: async () => expired.advance(1000) }), { code: 'ETIMEDOUT' })
  assert.deepEqual(expired.requests, [])
  const stalled = simulatedClock()
  const late = await pollObservation(stalled.read(() => sample), missing, 400, signal(), undefined,
    { ...stalled, sleep: async () => stalled.advance(500) })
  assert.equal(late.wait.status, 'timed_out')
  assert.deepEqual(stalled.requests, [0])
  for (const stage of ['startup', 'delay', 'read', 'broken']) {
    const fake = simulatedClock()
    const stop = new Error(stage)
    await assert.rejects(pollObservation(fake.read((_, i) => {
      if (stage === 'read') fake.controller.abort(stop)
      if (i === 2 && stage === 'broken') throw stop
      return sample
    }), stableObservation, 1000, fake.controller.signal, 2500, {
      ...fake, sleep: async ms => {
        fake.advance(ms)
        if (stage === 'startup' || stage === 'delay' && fake.requests.length) fake.controller.abort(stop)
      },
    }), err => err === stop)
    assert.equal(fake.requests.length, stage === 'startup' ? 0 : stage === 'broken' ? 2 : 1)
  }
})

test('split panes and nested frames: a ready peer cannot clear a missing busy document; a well-owned replacement can', async () => {
  for (const scope of ['application', 'window', 'web', 'focused'] as const) {
    for (const nested of [false, true]) {
      if (scope === 'focused' && !nested) continue
      const left = { ...button, role: 'AXWebArea', windowId: 'w1', label: 'Page' }
      const right = { ...left, depth: nested ? 1 : 0, index: 1, identity: 'n2', hints: { busy: true as const } }
      const replacement = { ...right, identity: 'n4', hints: undefined }
      const save = { ...button, depth: right.depth + 1, identity: 'n5', index: 2, label: 'Save', windowId: 'w1' }
      const view = (at: number, i: number) => {
        const nodes = i === 1 ? [left, right] : at < 500 ? [left] : [left, replacement, save]
        return { windows, observation: { ...sample.observation!, scope, nodes,
          ...(scope === 'application' ? { windowId: undefined, bounds: undefined } : {}) } }
      }
      for (const mode of ['absent', 'present', 'settle'] as const) {
        const time = simulatedClock()
        const result = await pollObservation(time.read(view), mode === 'settle' ? stableObservation :
          frame => checkCondition({ kind: 'element', state: mode, labelIncludes: 'Save' }, frame),
          1000, signal(), mode === 'settle' ? 2500 : undefined, time)
        assert.equal(result.wait.status, mode === 'settle' ? 'settled' : mode === 'present' ? 'matched' : 'timed_out')
        assert.ok(result.wait.elapsedMs >= (mode === 'settle' ? 700 : 500))
        assert.equal(result.sample.pendingWeb, undefined)
        assert.equal(result.sample.observation?.nodes.at(-1)?.label, 'Save')
      }
      const gap = simulatedClock()
      const timeout = await pollObservation(gap.read(view), gone, 350, signal(), undefined, gap)
      assert.equal(timeout.wait.status, 'timed_out')
      assert.equal(timeout.sample.pendingWeb, 'web_partial')
      const positive = simulatedClock()
      const found = await pollObservation(positive.read(view),
        frame => checkCondition({ kind: 'element', state: 'present', role: 'AXWebArea' }, frame),
        350, signal(), undefined, positive)
      assert.equal(found.wait.status, 'matched')
      assert.equal(found.sample.pendingWeb, 'web_partial')
    }
  }
})

test('an application wait retires a missing busy document only after its actual owner closes', async () => {
  const time = simulatedClock()
  const web = { ...button, role: 'AXWebArea', windowId: 'w2' }
  const busy = { ...web, windowId: 'w1', index: 1, identity: 'n2', hints: { busy: true as const } }
  const result = await pollObservation(time.read((at, i) => {
    const live = at < 400 ? windows : windows.slice(1)
    return { windows: live, observation: { ...sample.observation!, scope: 'application', windows: live,
      windowId: undefined, bounds: undefined, nodes: i === 1 ? [web, busy] : [web] } }
  }), gone, 1000, signal(), undefined, time)
  assert.equal(result.wait.status, 'matched')
  assert.ok(result.wait.elapsedMs >= 400)
  assert.equal(result.sample.pendingWeb, undefined)
})

test('adaptive cadence reserves an end probe and accounts for long prior reads without trusting latency alone', async () => {
  const time = simulatedClock()
  const stable = await pollObservation(time.read(() => { time.advance(260); return sample }),
    stableObservation, 1000, signal(), 2500, time)
  assert.deepEqual(stable.wait, { status: 'settled', elapsedMs: 940 })
  assert.deepEqual(time.requests, [40, 380, 680])
  const late = simulatedClock()
  const found = await pollObservation(late.read(at => at < 300 ? sample : frame({ ...button, label: 'Done' })),
    missing, 325, signal(), undefined, late)
  assert.deepEqual(found.wait, { status: 'matched', elapsedMs: 300 })
  assert.deepEqual(late.requests, [0, 100, 225, 300])
})
