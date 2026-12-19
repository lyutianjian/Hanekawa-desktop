import assert from 'node:assert/strict'
import test from 'node:test'
import type { ToolContext } from '../src/harness/types.js'
import type { ComputerHost, ComputerRequest, ComputerResponse } from '../src/runtime/protocol/computerHost.js'
import { computerResultOf } from '../src/desktop/renderer/model/computerSteps.js'
import { createComputerTool } from '../src/tools/ComputerTool/ComputerTool.js'
import { computerApiInputSchema } from '../src/tools/ComputerTool/schema.js'
import { assertNoImageBytes, makeImageAttachmentRef } from './helpers/imageFixtures.js'
const appId = 'app-11111111-1111-4111-8111-111111111111'
const snapshotId = 's11111111-1111-4111-8111-111111111111'
const ref = `${snapshotId}:e1`
function fixture(response: ComputerResponse = { envelope: { ok: true, data: { complete: false } } }) {
  const calls: ComputerRequest[] = []
  const host: ComputerHost = { run: async request => { calls.push(request); return response } }
  const context: ToolContext = { cwd: '/scratch', sessionId: 'chat-1', readFiles: new Set() }
  return { tool: createComputerTool(host), calls, context }
}
test('Computer passes structured input and caller identity; summaries omit typed content', async () => {
  const { tool, calls, context } = fixture()
  context.abortSignal = new AbortController().signal
  const input = { operation: 'set_value', appId, ref, value: '$(touch /tmp/no); `echo nope`' }
  const result = await tool.execute(input, context)
  assert.equal(result.ok, true)
  assert.equal(typeof calls[0]?.afterResultRecorded, 'function')
  assert.deepEqual(calls, [{ sessionId: 'chat-1', input, timeoutMs: 30_000, signal: context.abortSignal,
    afterResultRecorded: calls[0]?.afterResultRecorded }])
  assert.equal(tool.getToolUseSummary?.(input), '填入内容')
  assert.match(result.content, /"complete":false/)
  assert.equal(computerApiInputSchema.type, 'object')
  assert.equal(computerApiInputSchema.additionalProperties, false)
  assert.ok(computerApiInputSchema.properties?.snapshotId)
})
test('Computer accepts short and legacy snapshot prefixes without inferring a snapshot from the row', () => {
  const { tool } = fixture()
  for (const id of ['s123456789abcdef0', snapshotId]) {
    const click = { operation: 'click', appId, ref: id + ':e2099' }
    assert.equal(tool.validateInput?.(click).ok, true)
    assert.equal(tool.validateInput?.({ operation: 'press_key', appId, snapshotId: id, key: 'escape' }).ok, true)
    assert.equal(tool.validateInput?.({ operation: 'batch', appId, snapshotId: 'sabcdef0123456789',
      steps: [{ operation: 'click', ref: click.ref }] }).ok, false)
    for (const invalid of ['e1', id.slice(0, -1) + ':e1', id + ':e01', id + ':e2100']) {
      assert.equal(tool.validateInput?.({ ...click, ref: invalid }).ok, false, invalid)
    }
  }
})

test('legacy CLI commands, incomplete targets and unknown fields fail before host access or approval', async () => {
  const { tool, calls, context } = fixture()
  for (const input of [
    { operation: 'snapshot', args: ['--app', 'Finder'] }, { operation: 'bind', app: 'Finder', headed: true },
    { operation: 'bind', app: '' }, { operation: 'bind', app: 'a\0b' },
    { operation: 'click', appId, ref: 'e1' }, { operation: 'click', appId },
    { operation: 'click_at', appId, snapshotId, x: -1, y: 2 },
    { operation: 'click_at', appId, snapshotId, x: 1, y: 2, clickCount: 4 },
    { operation: 'type_text', appId, snapshotId, text: 'x'.repeat(4097) },
    { operation: 'get_state', appId, sessionId: 'other' },
    { operation: 'screenshot', appId, path: '/tmp/write.png' },
    { operation: 'status', timeoutMs: 0 }, { operation: 'status', timeoutMs: NaN },
    { operation: 'wait_for', appId, condition: { kind: 'element', state: 'present' } },
    { operation: 'wait_for', appId, condition: { kind: 'element', state: 'present', labelIncludes: '' } },
    { operation: 'wait_for', appId, condition: { kind: 'window', state: 'present', windowId: 'w1', titleIncludes: 'Example' } },
    { operation: 'wait_for', appId, condition: { kind: 'window', state: 'present' } },
    { operation: 'wait_for', appId, condition: { kind: 'element', state: 'absent', role: 'AXButton' }, waitMs: 0 },
    { operation: 'wait_for', appId, condition: { kind: 'element', state: 'absent', role: 'AXButton' }, ref },
  ]) {
    assert.equal(tool.validateInput?.(input).ok, false, JSON.stringify(input))
    assert.equal((await tool.execute(input, context)).errorCode, 'invalid_input')
  }
  assert.equal(calls.length, 0)
})
test('wait_for validates matchers, supplies its local default, and remains a readonly operation', async () => {
  const { tool, calls, context } = fixture()
  const condition = { kind: 'element', state: 'present', role: 'AXStaticText', valueIncludes: 'Ready' }
  const input = { operation: 'wait_for', appId, condition }
  assert.equal(tool.validateInput?.(input).ok, true)
  assert.equal(tool.isReadOnlyInput?.(input), true)
  assert.equal((await tool.execute(input, context)).ok, true)
  assert.deepEqual(calls[0]?.input, { ...input, waitMs: 5000 })
  assert.ok(computerApiInputSchema.properties?.condition)
  assert.ok(computerApiInputSchema.properties?.waitMs)
})

test('window input shares route flags and move requires exactly one target', async () => {
  const { tool, calls, context } = fixture()
  const operations = [
    { operation: 'click_at', x: 10, y: 20 }, { operation: 'drag', fromX: 0, fromY: 0, toX: 10, toY: 20 },
    { operation: 'move', x: 10, y: 20 }, { operation: 'move', ref }, { operation: 'paste', text: 'hello' },
    { operation: 'scroll', direction: 'down' }, { operation: 'press_key', key: 'Tab' }, { operation: 'type_text', text: 'hello' },
  ]
  for (const fields of operations) {
    const input = { ...fields, appId, snapshotId }
    const conflict = { foreground: true, backgroundOnly: true }
    for (const invalid of [{ ...input, ...conflict }, { operation: 'batch', appId, snapshotId, steps: [{ ...fields, ...conflict }] }]) {
      assert.equal(tool.validateInput?.(invalid).ok, false, JSON.stringify(invalid))
    }
    for (const flags of [{ foreground: true, backgroundOnly: false }, { foreground: false, backgroundOnly: true }]) {
      assert.equal((await tool.execute({ ...input, ...flags }, context)).ok, true)
      assert.deepEqual(calls.at(-1)?.input, { ...input, ...flags })
    }
  }
  for (const target of [{}, { x: 0 }, { y: 1 }, { ref, x: 0 }, { ref, x: 0, y: 1 }]) {
    assert.equal(tool.validateInput?.({ operation: 'move', appId, snapshotId, ...target }).ok, false)
  }
  const batch = { operation: 'batch', appId, snapshotId, steps: [{ operation: 'move', ref, backgroundOnly: true }] }
  assert.equal((await tool.execute(batch, context)).ok, true)
  assert.deepEqual(calls.at(-1)?.input, { ...batch, steps: [{ ...batch.steps[0], appId, snapshotId }] })
  assert.deepEqual(computerApiInputSchema.properties?.foreground?.type, 'boolean')
  assert.deepEqual(computerApiInputSchema.properties?.backgroundOnly?.type, 'boolean')
})
test('native delivery evidence survives translation without an automatic retry', async () => {
  const { tool, calls, context } = fixture({ envelope: { ok: false, error: { code: 'NATIVE_ERROR', message: 'Readback failed', disposition: { delivery: 'delivered_unverified', retry: 'unsafe' } } } })
  const result = await tool.execute({ operation: 'click', appId, ref }, context)
  assert.equal(result.ok, false)
  assert.deepEqual(result.errorDetails, { code: 'NATIVE_ERROR', disposition: { delivery: 'delivered_unverified', retry: 'unsafe' } })
  assert.equal(calls.length, 1)
})
test('stopped calls never reach the host', async () => {
  const { tool, calls, context } = fixture()
  context.abortSignal = AbortSignal.abort()
  const result = await tool.execute({ operation: 'click', appId, ref }, context)
  assert.equal(result.errorCode, 'aborted')
  assert.equal(calls.length, 0)
})
test('screenshots import real pixels, keep coordinate mapping and never record base64', async () => {
  const sample = { windowId: 'w1', revision: 2, sampledAt: 123, boundsInPoints: { x: -100, y: 20, width: 800, height: 600 }, imageSizeInPixels: { width: 800, height: 600 } }
  const { tool, calls, context } = fixture({ envelope: { ok: true, data: { snapshotId, ...sample } }, image: { bytes: Buffer.from('pixels'), name: 'computer-window.png', sample } })
  assert.equal((await tool.execute({ operation: 'screenshot', appId }, context)).errorCode, 'precondition_failed')
  assert.equal(calls.length, 0)
  const image = makeImageAttachmentRef({ name: 'computer-window.png' })
  context.imageAttachments = { importImage: async (sessionId, bytes) => {
    assert.equal(sessionId, 'chat-1'); assert.equal(bytes.toString(), 'pixels')
    return { ok: true, value: { ref: image, metadata: { originalWidth: 800, originalHeight: 600, sentWidth: image.width, sentHeight: image.height, localPath: '/scratch/shot.png' }, animated: false } }
  } }
  const result = await tool.execute({ operation: 'screenshot', appId }, context)
  assert.equal(result.ok, true)
  assert.deepEqual(result.images, [image])
  assert.match(result.content, /window-local points/)
  assertNoImageBytes(result)
})

test('application and combined observations validate scope and require attachment storage before host access', async () => {
  const { tool, calls, context } = fixture()
  for (const input of [
    { operation: 'get_state', appId, scope: 'application', windowId: 'w1' },
    { operation: 'get_state', appId, scope: 'application', includeScreenshot: true },
    { operation: 'get_state', appId, rootRef: ref, includeScreenshot: true },
  ]) assert.equal(tool.validateInput?.(input).ok, false)
  assert.equal((await tool.execute({ operation: 'get_state', appId, includeScreenshot: true }, context)).errorCode, 'precondition_failed')
  assert.equal(calls.length, 0)
  const input = { operation: 'get_state', appId, scope: 'application' }
  assert.equal(tool.isReadOnlyInput?.(input), true)
  assert.equal((await tool.execute(input, context)).ok, true)
  assert.equal(calls.length, 1)
})

test('text selection has explicit range or exact match semantics and remains a normal semantic action', async () => {
  const { tool, context, calls } = fixture()
  for (const selection of [{ start: -1, length: 1 }, { start: 1.5, length: 1 }, { start: 1, length: 1, text: 'x' }, { text: '' }, { text: 'x', prefix: '' }])
    assert.equal(tool.validateInput?.({ operation: 'select_text', appId, ref, selection }).ok, false)
  const selection = { text: '重复', prefix: '乙 ', suffix: ' 丙' }
  assert.equal((await tool.execute({ operation: 'select_text', appId, ref, selection }, context)).ok, true)
  assert.deepEqual(calls[0]?.input, { operation: 'select_text', appId, ref, selection })
})

test('unknown delivery explains fresh observation instead of recommending an automatic retry', async () => {
  const { tool, context } = fixture({ envelope: { ok: false, error: { code: 'NATIVE_ERROR', message: 'Readback failed', disposition: { delivery: 'unknown' } } } })
  const result = await tool.execute({ operation: 'click', appId, ref }, context)
  assert.match(result.content, /may already have happened; do not blindly repeat/)
  assert.match(result.content, /observe the live UI/)
})

test('desktop interruption preserves delivery and explains user-controlled recovery without replay', async () => {
  for (const delivery of ['not_delivered', 'unknown', 'delivered_unverified']) {
    const tool = createComputerTool({ run: async () => { throw Object.assign(new Error('Desktop changed'), { code: 'DESKTOP_UNAVAILABLE', delivery }) } })
    const result = await tool.execute({ operation: 'click', appId, ref }, fixture().context)
    assert.equal(result.errorCode, 'precondition_failed')
    assert.deepEqual(result.errorDetails, { code: 'DESKTOP_UNAVAILABLE', disposition: { delivery, retry: delivery === 'not_delivered' ? 'safe' : 'unsafe' } })
    assert.match(result.content, /user to wake and unlock/)
    assert.match(result.content, /fresh binding and observe/)
    assert.match(result.content, /do not automatically replay/)
    assert.equal(result.content.includes('may already have happened'), delivery !== 'not_delivered')
  }
})

test('screen lock waits for user unlock and refreshes the same app binding before further input', async () => {
  const { tool, context } = fixture({ envelope: { ok: false, error: {
    code: 'DESKTOP_LOCKED_PAUSED', message: 'Screen locked', disposition: { delivery: 'not_delivered' },
  } } })
  const result = await tool.execute({ operation: 'click', appId, ref }, context)
  assert.equal(result.errorCode, 'precondition_failed')
  assert.deepEqual(result.errorDetails, { code: 'DESKTOP_LOCKED_PAUSED', disposition: { delivery: 'not_delivered', retry: 'unsafe' } })
  assert.match(result.content, /user unlocks the screen, read get_state on the same appId/)
  assert.match(result.content, /Do not automatically replay interrupted input/)
})

test('bind forwards per-app approval through askUserQuestionBridge, honors bypass, and refuses unapproved non-UI runs', async () => {
  const { tool, calls, context } = fixture({ envelope: { ok: true, data: { appId, complete: true, text: 'Full AX tree' } } })
  const asked: string[] = []
  context.getPermissionMode = () => 'auto'
  context.askUserQuestionBridge = {
    ask: async ({ questions }) => {
      const q = questions[0]!
      assert.equal(q.allowOther, false)
      assert.deepEqual(q.options.map(option => option.label), ['允许', '拒绝'])
      asked.push(q.question)
      return { kind: 'answers', answers: { [q.question]: '允许' } }
    },
  }
  assert.equal(tool.isReadOnlyInput?.({ operation: 'bind', app: 'Finder' }), false)
  assert.equal((await tool.execute({ operation: 'bind', app: 'Finder' }, context)).ok, true)
  assert.equal(typeof calls[0]?.approveApp, 'function')
  assert.equal(await calls[0]!.approveApp!({ name: 'Finder', bundleId: 'com.apple.finder', processId: 100 }), true)
  assert.deepEqual(asked, ['允许 Hanekawa 在当前会话中访问「Finder (com.apple.finder)」吗？'])

  context.askUserQuestionBridge = { ask: async () => ({ kind: 'rejected' }) }
  await tool.execute({ operation: 'bind', app: 'Finder' }, context)
  assert.equal(await calls[1]!.approveApp!({ name: 'com.apple.finder', bundleId: 'com.apple.finder', processId: 100 }), false)

  context.getPermissionMode = () => 'bypass'
  context.askUserQuestionBridge = { ask: async () => { throw new Error('bypass must never ask') } }
  await tool.execute({ operation: 'bind', app: 'Finder' }, context)
  assert.equal(calls[2]?.approveApp, undefined)

  context.getPermissionMode = () => 'auto'
  delete context.askUserQuestionBridge
  await tool.execute({ operation: 'bind', app: 'Finder' }, context)
  assert.equal(await calls[3]!.approveApp!({ name: 'Finder', bundleId: 'com.apple.finder', processId: 100 }), false)

  const deniedTool = createComputerTool({ run: async () => { throw Object.assign(new Error('Application access to Finder (com.apple.finder) was declined.'), { code: 'APP_ACCESS_DENIED', delivery: 'not_delivered' }) } })
  const denied = await deniedTool.execute({ operation: 'bind', app: 'Finder' }, context)
  assert.equal(denied.ok, false)
  assert.equal(denied.errorCode, 'permission_denied')
  assert.match(denied.content, /Do not retry binding this application/)
})

test('batch validates each inherited step before approval and grades the strongest operation', async () => {
  const { tool, calls, context } = fixture()
  const read = { operation: 'get_state' }
  const click = { operation: 'click', ref }
  const run = (steps: unknown[]) => ({ operation: 'batch', appId, snapshotId, steps })
  for (const steps of [[], Array(9).fill(click), [{ operation: 'batch', steps: [click] }], [{ ...click, appId: appId.replace('11', 'aa') }],
    [{ operation: 'scroll', direction: 'up', pages: 2, amount: 2 }], [{ operation: 'release' }]]) {
    assert.equal(tool.validateInput?.(run(steps)).ok, false)
  }
  assert.equal(tool.validateInput?.({ operation: 'launch', app: 'test', arguments: ['argument'] }).ok, false)
  const risk = { cwd: '/scratch', home: '/scratch', workspaceRoots: [], configFiles: [], tempRoots: [] }
  assert.equal(tool.classifyRisk?.(run([read]), risk), 'readonly')
  assert.equal(tool.classifyRisk?.(run([click]), risk), 'normal')
  assert.equal(tool.classifyRisk?.(run([click, { operation: 'paste', text: 'private' }]), risk), 'normal')
  assert.equal(tool.classifyRisk?.(run([click, { operation: 'paste', text: 'private', foreground: true }]), risk), 'risky')
  assert.equal(tool.getToolUseSummary?.(run([click, click])), '执行 2 步桌面操作')
  context.currentTurnId = 'turn'
  await tool.execute(run([click, { operation: 'press_key', key: 'Return' }]), context)
  assert.equal(calls[0]?.turnId, 'turn')
  assert.deepEqual(calls[0]?.input, { ...run([]), steps: [{ ...click, appId }, { operation: 'press_key', key: 'Return', appId, snapshotId }] })
})
test('only the last batch click can resolve an exact button after one window element wait', async () => {
  const { tool, calls, context } = fixture()
  const condition = { kind: 'element', state: 'present', role: 'AXButton' }
  const wait = { operation: 'wait_for', condition }
  const target = { role: 'AXButton', label: 'Open', rowText: 'Invoice' }
  const click = { operation: 'click', target }
  const batch = (...steps: unknown[]) => ({ operation: 'batch', appId, windowId: 'w1', steps })
  const invalid = [
    { ...click, appId }, batch(click), batch(wait, click, click), batch(wait, click, wait),
    batch(wait, wait, click), batch({ operation: 'get_state' }, wait, click),
    batch({ ...wait, scope: 'web' }, click), batch({ ...wait, windowId: 'w2' }, click),
    batch({ ...wait, condition: { ...condition, state: 'absent' } }, click),
    batch({ ...wait, condition: { kind: 'window', state: 'present', windowId: 'w1' } }, click),
    ...[{ ref }, { snapshotId }, { x: 1, y: 2 }, { foreground: true }, { operation: 'focus' }]
      .map(fields => batch(wait, { ...click, ...fields })),
    ...[{ role: 'AXRow' }, { label: ' ' }, { label: 'x'.repeat(201) }, { rowText: '' }, { ref }]
      .map(fields => batch(wait, { ...click, target: { ...target, ...fields } })),
  ]
  for (const input of invalid) {
    assert.equal(tool.validateInput?.(input).ok, false, JSON.stringify(input))
    assert.equal((await tool.execute(input, context)).errorCode, 'invalid_input')
  }
  assert.equal(calls.length, 0)
  const risk = { cwd: '/scratch', home: '/scratch', workspaceRoots: [], configFiles: [], tempRoots: [] }
  const plan = batch(wait, click)
  assert.equal(tool.isReadOnlyInput?.(plan), false)
  assert.equal(tool.classifyRisk?.(plan, risk), 'normal')
  const mixed = batch({ operation: 'press_key', snapshotId, key: 'Return' }, wait, click)
  const approved = createComputerTool({ hasApprovedBinding: () => true, run: async () => ({ envelope: { ok: true } }) })
  assert.equal(approved.hasDefaultApproval?.(mixed, context.sessionId), false)
  assert.equal(tool.classifyRisk?.(batch({ operation: 'press_key', snapshotId, key: 'Return', foreground: true }, wait, click), risk), 'risky')
  assert.equal((await tool.execute(plan, context)).ok, true)
  assert.deepEqual(calls[0]?.input, batch({ ...wait, waitMs: 5000, appId, windowId: 'w1' }, { ...click, appId }))
})

test('unresolved batch buttons require a fresh observation even when nothing was delivered', async () => {
  for (const code of ['TARGET_NOT_FOUND', 'TARGET_UNVERIFIED', 'TARGET_AMBIGUOUS']) {
    const { tool, context } = fixture({ envelope: { ok: false, error: { code, message: code, disposition: { delivery: 'not_delivered' } } } })
    const result = await tool.execute({ operation: 'batch', appId, steps: [
      { operation: 'wait_for', condition: { kind: 'element', state: 'present', role: 'AXButton' } },
      { operation: 'click', target: { role: 'AXButton', label: 'Open' } },
    ] }, context)
    assert.equal(result.errorCode, code === 'TARGET_NOT_FOUND' ? 'not_found' : 'precondition_failed')
    assert.match(result.content, /Do not replay the batch.*get_state/)
    assert.deepEqual(result.errorDetails, { code, disposition: { delivery: 'not_delivered', retry: 'unsafe' } })
  }
})

test('batch refuses stale dependencies before dispatch, including inherited coordinates and subtree reads', async () => {
  const { tool, calls, context } = fixture()
  const run = (steps: unknown[]) => ({ operation: 'batch', appId, snapshotId, steps })
  const click = { operation: 'click_at', x: 8, y: 4 }
  const reads = [
    { operation: 'get_state' },
    { operation: 'wait_for', condition: { kind: 'element', state: 'present', role: 'AXButton' } },
    { operation: 'screenshot' },
  ]
  for (const read of reads) {
    for (const action of [click, { operation: 'click', ref }, { operation: 'press_key', key: 'Tab' },
      { operation: 'get_state', rootRef: ref }]) {
      const invalid = run([click, read, action])
      assert.equal(tool.validateInput?.(invalid).ok, false)
      const result = await tool.execute(invalid, context)
      assert.equal(result.errorCode, 'invalid_input')
      assert.match(result.content, /separate call/)
    }
    assert.equal(tool.validateInput?.(run([click, click, read])).ok, true)
  }
  assert.equal(tool.validateInput?.(run(reads)).ok, true)
  assert.equal(tool.validateInput?.(run([click, { operation: 'get_state', rootRef: ref }])).ok, true)
  assert.equal(calls.length, 0)
})

test('Computer aliases normalize operation names and nested directed input fields', async () => {
  const { normalizeToolInput } = await import('../src/tools/inputAliases.js')
  assert.deepEqual(normalizeToolInput('Computer', { action_type: 'get_app_state', app_id: appId }), { operation: 'get_state', appId })
  assert.deepEqual(normalizeToolInput('Computer', { operation: 'batch', actions: [
    { action_type: 'perform_secondary_action', element_index: ref }, { operation: 'drag', from_x: '1', to_x: '8', duration_ms: '500' }] }),
  { operation: 'batch', steps: [{ operation: 'perform_action', ref }, { operation: 'drag', fromX: 1, toX: 8, durationMs: 500 }] })
  assert.deepEqual(normalizeToolInput('Computer', { operation: 'type_text', background_only: 'true' }),
    { operation: 'type_text', backgroundOnly: true })
})
test('background-only keyboard input reaches the driver and forbids a conflicting foreground request', async () => {
  const { tool, calls, context } = fixture()
  const input = { operation: 'type_text', appId, snapshotId, ref, text: 'sample', backgroundOnly: true }
  const rejected = await tool.execute({ ...input, foreground: true }, context)
  assert.equal(rejected.errorCode, 'invalid_input')
  assert.match(rejected.content, /backgroundOnly/)
  assert.equal(calls.length, 0)
  assert.equal((await tool.execute(input, context)).ok, true)
  assert.deepEqual(calls[0]?.input, input)
})
test('takeover forbids retry even when the rejected call never dispatched', async () => {
  const { tool, context } = fixture({ envelope: { ok: false, error: { code: 'USER_TAKEOVER', disposition: { delivery: 'not_delivered' } } } })
  const result = await tool.execute({ operation: 'status' }, context)
  assert.equal(result.errorCode, 'precondition_failed')
  assert.match(result.content, /Stop calling Computer in this turn/)
  assert.equal((result.errorDetails as { disposition: { retry: string } }).disposition.retry, 'unsafe')
})

test('app lookup errors show candidate names, bundle IDs and paths', async () => {
  const candidates = [{ bundleId: 'com.apple.Safari', name: 'Safari浏览器', isRunning: true, appPath: '/Applications/Safari.app' }]
  for (const [code, errorCode] of [['APP_NOT_FOUND', 'not_found'], ['AMBIGUOUS_APP', 'invalid_input']]) {
    const { context } = fixture()
    const tool = createComputerTool({ run: async () => {
      throw Object.assign(new Error('Choose an app'), { code, delivery: 'not_delivered', candidates })
    } })
    const result = await tool.execute({ operation: 'bind', app: 'Safar' }, context)
    assert.equal(result.errorCode, errorCode)
    assert.deepEqual((result.errorDetails as Record<string, unknown>)?.candidates, candidates)
    assert.match(result.content, /Safari浏览器 \(com.apple\.Safari, running\).*\/Applications\/Safari\.app/)
    assert.match(result.content, /Pass the intended candidate’s bundleId/)
  }
})

test('window and process errors provide different recovery instructions', async () => {
  const { context } = fixture()
  for (const [code, recovery] of [['WINDOW_CHANGED', /get_state with the same appId/], ['PROCESS_CHANGED', /obtain a new appId/]] as const) {
    const tool = createComputerTool({ run: async () => {
      throw Object.assign(new Error('Target changed'), { code, delivery: 'delivered_unverified' })
    } })
    const result = await tool.execute({ operation: 'click', appId, ref }, context)
    assert.match(result.content, recovery)
    assert.equal((result.errorDetails as Record<string, unknown>)?.code, code)
    assert.deepEqual((result.errorDetails as Record<string, unknown>)?.disposition, { delivery: 'delivered_unverified', retry: 'unsafe' })
  }
})

test('escaped AX receipts keep complete plain rows outside the JSON header and separate from captions', async () => {
  const text = 'Full AX tree.\n' + '\\"'.repeat(12_000) + '\nEND-OF-TREE'
  const { tool, context } = fixture({ envelope: { ok: true, data: {
    appId, snapshotId, text, complete: true, windows: [{ id: 'w1', title: 'Title', role: 'AXWindow' }], windowId: 'w1',
  } } })
  const result = await tool.execute({ operation: 'get_state', appId }, context)
  assert.ok(result.content.length < tool.maxResultSizeChars!)
  assert.equal(computerResultOf(result.content + '\nImage #1', false).axText, text)
})

test('read_text is a strict standalone readonly projection, not an AX attribute or input escape hatch', async () => {
  const { tool, calls, context } = fixture()
  const input = { operation: 'read_text', appId, ref, field: 'description', offset: 200 }
  for (const bad of [
    { field: 'AXURL' }, { field: '__proto__' }, { field: undefined }, { field: 'label' }, { scope: 'application' },
    { offset: -1 }, { offset: 1.1 }, { offset: 1048576 }, { offset: undefined }, { length: true },
    { length: 0 }, { length: 4097 }, { ref: 'e2' }, { windowId: 'w1' }, { snapshotId },
  ]) assert.equal(tool.validateInput?.({ ...input, ...bad }).ok, false)
  assert.equal(tool.validateInput?.({ operation: 'batch', appId, steps: [{ operation: 'click', ref }, input] }).ok, false)
  assert.equal(tool.isReadOnlyInput?.(input), true)
  assert.ok(computerApiInputSchema.properties?.field && computerApiInputSchema.properties.offset && computerApiInputSchema.properties.length)
  assert.equal((await tool.execute(input, context)).ok, true)
  assert.deepEqual(calls[0]?.input, { ...input, length: 2048 })
})

test('narrow scopes are explicit readonly observations, never screenshots, physical actions or window waits', async () => {
  const { tool, calls, context } = fixture()
  for (const scope of ['web', 'focused', 'selection']) {
    const read = { operation: 'get_state', appId, windowId: 'w1', scope }
    assert.equal(tool.isReadOnlyInput?.(read), true)
    assert.equal((await tool.execute(read, context)).ok, true)
    assert.deepEqual(calls.at(-1)?.input, read)
    const wait = { ...read, operation: 'wait_for', condition: { kind: 'element', role: 'AXButton', state: 'present' } }
    assert.equal(tool.validateInput?.(wait).ok, true)
    assert.equal(tool.isReadOnlyInput?.(wait), true)
    assert.equal(tool.validateInput?.({ ...wait, condition: { kind: 'window', windowId: 'w1', state: 'present' } }).ok, false)
    assert.equal(tool.validateInput?.({ ...read, includeScreenshot: true }).ok, false)
    assert.equal(tool.validateInput?.({ ...read, operation: 'click', ref }).ok, false)
    assert.equal(tool.validateInput?.({ operation: 'batch', appId, steps: [{ ...read, includeScreenshot: true }] }).ok, false)
  }
  for (const suffix of ['1499', '1500', '1799', '1800', '2099'])
    assert.equal(tool.validateInput?.({ operation: 'get_state', appId, scope: 'focused', rootRef: snapshotId + ':e' + suffix }).ok, true)
  for (const suffix of ['00', '01', '01500', '2100', '9999', '1.0', '+1', '1e0', '', '1\n'])
    assert.equal(tool.validateInput?.({ operation: 'get_state', appId, scope: 'focused', rootRef: snapshotId + ':e' + suffix }).ok, false)
  for (const scope of ['all', '', 'focus', null, false, 1, {}])
    assert.equal(tool.validateInput?.({ operation: 'get_state', appId, scope }).ok, false)
})

test('find is a standalone readonly element lookup with bounded, literal input and private summaries', async () => {
  const { tool, calls, context } = fixture()
  const find = { operation: 'find', appId }
  for (const options of [{ query: '下一页' }, { role: 'AXRow' }, { query: 'Café 👋', role: 'AXButton', scope: 'web', rootRef: ref }]) {
    const input = { ...find, ...options }
    assert.equal(tool.validateInput?.(input).ok, true)
    assert.equal(tool.isReadOnlyInput?.(input), true)
    assert.equal(tool.getToolUseSummary?.(input), '查找界面元素')
    assert.equal((await tool.execute(input, context)).ok, true)
    assert.deepEqual(calls.at(-1)?.input, input)
  }
  assert.ok(computerApiInputSchema.properties?.query && computerApiInputSchema.properties.role)
  const valid = { ...find, query: 'x' }
  for (const input of [
    find, ...['', '  \n ', '\u200b', '\u200d', '\u0301', '\u0000', '\ud800', 'a\u202eb', 'x'.repeat(201)].map(query => ({ ...find, query })),
    ...['button', 'AX', 'AX.*', 'AXRow\n', 'AX' + 'x'.repeat(99)].map(role => ({ ...valid, role })),
    { ...valid, appId: undefined }, { ...valid, windowId: 'w2' }, { ...valid, includeScreenshot: true },
    { ...valid, scope: 'all' }, { ...valid, rootRef: 'e1' }, { ...valid, ref }, { ...valid, foreground: false },
    { operation: 'batch', appId, steps: [valid] },
  ]) {
    assert.equal(tool.validateInput?.(input).ok, false, JSON.stringify(input))
    assert.equal((await tool.execute(input, context)).errorCode, 'invalid_input')
    assert.equal(tool.isReadOnlyInput?.(input), false)
  }
  assert.equal(calls.length, 3)
})

test('read_page accepts only one exact cursor and snapshot, never native options, indexes or batch steps', async () => {
  const { tool, context, calls } = fixture()
  const input = { operation: 'read_page', appId, snapshotId, cursor: 'p11111111-1111-4111-8111-111111111111' }
  assert.equal(tool.validateInput?.(input).ok, true)
  assert.equal(tool.isReadOnlyInput?.(input), true)
  assert.equal(tool.getToolUseSummary?.(input), '续读界面元素')
  assert.ok(computerApiInputSchema.properties?.cursor)
  assert.ok((await tool.execute(input, context)).ok)
  assert.deepEqual(calls[0]?.input, input)
  for (const invalid of [
    ...['', 'e1', 1, undefined, snapshotId, input.cursor + '\n'].map(cursor => ({ ...input, cursor })),
    { ...input, snapshotId: undefined }, { ...input, appId: undefined }, { ...input, scope: 'window' },
    { ...input, ref }, { ...input, offset: 0 }, { ...input, rootRef: ref }, { ...input, windowId: 'w1' },
    { ...input, pageSize: 10 }, { operation: 'batch', appId, steps: [input] },
  ]) assert.equal((await tool.execute(invalid, context)).errorCode, 'invalid_input')
  assert.equal(calls.length, 1)
})

test('read_content is standalone readonly; no screenshots, query, window switch or mutation options', async () => {
  const { tool, calls, context } = fixture()
  const read = { operation: 'read_content', appId }
  for (const input of [read, { ...read, scope: 'focused' }, { ...read, rootRef: ref }]) {
    assert.equal(tool.validateInput?.(input).ok, true)
    assert.equal(tool.isReadOnlyInput?.(input), true)
    assert.equal(tool.getToolUseSummary?.(input), '阅读界面内容')
    assert.equal((await tool.execute(input, context)).ok, true)
    assert.deepEqual(calls.at(-1)?.input, input)
  }
  for (const input of [{ ...read, scope: 'all' }, { ...read, rootRef: 'e1' }, { ...read, windowId: 'w2' },
    { ...read, includeScreenshot: true }, { ...read, query: 'text' }, { ...read, foreground: false }, { ...read, ref },
    { ...read, snapshotId }, { operation: 'batch', appId, steps: [read] }])
    assert.equal((await tool.execute(input, context)).errorCode, 'invalid_input')
  assert.equal(calls.length, 3)
})

test('AX effect: a late abort or revoked lease drops a successful single readback without publishing or replaying it', async () => {
  for (const cause of ['abort', 'lease']) {
    const controller = new AbortController()
    let current = true, calls = 0, acknowledged = false
    const { context } = fixture()
    context.abortSignal = controller.signal
    context.afterResultRecorded = () => assert.fail('no live receipt')
    const tool = createComputerTool({ async run(request) {
      calls++
      request.afterResultRecorded?.(() => { acknowledged = true })
      queueMicrotask(() => { if (cause === 'abort') controller.abort(); else current = false })
      return { captureCurrent: () => current, envelope: { ok: true, data: {
        snapshotId, text: 'private readback', action: { performed: true, delivery: 'delivered_unverified',
          verified: true, effect: { status: 'matched', field: 'value' } },
      } } }
    } })
    const result = await tool.execute({ operation: 'set_value', appId, ref, value: 'hello' }, context)
    assert.equal(calls, 1)
    assert.equal(acknowledged, false)
    assert.equal(result.ok, false)
    assert.deepEqual(result.errorDetails, { code: cause === 'abort' ? 'ABORTED' : 'STALE_SNAPSHOT',
      disposition: { delivery: 'delivered_unverified', retry: 'unsafe' } })
    assert.doesNotMatch(JSON.stringify(result), /matched|private readback|snapshotId|hello/)
  }
})
