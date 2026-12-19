import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import sharp from 'sharp'
import { buildAnthropicPayload } from '../src/config/providers/anthropicPayload.js'
import { buildOpenAIPayload } from '../src/config/providers/openaiPayload.js'
import { buildResponsesPayload } from '../src/config/providers/responsesPayload.js'
import { ContextBuilder } from '../src/harness/contextBuilder.js'
import { SessionStore } from '../src/sessions/service.js'
import { applySessionEvent, createTranscriptState } from '../src/desktop/renderer/model/transcript.js'
import { PermissionGate } from '../src/harness/permissions.js'
import { forumNodes } from './helpers/computerForum.js'
import { ToolRunner } from '../src/harness/toolRunner.js'
import type { ToolContext, ToolResultRecord } from '../src/harness/types.js'
import { assertNoImageBytes, makeImageAttachmentRef } from './helpers/imageFixtures.js'
import { computerResultOf, computerRuns, computerStepOf } from '../src/desktop/renderer/model/computerSteps.js'
import { createComputerTool } from '../src/tools/ComputerTool/ComputerTool.js'
import { DesktopComputerHost } from '../src/desktop/computer/host.js'
import { observationSchema } from '../src/desktop/computer/nativeSchema.js'
import { ComputerClient } from '../src/desktop/computer/client.js'
import { watchComputerDesktop } from '../src/desktop/computer/lifecycle.js'
import { PowerSaveController } from '../src/desktop/powerSave.js'
import type { ComputerOperation } from '../src/runtime/protocol/computerHost.js'
const nativeTest = process.platform === 'win32' ? test.skip : test
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const bounds = { x: -200, y: 20, width: 800, height: 600 }
const windows = [{ id: 'w1', title: 'Example', role: 'AXWindow', bounds }]
const launchTimeMs = 1700000000000.125
const node = { index: 0, identity: 'n1', depth: 0, role: 'AXButton', label: '增加 😀', value: '0', actions: ['AXPress'], settable: false, writableAttributes: [], enabled: true, bounds }
interface ComputerState {
  appId: string; snapshotId: string; revision: number; baseRevision: number | null; mode: 'full' | 'diff'
  readiness?: { status: string; reason: string; resamples: number }; truncated?: boolean
  text: string; truncationReasons: string[]; nextRead?: string; action?: unknown; complete: boolean; windowId?: string; wait?: { status: string; elapsedMs: number }
}

async function fixture(t: test.TestContext, options: { prelude?: string; hooks?: string; windows?: unknown[]; laneForSession?: (sessionId: string) => string | undefined; isTurnRunning?: () => boolean; focusLane?: (lane: string) => void } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'computer-host-'))
  const executable = join(root, 'helper')
  const log = join(root, 'events')
  const png = (await sharp({ create: { width: 8, height: 6, channels: 3, background: 'white' } }).png().toBuffer()).toString('base64')
  const source = `const fs=require('node:fs'),rl=require('node:readline');
const log=${JSON.stringify(log)}, png=${JSON.stringify(png)}, bounds=${JSON.stringify(bounds)}, windows=${JSON.stringify(options.windows ?? windows)};
let revision=0, value=0, bundleId='example.app', pinned=false, liveWindows=windows;
const launchTimeMs=${launchTimeMs};
const processId=()=>bundleId==='other'?456:123;
${options.prelude ?? ''}
rl.createInterface({input:process.stdin}).on('line',async line=>{
const q=JSON.parse(line);fs.appendFileSync(log,JSON.stringify({pid:process.pid,...q})+'\\n');
const send=result=>process.stdout.write(JSON.stringify({id:q.id,result})+'\\n');
const fail=(code,delivery='not_delivered')=>process.stdout.write(JSON.stringify({id:q.id,error:{code,message:code,delivery}})+'\\n');
${options.hooks ?? ''}
if(q.method==='bind'){bundleId=q.app;pinned=true;send({protocol:'hanekawa-computer/28',bundleId,name:'Example',processId:processId(),launchTimeMs,windows});}
else if(q.method==='resume_binding'){
  let windowId=q.windowId;
  if(!pinned){
    pinned=true;bundleId=q.bundleId;revision=q.revision;
    liveWindows=windows.map((window,i)=>({...window,id:'w'+(q.lastWindowId+i+1)}));
    windowId=liveWindows[q.windowNumber-9]?.id;
  }
  send({protocol:'hanekawa-computer/28',bundleId,processId:processId(),launchTimeMs,windowId:liveWindows.find(w=>w.id===windowId)?.id,windows:liveWindows});
}
else if(q.method==='list_windows')send(liveWindows);
else if(q.method==='reopen_windows')send({windows:liveWindows,delivery:'delivered_unverified'});
else if(q.method==='set_target_window')send({ok:true,windowNumber:q.enabled&&q.windowId?9+liveWindows.findIndex(w=>w.id===q.windowId):undefined});
else if(q.method==='end_turn'||q.method==='preview_activity')send({ok:true});
else if(q.method==='set_preview')send({open:q.enabled});
else if(q.method==='observe'){send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:processId(),windowId:q.windowId,windows:liveWindows,bounds:q.scope==='application'?undefined:bounds,nodes:[{...${JSON.stringify(node)},value:String(value)}],truncated:false});}
else if(q.method==='screenshot')send({revision:++revision,sampledAt:Date.now(),processId:123,windowId:q.windowId,bounds,windowNumber:q.windowNumber,width:8,height:6,png});
else if(q.method==='status')send({protocol:'hanekawa-computer/28',accessibility:true,screenRecording:true,postEvent:true,listenEvent:true,screenshotSupported:true});
else if(q.method==='list_apps')send([{bundleId:'example.app',name:'Example',processId:123,isRunning:true}]);
else {
  value++;
  const delivery=q.foreground?'fg_physical':q.method==='move'?'bg_post_to_pid':q.method==='paste'?'bg_synthetic_focus':'ax_semantic';
  send({performed:true,observeRequired:true,delivery});
}
});`
  await writeFile(executable, `#!${process.execPath}\n${source}`, { mode: 0o755 })
  const host = new DesktopComputerHost({ executable, platform: 'darwin', laneForSession: options.laneForSession, isTurnRunning: options.isTurnRunning, focusLane: options.focusLane })
  t.after(async () => { await host.dispose(); await rm(root, { recursive: true, force: true }) })
  const run = async (input: ComputerOperation, sessionId = 'chat-1', extra: { turnId?: string; signal?: AbortSignal; timeoutMs?: number; approveApp?: (target: { name: string; bundleId: string; processId?: number }) => Promise<boolean> } = {}) => host.run({ sessionId, input, timeoutMs: 5000, ...extra })
  const events = async (): Promise<Array<{ id: number; pid: number; method: string; index?: number; targetGuard?: unknown; retainClickPath?: boolean; revision?: number; windowId?: string; windowNumber?: number; processId?: number; launchTimeMs?: number; bundleId?: string; enabled?: boolean; foreground?: boolean; activate?: boolean; backgroundOnly?: boolean; startWithinMs?: number; resampleMs?: number; scope?: string; adaptive?: boolean; x?: number; y?: number }>> => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const bind = async (app = 'example.app', sessionId = 'chat-1') => (await run({ operation: 'bind', app }, sessionId)).envelope.data as ComputerState
  return { root, executable, host, run, events, bind }
}
const data = (r: { envelope: { [key: string]: unknown } }) => r.envelope.data as ComputerState

function desktop(t: test.TestContext, host: DesktopComputerHost, initialState = 'active') {
  let state = initialState
  const monitor = Object.assign(new EventEmitter(), { getSystemIdleState: () => state })
  const off = watchComputerDesktop(host, monitor)
  t.after(off)
  return { monitor, off, setState: (next: string) => { state = next } }
}

async function waitForEvent(f: Awaited<ReturnType<typeof fixture>>, method: string) {
  const deadline = Date.now() + 3000
  for (;;) {
    const event = (await f.events()).find(event => event.method === method)
    if (event) return event
    assert.ok(Date.now() < deadline, `helper reached ${method}`)
    await sleep(5)
  }
}

nativeTest('lock cancels active and queued calls, then restores original bindings after a stubborn helper exits', async t => {
  const f = await fixture(t, { prelude: "process.on('SIGTERM',()=>{});", hooks: "if(q.method==='click'){await new Promise(r=>setTimeout(r,30000));return;}" })
  const { monitor } = desktop(t, f.host)
  const first = await f.bind()
  const other = await f.bind('other', 'chat-2')
  // Replay a notification from the original generation after unlock. Its
  // appId survives the transition, but it no longer owns the binding.
  const oldDisconnect = f.host['bindings'].get(first.appId)!.client['onDisconnect']
  const [actionPid, idlePid] = (await f.events()).filter(event => event.method === 'bind').map(event => event.pid)
  const running = assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { code: 'DESKTOP_LOCKED_PAUSED', delivery: 'unknown' })
  await waitForEvent(f, 'click')
  const queued = assert.rejects(f.run({ operation: 'click', appId: other.appId, ref: `${other.snapshotId}:e0` }, 'chat-2'), { code: 'DESKTOP_LOCKED_PAUSED', delivery: 'not_delivered' })
  const queuedBind = assert.rejects(f.bind('third', 'chat-3'), { code: 'DESKTOP_LOCKED_PAUSED', delivery: 'not_delivered' })
  monitor.emit('lock-screen')
  assert.deepEqual(f.host.listActiveBindings().map(b => [b.appId, b.pausedReason, b.executing, b.active]), [
    [first.appId, 'locked', false, false], [other.appId, 'locked', false, false],
  ])
  await f.host.reapClosedSessions()
  await Promise.all([running, queued, queuedBind])
  await assert.rejects(f.run({ operation: 'list_apps' }), { code: 'DESKTOP_LOCKED_PAUSED', delivery: 'not_delivered' })
  monitor.emit('unlock-screen')
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
  assert.throws(() => process.kill(actionPid!, 0), { code: 'ESRCH' })
  assert.ok(oldDisconnect)
  oldDisconnect()
  const fresh = data(await f.run({ operation: 'get_state', appId: first.appId }))
  const idle = data(await f.run({ operation: 'get_state', appId: other.appId }, 'chat-2'))
  assert.equal(fresh.appId, first.appId)
  assert.notEqual(fresh.windowId, first.windowId, 'a new helper uses new window references')
  assert.ok(fresh.revision > first.revision)
  assert.equal(idle.windowId, other.windowId, 'an idle helper preserves its selected window')
  assert.equal(fresh.mode, 'full')
  assert.equal(idle.mode, 'full')
  const events = await f.events()
  assert.equal(events.filter(e => e.method === 'click').length, 1, 'no replay or queued input')
  assert.equal(events.filter(e => e.method === 'bind').length, 2)
  const restored = events.find(e => e.method === 'resume_binding' && e.bundleId === 'example.app')!
  assert.notEqual(restored.pid, actionPid)
  assert.deepEqual([restored.processId, restored.launchTimeMs, restored.windowNumber], [123, launchTimeMs, 9])
  assert.deepEqual(events.filter(e => e.pid === restored.pid && e.method === 'set_target_window').map(e => [e.enabled, e.windowId]), [[true, fresh.windowId]])
  assert.deepEqual(events.filter(e => e.pid === idlePid).map(e => e.method === 'set_target_window' ? `shield:${e.enabled}` : e.method), [
    'bind', 'list_windows', 'shield:true', 'observe', 'shield:false', 'resume_binding', 'shield:true', 'observe',
  ])
  assert.ok(f.host.listActiveBindings().every(binding => !binding.pausedReason))
})

nativeTest('unlock discards a terminated or replaced process and forgets its approval', async t => {
  const faults = {
    terminated: "fail('PROCESS_CHANGED')",
    pid: 'send({ ...identity, processId: processId()+1 })',
    relaunch: 'send({ ...identity, launchTimeMs: launchTimeMs+1 })',
    bundle: 'send({ ...identity, bundleId: "another.bundle" })',
  }
  for (const [name, fault] of Object.entries(faults)) await t.test(name, async t => {
    const f = await fixture(t, { hooks: `
if(q.method==='resume_binding'){
  const identity={protocol:'hanekawa-computer/28',processId:processId(),bundleId,launchTimeMs,windows,windowId:'w1'};
  ${fault};return;
}` })
    const { monitor } = desktop(t, f.host)
    let approvals = 0
    const bind = () => f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', { approveApp: async () => { approvals++; return true } })
    const first = data(await bind())
    monitor.emit('lock-screen')
    monitor.emit('unlock-screen')
    await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
    assert.deepEqual(f.host.listActiveBindings(), [])
    const events = await f.events()
    assert.deepEqual(events.filter(e => e.method === 'set_target_window').map(e => e.enabled), [true, false])
    assert.throws(() => process.kill(events[0]!.pid, 0), { code: 'ESRCH' })
    assert.notEqual(data(await bind()).appId, first.appId)
    assert.equal(approvals, 2)
  })
})

nativeTest('unlock rejects a replacement helper on the old protocol before resuming observation', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='resume_binding'){
    send({protocol:'hanekawa-computer/27',processId:processId(),bundleId,launchTimeMs,windows,windowId:'w1'});return;
  }` })
  const { monitor } = desktop(t, f.host)
  const first = await f.bind()
  monitor.emit('lock-screen')
  monitor.emit('unlock-screen')
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
  assert.deepEqual(f.host.listActiveBindings(), [])
  assert.equal((await f.events()).at(-1)?.method, 'resume_binding')
})

nativeTest('a disappearing selected window leaves the original app connected for a fresh selection', async t => {
  const f = await fixture(t, { hooks: `
if(q.method==='resume_binding'){
  liveWindows=[{...windows[0],id:'w2',title:'New window'}];
  send({protocol:'hanekawa-computer/28',processId:processId(),bundleId,launchTimeMs,windows:liveWindows});return;
}` })
  const { monitor } = desktop(t, f.host)
  const first = await f.bind()
  monitor.emit('lock-screen')
  monitor.emit('unlock-screen')
  const state = data(await f.run({ operation: 'get_state', appId: first.appId, windowId: first.windowId }))
  assert.equal(state.appId, first.appId)
  assert.equal(state.snapshotId, undefined)
  assert.equal(data(await f.run({ operation: 'get_state', appId: first.appId, windowId: 'w2' })).windowId, 'w2')
  assert.deepEqual((await f.events()).filter(e => e.method === 'set_target_window').map(e => [e.enabled, e.windowId]), [
    [true, 'w1'], [false, undefined], [true, undefined], [true, 'w2'],
  ])
})

for (const event of ['lock-screen', 'suspend'] as const) {
  nativeTest(`${event} cancels an in-progress unlock validation without dispatching queued tool work`, async t => {
    const f = await fixture(t, { hooks: `
if(q.method==='resume_binding'){
  while(!fs.existsSync(log+'.continue'))await new Promise(r=>setTimeout(r,5));
}` })
    const { monitor } = desktop(t, f.host)
    const first = await f.bind()
    monitor.emit('lock-screen')
    monitor.emit('unlock-screen')
    const validation = await waitForEvent(f, 'resume_binding')
    assert.equal(f.host.listActiveBindings()[0]?.pausedReason, 'locked')
    const waiting = assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), {
      code: event === 'suspend' ? 'DESKTOP_UNAVAILABLE' : 'DESKTOP_LOCKED_PAUSED', delivery: 'not_delivered',
    })
    monitor.emit(event)
    await waiting
    await writeFile(join(f.root, 'events.continue'), '')
    if (event === 'lock-screen') {
      monitor.emit('unlock-screen')
      const restored = data(await f.run({ operation: 'get_state', appId: first.appId }))
      assert.equal(restored.appId, first.appId)
      assert.ok(restored.revision > first.revision)
    } else {
      monitor.emit('resume')
      await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
      assert.deepEqual(f.host.listActiveBindings(), [])
    }
    assert.throws(() => process.kill(validation.pid, 0), { code: 'ESRCH' })
    const events = await f.events()
    assert.equal(events.filter(e => e.pid === validation.pid && e.method === 'set_target_window' && e.enabled).length, 1)
    assert.equal(events.filter(e => e.pid === validation.pid && e.method === 'observe').length, 1)
  })
}

nativeTest('lock preserves batch delivery and skips remaining input while keeping the binding', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='focus'){await new Promise(r=>setTimeout(r,30000));return;}" })
  const { monitor } = desktop(t, f.host)
  const first = await f.bind()
  const step = { operation: 'click' as const, appId: first.appId, ref: `${first.snapshotId}:e0` }
  const batch = f.run({ operation: 'batch', appId: first.appId, steps: [step, { ...step, operation: 'focus' }, step] })
  await waitForEvent(f, 'focus')
  monitor.emit('lock-screen')
  const { envelope } = await batch
  assert.deepEqual(envelope.error, {
    code: 'DESKTOP_LOCKED_PAUSED', message: 'The screen is locked. Wait for the user to unlock it, then refresh the app state.',
    disposition: { delivery: 'delivered_unverified' },
  })
  assert.equal((envelope.batch as { skippedSteps: number }).skippedSteps, 1)
  monitor.emit('unlock-screen')
  assert.equal(data(await f.run({ operation: 'get_state', appId: first.appId })).appId, first.appId)
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
})

nativeTest('only a live approved Computer turn prevents display sleep, and lock retains its app approval', async t => {
  let agentTurn = false
  const f = await fixture(t, { isTurnRunning: () => agentTurn })
  const { monitor } = desktop(t, f.host)
  const calls: Array<string | number> = []
  let next = 0
  const power = new PowerSaveController({
    start(type) { calls.push(type); return next++ },
    stop(id) { calls.push(id) },
  }, () => {})
  t.after(() => power.dispose())
  let working = true
  let refresh = () => {}
  power.watch({}, { isActive: () => working, subscribe: listener => { refresh = listener; return () => {} } })
  power.watch(f.host, f.host.displayActivity)
  let approvals = 0
  const bind = (turnId: string) => f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', {
    turnId, approveApp: async () => {
      approvals++
      assert.deepEqual(calls, ['prevent-app-suspension'])
      return true
    },
  })
  const first = data(await bind('diagnostic-turn'))
  assert.deepEqual(calls, ['prevent-app-suspension'])
  agentTurn = true
  await f.run({ operation: 'get_state', appId: first.appId }, 'chat-1', { turnId: 'turn-1' })
  assert.deepEqual(calls, ['prevent-app-suspension', 0, 'prevent-display-sleep'], 'Computer holds display protection between tool calls')
  monitor.emit('lock-screen')
  assert.deepEqual(calls.slice(3), [1, 'prevent-app-suspension'])
  monitor.emit('unlock-screen')
  await f.run({ operation: 'get_state', appId: first.appId }, 'chat-1', { turnId: 'turn-1' })
  assert.deepEqual(calls.slice(5), [2, 'prevent-display-sleep'])
  agentTurn = false
  f.host.turnEnded('chat-1')
  assert.deepEqual(calls.slice(7), [3, 'prevent-app-suspension'])
  assert.equal(f.host.listActiveBindings()[0]?.appId, first.appId)
  agentTurn = true
  await f.run({ operation: 'release', appId: first.appId }, 'chat-1', { turnId: 'turn-2' })
  assert.notEqual(data(await bind('turn-2')).appId, first.appId)
  assert.equal(approvals, 1)
  working = false
  refresh()
  f.host.turnEnded('chat-1')
  assert.equal(typeof calls.at(-1), 'number')
  assert.equal(f.host.displayActivity.isActive(), false)
})

nativeTest('suspending during post-action observation preserves acknowledged delivery', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='observe' && value>0){await new Promise(r=>setTimeout(r,30000));return;}" })
  const { monitor } = desktop(t, f.host)
  const first = await f.bind()
  const running = assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { code: 'DESKTOP_UNAVAILABLE', delivery: 'delivered_unverified' })
  const end = Date.now() + 3000
  while ((await f.events()).filter(e => e.method === 'observe').length < 2) {
    assert.ok(Date.now() < end, 'post-action observation started')
    await sleep(5)
  }
  monitor.emit('suspend')
  await running
  monitor.emit('resume')
  await f.run({ operation: 'status' })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
})

nativeTest('startup lock and sleep are independent; resuming alone cannot unlock desktop input', async t => {
  const f = await fixture(t)
  const { monitor, off, setState } = desktop(t, f.host, 'locked')
  await assert.rejects(f.bind(), { code: 'DESKTOP_LOCKED_PAUSED', delivery: 'not_delivered' })
  await assert.rejects(readFile(join(f.root, 'events')), { code: 'ENOENT' }, 'blocked desktop never spawns helper')
  monitor.emit('suspend')
  monitor.emit('resume')
  await assert.rejects(f.bind(), { code: 'DESKTOP_LOCKED_PAUSED' })
  setState('active')
  monitor.emit('unlock-screen')
  const first = await f.bind()
  monitor.emit('suspend')
  monitor.emit('unlock-screen')
  await assert.rejects(f.bind(), { code: 'DESKTOP_UNAVAILABLE' })
  monitor.emit('resume')
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
  await f.bind()
  off()
  assert.deepEqual(monitor.eventNames(), [], 'teardown removes all lifecycle listeners')
  monitor.emit('lock-screen')
  assert.equal((await f.run({ operation: 'status' })).envelope.ok, true)
})

nativeTest('resume rechecks screen lock and preserves a known lock when the OS state is unknown', async t => {
  const f = await fixture(t)
  const { monitor, setState } = desktop(t, f.host)
  await f.bind()
  monitor.emit('suspend')
  setState('locked')
  monitor.emit('resume')
  await assert.rejects(f.bind(), { code: 'DESKTOP_LOCKED_PAUSED' }, 'lock event can arrive while Electron is asleep')
  setState('unknown')
  monitor.emit('resume')
  await assert.rejects(f.bind(), { code: 'DESKTOP_LOCKED_PAUSED' }, 'unknown does not override a known lock')
  setState('active')
  monitor.emit('resume')
  await f.bind()
})

nativeTest('helper failure during input drops the binding, rejects queued old calls and never replays', async t => {
  const faults = {
    crash: "process.kill(process.pid,'SIGKILL')",
    eof: "process.stdout.end();setInterval(()=>{},1000)",
    malformed: "process.stdout.write('{invalid\\n')",
  }
  for (const [name, fault] of Object.entries(faults)) await t.test(name, async t => {
    const f = await fixture(t, { hooks: `if(q.method==='click'){${fault};return;}` })
    const first = await f.bind()
    const pid = (await f.events())[0]!.pid
    const action = { operation: 'click' as const, appId: first.appId, ref: `${first.snapshotId}:e0` }
    let removals = 0
    const unsubscribe = f.host.onStateChange(() => { if (!f.host.listActiveBindings().length) removals++ })
    await Promise.all([
      assert.rejects(f.run(action), { code: 'DRIVER_LOST', delivery: 'unknown' }),
      assert.rejects(f.run(action), { code: 'SESSION_CLOSED', delivery: 'not_delivered' }),
    ])
    unsubscribe()
    assert.equal(removals, 1, 'disconnect and RPC failure share one teardown')
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
    const fresh = await f.bind('example.app', 'chat-2')
    assert.notEqual(fresh.appId, first.appId)
  })
})

nativeTest('helper startup failure settles without delivery and host disposal does not hang', async () => {
  const host = new DesktopComputerHost({ executable: '/does/not/exist/hanekawa-computer', platform: 'darwin' })
  try {
    await assert.rejects(host.run({ sessionId: 'startup', input: { operation: 'status' }, timeoutMs: 1000 }), { code: 'DRIVER_LOST', delivery: 'not_delivered' })
  } finally { await host.dispose() }
})

const idleInputExit = `
if(q.method==='observe' && bundleId==='example.app'){
  const timer=setInterval(()=>{if(fs.existsSync(log+'.exit'))process.exit(0)},5);
  timer.unref();
}`

nativeTest('idle input EOF retires the preview and display hold without another desktop call', async t => {
  const f = await fixture(t, { isTurnRunning: () => true, prelude: 'let streamId;', hooks: idleInputExit + `
if(q.method==='set_preview'){
  if(q.enabled){
    streamId=q.streamId;
    process.once('SIGTERM',()=>{
      fs.appendFileSync(log,JSON.stringify({method:'capture_stopped',pid:process.pid})+'\\n');
      process.exit(0);
    });
  }
  // The second frame races the stop acknowledgement on the old stream.
  process.stdout.write(JSON.stringify({event:'preview_frame',streamId,width:8,height:6,jpeg:q.enabled?'AAAA':'BBBB'})+'\\n');
}` })
  const calls: Array<string | number> = []
  const power = new PowerSaveController({
    start(type) { calls.push(type); return 7 },
    stop(id) { calls.push(id) },
  }, () => {})
  t.after(() => power.dispose())
  power.watch(f.host, f.host.displayActivity)
  const frames: string[] = []
  f.host.onPreview(event => { if (event.type === 'computer-preview-frame') frames.push(event.jpeg) })
  let approvals = 0
  const bind = () => f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', {
    turnId: 'one', approveApp: async () => { approvals++; return true },
  })
  const { appId } = data(await bind())
  f.host.setPreviewSurface('chat-1')
  f.host.setPreviewVisible(true)
  await f.host.setPreviewByUser(appId, true)
  assert.equal(f.host.hasApprovedBinding('chat-1', appId), true)
  assert.deepEqual(calls, ['prevent-display-sleep'])
  assert.deepEqual(frames, ['AAAA'])
  const states: string[][] = []
  const unsubscribe = f.host.onStateChange(() => states.push(f.host.listActiveBindings().map(b => b.appId)))
  await writeFile(join(f.root, 'events.exit'), '')
  const capture = await waitForEvent(f, 'capture_stopped')
  unsubscribe()
  assert.deepEqual(states, [[]])
  assert.equal(f.host.hasApprovedBinding('chat-1', appId), false)
  assert.deepEqual(calls, ['prevent-display-sleep', 7])
  assert.deepEqual(frames, ['AAAA'], 'the final stale frame was discarded')
  assert.deepEqual((await f.events()).filter(e => e.pid === capture.pid && e.method === 'set_preview').map(e => e.enabled), [true, false])
  await rm(join(f.root, 'events.exit'))
  assert.notEqual(data(await bind()).appId, appId)
  assert.equal(approvals, 1, 'transport loss does not revoke per-session app consent')
})

nativeTest('idle input loss releases only its own lease and leaves the other app usable', { timeout: 8000 }, async t => {
  const f = await fixture(t, { hooks: idleInputExit })
  const first = await f.bind()
  const pid = (await f.events())[0]!.pid
  const other = await f.bind('other')
  const removed = deferred<void>()
  const unsubscribe = f.host.onStateChange(() => {
    if (!f.host.listActiveBindings().some(b => b.appId === first.appId)) removed.resolve()
  })
  await writeFile(join(f.root, 'events.exit'), '')
  await removed.promise
  unsubscribe()
  assert.deepEqual(f.host.listActiveBindings().map(b => b.appId), [other.appId])
  await rm(join(f.root, 'events.exit'))
  assert.equal(data(await f.run({ operation: 'get_state', appId: other.appId })).appId, other.appId)
  const next = await f.bind('example.app', 'chat-2')
  assert.notEqual(next.appId, first.appId)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
})

nativeTest('revoked permissions close the helper, reject queued old calls and release the app lease', async t => {
  for (const method of ['observe', 'screenshot', 'click', 'observe_with_screenshot']) await t.test(method, async t => {
    const f = await fixture(t, { hooks: `if(q.method===${JSON.stringify(method)} && fs.existsSync(log+'.revoked')){await new Promise(r=>setTimeout(r,30));fail('PERMISSION_REQUIRED');return;}` })
    const first = await f.bind()
    const pid = (await f.events())[0]!.pid
    const before = (await f.events()).length
    await writeFile(join(f.root, 'events.revoked'), '')
    const input: ComputerOperation = method === 'click' ? { operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }
      : method === 'screenshot' ? { operation: 'screenshot', appId: first.appId }
      : { operation: 'get_state', appId: first.appId, ...(method === 'observe_with_screenshot' ? { includeScreenshot: true } : {}) }
    await Promise.all([
      assert.rejects(f.run(input), { code: 'PERMISSION_REQUIRED', delivery: 'not_delivered' }),
      assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED', delivery: 'not_delivered' }),
    ])
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    assert.equal((await f.events()).slice(before).filter(e => e.method === method).length, 1)
    await rm(join(f.root, 'events.revoked'))
    const fresh = await f.bind('example.app', 'chat-2')
    assert.notEqual(fresh.appId, first.appId)
    assert.equal(fresh.mode, 'full')
  })
})

nativeTest('permissions lost after action delivery preserve the receipt and do not replay input', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='observe' && value>0){fail('PERMISSION_REQUIRED');return;}" })
  const first = await f.bind()
  const pid = (await f.events())[0]!.pid
  await Promise.all([
    assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { code: 'PERMISSION_REQUIRED', delivery: 'delivered_unverified' }),
    assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED', delivery: 'not_delivered' }),
  ])
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  const fresh = await f.bind('example.app', 'chat-2')
  assert.notEqual(fresh.appId, first.appId)
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
})

nativeTest('an editor closing between post-action window listing and observation keeps its delivery receipt', async t => {
  const f = await fixture(t, { prelude: 'let closed=false;', hooks: `
if(q.method==='observe' && value>0){closed=true;fail('WINDOW_CHANGED');return;}
if(q.method==='list_windows' && closed){send([]);return;}` })
  const first = await f.bind()
  const after = data(await f.run({ operation: 'press_key', appId: first.appId, snapshotId: first.snapshotId, key: 'return' }))
  assert.deepEqual(after.action, { performed: true, delivery: 'delivered_unverified', verified: false, effect: { status: 'unobservable' } })
  assert.equal(after.wait?.status, 'unsupported')
  assert.equal(after.snapshotId, undefined, 'closed editor cannot authorize subsequent input')
  assert.equal(after.windowId, undefined)
  await assert.rejects(f.run({ operation: 'type_text', appId: first.appId, snapshotId: first.snapshotId, text: 'must not be sent' }), { code: 'STALE_SNAPSHOT' })
  await f.run({ operation: 'release', appId: first.appId })
  const events = await f.events()
  assert.equal(events.filter(e => e.method === 'press_key').length, 1)
  assert.equal(events.filter(e => e.method === 'type_text').length, 0)
})

nativeTest('a surviving window change preserves the appId and starts a new full snapshot', async t => {
  const f = await fixture(t, { prelude: 'let changed=false;', hooks: "if(q.method==='observe' && value>0 && !changed){changed=true;fail('WINDOW_CHANGED');return;}" })
  const first = await f.bind()
  await assert.rejects(f.run({ operation: 'press_key', appId: first.appId, snapshotId: first.snapshotId, key: 'return' }), { code: 'WINDOW_CHANGED', delivery: 'delivered_unverified' })
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
  const fresh = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.equal(fresh.appId, first.appId)
  assert.equal(fresh.mode, 'full')
  assert.notEqual(fresh.snapshotId, first.snapshotId)
  assert.equal((await f.events()).filter(e => e.method === 'press_key').length, 1)
  assert.equal(new Set((await f.events()).map(event => event.pid)).size, 1)
})

nativeTest('top-level AX surface roles reach the caller without being inferred from titles', async t => {
  const f = await fixture(t, { windows: [{ ...windows[0], role: 'AXTextField', title: '' }] })
  const first = await f.bind()
  const response = await f.run({ operation: 'get_state', appId: first.appId })
  assert.deepEqual((response.envelope.data as { windows: unknown }).windows, [{ ...windows[0], role: 'AXTextField', title: '' }])
})

nativeTest('a temporarily unreadable surface role does not discard an acknowledged action', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe' && value>0)liveWindows=[...windows,{id:'w2',title:'',role:'',bounds}];` })
  const first = await f.bind()
  const after = await f.run({ operation: 'press_key', appId: first.appId, snapshotId: first.snapshotId, key: 'return' })
  assert.deepEqual(data(after).action, { performed: true, delivery: 'delivered_unverified', verified: false, effect: { status: 'unobservable' } })
  assert.equal((await f.events()).filter(e => e.method === 'press_key').length, 1)
})

nativeTest('a process failure during closure confirmation never becomes a successful action result', async t => {
  const f = await fixture(t, { prelude: 'let changed=false;', hooks: `
if(q.method==='observe' && value>0){changed=true;fail('WINDOW_CHANGED');return;}
if(q.method==='list_windows' && changed){fail('PROCESS_CHANGED');return;}` })
  const first = await f.bind()
  await assert.rejects(f.run({ operation: 'press_key', appId: first.appId, snapshotId: first.snapshotId, key: 'return' }), { code: 'PROCESS_CHANGED', delivery: 'delivered_unverified' })
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
  assert.equal((await f.events()).filter(e => e.method === 'press_key').length, 1)
})

nativeTest('resume without a suspend event still invalidates idle bindings and leases', async t => {
  const f = await fixture(t)
  const { monitor } = desktop(t, f.host)
  const first = await f.bind()
  const pid = (await f.events())[0]!.pid
  monitor.emit('resume')
  const next = await f.bind('example.app', 'chat-2')
  assert.notEqual(next.appId, first.appId)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { code: 'SESSION_CLOSED' })
})

nativeTest('keyboard focus changes preserve partial delivery and stop queued old input', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='type_text'){await new Promise(r=>setTimeout(r,50));fail('WINDOW_CHANGED','unknown');return;}" })
  const first = await f.bind()
  const input = { operation: 'type_text' as const, appId: first.appId, snapshotId: first.snapshotId, text: '中文😀' }
  const results = await Promise.allSettled([f.run(input), f.run(input)])
  assert.equal(results[0]!.status, 'rejected')
  assert.equal(results[1]!.status, 'rejected')
  if (results[0]!.status === 'rejected') {
    assert.equal(results[0]!.reason.code, 'WINDOW_CHANGED')
    assert.equal(results[0]!.reason.delivery, 'unknown')
  }
  if (results[1]!.status === 'rejected') assert.equal(results[1]!.reason.code, 'STALE_SNAPSHOT')
  assert.equal((await f.events()).filter(event => event.method === 'type_text').length, 1)
  const fresh = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.equal(fresh.appId, first.appId)
  assert.notEqual(fresh.snapshotId, first.snapshotId)
})

nativeTest('app binding persists, a shorter full refresh seeds the next diff, and old refs never replay', async t => {
  const f = await fixture(t)
  const first = await f.bind()
  assert.match(first.text, /增加 😀/)
  const next = data(await f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }))
  assert.equal(next.mode, 'full')
  assert.equal(next.baseRevision, null)
  assert.match(next.text, /value="1"/)
  assert.notEqual(next.snapshotId, first.snapshotId)
  assert.deepEqual(next.action, { performed: true, delivery: 'delivered_unverified', verified: false, effect: { status: 'unobservable' } })
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${next.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' }, 'failed attempt consumed current snapshot too')
  const fresh = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.equal(fresh.baseRevision, next.revision)
  assert.match(fresh.text, /No AX tree changes/)
  await f.run({ operation: 'click', appId: first.appId, ref: `${fresh.snapshotId}:e0` })
  const events = await f.events()
  assert.equal(new Set(events.map(e => e.pid)).size, 1, 'one persistent helper')
  assert.equal(events.filter(e => e.method === 'click').length, 2)
})
nativeTest('bindings cannot cross chats; app lease releases without quitting target', async t => {
  const f = await fixture(t)
  const first = await f.bind()
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }, 'chat-2'), { code: 'SESSION_CLOSED' })
  await assert.rejects(f.bind('example.app', 'chat-2'), { code: 'TARGET_BUSY' })
  const rebound = await f.bind()
  assert.equal(first.appId, rebound.appId)
  const released = await f.run({ operation: 'release', appId: first.appId })
  assert.deepEqual(released.envelope.data, { appId: first.appId, app: 'Example', released: true })
  await f.bind('example.app', 'chat-2')
  assert.ok(!(await f.events()).some(e => e.method.includes('quit')))
})
nativeTest('pinned window reads and post-action samples each use a single observe request', async t => {
  const f = await fixture(t)
  const { appId } = await f.bind()
  const before = (await f.events()).length
  const state = data(await f.run({ operation: 'get_state', appId }))
  await f.run({ operation: 'click', appId, ref: state.snapshotId + ':e0' })
  const events = (await f.events()).slice(before)
  assert.deepEqual(events.slice(0, 2).map(e => e.method), ['observe', 'click'])
  assert.ok(events.length > 2)
  assert.ok(events.slice(2).every(e => e.method === 'observe' && e.windowId === 'w1'))
})

nativeTest('a closed pin returns the surviving catalogue without observing the other window', async t => {
  const f = await fixture(t, { windows: [{ ...windows[0], current: true }, { ...windows[0], id: 'w2' }],
    hooks: `if(q.method==='observe' && revision && q.windowId==='w1'){
      liveWindows=windows.slice(1);fail('WINDOW_CHANGED');return;
    }` })
  const { appId, snapshotId } = await f.bind()
  const before = (await f.events()).length
  const state = data(await f.run({ operation: 'get_state', appId }))
  assert.equal(state.snapshotId, undefined)
  assert.equal(state.windowId, undefined)
  assert.deepEqual((state as ComputerState & { windows: unknown }).windows, [{ ...windows[0], id: 'w2' }])
  assert.deepEqual((await f.events()).slice(before).map(e => [e.method, e.windowId]),
    [['observe', 'w1'], ['list_windows', undefined], ['set_target_window', undefined]])
  await assert.rejects(f.run({ operation: 'click', appId, ref: snapshotId + ':e0' }), { code: 'STALE_SNAPSHOT' })
  assert.equal(data(await f.run({ operation: 'get_state', appId })).snapshotId, undefined)
  assert.equal(data(await f.run({ operation: 'get_state', appId, windowId: 'w2' })).windowId, 'w2')
})

nativeTest('bind reads the current window and keeps the selection when focus moves', async t => {
  const f = await fixture(t, {
    windows: [...windows, { ...windows[0], id: 'w2', title: 'Second', current: true }],
    hooks: `if(q.method==='observe' && revision>0) liveWindows=windows.map((w,i)=>({...w,current:i===0?true:undefined}));`,
  })
  const first = await f.bind()
  assert.equal(first.windowId, 'w2')
  assert.ok(first.snapshotId)
  assert.equal(data(await f.run({ operation: 'get_state', appId: first.appId })).windowId, 'w2')
  assert.equal(data(await f.run({ operation: 'get_state', appId: first.appId, windowId: 'w1' })).windowId, 'w1')
  assert.deepEqual((await f.events()).filter(e => e.method === 'observe').map(e => e.windowId), ['w2', 'w2', 'w1'])
})
nativeTest('multiple windows without a current window require explicit selection and retain it across observations', async t => {
  const f = await fixture(t, { windows: [...windows, { ...windows[0], id: 'w2', title: 'Second' }] })
  const first = await f.bind()
  assert.equal(first.snapshotId, undefined)
  const selected = data(await f.run({ operation: 'get_state', appId: first.appId, windowId: 'w2' }))
  assert.match(selected.snapshotId, /^s/)
  assert.equal((await f.run({ operation: 'get_state', appId: first.appId })).envelope.ok, true)
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${selected.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
})
nativeTest('web context survives nested rootRef reads without leaking to sibling native controls', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe'){
    const base={...${JSON.stringify(node)},windowId:'w1',label:'',value:'',actions:['AXShowMenu','AXScrollToVisible']};
    const group={...base,role:'AXGroup',preserve:true};
    const link={...base,role:'AXLink',label:'Item',actions:['AXPress'],writableAttributes:['AXFocused']};
    const tree=q.rootIndex===undefined
      ? [[0,'AXWindow'],[1,'AXWebArea'],[2,group],[3,group],[4,link],[1,link]]
      : q.rootIndex===2 ? [[0,group],[1,group],[2,link]] : [[0,group],[1,link]];
    const nodes=tree.map(([depth,item],index)=>({...base,...(typeof item==='string'?{role:item}:item),depth,index,identity:'n'+(index+1)}));
    send({revision:++revision,sampledAt:Date.now(),scope:'window',processId:123,windowId:q.windowId,windows,bounds,nodes,truncated:false});return;
  }` })
  const first = await f.bind()
  assert.match(first.text, /e5 link\+ .*bounds=/)
  const expand = async (state: ComputerState, index: number) => data(await f.run({
    operation: 'get_state', appId: first.appId, rootRef: `${state.snapshotId}:e${index}`,
  }))
  assert.match(first.text, /e2 group\*/)
  const branch = await expand(first, 2)
  assert.match(branch.text, /e1 group\*/)
  const nested = await expand(branch, 1)
  for (const state of [branch, nested]) {
    assert.match(state.text, /e0 group\* windowId=w1/)
    assert.match(state.text, /link\+ "Item"/)
    assert.doesNotMatch(state.text, /bounds=|writable=AXFocused/)
  }
  const refreshed = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.match((await expand(refreshed, 5)).text, /link\+ .*bounds=/)
})
nativeTest('subtree observation validates the current root and forces a full tree', async t => {
  const f = await fixture(t)
  const first = await f.bind()
  const subtree = data(await f.run({ operation: 'get_state', appId: first.appId, rootRef: `${first.snapshotId}:e0` }))
  assert.match(subtree.text, /Full AX tree/)
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId, rootRef: `${first.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
})
nativeTest('screenshot invalidates AX refs, returns bounded bytes and only pixel metadata in envelope', async t => {
  const f = await fixture(t)
  const first = await f.bind()
  const shot = await f.run({ operation: 'screenshot', appId: first.appId })
  assert.ok(shot.image?.bytes.length)
  assert.doesNotMatch(JSON.stringify(shot.envelope), /png|base64/)
  const s = data(shot)
  await f.run({ operation: 'click_at', appId: first.appId, snapshotId: s.snapshotId, x: 10, y: 20 })
  await f.run({ operation: 'screenshot', appId: first.appId })
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
})
nativeTest('failure after delivered input preserves unknown outcome and never repeats input', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='observe' && value>0){fail('NATIVE_ERROR','unknown');return;}" })
  const first = await f.bind()
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { delivery: 'delivered_unverified' })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
})
nativeTest('identity loss during a multi-click preserves partial delivery, retires the binding and never retries', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='click_at'){fail('PROCESS_CHANGED','unknown');return;}" })
  const { appId, snapshotId } = await f.bind()
  await assert.rejects(f.run({ operation: 'click_at', appId, snapshotId, x: 10, y: 20, clickCount: 3 }),
    { code: 'PROCESS_CHANGED', delivery: 'unknown' })
  await assert.rejects(f.run({ operation: 'get_state', appId }), { code: 'SESSION_CLOSED' })
  const fresh = await f.bind('example.app', 'chat-2')
  assert.notEqual(fresh.appId, appId)
  assert.equal((await f.events()).filter(event => event.method === 'click_at').length, 1)
})
nativeTest('cancelling post-action observation preserves the acknowledged delivery receipt', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='observe' && value>0){await new Promise(r=>setTimeout(r,30000));return;}" })
  const first = await f.bind()
  const abort = new AbortController()
  const running = f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }, 'chat-1', { signal: abort.signal })
  const rejected = assert.rejects(running, { code: 'ABORTED', delivery: 'delivered_unverified' })
  const end = Date.now() + 2000
  while ((await f.events()).filter(e => e.method === 'observe').length < 2) {
    assert.ok(Date.now() < end, 'post-action observation started')
    await sleep(5)
  }
  abort.abort()
  await rejected
  await f.run({ operation: 'list_apps' })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
})
nativeTest('post-action observation timeout preserves the acknowledged delivery receipt', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='observe' && value>0){await new Promise(r=>setTimeout(r,30000));return;}" })
  const first = await f.bind()
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }, 'chat-1', { timeoutMs: 1000 }),
    { code: 'ETIMEDOUT', delivery: 'delivered_unverified' })
  await f.run({ operation: 'list_apps' })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
})
nativeTest('invalid native schema tears down the binding rather than trusting partial data', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='observe' && value>0){send({revision:2,nodes:[]});return;}" })
  const first = await f.bind()
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { code: 'DRIVER_LOST', delivery: 'delivered_unverified' })
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
})
nativeTest('global queue includes waiting deadline and cancelling a waiter never overtakes active input', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='status')await new Promise(r=>setTimeout(r,200));" })
  const first = f.run({ operation: 'status' })
  await assert.rejects(f.run({ operation: 'list_apps' }, 'chat-1', { timeoutMs: 30 }), { code: 'ETIMEDOUT', delivery: 'not_delivered' })
  const third = f.run({ operation: 'list_apps' })
  await Promise.all([first, third])
  assert.deepEqual((await f.events()).map(e => e.method), ['status', 'list_apps'])
})
nativeTest('active cancellation kills even a stubborn helper before the next desktop call', async t => {
  const f = await fixture(t, { prelude: "process.on('SIGTERM',()=>{});", hooks: "if(q.method==='click'){await new Promise(r=>setTimeout(r,30000));return;}" })
  const first = await f.bind()
  const abort = new AbortController()
  const running = f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }, 'chat-1', { signal: abort.signal })
  const rejected = assert.rejects(running, { code: 'ABORTED', delivery: 'unknown' })
  while (!(await f.events()).some(e => e.method === 'click')) await sleep(5)
  abort.abort()
  await rejected
  await f.run({ operation: 'list_apps' })
  const event = (await f.events()).find(e => e.method === 'click')!
  assert.throws(() => process.kill(event.pid, 0), { code: 'ESRCH' })
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
})
nativeTest('lane teardown kills all owned helpers and late requests cannot resurrect them', async t => {
  let alive = true
  const f = await fixture(t, { laneForSession: () => alive ? 'lane-1' : undefined })
  const first = await f.bind()
  alive = false; f.host.closeLane('lane-1')
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
  await f.host.dispose()
  const pid = (await f.events())[0]!.pid
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})
nativeTest('an idle helper fully exits before a released app is bound by another chat', async t => {
  const f = await fixture(t, { prelude: "process.on('SIGTERM',()=>{});" })
  await f.bind()
  const pid = (await f.events())[0]!.pid
  f.host.closeLane('chat-1')
  await f.bind('example.app', 'chat-2')
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

nativeTest('session switch reaps an old lease while keeping the lane alive', async t => {
  let activeSession = 'chat-1'
  const f = await fixture(t, { laneForSession: sessionId => sessionId === activeSession ? 'lane-1' : undefined })
  const first = await f.bind()
  activeSession = 'chat-2'
  await f.host.reapClosedSessions()
  const second = await f.bind('example.app', 'chat-2')
  assert.notEqual(first.appId, second.appId)
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }, 'chat-2'), { code: 'SESSION_CLOSED' })
})

nativeTest('native transport rejects bad IDs, malformed envelopes, EOF and invalid UTF-8', async t => {
  for (const output of ["process.stdout.write('{bad\\n')", "send=1", "process.stdout.write(JSON.stringify({id:999,result:{}})+'\\n')", "process.stdout.write(Buffer.from([0xff,10]))", "process.exit(0)"]) {
    const f = await fixture(t, { hooks: output === 'send=1' ? "process.stdout.write(JSON.stringify({id:q.id,result:{},error:{}})+'\\n');return;" : `${output};return;` })
    const client = new ComputerClient(f.executable)
    try { await assert.rejects(client.request('status', {}, AbortSignal.timeout(2000))) }
    finally { await client.close() }
  }
})
nativeTest('intentional transport close is idempotent and never reports a disconnect', async t => {
  const f = await fixture(t)
  let disconnects = 0
  const client = new ComputerClient(f.executable, undefined, undefined, () => { disconnects++ })
  try { await client.request('status', {}, AbortSignal.timeout(2000)) }
  finally { await Promise.all([client.close(), client.close()]) }
  assert.equal(disconnects, 0)
})
nativeTest('transport decodes a multibyte code point split across pipe reads', async t => {
  const f = await fixture(t, { hooks: `const bytes=Buffer.from(JSON.stringify({id:q.id,result:{text:'汉😀'}})+'\\n');
const at=bytes.indexOf(Buffer.from('汉'));
process.stdout.write(bytes.subarray(0,at+1));
setTimeout(()=>process.stdout.write(bytes.subarray(at+1)),20);return;` })
  const client = new ComputerClient(f.executable)
  try { assert.deepEqual(await client.request('status', {}, AbortSignal.timeout(2000)), { text: '汉😀' }) }
  finally { await client.close() }
})

nativeTest('a truncated text tree cannot become an empty complete diff on the next read', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe') {
const nodes=Array.from({length:300},(_,index)=>({...${JSON.stringify(node)},index,identity:'n'+(index+1),label:'A'.repeat(100)}));
send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:123,windowId:q.windowId,windows,bounds,nodes,truncated:false});return;
}` })
  const first = await f.bind()
  assert.match(first.text, /Output truncated/)
  assert.deepEqual(first.truncationReasons, ['output_budget'])
  assert.match(first.nextRead!, /read_page.*nextCursor.*before refreshing.*rootRef, not scrolling/)
  const next = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.equal(next.complete, false)
  assert.match(next.text, /Partial AX tree/)
  assert.doesNotMatch(next.text, /No AX tree changes/)
})

nativeTest('native truncation preserves possible branch boundaries and cannot seed the next diff', async t => {
  const nodes = [
    { ...node, role: 'AXWindow', actions: [] },
    { ...node, index: 1, identity: 'n2', depth: 1, role: 'AXGroup', label: '', value: '', actions: [] },
    { ...node, index: 2, identity: 'n3', depth: 2 },
  ]
  const f = await fixture(t, { hooks: `if(q.method==='observe') {
send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:123,windowId:q.windowId,windows,bounds:q.scope==='application'?undefined:bounds,nodes:${JSON.stringify(nodes)},truncated:revision===1,nativeReasons:revision===1?['native_unknown']:undefined});return;
}` })
  const first = data(await f.run({ operation: 'bind', app: 'example.app' }))
  assert.equal(first.complete, false)
  assert.deepEqual(first.truncationReasons, ['native_unknown'])
  assert.match(first.text, /e1 group\n\t\te2 button/)
  const next = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.equal(next.complete, true)
  assert.doesNotMatch(next.text, /e1 group/)
  assert.match(next.text, /\n\te2 button/)
  assert.match(next.text, /Full AX tree/)
  assert.match(next.text, /增加 😀/)
  assert.doesNotMatch(next.text, /No AX tree changes/)
  const unchanged = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.match(unchanged.text, /No AX tree changes/)
})

nativeTest('returning from a subtree to the window starts a full observation', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe') {
const nodes=q.rootIndex===undefined
  ? [{...${JSON.stringify(node)},role:'AXWindow',label:'Window'}, {...${JSON.stringify(node)},index:1,identity:'n2',depth:1,label:'Sibling'}, {...${JSON.stringify(node)},index:2,identity:'n3',depth:1}]
  : [${JSON.stringify(node)}];
send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:123,windowId:q.windowId,windows,bounds,nodes,truncated:false});return;
}` })
  const first = await f.bind()
  const subtree = data(await f.run({ operation: 'get_state', appId: first.appId, rootRef: `${first.snapshotId}:e2` }))
  assert.match(subtree.text, /Full AX tree/)
  assert.doesNotMatch(subtree.text, /Sibling/)
  const next = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.match(next.text, /Full AX tree/)
  assert.match(next.text, /Sibling/)
  assert.match(next.text, /增加 😀/)
  assert.doesNotMatch(next.text, /No AX tree changes/)
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${subtree.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
})

nativeTest('native truncation never reports omitted nodes as removed', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe') {
const nodes=revision===0 ? [${JSON.stringify(node)}, {...${JSON.stringify(node)},index:1,identity:'n2',label:'Still present outside the read budget'}] : [${JSON.stringify(node)}];
send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:123,windowId:q.windowId,windows,bounds,nodes,truncated:revision>1,nativeReasons:revision>1?['time_limit']:undefined});return;
}` })
  const first = await f.bind()
  assert.match(first.text, /Still present outside the read budget/)
  const next = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.equal(next.complete, false)
  assert.match(next.text, /Partial AX tree/)
  assert.doesNotMatch(next.text, /- e1|No AX tree changes/)
})

nativeTest('delayed conditions use fresh samples while intermediate reads preserve the published diff baseline', async t => {
  const unchanged = { ...node, identity: 'n2', index: 1, label: 'Cancel' }
  const f = await fixture(t, { prelude: 'let readyAt=Infinity;', hooks: `
if(q.method==='click')readyAt=Date.now()+650;
if(q.method==='observe'){send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:123,windowId:q.windowId,windows,bounds:q.scope==='application'?undefined:bounds,nodes:[{...${JSON.stringify(node)},value:!value?'0':Date.now()>=readyAt?'ready':'pending'},${JSON.stringify(unchanged)}],truncated:false});return;}` })
  const first = await f.bind()
  assert.equal(first.mode, 'full')
  assert.equal(first.baseRevision, null)
  const action = data(await f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }))
  assert.equal(action.wait?.status, 'settled', 'a quiet AX tree can still have a pending business update')
  assert.match(action.text, /value="pending"/)
  assert.equal(action.baseRevision, first.revision)
  assert.ok(action.revision > first.revision + 1, 'intermediate samples advance native revisions but are not published baselines')
  const result = data(await f.run({ operation: 'wait_for', appId: first.appId, waitMs: 2000,
    condition: { kind: 'element', state: 'present', valueIncludes: 'ready' } }))
  assert.equal(result.wait?.status, 'matched')
  assert.match(result.text, /~ .*value="ready"/)
  assert.equal(result.baseRevision, action.revision)
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${action.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
})

nativeTest('local condition timeout retains the final usable snapshot and does not lose intermediate changes', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe'){send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:123,windowId:q.windowId,windows,bounds:q.scope==='application'?undefined:bounds,nodes:[{...${JSON.stringify(node)},value:String(revision)}],truncated:false});return;}` })
  const first = await f.bind()
  const result = data(await f.run({ operation: 'wait_for', appId: first.appId, waitMs: 350,
    condition: { kind: 'element', state: 'present', labelIncludes: 'never appears' } }))
  assert.equal(result.wait?.status, 'timed_out')
  assert.equal(result.complete, true)
  assert.equal(result.mode, 'full')
  assert.equal(result.baseRevision, null)
  assert.ok(result.revision > first.revision)
  assert.ok(result.text.includes(`value="${result.revision}"`))
  assert.notEqual(result.snapshotId, first.snapshotId)
  await f.run({ operation: 'click', appId: first.appId, ref: `${result.snapshotId}:e0` })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
})

nativeTest('continuously changing AX state exhausts settling without replaying the action', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe'){send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:123,windowId:q.windowId,windows,bounds:q.scope==='application'?undefined:bounds,nodes:[{...${JSON.stringify(node)},value:String(revision)}],truncated:false});return;}` })
  const first = await f.bind()
  const result = data(await f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }))
  assert.equal(result.wait?.status, 'timed_out')
  assert.deepEqual(result.action, { performed: true, delivery: 'delivered_unverified', verified: false, effect: { status: 'unobservable' } })
  assert.ok(result.text.includes(`value="${result.revision}"`))
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
})

nativeTest('truncation makes element waiting and automatic settling unsupported rather than proving absence', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe'){send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:123,windowId:q.windowId,windows,bounds:q.scope==='application'?undefined:bounds,nodes:[${JSON.stringify(node)}],truncated:revision>1,nativeReasons:revision>1?['time_limit']:undefined});return;}` })
  const first = await f.bind()
  const result = data(await f.run({ operation: 'wait_for', appId: first.appId, waitMs: 1000,
    condition: { kind: 'element', state: 'absent', labelIncludes: 'omitted' } }))
  assert.equal(result.wait?.status, 'unsupported')
  assert.equal(result.complete, false)
  const action = data(await f.run({ operation: 'click', appId: first.appId, ref: `${result.snapshotId}:e0` }))
  assert.equal(action.wait?.status, 'unsupported')
})

nativeTest('window waits detect opening without selecting the match, and closing without retaining stale refs', async t => {
  const f = await fixture(t, { prelude: 'let listings=0;', hooks: `
if(q.method==='list_windows'){listings++;liveWindows=listings<3?windows:listings<6?[...windows,{...windows[0],id:'w2',title:'Dialog'}]:[];send(liveWindows);return;}
if(q.method==='observe'){send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:123,windowId:q.windowId,windows:liveWindows,bounds,nodes:[${JSON.stringify(node)}],truncated:false});return;}` })
  const first = await f.bind()
  const opened = data(await f.run({ operation: 'wait_for', appId: first.appId, waitMs: 2000,
    condition: { kind: 'window', state: 'present', titleIncludes: 'Dialog' } }))
  assert.equal(opened.wait?.status, 'matched')
  assert.equal(opened.windowId, 'w1')
  const closed = data(await f.run({ operation: 'wait_for', appId: first.appId, waitMs: 2000,
    condition: { kind: 'window', state: 'absent', windowId: 'w1' } }))
  assert.equal(closed.wait?.status, 'matched')
  assert.equal(closed.snapshotId, undefined)
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${opened.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
})

nativeTest('cancelling polling drops the binding, stops further reads and never dispatches input', async t => {
  const f = await fixture(t)
  const first = await f.bind()
  const abort = new AbortController()
  const waiting = f.run({ operation: 'wait_for', appId: first.appId, waitMs: 5000,
    condition: { kind: 'element', state: 'present', valueIncludes: 'never' } }, 'chat-1', { signal: abort.signal })
  const rejected = assert.rejects(waiting, { code: 'ABORTED' })
  const end = Date.now() + 2000
  while ((await f.events()).filter(e => e.method === 'observe').length < 2) {
    assert.ok(Date.now() < end)
    await sleep(5)
  }
  abort.abort()
  await rejected
  await f.run({ operation: 'list_apps' })
  const count = (await f.events()).length
  await sleep(150)
  assert.equal((await f.events()).length, count)
  assert.equal((await f.events()).some(e => e.method === 'click'), false)
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
})

nativeTest('window conditions do not depend on a successful AX tree read in the selected window', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='observe' && revision>0){fail('NATIVE_ERROR');return;}" })
  const first = await f.bind()
  const result = data(await f.run({ operation: 'wait_for', appId: first.appId, waitMs: 1000,
    condition: { kind: 'window', state: 'present', windowId: 'w1' } }))
  assert.equal(result.wait?.status, 'matched')
  assert.equal(result.snapshotId, undefined, 'window-only evidence does not supply AX refs')
  assert.equal((await f.events()).filter(e => e.method === 'observe').length, 1)
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
})

nativeTest('wait_for shares the total deadline with queueing instead of renewing it for each sample', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='status')await new Promise(r=>setTimeout(r,250));" })
  const first = await f.bind()
  const start = performance.now()
  const occupying = f.run({ operation: 'status' })
  await assert.rejects(f.run({ operation: 'wait_for', appId: first.appId, waitMs: 5000,
    condition: { kind: 'element', state: 'present', valueIncludes: 'never' } }, 'chat-1', { timeoutMs: 500 }), { code: 'ETIMEDOUT' })
  await occupying
  assert.ok(performance.now() - start < 1500, 'polling did not acquire a fresh 5000ms deadline')
  await f.run({ operation: 'list_apps' })
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
})

test('unsupported platforms return an explicit capability error without spawning', async () => {
  const host = new DesktopComputerHost({ executable: '/does/not/exist', platform: 'linux' })
  await assert.rejects(host.run({ sessionId: 'chat', input: { operation: 'status' }, timeoutMs: 500 }), { code: 'UNSUPPORTED' })
  await host.dispose()
})

nativeTest('full refresh, subtree, window change and screenshot declare the right diff baseline', async t => {
  const f = await fixture(t, { windows: [...windows, { ...windows[0], id: 'w2', title: 'Second' }] })
  const bound = await f.bind()
  const first = data(await f.run({ operation: 'get_state', appId: bound.appId, windowId: 'w1' }))
  assert.equal(first.mode, 'full')
  assert.equal(first.baseRevision, null)
  const diff = data(await f.run({ operation: 'get_state', appId: bound.appId }))
  assert.equal(diff.mode, 'diff')
  assert.equal(diff.baseRevision, first.revision)
  const full = data(await f.run({ operation: 'get_state', appId: bound.appId, disableDiffing: true }))
  assert.equal(full.mode, 'full')
  assert.equal(full.baseRevision, null)
  await assert.rejects(f.run({ operation: 'click', appId: bound.appId, ref: `${diff.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
  const root = data(await f.run({ operation: 'get_state', appId: bound.appId }))
  const subtree = data(await f.run({ operation: 'get_state', appId: bound.appId, rootRef: `${root.snapshotId}:e0` }))
  assert.equal(subtree.mode, 'full')
  assert.equal(subtree.baseRevision, null)
  const restored = data(await f.run({ operation: 'get_state', appId: bound.appId }))
  assert.equal(restored.mode, 'full')
  const switched = data(await f.run({ operation: 'get_state', appId: bound.appId, windowId: 'w2' }))
  assert.equal(switched.mode, 'full')
  assert.equal(switched.baseRevision, null)
  await f.run({ operation: 'screenshot', appId: bound.appId })
  const afterShot = data(await f.run({ operation: 'get_state', appId: bound.appId }))
  assert.equal(afterShot.mode, 'full')
  assert.equal(afterShot.baseRevision, null)
  assert.ok(afterShot.revision > switched.revision)
})

nativeTest('web and native semantics survive bind, diff and raw AX targeting without becoming actions or matchers', async t => {
  const nodes = [
    { ...node, role: 'AXWebArea', label: 'Docs', value: '', actions: [], hints: { url: 'docs.example.org' } },
    { ...node, index: 1, depth: 1, identity: 'n2', role: 'AXLink', label: 'About', value: '', hints: { url: 'docs.example.org/about' } },
    { ...node, index: 2, identity: 'n3', role: 'AXTextField', label: '', value: '', actions: [], hints: { kind: '搜索栏', placeholder: '搜文档' } },
    { ...node, index: 3, identity: 'n4', role: 'AXCheckBox', label: 'Updates', hints: { checked: false } },
  ]
  const f = await fixture(t, { hooks: `if(q.method==='observe') {
    const nodes=${JSON.stringify(nodes)};
    if(revision>0){nodes[1].hints.url='docs.example.org/help'; nodes[3].hints.checked=true; nodes[3].value='1';}
    send({revision:++revision,sampledAt:Date.now(),scope:'window',processId:123,windowId:q.windowId,windows,bounds,nodes,truncated:false});return;
  }` })
  const initial = await f.bind()
  const { appId } = initial
  assert.match(initial.text, /e1 link "About" →\/about/)
  assert.match(initial.text, /e2 textField kind="搜索栏" placeholder="搜文档"/)
  assert.match(initial.text, /e3 checkBox "Updates" value="0" unchecked/)
  const diff = data(await f.run({ operation: 'get_state', appId }))
  assert.equal(diff.baseRevision, initial.revision)
  assert.match(diff.text, /^~ \s*e1 link "About" →\/help/m)
  assert.match(diff.text, /^~ e3 checkBox "Updates" value="1" checked/m)
  assert.doesNotMatch(diff.text, /e2 textField/)
  const missing = data(await f.run({ operation: 'wait_for', appId, waitMs: 100,
    condition: { kind: 'element', role: 'AXTextField', labelIncludes: '搜文档', state: 'absent' } }))
  assert.equal(missing.wait?.status, 'matched')
  const target = data(await f.run({ operation: 'wait_for', appId, waitMs: 100,
    condition: { kind: 'element', role: 'AXLink', labelIncludes: 'About', state: 'present' } }))
  assert.equal(target.wait?.status, 'matched')
  await f.run({ operation: 'click', appId, ref: target.snapshotId + ':e1' })
  const clicks = (await f.events()).filter(e => e.method === 'click')
  assert.equal(clicks.length, 1)
  assert.equal(clicks[0]?.index, 1)
  assert.equal(clicks[0]?.revision, target.revision)
  assert.doesNotMatch(JSON.stringify(clicks), /docs.example/)
})

nativeTest('old and future protocols, duplicate identities and non-advancing revisions are rejected', async t => {
  for (const version of ['27', '29']) {
    const skew = await fixture(t, { hooks: `if(q.method==='status'){send({protocol:'hanekawa-computer/${version}',accessibility:true,screenRecording:true,postEvent:true,listenEvent:true,screenshotSupported:true});return;}` })
    await assert.rejects(skew.run({ operation: 'status' }), /Incompatible Computer helper.*npm run build:desktop/)
  }
  for (const invalid of [
    `send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:123,windowId:q.windowId,windows,bounds:q.scope==='application'?undefined:bounds,nodes:[${JSON.stringify(node)},{...${JSON.stringify(node)},index:1}],truncated:false});return;`,
    `send({revision:1,sampledAt:Date.now(),scope:q.scope??'window',processId:123,windowId:q.windowId,windows,bounds:q.scope==='application'?undefined:bounds,nodes:[${JSON.stringify(node)}],truncated:false});return;`,
  ]) {
    const f = await fixture(t, { hooks: `if(q.method==='observe' && revision>0){${invalid}}` })
    const first = await f.bind()
    await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'DRIVER_LOST' })
    await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
  }
})

nativeTest('invalid AX ancestry cannot publish a diff or establish element absence', async t => {
  const invalid = [node, { ...node, index: 1, identity: 'n2', depth: 2 }]
  for (const op of [{ operation: 'get_state' }, { operation: 'wait_for', waitMs: 100,
    condition: { kind: 'element', role: 'AXDialog', state: 'absent' } }] as const) {
    const f = await fixture(t, { hooks: `if(q.method==='observe' && revision>0){
      send({revision:++revision,sampledAt:Date.now(),scope:'window',processId:123,windowId:q.windowId,windows,bounds,
        nodes:${JSON.stringify(invalid)},truncated:false});return;
    }` })
    const { appId } = await f.bind()
    await assert.rejects(f.run({ ...op, appId }), { code: 'DRIVER_LOST' })
    await assert.rejects(f.run({ operation: 'get_state', appId }), { code: 'SESSION_CLOSED' })
  }
})

nativeTest('screenshot window identity is checked before creating a usable coordinate snapshot', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='screenshot'){send({revision:++revision,sampledAt:Date.now(),processId:123,windowId:'w2',bounds,windowNumber:9,width:8,height:6,png});return;}" })
  const first = await f.bind()
  await assert.rejects(f.run({ operation: 'screenshot', appId: first.appId }), { code: 'WINDOW_CHANGED' })
  const fresh = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.equal(fresh.appId, first.appId)
  assert.notEqual(fresh.snapshotId, first.snapshotId)
})

nativeTest('application scope works without a window, preserves semantic actions and rejects physical input', async t => {
  const f = await fixture(t, { windows: [] })
  const bound = await f.bind()
  assert.ok(bound.snapshotId)
  assert.match(bound.text, /^No window is open/)
  assert.match(bound.text, /\be0 button\b/)
  const app = data(await f.run({ operation: 'get_state', appId: bound.appId, scope: 'application', disableDiffing: true }))
  assert.match(app.text, /\be0 button\b/)
  assert.equal(app.windowId, undefined)
  assert.equal((app as unknown as Record<string, unknown>).boundsInPoints, undefined)
  const clicked = data(await f.run({ operation: 'click', appId: app.appId, ref: `${app.snapshotId}:e0` }))
  assert.equal(clicked.wait?.status, 'settled')
  await assert.rejects(f.run({ operation: 'press_key', appId: app.appId, snapshotId: clicked.snapshotId, key: 'cmd+s' }), { code: 'UNSUPPORTED', delivery: 'not_delivered' })
  assert.equal((await f.events()).filter(e => e.method === 'press_key').length, 0)
  await assert.rejects(f.run({ operation: 'click', appId: app.appId, ref: `${clicked.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
  const waited = data(await f.run({ operation: 'wait_for', appId: app.appId, scope: 'application', waitMs: 100,
    condition: { kind: 'element', state: 'present', role: 'AXButton' } }))
  assert.equal(waited.wait?.status, 'matched')
})
nativeTest('switching observation scope forces full output and subtree refs cannot cross scopes', async t => {
  const f = await fixture(t)
  const first = await f.bind()
  const app = data(await f.run({ operation: 'get_state', appId: first.appId, scope: 'application' }))
  assert.equal(app.mode, 'full')
  const subtree = data(await f.run({ operation: 'get_state', appId: first.appId, rootRef: `${app.snapshotId}:e0` }))
  assert.equal((subtree as unknown as { scope: string }).scope, 'application')
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId, scope: 'window', rootRef: `${subtree.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
  const window = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.equal(window.mode, 'full')
})

const combinedHook = (change = '') => `if(q.method==='observe_with_screenshot'){
  const screenshot={revision:++revision,sampledAt:Date.now(),processId:123,windowId:q.windowId,bounds,windowNumber:q.windowNumber,width:8,height:6,png};
  const observation={revision:++revision,sampledAt:Date.now(),scope:'window',processId:123,windowId:q.windowId,windows,bounds,nodes:[${JSON.stringify(node)}],truncated:false};
  ${change}
  send({screenshot,observation});return;
}`
nativeTest('combined AX and screenshot have one usable snapshot and independent sample provenance', async t => {
  const f = await fixture(t, { hooks: combinedHook() })
  const first = await f.bind()
  const response = await f.run({ operation: 'get_state', appId: first.appId, includeScreenshot: true })
  const current = response.envelope.data as ComputerState & { screenshot: { revision: number; sampledAt: number }; sampledAt: number; atomic: boolean }
  assert.ok(response.image?.bytes.length)
  assert.doesNotMatch(JSON.stringify(response.envelope), /base64|"png"/)
  assert.equal(current.mode, 'full')
  assert.equal(current.atomic, false)
  assert.ok(current.revision > current.screenshot.revision && current.screenshot.sampledAt <= current.sampledAt)
  await f.run({ operation: 'click', appId: first.appId, ref: `${current.snapshotId}:e0` })
  const next = data(await f.run({ operation: 'get_state', appId: first.appId, includeScreenshot: true }))
  await f.run({ operation: 'click_at', appId: first.appId, snapshotId: next.snapshotId, x: 10, y: 10 })
})
nativeTest('combined reads reject changed windows, process, geometry and revision without publishing references', async t => {
  for (const [change, code] of [
    ["screenshot.windowId='w2';", 'WINDOW_CHANGED'],
    ["observation.processId=456;", 'PROCESS_CHANGED'],
    ["observation.bounds={...bounds,x:bounds.x+20};", 'WINDOW_CHANGED'],
    ["observation.revision=screenshot.revision;", 'DRIVER_LOST'],
  ]) {
    const f = await fixture(t, { hooks: combinedHook(change) })
    const first = await f.bind()
    await assert.rejects(f.run({ operation: 'get_state', appId: first.appId, includeScreenshot: true }), { code })
    if (code === 'WINDOW_CHANGED') {
      await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${first.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
      assert.equal(data(await f.run({ operation: 'get_state', appId: first.appId })).appId, first.appId)
    } else {
      await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }), { code: 'SESSION_CLOSED' })
    }
  }
})

nativeTest('focus and text selection consume fresh refs and never fall back to physical input', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='select_text'){fail('UNSUPPORTED');return;}" })
  const first = await f.bind()
  const focused = data(await f.run({ operation: 'focus', appId: first.appId, ref: `${first.snapshotId}:e0` }))
  await assert.rejects(f.run({ operation: 'select_text', appId: first.appId, ref: `${focused.snapshotId}:e0`, selection: { text: 'same', prefix: '/ ' } }), { code: 'UNSUPPORTED', delivery: 'not_delivered' })
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: `${focused.snapshotId}:e0` }), { code: 'STALE_SNAPSHOT' })
  const events = await f.events()
  assert.equal(events.filter(e => e.method === 'select_text').length, 1)
  assert.equal(events.some(e => ['click_at', 'press_key', 'type_text'].includes(e.method)), false)
})
nativeTest('diagnostics record numeric stages and error codes without application text', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='set_value'){fail('UNSUPPORTED');return;}" })
  const bound = await f.run({ operation: 'bind', app: 'example.app' })
  const first = data(bound)
  assert.ok(bound.diagnostics?.nativeRequests && bound.diagnostics.nativeRequests >= 3)
  assert.equal(bound.diagnostics?.observations, 1)
  assert.equal(bound.diagnostics?.mode, 'full')
  assert.equal(bound.diagnostics?.textChars, first.text.length)
  assert.ok(bound.diagnostics?.stages.bind)
  assert.ok(bound.diagnostics?.stages.observe)
  const secret = 'DO_NOT_RECORD_TYPED_CONTENT_9X'
  await assert.rejects(f.run({ operation: 'set_value', appId: first.appId, ref: `${first.snapshotId}:e0`, value: secret }), (error: unknown) => {
    const e = error as { delivery: string; diagnostics: { errorCode: string; delivery?: string; appId: string } }
    assert.equal(e.diagnostics.errorCode, 'UNSUPPORTED')
    assert.equal(e.diagnostics.delivery, undefined)
    assert.equal(e.delivery, 'not_delivered')
    assert.equal(e.diagnostics.appId, first.appId)
    assert.doesNotMatch(JSON.stringify(e.diagnostics), /DO_NOT_RECORD|增加|AXButton|e0 button/)
    return true
  })
  const other = await f.run({ operation: 'list_apps' }, 'chat-2')
  assert.notEqual(other.diagnostics?.requestId, bound.diagnostics?.requestId)
  assert.equal(other.diagnostics?.sessionId, 'chat-2')
  assert.equal(other.diagnostics?.appId, undefined)
})

nativeTest('move forwards coordinates or a fresh AX index and reports the native delivery route', async t => {
  const f = await fixture(t)
  const bound = await f.bind()
  const coord = await f.run({ operation: 'move', appId: bound.appId, snapshotId: bound.snapshotId, x: 12, y: 34, backgroundOnly: true })
  assert.equal(coord.diagnostics?.delivery, 'bg_post_to_pid')
  assert.deepEqual(data(coord).action, { performed: true, delivery: 'delivered_unverified', verified: false, effect: { status: 'unobservable' } })
  const hovered = data(coord)
  const byRef = await f.run({ operation: 'move', appId: bound.appId, snapshotId: hovered.snapshotId, ref: `${hovered.snapshotId}:e0`, foreground: true })
  assert.equal(byRef.diagnostics?.delivery, 'fg_physical')
  const next = data(byRef)
  const paste = await f.run({ operation: 'paste', appId: bound.appId, snapshotId: next.snapshotId, text: 'fixture' })
  assert.equal(paste.diagnostics?.delivery, 'bg_synthetic_focus')
  const afterPaste = data(paste)
  const batch = await f.run({ operation: 'batch', appId: bound.appId, steps: [
    { operation: 'move', appId: bound.appId, snapshotId: afterPaste.snapshotId, x: 0, y: 0 },
    { operation: 'get_state', appId: bound.appId },
  ] })
  assert.equal(batch.diagnostics?.delivery, 'bg_post_to_pid')
  const app = data(await f.run({ operation: 'get_state', appId: bound.appId, scope: 'application' }))
  await assert.rejects(f.run({ operation: 'move', appId: bound.appId, snapshotId: app.snapshotId, x: 0, y: 0 }), { code: 'UNSUPPORTED' })
  const moves = (await f.events()).filter(e => e.method === 'move').map(({ id: _, pid: __, ...e }) => e)
  assert.deepEqual(moves, [
    { method: 'move', revision: bound.revision, x: 12, y: 34, backgroundOnly: true },
    { method: 'move', revision: hovered.revision, index: 0, foreground: true },
    { method: 'move', revision: afterPaste.revision, x: 0, y: 0, keepSnapshot: true },
  ])
})

nativeTest('status reports ready from accessibility state alongside OS permission links', async t => {
  const readyHost = await fixture(t)
  const ready = (await readyHost.run({ operation: 'status' })).envelope.data as Record<string, unknown>
  assert.equal(ready.ready, true)
  assert.equal(ready.accessibility, true)
  assert.equal(ready.screenRecording, true)

  const unreadyHost = await fixture(t, { hooks: "if(q.method==='status'){send({protocol:'hanekawa-computer/28',accessibility:false,screenRecording:true,postEvent:true,listenEvent:true,screenshotSupported:true});return;}" })
  const unready = (await unreadyHost.run({ operation: 'status' })).envelope.data as Record<string, unknown>
  assert.equal(unready.ready, false)
  assert.equal(unready.accessibility, false)
})

nativeTest('bind enforces per-session first-time approval, pauses native deadline during human consent, and isolates sessions', async t => {
  let activeSession = 'chat-1'
  const f = await fixture(t, { laneForSession: sessionId => sessionId === activeSession ? 'lane-1' : sessionId === 'chat-2' ? 'lane-2' : undefined })
  const prompts: Array<{ session: string; bundleId: string; name: string; processId?: number }> = []

  // Declining drops the helper before reading AX tree and leaves no lease behind.
  await assert.rejects(f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', {
    approveApp: async target => { prompts.push({ session: 'chat-1', ...target }); return false },
  }), { code: 'APP_ACCESS_DENIED', delivery: 'not_delivered' })
  assert.equal((await f.events()).filter(e => e.method === 'observe').length, 0, 'declined bind never observes AX tree')
  assert.equal((await f.events()).some(e => e.method === 'set_target_window'), false)

  // First approved bind pauses the short native timeoutMs while waiting on the human, then returns binding + initial AX observation.
  const firstResponse = await f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', {
    timeoutMs: 120,
    approveApp: async target => {
      prompts.push({ session: 'chat-1', ...target })
      await sleep(220)
      assert.deepEqual(f.host.listActiveBindings(), [])
      assert.equal((await f.events()).some(e => e.method === 'set_target_window'), false)
      return true
    },
  })
  const first = data(firstResponse)
  assert.match(first.appId, /^app-/)
  assert.match(first.snapshotId, /^s[a-f0-9]{16}$/)
  assert.match(first.text, /Full AX tree/)
  assert.ok(firstResponse.diagnostics?.stages.app_approval)
  assert.deepEqual((await f.events()).filter(e => e.method === 'set_target_window').map(({ enabled, windowId }) => ({ enabled, windowId })),
    [{ enabled: true, windowId: 'w1' }])
  assert.equal(prompts.length, 2)

  // Releasing and re-binding the same bundleId in the same live chat does not prompt again.
  await f.run({ operation: 'release', appId: first.appId }, 'chat-1')
  const rebound = data(await f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', {
    approveApp: async () => { throw new Error('already approved in chat-1') },
  }))
  assert.match(rebound.snapshotId, /^s/)

  // Binding a different app in chat-1 still prompts once.
  const otherApp = data(await f.run({ operation: 'bind', app: 'other' }, 'chat-1', {
    approveApp: async target => { prompts.push({ session: 'chat-1', ...target }); return true },
  }))
  assert.equal(prompts.at(-1)?.bundleId, 'other')
  await f.run({ operation: 'release', appId: rebound.appId }, 'chat-1')
  await f.run({ operation: 'release', appId: otherApp.appId }, 'chat-1')

  // Another chat must approve independently.
  await f.run({ operation: 'bind', app: 'example.app' }, 'chat-2', {
    approveApp: async target => { prompts.push({ session: 'chat-2', ...target }); return true },
  })
  assert.equal(prompts.at(-1)?.session, 'chat-2')

  // Closing a lane / switching session clears remembered app approvals.
  f.host.closeLane('lane-2')
  activeSession = 'chat-3'
  await f.host.reapClosedSessions()
  activeSession = 'chat-1'
  let reaskedAfterSwitch = false
  await f.run({ operation: 'bind', app: 'other' }, 'chat-1', {
    approveApp: async () => { reaskedAfterSwitch = true; return true },
  })
  assert.equal(reaskedAfterSwitch, true)
})

nativeTest('app consent yields the queue and approval rejoins behind in-flight desktop input', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='click'){
    while (!fs.existsSync(log+'.finish')) await new Promise(r=>setTimeout(r,5));
  }` })
  const first = await f.bind()
  const prompted = deferred<void>(), approval = deferred<boolean>()
  const pending = f.run({ operation: 'bind', app: 'other' }, 'chat-2', {
    approveApp: () => { prompted.resolve(); return approval.promise },
  })
  const finish = () => writeFile(join(f.root, 'events.finish'), '')
  try {
    await prompted.promise
    const read = await f.run({ operation: 'get_state', appId: first.appId }, 'chat-1', { timeoutMs: 350 })
    assert.equal(read.diagnostics?.stages.app_approval, undefined)
    const click = f.run({ operation: 'click', appId: first.appId, ref: `${data(read).snapshotId}:e0` })
    await waitForEvent(f, 'click')
    approval.resolve(true)
    await sleep(35)
    assert.deepEqual(f.host.listActiveBindings().map(b => b.appId), [first.appId])
    assert.equal((await f.events()).at(-1)?.method, 'click', 'the approved bind cannot overtake input')
    await finish()
    const [action, bound] = await Promise.all([click, pending])
    assert.equal(action.envelope.ok, true)
    assert.ok(data(bound).snapshotId)
    assert.equal(bound.diagnostics?.stages.app_approval?.count, 1)
    assert.equal(bound.diagnostics?.stages.click, undefined)
    assert.equal(f.host.listActiveBindings().length, 2)
  } finally {
    await finish()
    approval.resolve(false)
    await pending.catch(() => {})
  }
})

nativeTest('a pending approval does not hold a process lease and cannot regain a transferred lease', async t => {
  for (const released of [false, true]) await t.test(released ? 'taken then released' : 'still held', async t => {
    const f = await fixture(t)
    const prompted = deferred<void>(), approval = deferred<boolean>()
    const input = { operation: 'bind', app: 'example.app' } as const
    const pending = f.run(input, 'waiting', { approveApp: () => { prompted.resolve(); return approval.promise } })
    try {
      await prompted.promise
      const other = data(await f.run(input, 'other', { timeoutMs: 600 }))
      if (released) await f.run({ operation: 'release', appId: other.appId }, 'other')
      approval.resolve(true)
      await assert.rejects(pending, { code: 'TARGET_BUSY', delivery: 'not_delivered' })
      assert.equal((await f.events()).filter(e => e.method === 'observe').length, 1)
      if (!released) await f.run({ operation: 'release', appId: other.appId }, 'other')
      await assert.rejects(f.run(input, 'waiting', { approveApp: async () => false }), { code: 'APP_ACCESS_DENIED' })
    } finally {
      approval.resolve(false)
      await pending.catch(() => {})
    }
  })
})

nativeTest('approval rechecks live session, process start time and launch path before observing or launching', async t => {
  for (const change of ['lane', 'restart', 'path']) await t.test(change, async t => {
    const launch = change === 'path'
    const f = await fixture(t, { hooks: `
if(q.method==='resolve_launch'){
  const appPath=fs.existsSync(log+'.changed')?'/New.app':'/Old.app';
  send({protocol:'hanekawa-computer/28',bundleId:'example.app',name:'Example',appPath});return;
}
if(q.method==='bind' && fs.existsSync(log+'.changed')){
  send({protocol:'hanekawa-computer/28',bundleId,name:'Example',processId:123,launchTimeMs:launchTimeMs+1,windows});return;
}` })
    const prompted = deferred<void>(), approval = deferred<boolean>()
    const input = { operation: launch ? 'launch' : 'bind', app: 'example.app' } as const
    const pending = f.run(input, 'waiting', { approveApp: () => { prompted.resolve(); return approval.promise } })
    const outcome = assert.rejects(pending, { code: change === 'lane' ? 'SESSION_CLOSED' : 'PROCESS_CHANGED', delivery: 'not_delivered' })
    await prompted.promise
    if (change === 'lane') f.host.closeLane('waiting')
    else await writeFile(join(f.root, 'events.changed'), '')
    approval.resolve(true)
    await outcome
    assert.equal((await f.events()).some(e => ['list_windows', 'observe', 'launch', 'reopen_windows'].includes(e.method)), false)
    assert.deepEqual(f.host.listActiveBindings(), [])
    await assert.rejects(f.run(input, 'waiting', { approveApp: async () => false }), { code: 'APP_ACCESS_DENIED' })
  })
})

nativeTest('rejoining after consent charges both queue waits but not the human delay', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe' && revision>0)await new Promise(r=>setTimeout(r,450));` })
  const { appId } = await f.bind('other', 'busy')
  const read = () => f.run({ operation: 'get_state', appId }, 'busy')
  const before = read()
  const prompted = deferred<void>(), approval = deferred<boolean>()
  const pending = f.run({ operation: 'bind', app: 'example.app' }, 'waiting', {
    timeoutMs: 780, approveApp: () => { prompted.resolve(); return approval.promise },
  })
  const outcome = assert.rejects(pending, { code: 'ETIMEDOUT', delivery: 'not_delivered' })
  await before
  await Promise.race([prompted.promise, outcome.then(() => assert.fail('the first queue wait left time for approval'))])
  const after = read()
  approval.resolve(true)
  await Promise.all([after, outcome])
  assert.equal((await f.events()).filter(e => e.method === 'observe').length, 3)
})

nativeTest('approved native reads report execution and update the shield when the selected title changes', async t => {
  const f = await fixture(t, {
    windows: [...windows, { ...windows[0], id: 'w2', title: 'Second window' }],
    hooks: "if(q.method==='observe'){while(!fs.existsSync(log+'.continue'))await new Promise(r=>setTimeout(r,5));}",
  })
  const states: Array<boolean | undefined> = []
  t.after(f.host.onStateChange(() => states.push(f.host.listActiveBindings()[0]?.executing)))
  const bound = await f.bind()
  assert.deepEqual((await f.events()).filter(e => e.method === 'set_target_window').map(e => e.windowId), [undefined])
  const reading = f.run({ operation: 'get_state', appId: bound.appId, windowId: 'w2' })
  const end = Date.now() + 3000
  while (!(await f.events()).some(e => e.method === 'observe')) {
    assert.ok(Date.now() < end, 'helper reached observe')
    await sleep(5)
  }
  assert.deepEqual(f.host.listActiveBindings().map(({ executing, windowTitle }) => ({ executing, windowTitle })),
    [{ executing: true, windowTitle: 'Second window' }])
  await writeFile(join(f.root, 'events.continue'), '')
  await reading
  assert.equal(f.host.listActiveBindings()[0]?.executing, false)
  assert.equal(states.at(-1), false)
  assert.deepEqual((await f.events()).filter(e => e.method === 'set_target_window').map(e => e.windowId), [undefined, 'w2'])
})

nativeTest('user release interrupts in-flight control and blocks the rest of the turn', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='click'){return;}" })
  const bound = await f.bind()
  const pending = assert.rejects(f.run({ operation: 'click', appId: bound.appId, ref: `${bound.snapshotId}:e0` }), { code: 'USER_TAKEOVER' })
  const { pid } = await waitForEvent(f, 'click')
  await f.host.releaseByUser(bound.appId)
  await pending
  await assert.rejects(f.run({ operation: 'status' }), { code: 'USER_TAKEOVER' })
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.deepEqual(f.host.listActiveBindings(), [])
})

nativeTest('preview starts only on the visible active lane and discards events from old streams', async t => {
  const f = await fixture(t, {
    prelude: 'let streamId;',
    hooks: `
      if(q.method==='set_preview'){
        if(q.enabled) streamId=q.streamId;
        const frame=JSON.stringify({event:'preview_frame',streamId,width:8,height:6,jpeg:'AAAA'});
        process.stdout.write(frame+'\\n');
      }`,
  })
  const seen: number[] = []
  f.host.onPreview(event => seen.push(event.streamId))
  const first = await f.bind()
  const second = await f.bind('other', 'chat-2')
  await f.host.setPreviewByUser(first.appId, true)
  await f.host.setPreviewByUser(second.appId, true)
  assert.equal((await f.events()).filter(e => e.method === 'set_preview').length, 0)
  f.host.setPreviewSurface('chat-1')
  f.host.setPreviewVisible(true)
  await f.host.setPreviewByUser(first.appId, true)
  const stream = f.host.listActiveBindings()[0]?.previewStreamId
  assert.deepEqual(seen, [stream])

  f.host.setPreviewSurface('chat-2')
  await f.host.setPreviewByUser(second.appId, true)
  const otherStream = f.host.listActiveBindings()[1]?.previewStreamId
  assert.ok(otherStream && otherStream !== stream)
  assert.deepEqual(seen, [stream, otherStream])
  f.host.setPreviewSurface(null)
  await f.host.setPreviewByUser(second.appId, false)
  assert.deepEqual(seen, [stream, otherStream])
  const capture = (await f.events()).filter(e => e.method === 'set_preview')
  assert.deepEqual(capture.map(e => e.enabled), [true, false, true, false])
  assert.equal(capture[0]?.pid, capture[1]?.pid)
  assert.equal(capture[2]?.pid, capture[3]?.pid)
  assert.notEqual(capture[0]?.pid, capture[2]?.pid)
  assert.notEqual(capture[0]?.pid, (await f.events()).find(e => e.method === 'bind')?.pid)
})

nativeTest('preview closing while input is pending stops capture without cancelling input or popping up again', async t => {
  const f = await fixture(t, { hooks: `
    if(q.method==='click'){
      while(!fs.existsSync(log+'.continue')) await new Promise(r=>setTimeout(r, 5));
    }` })
  f.host.setPreviewSurface('chat-1')
  f.host.setPreviewVisible(true)
  const bound = await f.bind()
  const click = f.run({ operation: 'click', appId: bound.appId, ref: `${bound.snapshotId}:e0` })
  await waitForEvent(f, 'click')
  assert.equal(f.host.listActiveBindings()[0]?.previewOpen, true)
  await f.host.setPreviewByUser(bound.appId, false)
  assert.equal(f.host.listActiveBindings()[0]?.previewOpen, false)
  assert.deepEqual((await f.events()).filter(e => e.method === 'set_preview').map(e => e.enabled), [true, false])
  await writeFile(join(f.root, 'events.continue'), '')
  const fresh = data(await click)
  await f.run({ operation: 'click', appId: bound.appId, ref: `${fresh.snapshotId}:e0` })
  assert.equal(f.host.listActiveBindings()[0]?.previewOpen, false)
  await f.host.setPreviewByUser(bound.appId, true)
  assert.equal(f.host.listActiveBindings()[0]?.previewOpen, true)
})

nativeTest('a screenshot pauses live capture and restarts it without disturbing the app binding', async t => {
  const f = await fixture(t)
  f.host.setPreviewSurface('chat-1')
  f.host.setPreviewVisible(true)
  const { appId } = await f.bind()
  await f.host.setPreviewByUser(appId, true)
  const before = f.host.listActiveBindings()[0]?.previewStreamId
  await f.run({ operation: 'screenshot', appId })
  await f.host.setPreviewByUser(appId, true)
  const after = f.host.listActiveBindings()[0]
  assert.equal(after?.appId, appId)
  assert.ok(after?.previewStreamId && after.previewStreamId !== before)
  const capture = (await f.events()).filter(event => event.method === 'set_preview' || event.method === 'screenshot')
  assert.deepEqual(capture.map(event => event.method === 'screenshot' ? 'screenshot' : event.enabled),
    [true, false, 'screenshot', true])
})

nativeTest('native capture loss racing the open reply invalidates the stream and reports its error', async t => {
  const f = await fixture(t, {
    hooks: `if(q.method==='set_preview' && q.enabled){
      const frame = JSON.stringify({id:q.id,result:{open:true}});
      const closed = JSON.stringify({event:'preview_closed',streamId:q.streamId,message:'lost capture'});
      process.stdout.write(frame+'\\n'+closed+'\\n');
      return;
    }`,
  })
  const { appId } = await f.bind()
  f.host.setPreviewSurface('chat-1')
  f.host.setPreviewVisible(true)
  await assert.rejects(f.host.setPreviewByUser(appId, true), /lost capture/)
  assert.equal(f.host.listActiveBindings()[0]?.previewStreamId, undefined)
  assert.equal(f.host.listActiveBindings()[0]?.previewError, 'lost capture')
})

nativeTest('a silent preview exit clears the stream, supports retry and leaves pending input alone', async t => {
  const f = await fixture(t, { hooks: `
if(q.method==='set_preview' && q.enabled){
  send({open:true});
  process.stdout.write(JSON.stringify({event:'preview_frame',streamId:q.streamId,width:8,height:6,jpeg:'AAAA'})+'\\n');
  if(q.streamId===1){
    const timer=setInterval(()=>{if(fs.existsSync(log+'.exit'))process.exit(0)},5);
    timer.unref();
  }
  return;
}
if(q.method==='click')while(!fs.existsSync(log+'.finish'))await new Promise(r=>setTimeout(r,5));` })
  const frames: number[] = []
  f.host.onPreview(event => { if (event.type === 'computer-preview-frame') frames.push(event.streamId) })
  const { appId, snapshotId } = await f.bind()
  f.host.setPreviewSurface('chat-1')
  f.host.setPreviewVisible(true)
  await f.host.setPreviewByUser(appId, true)
  const click = f.run({ operation: 'click', appId, ref: snapshotId + ':e0' })
  try {
    await waitForEvent(f, 'click')
    await waitForEvent(f, 'preview_activity')
    await writeFile(join(f.root, 'events.exit'), '')
    const until = Date.now() + 1500
    while (!f.host.listActiveBindings()[0]?.previewError && Date.now() < until) await sleep(5)
    const failed = f.host.listActiveBindings()[0]!
    assert.match(failed.previewError ?? '', /已停止/)
    assert.equal(failed.previewStreamId, undefined)
    assert.equal(failed.executing, true)
    assert.equal(failed.previewAvailable, true)
    assert.deepEqual(frames, [1])
    await f.host.setPreviewByUser(appId, true)
    await writeFile(join(f.root, 'events.finish'), '')
    assert.equal((await click).envelope.ok, true)
    assert.deepEqual(frames, [1, 2])
    const restored = f.host.listActiveBindings()[0]!
    assert.deepEqual([restored.appId, restored.previewStreamId, restored.previewError], [appId, 2, undefined])
    const events = await f.events()
    assert.equal(new Set(events.filter(e => e.method === 'set_preview' && e.enabled).map(e => e.pid)).size, 2)
    assert.equal(events.filter(e => e.method === 'click').length, 1)
  } finally {
    await writeFile(join(f.root, 'events.finish'), '')
    await click.catch(() => {})
  }
})

nativeTest('preview closes on target switch and stays closed after screen unlock', async t => {
  const f = await fixture(t, { windows: [...windows, { ...windows[0], id: 'w2', title: 'Second' }] })
  f.host.setPreviewSurface('chat-1')
  f.host.setPreviewVisible(true)
  const { monitor } = desktop(t, f.host)
  const { appId } = await f.bind()
  assert.equal(f.host.listActiveBindings()[0]?.previewAvailable, false)
  await assert.rejects(f.host.setPreviewByUser(appId, true), /选择可预览的窗口/)
  await f.run({ operation: 'get_state', appId, windowId: 'w1' })
  await f.host.setPreviewByUser(appId, true)
  await f.run({ operation: 'get_state', appId, windowId: 'w2' })
  assert.equal(f.host.listActiveBindings()[0]?.previewOpen, false)
  await f.host.setPreviewByUser(appId, true)
  monitor.emit('lock-screen')
  assert.equal(f.host.listActiveBindings()[0]?.previewOpen, false)
  assert.equal(f.host.listActiveBindings()[0]?.previewAvailable, false)
  monitor.emit('unlock-screen')
  await f.run({ operation: 'get_state', appId })
  assert.equal(f.host.listActiveBindings()[0]?.previewAvailable, true)
  assert.equal(f.host.listActiveBindings()[0]?.previewOpen, false)
  const events = (await f.events()).filter(e => e.method === 'set_preview' && e.enabled)
  assert.deepEqual(events.map(e => e.windowNumber), [9, 10])
})

nativeTest('cancelling or closing the lane while awaiting bind approval settles as not_delivered and cleans up helper', async t => {
  const f = await fixture(t, { laneForSession: () => 'lane-1' })
  const abort = new AbortController()
  const pending = f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', {
    signal: abort.signal,
    approveApp: async () => {
      setTimeout(() => abort.abort(), 20)
      await sleep(5000)
      return true
    },
  })
  await assert.rejects(pending, { code: 'ABORTED', delivery: 'not_delivered' })
  await f.run({ operation: 'status' })
  const pid = (await f.events())[0]!.pid
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.equal((await f.events()).filter(e => e.method === 'observe').length, 0)
})

nativeTest('batch preflight rejects stale dependencies at the direct host boundary without sending a step', async t => {
  const f = await fixture(t)
  const { appId } = await f.bind()
  const reads = [
    { operation: 'get_state', appId },
    { operation: 'wait_for', appId, waitMs: 100, condition: { kind: 'element', state: 'present', role: 'AXButton' } },
    { operation: 'screenshot', appId },
  ] as const
  for (const read of reads) {
    for (const field of ['ref', 'coordinates'] as const) {
      const { snapshotId } = data(await f.run({ operation: 'get_state', appId }))
      const click = { operation: 'click_at', appId, snapshotId, x: 8, y: 4 } as const
      const last = field === 'ref' ? { operation: 'click', appId, ref: `${snapshotId}:e0` } as const : click
      const before = await f.events()
      await assert.rejects(f.run({ operation: 'batch', appId, snapshotId, steps: [click, read, last] }),
        { code: 'INVALID_INPUT', delivery: 'not_delivered' })
      assert.deepEqual(await f.events(), before)
    }
  }
  const pure = await f.run({ operation: 'batch', appId, steps: [...reads] })
  assert.equal(pure.envelope.ok, true)
  assert.ok(pure.image)
})

nativeTest('batch preflight checks every action against the live snapshot before the first input', async t => {
  const f = await fixture(t)
  const { appId, snapshotId: old } = await f.bind()
  for (const stale of [{ operation: 'click_at', appId, snapshotId: old, x: 1, y: 2 },
    { operation: 'click', appId, ref: `${old}:e0` }] as const) {
    const { snapshotId } = data(await f.run({ operation: 'get_state', appId }))
    const first = { operation: 'click', appId, ref: `${snapshotId}:e0` } as const
    await assert.rejects(f.run({ operation: 'batch', appId, steps: [first, stale] }),
      { code: 'STALE_SNAPSHOT', delivery: 'not_delivered' })
  }
  assert.ok(!(await f.events()).some(e => e.method === 'click' || e.method === 'click_at'))
})

nativeTest('background typing refuses 2000/4096 characters at the default deadline or a short explicit budget before the first key', async t => {
  const f = await fixture(t)
  const { appId } = await f.bind()
  const tool = createComputerTool(f.host)
  const context = { cwd: f.root, sessionId: 'chat-1', readFiles: new Set<string>() }
  for (const fields of [{ text: 'x'.repeat(2000) }, { text: 'y'.repeat(4096) }, { text: 'z'.repeat(100), timeoutMs: 150 }]) {
    const { snapshotId } = data(await f.run({ operation: 'get_state', appId }))
    const result = await tool.execute({ operation: 'type_text', appId, snapshotId, ...fields }, context)
    assert.equal(result.ok, false)
    assert.match(result.content, /type_text.*timeoutMs/)
    assert.deepEqual((result.errorDetails as { disposition: object }).disposition, { delivery: 'not_delivered', retry: 'unsafe' })
  }
  assert.ok(!(await f.events()).some(e => e.method === 'type_text' || e.method === 'paste'))
})

nativeTest('typing budget includes queue time and all background text in the batch, not UTF-16 length', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='status')await new Promise(r=>setTimeout(r,400));" })
  const { appId } = await f.bind()
  const type = async (text: string) => ({ operation: 'type_text' as const, appId, text,
    snapshotId: data(await f.run({ operation: 'get_state', appId })).snapshotId })
  const queued = await type('q'.repeat(400))
  const active = f.run({ operation: 'status' })
  await assert.rejects(f.run(queued, 'chat-1', { timeoutMs: 10_700 }), { code: 'INPUT_BUDGET', delivery: 'not_delivered' })
  await active
  const step = await type('t'.repeat(1000))
  await assert.rejects(f.run({ operation: 'batch', appId, steps: [step, step] }, 'chat-1', { timeoutMs: 30_000 }),
    { code: 'INPUT_BUDGET', delivery: 'not_delivered' })
  assert.ok(!(await f.events()).some(e => e.method === 'type_text' || e.method === 'paste'))
  // Each family is one Swift Character, not eleven independent key pairs.
  const unicode = await type('👨‍👩‍👧‍👦'.repeat(200))
  assert.equal((await f.run(unicode, 'chat-1', { timeoutMs: 10_000 })).envelope.ok, true)
  const long = await type('x'.repeat(4096))
  assert.equal((await f.run(long, 'chat-1', { timeoutMs: 120_000 })).envelope.ok, true)
  const events = (await f.events()).filter(e => e.method === 'type_text' || e.method === 'paste')
  assert.deepEqual(events.map(e => e.method), ['type_text', 'type_text'])
  assert.ok(events.every(e => e.startWithinMs! > 0))
})

nativeTest('a failed typing step keeps its own receipt even after a delivered click', async t => {
  for (const [code, delivery] of [['INPUT_BUDGET', 'not_delivered'], ['WINDOW_CHANGED', 'unknown']] as const) {
    const f = await fixture(t, { hooks: `if(q.method==='type_text'){fail('${code}','${delivery}');return;}` })
    const { appId, snapshotId } = await f.bind()
    const response = await f.run({ operation: 'batch', appId, steps: [
      { operation: 'click', appId, ref: `${snapshotId}:e0` },
      { operation: 'type_text', appId, snapshotId, text: 'fixture' },
      { operation: 'press_key', appId, snapshotId, key: 'Return' },
    ] })
    assert.equal(response.envelope.ok, false)
    const error = response.envelope.error as { code: string; disposition: { delivery: string } }
    assert.equal(error.code, code)
    assert.equal(error.disposition.delivery, 'delivered_unverified')
    const batch = response.envelope.batch as { steps: { delivery?: string }[]; skippedSteps: number }
    assert.equal(batch.steps[1]?.delivery, delivery)
    assert.equal(batch.skippedSteps, 1)
    assert.deepEqual((await f.events()).filter(e => ['type_text', 'paste', 'press_key'].includes(e.method)).map(e => e.method), ['type_text'])
  }
})

nativeTest('interrupted type_text has unknown delivery, never retries or falls back to paste', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='type_text')return;" })
  const { appId, snapshotId } = await f.bind()
  const abort = new AbortController()
  const running = f.run({ operation: 'type_text', appId, snapshotId, text: 'partially sent' }, 'chat-1', { signal: abort.signal })
  const rejected = assert.rejects(running, { code: 'ABORTED', delivery: 'unknown' })
  await waitForEvent(f, 'type_text')
  abort.abort()
  await rejected
  await f.run({ operation: 'status' })
  assert.deepEqual((await f.events()).filter(e => ['type_text', 'paste'].includes(e.method)).map(e => e.method), ['type_text'])
})

nativeTest('four batch actions retain one snapshot and settle once; a third-step failure skips the fourth', async t => {
  for (const interrupt of [false, true]) {
    const f = await fixture(t, interrupt ? { hooks: "if(q.method==='click' && value===2){fail('STALE_SNAPSHOT');return;}" } : {})
    const bound = await f.bind()
    const steps = Array.from({ length: 4 }, () => ({ operation: 'click' as const, appId: bound.appId, ref: `${bound.snapshotId}:e0` }))
    const response = await f.run({ operation: 'batch', appId: bound.appId, steps })
    const events = await f.events()
    const clicks = events.filter(e => e.method === 'click')
    assert.equal(clicks.length, interrupt ? 3 : 4)
    assert.ok(clicks.every(e => e.revision === bound.revision))
    assert.equal(events.slice(events.indexOf(clicks[0]!), events.indexOf(clicks.at(-1)!)).some(e => e.method === 'observe'), false)
    if (interrupt) {
      assert.equal(response.envelope.ok, false)
      assert.equal(response.diagnostics?.errorCode, 'STALE_SNAPSHOT')
      assert.equal(response.diagnostics?.delivery, 'ax_semantic')
      assert.deepEqual((response.envelope.error as { disposition: object }).disposition, { delivery: 'delivered_unverified' })
      assert.equal((response.envelope.batch as { completedSteps: number }).completedSteps, 2)
      assert.equal((response.envelope.batch as { skippedSteps: number }).skippedSteps, 1)
      assert.ok(data(response).snapshotId)
    } else {
      assert.equal(response.diagnostics?.stages.stability_wait?.count, 1)
      assert.notEqual(data(response).snapshotId, bound.snapshotId)
    }
  }
})

nativeTest('native intervention blocks the current turn and queued work until the next turn', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='click'){fail('USER_TAKEOVER','delivered_unverified');return;}" })
  const bound = await f.bind()
  const run = (turnId: string, input: ComputerOperation) => f.host.run({ sessionId: 'chat-1', input, turnId, timeoutMs: 3000 })
  await assert.rejects(run('t1', { operation: 'click', appId: bound.appId, ref: `${bound.snapshotId}:e0` }), { code: 'USER_TAKEOVER', delivery: 'delivered_unverified' })
  await assert.rejects(run('t1', { operation: 'status' }), { code: 'USER_TAKEOVER', delivery: 'not_delivered' })
  assert.ok(f.host.listActiveBindings()[0]?.takenOver)
  assert.equal((await f.events()).some(e => e.method === 'status'), false)
  await run('t2', { operation: 'status' })
  assert.equal(f.host.listActiveBindings()[0]?.takenOver, false)
  f.host.turnEnded('chat-1')
  assert.equal(f.host.listActiveBindings()[0]?.active, false)
})

nativeTest('end_turn cleans just the helpers used for input, ahead of the next turn and without releasing the binding', async t => {
  const f = await fixture(t)
  const first = data(await f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', { approveApp: async () => true }))
  const readOnlyApp = await f.bind('other')
  await f.run({ operation: 'move', appId: first.appId, snapshotId: first.snapshotId, x: 10, y: 15 }, 'chat-1', { turnId: 'turn-1' })
  assert.equal(f.host.hasApprovedBinding('chat-1', first.appId), true)
  assert.equal(f.host.hasApprovedBinding('another-chat', first.appId), false)
  assert.equal((await f.events()).some(event => event.method === 'end_turn'), false)

  f.host.turnEnded('chat-1')
  const next = data(await f.run({ operation: 'get_state', appId: first.appId }, 'chat-1', { turnId: 'turn-2' }))
  assert.equal(next.appId, first.appId)
  const events = await f.events()
  const action = events.find(event => event.method === 'move')!
  assert.deepEqual(events.filter(event => event.method === 'end_turn').map(event => event.pid), [action.pid])
  assert.deepEqual(events.filter(event => event.pid === action.pid).slice(-2).map(event => event.method), ['end_turn', 'observe'])
  assert.equal(f.host.hasApprovedBinding('chat-1', readOnlyApp.appId), false)
  assert.ok(f.host.listActiveBindings().some(binding => binding.appId === readOnlyApp.appId))
})

nativeTest('real activation during a reply stops the turn without poisoning the binding helper', async t => {
  const f = await fixture(t, {
    prelude: 'let tookOver = false;',
    hooks: `if(q.method==='observe' && value>0 && !tookOver){
      tookOver=true;process.stdout.write('{"event":"synthetic_focus_takeover"}\\n');
    }`,
  })
  const first = await f.bind()
  const input = { operation: 'move', appId: first.appId, snapshotId: first.snapshotId, x: 10, y: 15 } as const
  await assert.rejects(f.run(input, 'chat-1', { turnId: 'turn-1' }), { code: 'USER_TAKEOVER', delivery: 'delivered_unverified' })
  assert.equal(f.host.listActiveBindings()[0]?.takenOver, true)
  await assert.rejects(f.run({ operation: 'get_state', appId: first.appId }, 'chat-1', { turnId: 'turn-1' }), { code: 'USER_TAKEOVER' })
  const next = data(await f.run({ operation: 'get_state', appId: first.appId }, 'chat-1', { turnId: 'turn-2' }))
  assert.equal(next.appId, first.appId)
  assert.equal(next.mode, 'full')
  assert.equal(next.baseRevision, null)
  assert.match(next.text, /value="1"/)
  const same = data(await f.run({ operation: 'get_state', appId: first.appId }, 'chat-1', { turnId: 'turn-2' }))
  assert.equal(same.baseRevision, next.revision)
  assert.match(same.text, /No AX tree changes/)
  await assert.rejects(f.run(input, 'chat-1', { turnId: 'turn-2' }), { code: 'STALE_SNAPSHOT' })
  const events = await f.events()
  assert.equal(events.filter(e => e.method === 'move').length, 1)
  assert.equal(new Set(events.map(event => event.pid)).size, 1)
  assert.equal(events.filter(event => event.method === 'end_turn').length, 1)
})

nativeTest('launch and reopen receipts survive a later failure without replay', async t => {
  const launch = "if(q.method==='resolve_launch'){send({protocol:'hanekawa-computer/28',appPath:'/Applications/Example.app',bundleId,name:'Example'});return;}"
  const failedList = "if(q.method==='list_windows'){fail('NATIVE_ERROR');return;}"
  const cases = [
    { name: 'confirmed launch', operation: 'launch', hooks: launch +
      "if(q.method==='launch'){send({protocol:'hanekawa-computer/28',bundleId,name:'Example',processId:123,launchTimeMs,windows});return;}" + failedList,
      effects: ['launch'], delivery: 'delivered_unverified' },
    { name: 'confirmed reopen', operation: 'bind', hooks:
      "if(q.method==='list_windows'){send([]);return;}if(q.method==='set_target_window'){fail('NATIVE_ERROR');return;}",
      effects: ['reopen_windows'], delivery: 'delivered_unverified' },
    { name: 'launch failed during pin', operation: 'launch', hooks: launch +
      "if(q.method==='launch'){fail('PROCESS_CHANGED','delivered_unverified');return;}",
      effects: ['launch'], delivery: 'delivered_unverified', code: 'PROCESS_CHANGED' },
    { name: 'reopen failed during AX window lookup', operation: 'bind', hooks:
      "if(q.method==='list_windows'){send([]);return;}if(q.method==='reopen_windows'){fail('NATIVE_ERROR','delivered_unverified');return;}",
      effects: ['reopen_windows'], delivery: 'delivered_unverified' },
    ...['not_delivered', 'unknown'].map(delivery => ({
      name: 'reopen returned ' + delivery + ' before selection failed', operation: 'bind', hooks:
        `if(q.method==='list_windows'){send([]);return;}
         if(q.method==='reopen_windows'){send({windows,delivery:'${delivery}'});return;}
         if(q.method==='set_target_window'){fail('NATIVE_ERROR');return;}`,
      effects: ['reopen_windows'], delivery, code: 'NATIVE_ERROR',
    })),
    { name: 'read only', operation: 'bind', hooks: failedList, effects: [], delivery: 'not_delivered' },
    { name: 'native refusal', operation: 'launch', hooks: launch +
      "if(q.method==='launch'){fail('NATIVE_ERROR');return;}", effects: ['launch'], delivery: 'not_delivered' },
    { name: 'lost launch receipt', operation: 'launch', hooks: launch +
      "if(q.method==='launch')process.exit(0);", effects: ['launch'], delivery: 'unknown', code: 'DRIVER_LOST' },
  ]
  for (const { name, operation, hooks, effects, delivery, code = 'NATIVE_ERROR' } of cases) await t.test(name, async t => {
    const f = await fixture(t, { hooks })
    const result = await createComputerTool(f.host).execute({ operation, app: 'example.app' },
      { cwd: f.root, sessionId: 'chat-1', readFiles: new Set() })
    assert.equal(result.ok, false)
    const details = result.errorDetails as { code: string; diagnostics: { errorCode: string }; disposition: unknown }
    assert.equal(details.code, code)
    assert.equal(details.diagnostics.errorCode, details.code)
    assert.deepEqual(details.disposition, { delivery, retry: delivery === 'not_delivered' ? 'safe' : 'unsafe' })
    assert.deepEqual((await f.events()).map(e => e.method).filter(m => m === 'launch' || m === 'reopen_windows'), effects)
  })
})

nativeTest('Electron launch distinguishes relay refusal from loss of the PID receipt', async t => {
  const hooks = "if(q.method==='resolve_launch'){send({protocol:'hanekawa-computer/28',appPath:'/Applications/Example.app',bundleId,name:'Example'});return;}"
  for (const [name, action, delivery] of [
    ['explicit refusal', 'process.exit(2)', 'not_delivered'],
    ['unexpected exit', 'process.exit(1)', 'unknown'],
    ['empty reply', 'process.exit(0)', 'unknown'],
    ['invalid PID', "console.log('{}')", 'unknown'],
  ] as const) await t.test(name, async t => {
    const f = await fixture(t, { hooks, prelude: `if(process.argv[2]==='--electron-drag-relay'){${action};}` })
    const result = await createComputerTool(f.host).execute({ operation: 'launch', app: 'Example', backgroundDrag: true },
      { cwd: f.root, sessionId: 'chat-1', readFiles: new Set() })
    assert.equal(result.ok, false)
    const details = result.errorDetails as { code: string; disposition: unknown }
    assert.equal(details.code, delivery === 'not_delivered' ? 'UNSUPPORTED' : 'DRIVER_LOST')
    assert.deepEqual(details.disposition, { delivery, retry: delivery === 'not_delivered' ? 'safe' : 'unsafe' })
  })
})

nativeTest('Electron launch is acknowledged by the relay PID, before its readiness check', async t => {
  const hooks = "if(q.method==='resolve_launch'){send({protocol:'hanekawa-computer/28',appPath:'/Applications/Example.app',bundleId,name:'Example'});return;}"
  const input = { operation: 'launch' as const, app: 'Example', backgroundDrag: true }
  // Both helper and relay are the fixture executable. Simulate a launched
  // process whose connection closes during the first readiness probe.
  const confirmed = await fixture(t, { hooks, prelude: `
if(process.argv[2]==='--electron-drag-relay'){
  process.stdout.write(JSON.stringify({processId:123})+'\\n');
  process.stdin.once('data',()=>process.exit(0));
}` })
  await assert.rejects(confirmed.run(input), { code: 'UNSUPPORTED', delivery: 'delivered_unverified' })

  const silent = await fixture(t, { hooks })
  await assert.rejects(silent.run({ ...input, waitMs: 500 }), { code: 'ETIMEDOUT', delivery: 'unknown' })
})

nativeTest('launch resolves one target and waits for consent before starting the app', async t => {
  const f = await fixture(t, { hooks: `
if(q.method==='resolve_launch'){send({protocol:'hanekawa-computer/28',appPath:'/Applications/Example.app',bundleId:'example.app',name:'Example'});return;}
if(q.method==='launch'){send({protocol:'hanekawa-computer/28',bundleId:q.bundleId,name:'Example',processId:123,launchTimeMs,windows});return;}` })
  const input = { operation: 'launch' as const, app: 'Example' }
  await assert.rejects(f.run(input, 'chat', { approveApp: async () => false }), { code: 'APP_ACCESS_DENIED' })
  const approved = await f.run(input, 'chat', { approveApp: async target => {
    assert.equal(target.bundleId, 'example.app')
    assert.equal((await f.events()).some(e => e.method === 'launch'), false)
    return true
  } })
  assert.ok(data(approved).snapshotId)
  assert.equal((await f.events()).filter(e => e.method === 'launch').length, 1)
})

nativeTest('bind launches an installed app in the background only after approval, with an explicit opt-out', async t => {
  const f = await fixture(t, { hooks: `
if(q.method==='bind'){send({protocol:'hanekawa-computer/28',appPath:'/Applications/Example.app',bundleId:'example.app',name:'示例'});return;}
if(q.method==='launch'){send({protocol:'hanekawa-computer/28',bundleId:q.bundleId,name:'示例',processId:123,launchTimeMs,windows});return;}` })
  const input = { operation: 'bind' as const, app: '示例' }
  const approveApp = async () => { assert.fail('opt-out must not prompt to launch') }
  await assert.rejects(f.run({ ...input, launchIfNeeded: false }, 'chat', { approveApp }), { code: 'APP_NOT_RUNNING' })
  await assert.rejects(f.run(input, 'chat', { approveApp: async () => false }), { code: 'APP_ACCESS_DENIED' })
  const bound = data(await f.run(input, 'chat', { approveApp: async target => {
    assert.deepEqual(target, { bundleId: 'example.app', name: '示例' })
    assert.deepEqual((await f.events()).map(e => e.method), ['bind', 'bind', 'bind'])
    return true
  } }))
  assert.ok(bound.snapshotId)
  const launches = (await f.events()).filter(e => e.method === 'launch')
  assert.equal(launches.length, 1)
  assert.equal(launches[0]?.activate, false)
})

nativeTest('bind reopens an approved running app with no windows and observes the resulting window', async t => {
  const f = await fixture(t, { windows: [], hooks: `
if(q.method==='reopen_windows'){liveWindows=${JSON.stringify(windows)};send({windows:liveWindows,delivery:'delivered_unverified'});return;}` })
  const input = { operation: 'bind' as const, app: 'example.app', launchIfNeeded: false }
  await assert.rejects(f.run(input, 'chat', { approveApp: async () => false }), { code: 'APP_ACCESS_DENIED' })
  const bound = data(await f.run(input, 'chat', { approveApp: async target => {
    assert.equal(target.processId, 123)
    assert.deepEqual((await f.events()).map(e => e.method), ['bind', 'bind'])
    return true
  } }))
  assert.equal(bound.windowId, 'w1')
  assert.equal(bound.mode, 'full')
  assert.match(bound.text, /\be0 button\b/)
  assert.deepEqual((await f.events()).map(e => e.method), ['bind', 'bind', 'bind', 'list_windows', 'reopen_windows', 'set_target_window', 'observe'],
    'the approved target is resolved again before opening any window')
})

nativeTest('a window change during initial binding returns a recoverable appId', async t => {
  const f = await fixture(t, {
    prelude: 'let changed=false;',
    hooks: "if(q.method==='observe' && !changed){changed=true;fail('WINDOW_CHANGED');return;}",
  })
  const bound = await f.bind()
  assert.equal(bound.complete, false)
  assert.equal(bound.snapshotId, undefined)
  assert.match(bound.text, /get_state/)
  const fresh = data(await f.run({ operation: 'get_state', appId: bound.appId }))
  assert.equal(fresh.appId, bound.appId)
  assert.ok(fresh.snapshotId)
})

nativeTest('resolver candidates pass through the helper boundary without prompting or launching', async t => {
  const candidates = [{ name: 'Safari浏览器', bundleName: 'Safari', bundleId: 'com.apple.Safari', isRunning: false, appPath: '/Applications/Safari.app' }]
  const f = await fixture(t, {
    hooks: `if(q.method==='bind'){
      process.stdout.write(JSON.stringify({id:q.id,error:{code:'APP_NOT_FOUND',message:'No exact match',delivery:'not_delivered',candidates:${JSON.stringify(candidates)}}})+'\\n');
      return;
    }`,
  })
  await assert.rejects(f.run({ operation: 'bind', app: 'Safar' }, 'chat', { approveApp: async () => { assert.fail('unresolved target') } }),
    { code: 'APP_NOT_FOUND', candidates })
  assert.deepEqual((await f.events()).map(e => e.method), ['bind'])
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const announceTakeover = `
if(q.method==='bind' && q.app==='example.app'){
  const timer=setInterval(()=>{
    if(!fs.existsSync(log+'.takeover'))return;
    clearInterval(timer);
    process.stdout.write('{"event":"synthetic_focus_takeover"}\\n');
  },5);
  timer.unref();
}`

async function takeOver(f: Awaited<ReturnType<typeof fixture>>) {
  await writeFile(join(f.root, 'events.takeover'), '')
  const deadline = Date.now() + 3000
  while (!f.host.listActiveBindings().some(b => b.takenOver)) {
    assert.ok(Date.now() < deadline, 'bound helper signalled user takeover')
    await sleep(5)
  }
}

nativeTest('a pre-cancelled direct call never starts a helper or displaces the active turn', async t => {
  const f = await fixture(t)
  const cancelled = () => assert.rejects(
    f.run({ operation: 'status' }, 'chat-1', { turnId: 'cancelled', signal: AbortSignal.abort() }),
    { code: 'ABORTED', delivery: 'not_delivered' })
  await cancelled()
  // Give node:test a turn to detect orphaned rejections from the dispatch chain.
  await sleep(0)
  await assert.rejects(readFile(join(f.root, 'events')), { code: 'ENOENT' })
  const prompted = deferred<void>(), approval = deferred<boolean>()
  const pending = f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', {
    turnId: 'active', approveApp: () => { prompted.resolve(); return approval.promise },
  })
  await prompted.promise
  await cancelled()
  approval.resolve(true)
  assert.ok(data(await pending).snapshotId)
  assert.equal((await f.run({ operation: 'status' }, 'chat-1', { turnId: 'active' })).envelope.ok, true)
  assert.equal((await f.events()).filter(e => e.method === 'status').length, 1)
})

nativeTest('a consent callback that cancels synchronously cannot leak its own later rejection', async t => {
  const f = await fixture(t)
  const controller = new AbortController()
  await assert.rejects(f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', {
    signal: controller.signal,
    approveApp: async () => {
      controller.abort()
      throw new Error('dialog closed during setup')
    },
  }), { code: 'ABORTED', delivery: 'not_delivered' })
  await sleep(0)
  assert.deepEqual((await f.events()).map(e => e.method), ['bind'])
})

nativeTest('app approval receives the lifetime of this consent, including soft takeover', async t => {
  for (const code of ['USER_TAKEOVER', 'DESKTOP_LOCKED_PAUSED', 'ABORTED']) await t.test(code, async t => {
    const f = await fixture(t, { hooks: announceTakeover })
    const { monitor } = desktop(t, f.host)
    const controller = new AbortController()
    const prompted = deferred<AbortSignal | undefined>()
    const approval = deferred<void>()
    await f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', { turnId: 'one' })
    const pending = createComputerTool(f.host).execute({ operation: 'bind', app: 'other' }, {
      cwd: f.root, sessionId: 'chat-1', currentTurnId: 'one', readFiles: new Set(), abortSignal: controller.signal,
      askUserQuestionBridge: { ask: async (request, signal) => {
        prompted.resolve(signal)
        await approval.promise
        return { kind: 'answers', answers: { [request.questions[0]!.question]: '允许' } }
      } },
    })
    const signal = await prompted.promise
    if (code === 'USER_TAKEOVER') await takeOver(f)
    else if (code === 'DESKTOP_LOCKED_PAUSED') monitor.emit('lock-screen')
    else controller.abort()
    approval.resolve()
    assert.equal(((await pending).errorDetails as { code: string }).code, code)
    assert.equal(signal?.aborted, true)
    assert.equal((await f.events()).filter(e => e.method === 'bind').length, 2, 'late approval did not resume binding')
  })
})

nativeTest('activation while app consent is open revokes the request, not the original binding', async t => {
  for (const running of [false, true]) await t.test(running ? 'running app without a window' : 'stopped app', async t => {
    const f = await fixture(t, { hooks: announceTakeover + `
if(q.method==='bind' && q.app==='other'){
  bundleId='other';liveWindows=[];
  send(${running ? "{protocol:'hanekawa-computer/28',bundleId,name:'Other',processId:456,launchTimeMs,windows:[]}" : "{protocol:'hanekawa-computer/28',bundleId,name:'Other',appPath:'/Applications/Other.app'}"});
  return;
}
if(q.method==='launch'){send({protocol:'hanekawa-computer/28',bundleId,name:'Other',processId:456,launchTimeMs,windows});return;}
if(q.method==='reopen_windows'){liveWindows=windows;send({windows,delivery:'delivered_unverified'});return;}` })
    const original = data(await f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', { turnId: 'one' }))
    const prompted = deferred<void>()
    const approval = deferred<boolean>()
    const target = { operation: 'bind' as const, app: 'other' }
    const rejected = assert.rejects(f.run(target, 'chat-1', {
      turnId: 'one', approveApp: () => { prompted.resolve(); return approval.promise },
    }), { code: 'USER_TAKEOVER', delivery: 'not_delivered' })
    await prompted.promise
    await takeOver(f)
    approval.resolve(true)
    await rejected
    const events = await f.events()
    const candidatePid = events.filter(e => e.method === 'bind').at(-1)!.pid
    assert.deepEqual(events.filter(e => e.pid === candidatePid).map(e => e.method), ['bind'])
    assert.throws(() => process.kill(candidatePid, 0), { code: 'ESRCH' })
    assert.deepEqual(f.host.listActiveBindings().map(b => b.appId), [original.appId])
    const next = data(await f.run({ operation: 'get_state', appId: original.appId }, 'chat-1', { turnId: 'two' }))
    assert.equal(next.mode, 'full')
    await assert.rejects(f.run(target, 'chat-1', { turnId: 'two', approveApp: async () => false }),
      { code: 'APP_ACCESS_DENIED' }, 'stale approval was not cached')
  })
})

nativeTest('takeover after launch dispatch retains the receipt and never repeats the command', async t => {
  for (const [name, reply, delivery] of [
    ['acknowledged', "send({protocol:'hanekawa-computer/28',bundleId:'other',name:'Other',processId:456,launchTimeMs,windows})", 'delivered_unverified'],
    ['post-open failure', "fail('PROCESS_CHANGED','delivered_unverified')", 'delivered_unverified'],
    ['lost reply', 'process.exit(1)', 'unknown'],
  ] as const) await t.test(name, async t => {
    const f = await fixture(t, { hooks: announceTakeover + `
if(q.method==='resolve_launch'){send({protocol:'hanekawa-computer/28',appPath:'/Applications/Other.app',bundleId:'other',name:'Other'});return;}
if(q.method==='launch'){
  bundleId='other';
  while(!fs.existsSync(log+'.finish'))await new Promise(r=>setTimeout(r,5));
  ${reply};
  return;
}` })
    const first = await f.bind()
    const pending = assert.rejects(f.run({ operation: 'launch', app: 'other' }), {
      code: 'USER_TAKEOVER', delivery,
    })
    const launch = await waitForEvent(f, 'launch')
    await takeOver(f)
    await writeFile(join(f.root, 'events.finish'), '')
    await pending
    assert.deepEqual((await f.events()).filter(e => e.pid === launch.pid).map(e => e.method), ['resolve_launch', 'launch'])
    assert.deepEqual(f.host.listActiveBindings().map(b => b.appId), [first.appId])
  })
})

function computerRunner(f: Awaited<ReturnType<typeof fixture>>, record: (result: ToolResultRecord) => Promise<void>, maxChars?: number) {
  const gate = new PermissionGate(async () => true, [], { mode: 'bypass', cwd: f.root })
  const tool = createComputerTool(f.host)
  const runner = new ToolRunner([maxChars ? { ...tool, maxResultSizeChars: maxChars } : tool], gate, {
    onRecord: async entry => { if (entry.type === 'tool_result') await record(entry) },
  })
  let seq = 0
  return (input: ComputerOperation) => runner.run({ id: 'cu-' + ++seq, name: 'Computer', input },
    { cwd: f.root, sessionId: 'chat-1', readFiles: new Set() }, undefined, 'one')
}

nativeTest('Computer diagnostics survive session reload and stay out of success and failure payloads', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='press_key'){fail('UNSUPPORTED');return;}" })
  const store = new SessionStore(f.root)
  await store.init()
  const { id: sessionId } = await store.create()
  const { appId, snapshotId } = await f.bind('example.app', sessionId)
  const tool = createComputerTool(f.host)
  const gate = new PermissionGate(async () => true, [], { mode: 'bypass', cwd: f.root })
  let live = createTranscriptState()
  const runner = new ToolRunner([tool], gate, { onRecord: async record => {
    await store.appendRecord(sessionId, record)
    live = applySessionEvent(live, { type: 'record', record }).state
  } })
  const context = { cwd: f.root, sessionId, readFiles: new Set<string>() }
  const click = await runner.run({ id: 'click', name: tool.name, input: {
    operation: 'click', appId, ref: snapshotId + ':e0',
  } }, context)
  assert.ok(click.ok, click.content)
  const state = JSON.parse(click.content).data
  const batch = await runner.run({ id: 'batch', name: tool.name, input: {
    operation: 'batch', appId, snapshotId: state.snapshotId,
    steps: [{ operation: 'click', ref: state.snapshotId + ':e0' }, { operation: 'press_key', key: 'Return' }],
  } }, context)
  assert.equal(batch.ok, false)
  assert.match(batch.content, /"failedStepIndex":1/)

  const records = await store.loadRecords(sessionId)
  const [success, failure] = records.filter(record => record.type === 'tool_result')
  assert.equal(success?.display?.computerDiagnostics?.delivery, 'ax_semantic')
  assert.equal((failure?.errorDetails as { diagnostics: { errorCode: string } }).diagnostics.errorCode, 'UNSUPPORTED')
  for (const transcript of [live, createTranscriptState(records)]) {
    const rows = transcript.items.filter(item => item.tool?.computerResult)
    assert.deepEqual(rows.map(row => row.tool?.computerResult?.delivery), ['后台辅助功能操作', '后台辅助功能操作'])
    assert.equal(rows[1]?.tool?.computerResult?.batch?.failedStepIndex, 1)
  }

  const built = await new ContextBuilder().build({ records, tools: [tool] })
  const request = { model: 'test', cacheSource: 'agent:test' as const, tools: [tool],
    messages: built.messages, contextItems: built.contextItems }
  for (const payload of [buildAnthropicPayload(request), buildOpenAIPayload(request), buildResponsesPayload(request)]) {
    const wire = JSON.stringify(payload)
    assert.ok(wire.includes(JSON.stringify(click.content)) && wire.includes(JSON.stringify(batch.content)))
    assert.doesNotMatch(wire, /diagnostics|nativeRequests|hostElapsedMs/i)
  }
})

nativeTest('ToolRunner publishes a complete forum and the recorded short index targets the correct page', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe'){
    const nodes=value ? [{...${JSON.stringify(node)},label:'PAGE-TWO-READY'}] : ${JSON.stringify(forumNodes())};
    send({revision:++revision,sampledAt:Date.now(),scope:'window',processId:123,windowId:q.windowId,windows,bounds,nodes,truncated:false});return;
  }` })
  const { appId } = await f.bind()
  const records: ToolResultRecord[] = []
  const run = computerRunner(f, async record => { records.push(record) })
  await run({ operation: 'get_state', appId, disableDiffing: true })
  const state = JSON.parse(records[0]!.content).data as ComputerState
  assert.ok(state.complete)
  assert.deepEqual(state.truncationReasons, [])
  assert.deepEqual(state.text.match(/BODY-\d+-END/g), Array.from({ length: 11 }, (_, i) => 'BODY-' + i + '-END'))
  const prefix = state.text.match(/^snapshotId=([^;]+)/)![1]
  const index = state.text.match(/^\t*(e\d+) link "page2"/m)![1]
  const ref = prefix + ':' + index
  await run({ operation: 'click', appId, ref })
  assert.match(records[1]!.content, /PAGE-TWO-READY/)
  await run({ operation: 'click', appId, ref })
  assert.equal(records[2]!.ok, false)
  assert.match(records[2]!.content, /not in the latest AX snapshot/)
  assert.deepEqual((await f.events()).filter(e => e.method === 'click').map(e => e.index), [168])
})

nativeTest('ToolRunner records the AX tail even when 60 windows push the raw JSON past the result budget', async t => {
  const allWindows = Array.from({ length: 60 }, (_, i) => ({ ...windows[0], id: 'w' + (1 + i), title: 'Title-' + i + 'x'.repeat(240) }))
  const f = await fixture(t, { windows: allWindows, hooks: `if(q.method==='observe'){
    const nodes=Array.from({length:116},(_,index)=>({...${JSON.stringify(node)},index,identity:'n'+(index+1),value:index===115?'END-OF-TREE':'x'.repeat(90)}));
    send({revision:++revision,sampledAt:Date.now(),scope:'window',processId:123,windowId:q.windowId,windows,bounds,nodes,truncated:false});return;
  }` })
  const bound = data(await f.run({ operation: 'bind', app: 'example.app', windowId: 'w1' }))
  assert.ok(JSON.stringify(bound).length > 40_000)
  assert.ok(bound.complete && bound.text.includes('END-OF-TREE'))
  const records: ToolResultRecord[] = []
  const run = computerRunner(f, async record => { records.push(record) })
  const read = { operation: 'get_state' as const, appId: bound.appId }
  await run({ ...read, disableDiffing: true })
  assert.equal(records[0]!.ok, true)
  assert.ok(records[0]!.content.length <= 40_000)
  const full = JSON.parse(records[0]!.content).data as ComputerState
  assert.equal(full.mode, 'full')
  assert.match(full.text, /END-OF-TREE/)
  const receipt = JSON.parse(records[0]!.content).data
  assert.deepEqual(receipt.windows.map((w: { id: string }) => w.id), allWindows.map(w => w.id))
  assert.match(receipt.windowDetails, /get_state/)
  await run(read)
  assert.equal(JSON.parse(records[1]!.content).data.baseRevision, full.revision)
  await run({ ...read, windowId: 'w60' })
  assert.equal(JSON.parse(records[2]!.content).data.windows[59].title, allWindows[59]!.title)
})

nativeTest('a downstream result budget cut never acknowledges an unseen AX baseline', async t => {
  const f = await fixture(t)
  const { appId } = await f.bind()
  const read = { operation: 'get_state' as const, appId }
  const cut = computerRunner(f, async () => {}, 80)
  assert.match((await cut(read)).content, /Tool result truncated/)
  const recovered = data(await f.run(read, 'chat-1', { turnId: 'one' }))
  assert.equal(recovered.mode, 'full')
  assert.equal(recovered.baseRevision, null)
  assert.match(recovered.text, /\be0 button\b/)
})

nativeTest('an unwritten Computer result or an obsolete write acknowledgement cannot seed an AX diff', async t => {
  const f = await fixture(t)
  const { appId } = await f.bind()
  const read = { operation: 'get_state' as const, appId }
  const fail = computerRunner(f, async () => { throw new Error('record sink unavailable') })
  await assert.rejects(fail(read), /record sink unavailable/)
  const recording = deferred<void>()
  const resume = deferred<void>()
  const run = computerRunner(f, async () => { recording.resolve(); await resume.promise })
  const pending = run(read)
  await recording.promise
  const fresh = data(await f.run(read, 'chat-1', { turnId: 'one' }))
  resume.resolve()
  const old = JSON.parse((await pending).content).data as ComputerState
  assert.equal(old.mode, 'full')
  assert.equal(fresh.mode, 'full')
  assert.equal(data(await f.run(read, 'chat-1', { turnId: 'one' })).baseRevision, fresh.revision)
})

nativeTest('screenshot requests require a live window, never silently selecting another target', async t => {
  const f = await fixture(t, {
    windows: [...windows, { ...windows[0], id: 'w2', title: 'Second' }],
    hooks: "if(q.method==='list_windows'&&fs.existsSync(log+'.closed'))liveWindows=windows.slice(1);",
  })
  const { appId, snapshotId } = await f.bind()
  assert.equal(snapshotId, undefined, 'multi-window bind still offers a choice')
  const shot = { operation: 'screenshot', appId } as const
  await assert.rejects(f.run(shot), { code: 'WINDOW_CHANGED', delivery: 'not_delivered' })
  await f.run({ operation: 'get_state', appId, windowId: 'w1' })
  await writeFile(join(f.root, 'events.closed'), '')
  for (const request of [shot, { operation: 'get_state', appId, includeScreenshot: true }] as const) {
    await assert.rejects(f.run({ ...request, windowId: 'w1' }), { code: 'WINDOW_CHANGED', delivery: 'not_delivered' })
  }
  const beforeBatch = (await f.events()).length
  const batch = await f.run({ operation: 'batch', appId, steps: [{ ...shot, windowId: 'w1' }, { ...shot, windowId: 'w2' }] })
  assert.equal(batch.envelope.ok, false)
  assert.equal((batch.envelope.error as { code: string }).code, 'WINDOW_CHANGED')
  assert.deepEqual(batch.envelope.batch, { completedSteps: 0, failedStepIndex: 0, skippedSteps: 1,
    steps: [{ index: 0, operation: 'screenshot', ok: false, delivery: 'not_delivered' }] })
  assert.equal(batch.envelope.data, undefined, 'the vanished window has no live snapshot')
  assert.equal((await f.events()).slice(beforeBatch).some(e => e.method === 'observe'), false, 'never recover onto the other window')
  assert.equal((await f.events()).some(e => e.method === 'screenshot' || e.method === 'observe_with_screenshot'), false)
  const gone = await f.run({ operation: 'wait_for', appId, waitMs: 100, condition: { kind: 'window', windowId: 'w1', state: 'absent' } })
  assert.equal(data(gone).wait?.status, 'matched')
  const recovered = await f.run({ ...shot, windowId: 'w2' })
  assert.ok(recovered.image?.bytes.length)
  assert.equal(data(recovered).windowId, 'w2')
})

nativeTest('a live snapshot at batch entry never authorizes recovery on another window', async t => {
  for (const operation of ['screenshot', 'click'] as const) {
    const f = await fixture(t, {
      windows: [...windows, { ...windows[0], id: 'w2', title: 'Second' }],
      hooks: `if(q.method==='list_windows' && fs.existsSync(log+'.closed'))liveWindows=windows.slice(1);
        if(q.method==='click'){fail('STALE_SNAPSHOT');return;}`,
    })
    const { appId } = await f.bind()
    const { snapshotId } = data(await f.run({ operation: 'get_state', appId, windowId: 'w1' }))
    assert.ok(snapshotId)
    await writeFile(join(f.root, 'events.closed'), '')
    const before = (await f.events()).length
    const step = operation === 'screenshot' ? { operation, appId, windowId: 'w1' } : { operation, appId, ref: snapshotId + ':e0' }
    const batch = await f.run({ operation: 'batch', appId, steps: [step] })
    assert.equal(batch.envelope.ok, false)
    assert.equal((batch.envelope.error as { code: string }).code, operation === 'screenshot' ? 'WINDOW_CHANGED' : 'STALE_SNAPSHOT')
    assert.equal(batch.envelope.data, undefined)
    assert.equal('liveSnapshotId' in (batch.envelope.batch as object), false)
    const events = (await f.events()).slice(before)
    assert.equal(events.some(e => e.method === 'observe' || e.method === 'screenshot' || e.windowId === 'w2'), false)
  }
})

nativeTest('application AX retires a closed preview target without losing consent or overriding manual dismissal', async t => {
  for (const dismissed of [false, true]) {
    const f = await fixture(t, { hooks: `
      if(q.method==='set_target_window'){send({ok:true,background:true,windowNumber:q.windowId?9:undefined});return;}
      if(q.method==='observe' && q.scope==='application' && fs.existsSync(log+'.closed'))liveWindows=[];` })
    f.host.setPreviewSurface('chat-1')
    f.host.setPreviewVisible(true)
    const { appId } = data(await f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', { approveApp: async () => true }))
    await f.host.setPreviewByUser(appId, true)
    const before = f.host.listActiveBindings()[0]!.previewStreamId
    assert.ok(before)
    const read = { operation: 'get_state', appId, scope: 'application' } as const
    await f.run(read)
    assert.equal(f.host.listActiveBindings()[0]!.previewStreamId, before)
    if (dismissed) await f.host.setPreviewByUser(appId, false)
    await writeFile(join(f.root, 'events.closed'), '')
    const app = data(await f.run(read))
    assert.ok(app.snapshotId)
    assert.equal(app.windowId, undefined)
    assert.equal(f.host.hasApprovedBinding('chat-1', appId), true)
    assert.equal(f.host.listActiveBindings()[0]!.previewOpen, false)
    const other = await f.bind('other')
    const next = f.host.listActiveBindings().find(b => b.appId === other.appId)!
    assert.equal(next.previewOpen, !dismissed)
    if (!dismissed) assert.ok(next.previewStreamId && next.previewStreamId !== before)
    assert.equal(data(await f.run({ operation: 'click', appId, ref: `${app.snapshotId}:e0` })).wait?.status, 'settled')
    assert.ok((await f.events()).some(e => e.method === 'set_preview' && !e.enabled))
  }
})

function shotContext(f: Awaited<ReturnType<typeof fixture>>, failure?: { index: number; throws: boolean }): ToolContext {
  let index = 0
  return { cwd: f.root, sessionId: 'chat-1', readFiles: new Set(), imageAttachments: {
    async importImage(sessionId, _bytes, name) {
      index++
      if (failure?.index === index) {
        if (failure.throws) throw new Error('fixture store unavailable')
        return { ok: false, reason: 'store-write-failed', message: 'fixture store unavailable' }
      }
      const ref = makeImageAttachmentRef({ name, ownerSessionId: sessionId, id: 'shot-' + index, width: index * 2, height: index * 3 })
      return { ok: true, value: { ref, metadata: { originalWidth: 8, originalHeight: 6, sentWidth: ref.width, sentHeight: ref.height, localPath: '/scratch/shot.png' }, animated: false } }
    },
  } }
}

nativeTest('batch screenshots keep their own capture geometry and flag superseded samples as historical', async t => {
  const f = await fixture(t, {
    windows: [...windows, { ...windows[0], id: 'w2', title: 'Second' }],
    hooks: `if(q.method==='list_windows'){
      const width=400+revision;
      liveWindows=[{...windows[0],bounds:{...bounds,width,height:width*0.75}},windows[1]];
    }
    if(q.method==='screenshot'){
      send({revision:++revision,sampledAt:Date.now(),processId:123,windowId:q.windowId,bounds:liveWindows.find(w=>w.id===q.windowId).bounds,windowNumber:q.windowNumber,width:8,height:6,png});return;
    }`,
  })
  const { appId } = await f.bind()
  const shot = { operation: 'screenshot', windowId: 'w1' }
  const tool = createComputerTool(f.host)
  const result = await tool.execute({ operation: 'batch', appId, steps: [
    shot, { ...shot, windowId: 'w2' }, shot, { operation: 'get_state', scope: 'application' },
  ] }, shotContext(f))
  assert.equal(result.ok, true)
  assert.equal(result.images?.length, 3)
  const { data: state } = JSON.parse(result.content.split('\n')[0]!)
  assert.equal(state.boundsInPoints, undefined)
  const captures = state.batch.steps.slice(0, 3)
  for (const [index, step] of captures.entries()) {
    assert.equal(step.imageIndex, index + 1)
    assert.equal(step.screenshot.windowId, ['w1', 'w2', 'w1'][index])
    assert.equal(step.screenshot.revision, index + 1)
    assert.equal(step.screenshot.boundsInPoints.width, [400, 800, 402][index])
    assert.deepEqual(step.screenshot.imageSizeInPixels, { width: 8, height: 6 })
    assert.deepEqual(step.screenshot.attachedSizeInPixels, { width: (index + 1) * 2, height: (index + 1) * 3 })
    assert.equal(step.screenshot.historical, true)
  }
  assert.equal(result.content.match(/Historical observation/g)?.length, 3)
  assert.doesNotMatch(result.content, /click_at uses/)
  assertNoImageBytes(result)
  const current = await tool.execute({ operation: 'batch', appId, steps: [shot, shot] }, shotContext(f))
  const final = JSON.parse(current.content.split('\n')[0]!).data.batch.steps[1].screenshot
  assert.equal(final.historical, false)
  assert.match(current.content, /window-local points/)
})

nativeTest('attachment faults keep valid pictures, exact step status, delivered input and an unacknowledged AX baseline', async t => {
  for (const failure of [{ index: 2, throws: false }, { index: 1, throws: true }, { index: 2, throws: true }]) {
    const f = await fixture(t, { hooks: combinedHook() })
    const { appId, snapshotId } = await f.bind()
    const input = { operation: 'batch', appId, steps: [
      { operation: 'click', ref: `${snapshotId}:e0` }, { operation: 'screenshot' }, { operation: 'get_state', includeScreenshot: true },
    ] }
    const tool = createComputerTool(f.host)
    const gate = new PermissionGate(async () => true, [], { mode: 'bypass', cwd: f.root })
    const runner = new ToolRunner([tool], gate, { onRecord: async () => {} })
    const result = await runner.run({ id: 'attach', name: 'Computer', input }, shotContext(f, failure), undefined, 'one')
    assert.equal(result.ok, false)
    assert.equal(result.images?.length, 1)
    assert.ok(result.content.length <= 40_000)
    const parsed = computerResultOf(result.content, true, result.errorDetails)
    assert.match(parsed.error ?? '', /fixture store unavailable/)
    assert.doesNotMatch(result.content, /DRIVER_LOST|Bind again/)
    assert.equal(parsed.batch?.completedSteps, 3)
    const details = result.errorDetails as { code: string; disposition: unknown }
    assert.equal(details.code, 'ATTACHMENT_FAILED')
    assert.deepEqual(details.disposition, { delivery: 'delivered_unverified', retry: 'unsafe' })
    const runs = computerRuns(computerStepOf(input).computer, parsed, result.images)
    assert.equal(runs[failure.index]!.status, 'failed')
    assert.equal(runs[failure.index]!.image, undefined)
    assert.equal(runs[3 - failure.index]!.image?.id, result.images[0]!.id)
    assert.equal(runs[0]!.status, 'done')
    assert.match(parsed.axText ?? '', /\be0 button\b/)
    assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
    const read = data(await f.run({ operation: 'get_state', appId }, 'chat-1', { turnId: 'one' }))
    assert.equal(read.mode, 'full')
    assert.equal(read.baseRevision, null)
    assertNoImageBytes(result)
  }
})

nativeTest('a single combined read only seeds a direct caller’s diff after its image is delivered', async t => {
  const f = await fixture(t, { hooks: combinedHook() })
  const { appId } = await f.bind()
  const tool = createComputerTool(f.host)
  const read = { operation: 'get_state', appId } as const
  const combined = { ...read, includeScreenshot: true }
  const failed = await tool.execute(combined, shotContext(f, { index: 1, throws: true }))
  assert.equal(failed.ok, false)
  assert.equal(failed.images, undefined)
  assert.match(computerResultOf(failed.content, true).axText ?? '', /\be0 button\b/)
  assert.equal(data(await f.run(read)).mode, 'full')
  const success = await tool.execute(combined, shotContext(f))
  assert.equal(success.ok, true)
  const { data: current } = JSON.parse(success.content.split('\n')[0]!)
  assert.deepEqual(current.attachedSizeInPixels, { width: 2, height: 3 })
  assert.equal(data(await f.run(read)).baseRevision, current.revision)
})

nativeTest('native batch failure remains primary if an earlier attachment also fails', async t => {
  const f = await fixture(t)
  const { appId } = await f.bind()
  const input = { operation: 'batch', appId, steps: [
    { operation: 'screenshot' }, { operation: 'screenshot', windowId: 'w2' }, { operation: 'get_state' },
  ] }
  const result = await createComputerTool(f.host).execute(input, shotContext(f, { index: 1, throws: true }))
  assert.equal(result.ok, false)
  assert.equal((result.errorDetails as { code: string }).code, 'WINDOW_CHANGED')
  assert.equal(result.errorCode, 'not_found')
  const parsed = computerResultOf(result.content, true, result.errorDetails)
  assert.match(parsed.error ?? '', /requested window/)
  assert.match(parsed.error ?? '', /fixture store unavailable/)
  assert.equal(parsed.batch?.completedSteps, 1)
  const steps = computerRuns(computerStepOf(input).computer, parsed, result.images)
  assert.deepEqual(steps.map(step => step.status), ['failed', 'failed', 'skipped'])
  assert.ok(steps.every(step => !step.image))
})

nativeTest('attachment failures budget the error, 8 capture receipts, escaped AX rows and captions together', async t => {
  const f = await fixture(t, {
    windows: Array.from({ length: 100 }, (_, i) => ({ ...windows[0], id: 'w' + (i + 1), title: 'T-'.repeat(248) })),
    hooks: combinedHook(`observation.nodes=Array.from({length:22},(_,index)=>({...observation.nodes[0],
      index,identity:'n'+(index+1),role:'AXTextArea',value:index===21?'END-OF-TREE':'"'.repeat(480)}));`),
  })
  const { appId } = await f.bind()
  const input = { operation: 'batch', appId, windowId: 'w1', steps: [
    ...Array.from({ length: 7 }, () => ({ operation: 'screenshot' })), { operation: 'get_state', includeScreenshot: true },
  ] }
  const result = await createComputerTool(f.host).execute(input, shotContext(f, { index: 3, throws: false }))
  assert.equal(result.ok, false)
  assert.ok(result.content.length <= 40_000)
  assert.equal(result.images?.length, 7)
  const header = JSON.parse(result.content.split('\n').find(line => line.startsWith('{'))!)
  assert.equal(header.ok, false)
  assert.equal(header.data.windows.length, 100)
  assert.equal(header.data.revision, header.batch.steps[7].screenshot.revision + 1)
  assert.equal(header.batch.steps[2].imageIndex, undefined)
  assert.equal(header.batch.steps[7].imageIndex, 7)
  const parsed = computerResultOf(result.content, true, result.errorDetails)
  assert.match(parsed.axText ?? '', /END-OF-TREE/)
  assert.doesNotMatch(parsed.axText ?? '', /Historical observation/)
  assertNoImageBytes(result)
})

nativeTest('stopped apps reject old, future and missing helper protocol before consent or any launch', async t => {
  for (const protocol of ['hanekawa-computer/27', 'hanekawa-computer/29', undefined]) {
    const resolved = { protocol, appPath: '/Applications/Example.app', name: 'Example', bundleId: 'example.app' }
    const f = await fixture(t, { hooks: "if(q.method==='resolve_launch'||q.method==='bind'){send(" + JSON.stringify(resolved) + ");return;}" })
    for (const operation of ['bind', 'launch'] as const) {
      await assert.rejects(f.run({ operation, app: 'example.app' }, 'chat-1', {
        approveApp: async () => assert.fail('unverified helper prompted for launch'),
      }), /Incompatible Computer helper/)
    }
    assert.deepEqual((await f.events()).map(e => e.method), ['bind', 'resolve_launch'])
    assert.deepEqual(f.host.listActiveBindings(), [])
  }
})

nativeTest('a changed purpose on an untitled control consumes the rejected ref and requires a fresh observation', async t => {
  const unnamed = { ...node, label: '', value: '' }
  const f = await fixture(t, { hooks: "if(q.method==='observe'){send({revision:++revision,sampledAt:Date.now(),scope:'window',processId:123,windowId:q.windowId,windows,bounds,nodes:[{..." +
    JSON.stringify(unnamed) + ",hints:{help:revision===1?'Save':'Delete'}}],truncated:false});return;}" +
    "if(q.method==='click'){fail('STALE_SNAPSHOT');return;}" })
  const first = await f.bind()
  assert.match(first.text, /e0 button help="Save"/)
  const click = { operation: 'click', appId: first.appId, ref: first.snapshotId + ':e0' } as const
  await assert.rejects(f.run(click), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run(click), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
  const next = data(await f.run({ operation: 'get_state', appId: first.appId }))
  assert.match(next.text, /e0 button help="Delete"/)
  assert.notEqual(first.snapshotId, next.snapshotId)
})

const textSource = '文'.repeat(480) + '\u0001'.repeat(4096) + '结尾👨‍👩‍👧‍👦'
const clippedEditor = { ...node, role: 'AXTextArea', value: textSource.slice(0, 480), actions: [],
  clipped: { value: { shown: 480, total: textSource.length, readable: true } } }
function textHooks(nodes: unknown[], override = '') {
  return `if(q.method==='observe'){
    send({revision:++revision,scope:q.scope,processId:123,windowId:q.windowId,windows,sampledAt:Date.now(),
      bounds:q.scope==='application'?undefined:bounds,nodes:${JSON.stringify(nodes)},truncated:false});return;
  }
  if(q.method==='read_text'){
    const source=${JSON.stringify(textSource)};
    const page={revision,processId:123,index:q.index,field:q.field,offset:q.offset,total:source.length,text:source.slice(q.offset,q.offset+q.length)};
    ${override}
    send(page);return;
  }`
}
function textInput(state: ComputerState, offset = 480) {
  return { operation: 'read_text', appId: state.appId, ref: state.snapshotId + ':e0', offset, field: 'value', length: 4096 } as const
}

nativeTest('ToolRunner continues one published field exactly, across pages, without re-observing or seeding a diff', async t => {
  const f = await fixture(t, { hooks: textHooks([clippedEditor]) })
  const { appId } = await f.bind()
  const run = computerRunner(f, async () => {})
  const state = JSON.parse((await run({ operation: 'get_state', appId })).content).data as ComputerState
  assert.equal(state.complete, false)
  assert.deepEqual(state.truncationReasons, ['text_limit'])
  assert.match(state.nextRead!, /read_text/)
  assert.match(state.text, /e0 textArea.*\[value 480\/\d+\]/)
  const input = textInput(state)
  await assert.rejects(f.run(input, 'different-chat'), { code: 'SESSION_CLOSED' })
  const first = await run(input)
  assert.ok(first.ok && first.content.length <= 40_000)
  const { data: page } = JSON.parse(first.content)
  const diagnostics = first.display!.computerDiagnostics!
  assert.equal(page.revision, state.revision)
  assert.equal(page.ref, input.ref)
  assert.equal(page.nextOffset, 4576)
  assert.equal(page.done, false)
  assert.equal(page.unit, 'utf16')
  assert.equal(diagnostics.observations, 0)
  assert.equal(diagnostics.nativeRequests, 1)
  const last = JSON.parse((await run(textInput(state, page.nextOffset))).content).data
  assert.equal(last.nextOffset, null)
  assert.equal(last.done, true)
  assert.equal(clippedEditor.value + page.text + last.text, textSource)
  const events = (await f.events()).filter(e => e.method === 'read_text')
  assert.deepEqual(events.map(e => [e.index, e.revision, e.windowId]), [[0, state.revision, undefined], [0, state.revision, undefined]])
  const fresh = data(await f.run({ operation: 'get_state', appId }))
  assert.equal(fresh.mode, 'full')
  assert.equal(fresh.baseRevision, null)
  await assert.rejects(f.run(input), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).filter(e => e.method === 'read_text').length, 2)
})

nativeTest('read_text rejects guessed fields, omitted rows, invalid ranges, disabled, hosted and unacknowledged targets before native dispatch', async t => {
  const nodes = Array.from({ length: 90 }, (_, index) => ({
    ...clippedEditor, identity: 'n' + (index + 1), index,
    ...(index === 1 ? { enabled: false } : index === 2 ? { hostedBy: 'open_save_panel' } :
      index === 3 ? { value: '文'.repeat(200), clipped: { value: { shown: 200, total: textSource.length, readable: false } } } : {}),
  }))
  const f = await fixture(t, { hooks: textHooks(nodes) })
  const { appId } = await f.bind()
  const refresh = async () => data(await f.run({ operation: 'get_state', appId }))
  for (const index of [1, 2, 3, 89]) {
    const state = await refresh()
    assert.deepEqual(state.truncationReasons, ['output_budget', 'text_limit'])
    if (index === 89) assert.doesNotMatch(state.text, /^e89 /m)
    else assert.match(state.text, new RegExp('^e' + index + ' .*unavailable', 'm'))
    // Unpublished page rows are not yet refs. Visible but unreadable fields
    // remain ordinary UNSUPPORTED targets.
    await assert.rejects(f.run({ ...textInput(state), ref: state.snapshotId + ':e' + index }),
      { code: index === 89 ? 'STALE_SNAPSHOT' : 'UNSUPPORTED' })
  }
  await assert.rejects(f.run({ ...textInput(await refresh()), field: 'title' }), { code: 'UNSUPPORTED' })
  await assert.rejects(f.run(textInput(await refresh(), textSource.length)), { code: 'INVALID_INPUT' })
  const state = data(await f.host.run({ input: { operation: 'get_state', appId }, sessionId: 'chat-1', timeoutMs: 5000,
    afterResultRecorded: () => {} }))
  await assert.rejects(f.run(textInput(state)), { code: 'STALE_SNAPSHOT' })
  assert.ok(!(await f.events()).some(e => e.method === 'read_text'))
})

nativeTest('a changed field expires continuations and application scope never turns into a window snapshot', async t => {
  const f = await fixture(t, { hooks: textHooks([clippedEditor], "if (q.offset === 480) { fail('STALE_SNAPSHOT');return; }") })
  const { appId } = await f.bind()
  const read = async () => data(await f.run({ operation: 'get_state', appId, scope: 'application' }))
  const state = await read()
  assert.equal((await f.run(textInput(state, 0))).envelope.ok, true)
  await assert.rejects(f.run({ operation: 'press_key', appId, snapshotId: state.snapshotId, key: 'Return' }), { code: 'UNSUPPORTED' })
  const next = await read()
  await assert.rejects(f.run(textInput(next)), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run(textInput(next)), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).filter(e => e.method === 'read_text').length, 2)
})

nativeTest('malformed or mismatched helper text pages cannot become model output', async t => {
  for (const change of ['page.field="title"', 'page.revision++', 'page.total++', 'page.offset--',
    'page.text="\\ud800"', 'page.text=""', 'page.text="too long"', 'page.other="unexpected"']) {
    const f = await fixture(t, { hooks: textHooks([clippedEditor], change + ';') })
    const state = await f.bind()
    await assert.rejects(f.run({ ...textInput(state), length: 4 }), { code: 'DRIVER_LOST' })
    await assert.rejects(f.run(textInput(state)), { code: 'SESSION_CLOSED' })
  }
})

// Synthetic AX snapshots on the real stdio host. A live Electron process
// may auto-enable AX, so model that warm path separately from a successful
// explicit AXManualAccessibility request. These are not live GUI timings.
function webHook(stages: string[], change = '') {
  return `if(q.method==='observe'){
    const stage=${JSON.stringify(stages)}[revision]??'ready';
    const root={...${JSON.stringify(node)},role:'AXWindow',actions:[],label:'',value:''};
    const web={...root,role:'AXWebArea',identity:'n2',index:1,depth:1};
    const webShell=['ax_wake','web_shell'].includes(stage)?stage:undefined;
    const nodes=[root];
    if(!webShell && stage!=='missing') {
      if(stage==='native')nodes.push({...web,role:'AXProgressIndicator',value:'0.1',hints:{busy:true}});
      else {
        if(stage==='busy')web.hints={busy:true};
        nodes.push(web);
        if(stage==='ready')nodes.push({...${JSON.stringify(node)},label:'Visible',index:2,identity:'n3',depth:2});
      }
    }
    const result={revision:++revision,sampledAt:Date.now(),scope:q.scope,processId:123,windowId:q.windowId,
      windows:liveWindows,bounds:q.scope==='application'?undefined:bounds,nodes,truncated:stage==='partial',nativeReasons:stage==='partial'?['time_limit']:undefined,webShell};
    ${change}
    send(result);return;
  }`
}

nativeTest('web readiness: warm Electron, empty live web, native progress and ordinary empty shells never wait', async t => {
  for (const stage of ['ready', 'empty', 'native', 'missing']) {
    const f = await fixture(t, { hooks: webHook([stage]) })
    const result = await f.run({ operation: 'bind', app: 'example.app' })
    assert.equal(result.diagnostics?.observations, 1, stage)
    assert.equal(result.diagnostics?.stages.web_readiness, undefined)
    assert.equal(data(result).readiness, undefined)
    assert.equal(data(result).complete, true)
  }
})

nativeTest('web readiness: explicit cold Electron wake and browser shell sample only the approved window, publish once and stop at the first ready tree', async t => {
  for (const reason of ['ax_wake', 'web_shell']) {
    const f = await fixture(t, { windows: [{ ...windows[0], current: true }, { ...windows[0], id: 'w2' }],
      hooks: webHook([reason, 'missing', 'ready'], "liveWindows=windows.map(w=>({...w,current:w.id==='w2'?true:undefined}));") })
    let prompts = 0
    const response = await f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', { approveApp: async () => { prompts++; return true } })
    const first = data(response)
    assert.equal(prompts, 1)
    assert.equal(first.windowId, 'w1')
    assert.deepEqual(first.readiness, { status: 'ready', reason, resamples: 2 })
    assert.equal(first.revision, 3)
    assert.match(first.text, /Visible/)
    assert.equal(first.complete, true)
    const events = await f.events()
    assert.deepEqual(events.map(e => e.method), ['bind', 'bind', 'list_windows', 'set_target_window', 'observe', 'observe', 'observe'])
    const reads = events.slice(-3)
    assert.ok(reads.every(e => e.pid === reads[0]!.pid && e.windowId === 'w1'))
    assert.ok(reads.slice(1).every(e => e.resampleMs! >= 300 && e.resampleMs! <= 1500))
    assert.ok(reads[1]!.resampleMs! > reads[2]!.resampleMs!)
    const next = data(await f.run({ operation: 'get_state', appId: first.appId }))
    assert.equal(next.baseRevision, first.revision)
  }
})

nativeTest('web readiness: get_state times out with last evidence, no false deletions, stale references or speculative baseline', async t => {
  const f = await fixture(t, { hooks: webHook(['ready', 'busy', 'busy', 'busy', 'ready', 'busy', 'ready']) })
  const first = await f.bind()
  const read = { operation: 'get_state', appId: first.appId } as const
  const partial = data(await f.run(read))
  assert.deepEqual(partial.readiness, { status: 'timed_out', reason: 'web_busy', resamples: 2 })
  assert.equal(partial.complete, false)
  assert.equal(partial.truncated, false)
  assert.equal(partial.revision, 4)
  assert.equal(partial.mode, 'full')
  assert.match(partial.text, /Partial AX tree/)
  assert.match(partial.text, /busy/)
  assert.doesNotMatch(partial.text, /Visible/)
  await assert.rejects(f.run({ operation: 'click', appId: first.appId, ref: first.snapshotId + ':e2' }), { code: 'STALE_SNAPSHOT' })
  const next = data(await f.run(read))
  assert.equal(next.mode, 'full')
  const ready = data(await f.run(read))
  assert.deepEqual(ready.readiness, { status: 'ready', reason: 'web_busy', resamples: 1 })
  assert.equal(ready.baseRevision, next.revision)
  await f.run({ operation: 'batch', appId: first.appId, steps: [
    { operation: 'click', appId: first.appId, ref: ready.snapshotId + ':e2' }, read,
  ] })
  assert.deepEqual((await f.events()).filter(e => e.method === 'click').map(e => e.revision), [ready.revision])
})

nativeTest('web readiness: low remaining budget, subtree, screenshots, wait_for and truncated reads do not nest resampling', async t => {
  const f = await fixture(t, { hooks: combinedHook("observation.nodes[0].role='AXWebArea';observation.nodes[0].hints={busy:true};") +
    webHook(['ready', ...Array(10).fill('busy')]) })
  const { appId } = await f.bind()
  const read = { operation: 'get_state', appId } as const
  const low = data(await f.run(read, 'chat-1', { timeoutMs: 700 }))
  assert.deepEqual(low.readiness, { status: 'timed_out', reason: 'web_busy', resamples: 0 })
  assert.equal(data(await f.run({ ...read, rootRef: low.snapshotId + ':e0' })).readiness?.status, 'pending')
  await assert.rejects(f.run({ ...read, includeScreenshot: true }), { code: 'UNSUPPORTED' })
  await f.run(read, 'chat-1', { timeoutMs: 700 })
  assert.equal(data(await f.run({ ...read, includeScreenshot: true })).readiness?.status, 'pending')
  const waited = data(await f.run({ operation: 'wait_for', appId, waitMs: 100,
    condition: { kind: 'element', state: 'absent', labelIncludes: 'Visible' } }))
  assert.equal(waited.wait?.status, 'timed_out')
  assert.equal(waited.complete, false)
  assert.equal(data(await f.run({ ...read, scope: 'application' })).readiness, undefined)
  assert.ok(!(await f.events()).some(e => e.resampleMs))
  const g = await fixture(t, { hooks: webHook(['busy', 'partial']) })
  const partial = await g.bind()
  assert.equal(partial.readiness?.status, 'pending')
  assert.equal(partial.truncated, true)
  assert.equal(partial.complete, false)
  assert.equal(partial.revision, 2)
  assert.deepEqual(partial.truncationReasons, ['time_limit'])
  assert.match(partial.nextRead!, /Wait for the expected control.*Narrow get_state/)
})

nativeTest('web readiness: changed window, process or revision during a follow-up read cannot publish an earlier sample', async t => {
  for (const [change, code] of [
    ["result.windows=[{...windows[0],id:'w2'}];result.windowId='w2';", 'WINDOW_CHANGED'],
    ['result.bounds.x++;', 'WINDOW_CHANGED'],
    ['result.processId=456;', 'PROCESS_CHANGED'],
    ['result.revision--;', 'DRIVER_LOST'],
    ["result.webShell='ax_wake';", 'DRIVER_LOST'],
  ] as const) {
    const f = await fixture(t, { hooks: webHook(['ready', 'busy'], 'if(q.resampleMs){' + change + '}') })
    const { appId, snapshotId } = await f.bind()
    await assert.rejects(f.run({ operation: 'get_state', appId }), { code })
    await assert.rejects(f.run({ operation: 'click', appId, ref: snapshotId + ':e2' }),
      { code: code === 'WINDOW_CHANGED' ? 'STALE_SNAPSHOT' : 'SESSION_CLOSED' })
    assert.ok(!(await f.events()).some(e => e.method === 'click'))
  }
})

nativeTest('web readiness: closing a lane while resampling cancels IPC, removes consent and cannot retry late', async t => {
  const f = await fixture(t, { hooks: webHook(['ready', 'busy'], 'if(q.resampleMs)return;') })
  const { appId } = data(await f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', { approveApp: async () => true }))
  assert.ok(f.host.hasApprovedBinding('chat-1', appId))
  const pending = assert.rejects(f.run({ operation: 'get_state', appId }), { code: 'SESSION_CLOSED' })
  const deadline = Date.now() + 3000
  while (!(await f.events()).some(e => e.resampleMs)) {
    assert.ok(Date.now() < deadline)
    await sleep(5)
  }
  f.host.closeLane('chat-1')
  await pending
  assert.ok(!f.host.hasApprovedBinding('chat-1', appId))
  await assert.rejects(f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', { approveApp: async () => false }),
    { code: 'APP_ACCESS_DENIED' })
  assert.equal((await f.events()).filter(e => e.resampleMs).length, 1)
})

nativeTest('web readiness: a hung resample has a local IPC watchdog and never republishes the obsolete snapshot', async t => {
  const f = await fixture(t, { hooks: webHook(['ready', 'busy'], 'if(q.resampleMs)return;') })
  const { appId } = await f.bind()
  await assert.rejects(f.run({ operation: 'get_state', appId }), { code: 'ETIMEDOUT', message: /readiness IPC/ })
  assert.deepEqual(f.host.listActiveBindings(), [])
  assert.equal((await f.events()).filter(e => e.resampleMs).length, 1)
})

nativeTest('web readiness: wait_for does not mistake a missing WebArea between documents for a deletion', async t => {
  const f = await fixture(t, { hooks: webHook(['ready', 'busy', 'missing', 'ready']) })
  const { appId, revision } = await f.bind()
  const state = data(await f.run({ operation: 'wait_for', appId, waitMs: 600,
    condition: { kind: 'element', state: 'absent', labelIncludes: 'Visible' } }))
  assert.equal(state.wait?.status, 'timed_out')
  assert.ok(state.revision >= 4)
  assert.equal(state.baseRevision, revision)
  assert.doesNotMatch(state.text, /- .*Visible/)
  assert.ok(!(await f.events()).some(e => e.resampleMs))
})

nativeTest('web readiness: a document gap at timeout is partial, cannot seed a diff, and ends with that wait', async t => {
  const f = await fixture(t, { hooks: webHook(['ready', 'web_shell', ...Array(12).fill('missing')]) })
  const { appId } = await f.bind()
  const state = data(await f.run({ operation: 'wait_for', appId, waitMs: 400,
    condition: { kind: 'element', state: 'absent', labelIncludes: 'Visible' } }))
  assert.equal(state.wait?.status, 'timed_out')
  assert.ok(state.revision >= 3)
  assert.deepEqual(state.readiness, { reason: 'web_shell', status: 'timed_out', resamples: 0 })
  assert.equal(state.complete, false)
  assert.equal(state.mode, 'full')
  assert.doesNotMatch(state.text, /- .*Visible/)
  const next = data(await f.run({ operation: 'get_state', appId }))
  assert.equal(next.mode, 'full')
  assert.equal(next.readiness, undefined)
  assert.ok(!(await f.events()).some(e => e.resampleMs))
})

nativeTest('web readiness: action settling skips a long inter-document gap without replaying input', async t => {
  const f = await fixture(t, { hooks: webHook(['ready', 'busy', ...Array(5).fill('missing'), 'ready']) })
  const { appId, snapshotId } = await f.bind()
  const state = data(await f.run({ operation: 'click', appId, ref: snapshotId + ':e2' }))
  assert.equal(state.wait?.status, 'settled')
  assert.ok(state.revision >= 8)
  assert.equal(state.complete, true)
  const events = await f.events()
  assert.equal(events.filter(e => e.method === 'click').length, 1)
  assert.ok(!events.some(e => e.resampleMs))
})

nativeTest('web readiness: a busy child frame does not delay bind, yet timeouts and matches stay partial', async t => {
  const f = await fixture(t, { hooks: webHook([], "nodes.push({...web,identity:'n4',index:3,depth:2,hints:{busy:true}});") })
  const first = await f.bind()
  assert.equal(first.revision, 1)
  assert.equal(first.complete, false)
  assert.deepEqual(first.readiness, { reason: 'web_partial', status: 'pending', resamples: 0 })
  assert.match(first.text, /Visible/)
  for (const state of ['absent', 'present'] as const) {
    const result = data(await f.run({ operation: 'wait_for', appId: first.appId, waitMs: 250,
      condition: { kind: 'element', state, labelIncludes: state === 'absent' ? 'missing' : 'Visible' } }))
    assert.equal(result.wait?.status, state === 'absent' ? 'timed_out' : 'matched')
    assert.equal(result.complete, false)
    assert.equal(result.readiness?.reason, 'web_partial')
  }
  assert.ok(!(await f.events()).some(e => e.resampleMs))
})

nativeTest('web readiness: a valid final reply followed by a malformed frame cannot publish a dead binding', async t => {
  for (const stage of ['first', 'resample']) {
    const f = await fixture(t, { hooks: webHook(stage === 'first' ? ['ready'] : ['busy', 'ready'], `
      if(${stage === 'first' ? 'true' : 'q.resampleMs'}) {
        process.stdout.write(JSON.stringify({id:q.id,result})+'\\n{invalid\\n');return;
      }`) })
    await assert.rejects(f.bind(), { code: 'DRIVER_LOST' })
    assert.deepEqual(f.host.listActiveBindings(), [])
    assert.equal((await f.events()).filter(e => e.method === 'observe').length, stage === 'first' ? 1 : 2)
  }
})

nativeTest('native list sampling expands by rootRef; only provider-backed virtual rows suggest scrolling', async t => {
  const f = await fixture(t, { hooks: webHook(['missing', 'missing', 'missing', 'missing', 'missing', 'ready', 'ready'], `
    if (revision <= 5) {
      const list={...web,role:'AXList'};
      const item={...web,role:'AXListItem',index:2,identity:'n3',depth:2,label:'Row 1'};
      if(q.rootIndex===1) result.nodes=[{...list,depth:0,index:0},{...item,depth:1,index:1}];
      else {
        result.truncated=true;
        if(revision===1) {list.rowCount=200;result.nativeReasons=['row_limit'];}
        else {list.virtualRows={exposed:1,total:200};result.nativeReasons=['virtualized'];}
        nodes.push(list,item);
      }
    }`) })
  const sampled = await f.bind()
  const appId = sampled.appId
  assert.deepEqual(sampled.truncationReasons, ['row_limit'])
  assert.match(sampled.text, /rows: 200, sampled/)
  assert.match(sampled.nextRead!, /rootRef/)
  assert.doesNotMatch(sampled.nextRead!, /scroll/)
  const subtree = data(await f.run({ operation: 'get_state', appId, rootRef: sampled.snapshotId + ':e1' }))
  assert.equal(subtree.complete, true)
  const virtual = data(await f.run({ operation: 'get_state', appId }))
  assert.equal(virtual.mode, 'full')
  assert.deepEqual(virtual.truncationReasons, ['virtualized'])
  assert.match(virtual.text, /e1 list \[virtualized: AX exposes 1\/200 rows\]/)
  assert.match(virtual.nextRead!, /Only scroll the marked list if/)
  const wait = { operation: 'wait_for', appId, waitMs: 500 } as const
  const absent = data(await f.run({ ...wait, condition: { kind: 'element', state: 'absent', labelIncludes: 'Row 90' } }))
  assert.equal(absent.wait?.status, 'unsupported')
  const present = data(await f.run({ ...wait, condition: { kind: 'element', state: 'present', labelIncludes: 'Row 1' } }))
  assert.equal(present.wait?.status, 'matched')
  assert.equal(present.complete, false)
  const fresh = data(await f.run({ operation: 'get_state', appId }))
  assert.equal(fresh.baseRevision, null)
  assert.equal(fresh.complete, true)
  assert.equal(data(await f.run({ operation: 'get_state', appId })).baseRevision, fresh.revision)
  assert.ok(!(await f.events()).some(e => e.method === 'scroll'))
})

nativeTest('deep web, large editor and unavailable native branches retain distinct causes on each new snapshot', async t => {
  const f = await fixture(t, { hooks: webHook(['empty', 'empty', 'missing', 'missing'], `
    result.truncated=true;
    if(revision===1) {
      for(let i=2;i<=36;i++)nodes.push({...web,role:'AXGroup',depth:i,index:i,identity:'n'+(i+1)});
      result.nativeReasons=['depth_limit'];
    } else if(revision===2) {
      const editor=${JSON.stringify(clippedEditor)};
      for(let i=2;i<1500;i++)nodes.push({...editor,depth:2,index:i,identity:'n'+(i+1)});
      result.nativeReasons=['node_limit','unsafe_read'];
    } else if(revision===3) {
      result.nodes=[];
      result.nativeReasons=['native_unknown','unsafe_read'];
    } else {
      result.nodes=[{...${JSON.stringify(clippedEditor)},enabled:false}];
      result.truncated=false;
    }`) })
  const deep = await f.bind()
  assert.deepEqual(deep.truncationReasons, ['depth_limit'])
  assert.match(deep.nextRead!, /deep parent with rootRef/)
  const read = { operation: 'get_state', appId: deep.appId } as const
  const large = data(await f.run({ ...read, rootRef: deep.snapshotId + ':e36' }))
  assert.deepEqual(large.truncationReasons, ['node_limit', 'unsafe_read', 'output_budget', 'text_limit'])
  assert.match(large.nextRead!, /privacy-unverified.*read_page.*nextCursor.*rootRef.*read_text/)
  assert.ok(large.text.length <= 28_000)
  assert.equal(large.complete, false)
  const unknown = data(await f.run(read))
  assert.deepEqual(unknown.truncationReasons, ['native_unknown', 'unsafe_read'])
  assert.match(unknown.nextRead!, /Refresh get_state/)
  assert.doesNotMatch(unknown.nextRead!, /rootRef|scroll|read_text/)
  const disabled = data(await f.run(read))
  assert.deepEqual(disabled.truncationReasons, ['text_limit'])
  assert.match(disabled.text, /unavailable/)
  assert.equal(disabled.nextRead, undefined)
  assert.ok(!(await f.events()).some(e => e.resampleMs || e.method === 'scroll'))
})

nativeTest('forged virtual rows cannot publish a partial result or preserve an earlier ref', async t => {
  const f = await fixture(t, { hooks: webHook(['ready', 'empty'], `
    if(revision===2) {
      result.truncated=true;
      result.nativeReasons=['virtualized'];
      nodes.push({...web,index:2,identity:'n3',depth:2,role:'AXTable',virtualRows:{exposed:1,total:2}});
    }`) })
  const state = await f.bind()
  await assert.rejects(f.run({ operation: 'get_state', appId: state.appId }), { code: 'DRIVER_LOST' })
  assert.deepEqual(f.host.listActiveBindings(), [])
})

nativeTest('incomplete native row coverage cannot prove absence; complete nested rows and headers still work', async t => {
  // Mirrors testObservationLimits: same number of children as announced
  // rows, but one is a header, then an AXRows-only table with no children.
  const f = await fixture(t, { hooks: webHook(['missing', 'missing', 'missing', 'missing', 'missing'], `
    const entry=(index,role,depth=2)=>({...web,index,identity:'n'+(index+1),role,depth});
    nodes.push(entry(1,'AXTable',1));
    if(revision!==3)nodes.push(entry(2,'AXRow'),entry(3,'AXRow'),entry(4,'AXColumn'));
    if(revision===2||revision===3){result.truncated=true;result.nativeReasons=['native_unknown'];}
    if(revision===4)nodes.push(entry(5,'AXGroup'),{...entry(6,'AXRow',3),label:'Third'});
    if(revision===5)result.nodes=[];
  `) })
  const { appId } = await f.bind()
  const wait = { operation: 'wait_for', appId, waitMs: 500 } as const
  const absent = { kind: 'element', state: 'absent', role: 'AXRow', labelIncludes: 'Third' } as const
  for (const revision of [2, 3]) {
    const state = data(await f.run({ ...wait, condition: absent }))
    assert.equal(state.revision, revision)
    assert.equal(state.wait?.status, 'unsupported')
    assert.equal(state.complete, false)
    assert.deepEqual(state.truncationReasons, ['native_unknown'])
    assert.doesNotMatch(state.nextRead!, /scroll/)
    assert.equal(state.baseRevision, null)
  }
  const nested = data(await f.run({ ...wait, condition: { ...absent, labelIncludes: 'Fourth' } }))
  assert.equal(nested.wait?.status, 'matched')
  assert.equal(nested.complete, true)
  assert.equal(nested.baseRevision, null)
  assert.match(nested.text, /row "Third"/)
  await assert.rejects(f.run({ ...wait, condition: absent }), { code: 'DRIVER_LOST' })
  assert.deepEqual(f.host.listActiveBindings(), [])
})

const scopeFixture = (t: test.TestContext, setup = '') => fixture(t, {
  windows: [{ ...windows[0], current: true, title: 'private window title' }, { ...windows[0], id: 'w2', title: 'other window title' }],
  prelude: 'let scopedReads=0;',
  hooks: `if(q.method==='observe' && ['web','focused','selection'].includes(q.scope)){
    scopedReads++;
    const row = { ...${JSON.stringify(node)}, label: 'same label', windowId: q.windowId, value: String(value) };
    const web = {...row,role:'AXWebArea',label:'Article',actions:[]};
    const item = {...row,index:1,identity:'n2',depth:1};
    const result = { revision: ++revision, sampledAt: Date.now(), scope:q.scope, processId:123, windowId:q.windowId,
      windows:liveWindows, bounds, truncated:false, nodes: q.scope==='web' ? [web,item,{...web,index:2,identity:'n3'}]
      : q.scope==='selection' ? [{...row,role:'AXRow'},item] : [row] };
    if(q.rootIndex!==undefined){result.scopeSubtree=true;result.nodes=[row];}
    ${setup}
    send(result);return;
  }`,
})

type ScopedReceipt = ComputerState & { scope: string; scopeIssue?: string; selectedTextRange?: { start: number; length: number } }

nativeTest('narrow scope honors the pinned window, partitions diffs, allows scoped subtrees and refreshes only that scope after one action', async t => {
  const f = await scopeFixture(t)
  const { appId } = await f.bind()
  const read = { operation: 'get_state', appId, scope: 'web' } as const
  const page = data(await f.run(read)) as ScopedReceipt
  assert.equal(page.windowId, 'w1')
  assert.equal(page.mode, 'full')
  assert.equal(page.scope, 'web')
  assert.equal(page.text.match(/webArea/g)?.length, 2)
  assert.doesNotMatch(JSON.stringify(page), /private window title|other window title|w2|coordinateSpace/)
  const next = data(await f.run(read))
  assert.equal(next.baseRevision, page.revision)
  const detail = data(await f.run({ operation: 'get_state', appId, rootRef: next.snapshotId + ':e1' })) as ScopedReceipt
  assert.equal(detail.scope, 'web')
  assert.equal(detail.mode, 'full')
  assert.match(detail.text, /same label/)
  await assert.rejects(f.run({ ...read, scope: 'focused', rootRef: detail.snapshotId + ':e0' }), { code: 'STALE_SNAPSHOT' })
  const focused = data(await f.run({ ...read, scope: 'focused' }))
  assert.equal(focused.baseRevision, null)
  const other = data(await f.run({ ...read, scope: 'focused', windowId: 'w2' }))
  assert.equal(other.baseRevision, null)
  assert.equal(other.windowId, 'w2')
  const selection = data(await f.run({ ...read, scope: 'selection' }))
  assert.equal(selection.baseRevision, null)
  const clicked = data(await f.run({ operation: 'click', appId, ref: selection.snapshotId + ':e1' })) as ScopedReceipt
  assert.equal(clicked.scope, 'selection')
  assert.equal(clicked.windowId, 'w2')
  assert.equal(clicked.wait?.status, 'settled')
  const events = await f.events()
  assert.equal(events.filter(e => e.method === 'click').length, 1)
  assert.equal(events.find(e => e.method === 'click')?.index, 1)
  await assert.rejects(f.run({ operation: 'press_key', appId, snapshotId: clicked.snapshotId, key: 'a' }), { code: 'UNSUPPORTED' })
  assert.equal((await f.events()).some(e => e.method === 'press_key'), false)
  assert.equal(data(await f.run({ operation: 'get_state', appId })).mode, 'full')
})

nativeTest('scalar and empty selections consume refs; neither grants input, a diff baseline nor element absence', async t => {
  const f = await scopeFixture(t, `result.nodes=[];
    if(scopedReads < 3)result.selectedText={text:'一😀',start:1001,length:3};
    else result.scopeIssue='no_selection';`)
  const { appId, snapshotId } = await f.bind()
  const read = { operation: 'get_state', appId, scope: 'selection' } as const
  const selection = data(await f.run(read)) as ScopedReceipt
  assert.equal(selection.complete, true)
  assert.equal(selection.snapshotId, undefined)
  assert.equal(selection.text, '一😀')
  assert.deepEqual(selection.selectedTextRange, { start: 1001, length: 3 })
  assert.doesNotMatch(JSON.stringify(selection), /same label|window title|w2/)
  await assert.rejects(f.run({ operation: 'click', appId, ref: snapshotId + ':e0' }), { code: 'STALE_SNAPSHOT' })
  const wait = { ...read, operation: 'wait_for', waitMs: 100,
    condition: { kind: 'element', role: 'AXButton', state: 'absent' } } as const
  assert.equal(data(await f.run(wait)).wait?.status, 'unsupported')
  const empty = data(await f.run(wait)) as ScopedReceipt
  assert.equal(empty.complete, false)
  assert.equal(empty.scopeIssue, 'no_selection')
  assert.equal(empty.snapshotId, undefined)
  assert.equal(empty.wait?.status, 'timed_out')
  assert.equal(data(await f.run({ operation: 'get_state', appId })).mode, 'full')
})

nativeTest('web readiness survives a missing WebArea without sampling browser chrome or crossing scope', async t => {
  const f = await scopeFixture(t, `if(scopedReads===1){result.nodes=[{...web,hints:{busy:true}}];}
    if(scopedReads===2){result.nodes=[];result.scopeIssue='no_web_area';}`)
  const { appId } = await f.bind()
  const result = data(await f.run({ operation: 'get_state', appId, scope: 'web' })) as ScopedReceipt
  assert.equal(result.scope, 'web')
  assert.equal(result.readiness?.status, 'ready')
  assert.equal(result.readiness?.resamples, 2)
  assert.equal(result.complete, true)
  const reads = (await f.events()).filter(e => e.method === 'observe').slice(1)
  assert.equal(reads.length, 3)
  for (const read of reads) assert.deepEqual([Reflect.get(read, 'scope'), read.windowId], ['web', 'w1'])
})

nativeTest('unavailable scopes stay partial; changed roots cannot diff, bad scopes and mixed window refs fail closed', async t => {
  const f = await scopeFixture(t, `if(scopedReads===2)result.nodes[0].identity='n3';
    if(scopedReads===3){result.nodes=[];result.scopeIssue='unavailable';}
    if(scopedReads===4){result.nodes[0].windowId='w2';}`)
  const { appId } = await f.bind()
  const read = { operation: 'get_state', appId, scope: 'focused' } as const
  assert.equal(data(await f.run(read)).mode, 'full')
  assert.equal(data(await f.run(read)).mode, 'full')
  const empty = data(await f.run(read)) as ScopedReceipt
  assert.equal(empty.complete, false)
  assert.equal(empty.scopeIssue, 'unavailable')
  await assert.rejects(f.run({ ...read, scope: 'all' } as unknown as ComputerOperation), { code: 'INVALID_INPUT' })
  await assert.rejects(f.run({ ...read, includeScreenshot: true }), { code: 'INVALID_INPUT' })
  await assert.rejects(f.run(read), { code: 'DRIVER_LOST' })
  assert.equal((await f.events()).some(e => e.method === 'observe_with_screenshot'), false)
})

nativeTest('a failed batch or closed window cannot silently broaden a narrow observation', async t => {
  const f = await scopeFixture(t, "fail('UNSUPPORTED');return;")
  const { appId } = await f.bind()
  const step = { operation: 'get_state', appId, scope: 'focused' } as const
  const batch = await f.run({ operation: 'batch', appId, steps: [step] })
  assert.equal(batch.envelope.ok, false)
  assert.equal(batch.envelope.data, undefined)
  await assert.rejects(f.run({ ...step, windowId: 'w9' }), { code: 'WINDOW_CHANGED' })
  assert.equal((await f.events()).filter(e => e.method === 'observe').length, 2)
})

nativeTest('focused fields retain bounded continuations until the next scoped read; a foreign PID invalidates the binding', async t => {
  const f = await fixture(t, { hooks: textHooks([{ ...clippedEditor, windowId: 'w1' }]) })
  const { appId } = await f.bind()
  const field = data(await f.run({ operation: 'get_state', appId, scope: 'focused' }))
  assert.equal(field.complete, false)
  assert.equal((data(await f.run(textInput(field))) as ScopedReceipt).scope, 'focused')
  await f.run({ operation: 'get_state', appId })
  await assert.rejects(f.run(textInput(field)), { code: 'STALE_SNAPSHOT' })

  const changed = await scopeFixture(t, 'result.processId=456;')
  const other = await changed.bind()
  await assert.rejects(changed.run({ operation: 'get_state', appId: other.appId, scope: 'web' }), { code: 'PROCESS_CHANGED' })
  await assert.rejects(changed.run({ operation: 'get_state', appId: other.appId }), { code: 'SESSION_CLOSED' })
})

nativeTest('mixed ready and busy web panes suppress diffs and absence without nesting wait loops', async t => {
  const f = await scopeFixture(t, 'result.nodes[2].hints={busy:true};')
  const { appId } = await f.bind()
  const read = { operation: 'get_state', appId, scope: 'web' } as const
  const partial = data(await f.run(read))
  assert.equal(partial.complete, false)
  assert.deepEqual(partial.readiness, { status: 'pending', reason: 'web_partial', resamples: 0 })
  const waited = data(await f.run({ ...read, operation: 'wait_for', waitMs: 100,
    condition: { kind: 'element', state: 'absent', role: 'AXTextField' } }))
  assert.equal(waited.wait?.status, 'timed_out')
  assert.equal(waited.baseRevision, null)
  assert.equal((await f.events()).filter(e => e.resampleMs !== undefined).length, 0)
})

nativeTest('scoped actions require published rows, not guessed indices, unrecorded lines or omission markers', async t => {
  const f = await scopeFixture(t, `if(q.rootIndex===undefined) result.nodes=[web,...Array.from({length:350},(_,i)=>({
    ...item,identity:'n'+(i+2), index:i+1, label:'x'.repeat(100), value:'v'.repeat(100)
  }))];`)
  const { appId } = await f.bind()
  const input = { operation: 'get_state', appId, scope: 'web' } as const
  const read = async () => data(await f.run(input))
  const first = await read()
  const gap = first.text.match(/… e(\d+)–e(\d+) omitted/)
  assert.ok(gap && Number(gap[1]) < 241 && Number(gap[2]) > 241)
  const click = (snapshotId: string, index: string) => ({ operation: 'click', appId, ref: snapshotId + ':e' + index } as const)
  await assert.rejects(f.run(click(first.snapshotId, '241')), { code: 'STALE_SNAPSHOT' })
  const batch = await read()
  await assert.rejects(f.run({ operation: 'batch', appId, steps: [click(batch.snapshotId, '1'), click(batch.snapshotId, gap[1]!)] }),
    { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run({ ...input, rootRef: (await read()).snapshotId + ':e241' }), { code: 'STALE_SNAPSHOT' })
  for (const invalid of ['+1', '01', '1.0', '1e0', '', '1\n']) {
    await assert.rejects(f.run(click((await read()).snapshotId, invalid)), { code: 'STALE_SNAPSHOT' })
  }
  const unrecorded = data(await f.host.run({ input, sessionId: 'chat-1', timeoutMs: 5000, afterResultRecorded: () => {} }))
  await assert.rejects(f.run(click(unrecorded.snapshotId, '1')), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).some(event => event.method === 'click'), false)
  const detail = data(await f.run({ ...input, rootRef: (await read()).snapshotId + ':e' + gap[1] }))
  assert.match(detail.text, /e0 button/)
  await f.run(click(detail.snapshotId, '0'))
  assert.equal((await f.events()).filter(event => event.method === 'click').length, 1)
})

nativeTest('unchanged scoped diff grants surviving visible rows but not folded captions', async t => {
  const f = await scopeFixture(t, `result.nodes=[web, item, {...item,role:'AXStaticText',depth:2,identity:'n3',index:2,actions:[],value:''}];`)
  const { appId } = await f.bind()
  const read = async () => data(await f.run({ operation: 'get_state', appId, scope: 'web' }))
  const first = await read()
  assert.doesNotMatch(first.text, /e2 text/)
  const unchanged = await read()
  assert.equal(unchanged.mode, 'diff')
  await assert.rejects(f.run({ operation: 'click', appId, ref: unchanged.snapshotId + ':e2' }), { code: 'STALE_SNAPSHOT' })
  const fresh = await read()
  assert.equal(fresh.mode, 'diff')
  await f.run({ operation: 'click', appId, ref: fresh.snapshotId + ':e1' })
  assert.equal((await f.events()).filter(event => event.method === 'click').length, 1)
})

nativeTest('no-ref selection and narrow failures cannot trigger an unrestricted batch recovery', async t => {
  const f = await scopeFixture(t, `result.nodes=[];
    if(scopedReads===1)result.selectedText={text:'a',start:0,length:1};else result.scopeIssue='unavailable';`)
  const { appId, snapshotId } = await f.bind()
  for (const scope of ['selection', 'focused'] as const) {
    const result = data(await f.run({ operation: 'get_state', scope, appId }))
    assert.equal(result.snapshotId, undefined)
    const before = await f.events()
    await assert.rejects(f.run({ operation: 'batch', appId, steps: [{ operation: 'click', appId, ref: snapshotId + ':e0' }] }),
      { code: 'STALE_SNAPSHOT' })
    assert.deepEqual(await f.events(), before)
  }
})

nativeTest('retry after a lost scope pin requires an explicit new window, even with a single remaining window', async t => {
  const f = await fixture(t, { windows: [{ ...windows[0], current: true }, { ...windows[0], id: 'w2' }],
    hooks: `if(q.method==='list_windows' && revision>0) liveWindows=windows.slice(1);
      if(q.method==='observe' && q.scope==='focused'){
        send({revision:++revision,sampledAt:Date.now(),scope:'focused',windowId:q.windowId,windows:liveWindows,bounds,
          processId:123,nodes:[{...${JSON.stringify(node)},windowId:q.windowId}],truncated:false});return;}` })
  const { appId } = await f.bind()
  const read = { operation: 'get_state', appId, scope: 'focused' } as const
  for (let i = 0; i < 2; i++) await assert.rejects(f.run(read), { code: 'WINDOW_CHANGED' })
  assert.equal((await f.events()).filter(event => event.method === 'observe').length, 1)
  assert.equal(data(await f.run({ ...read, windowId: 'w2' })).windowId, 'w2')
})

nativeTest('ToolRunner find returns a fresh, single-sample web excerpt and only the displayed target is actionable', async t => {
  const f = await scopeFixture(t, `if(q.scope==='web') result.nodes=[web,
    {...item, role:'AXGroup',label:'Pages',actions:[]},
    ...['1','2','下一页'].map((label,i)=>({...item,role:'AXLink',label,depth:2,index:i+2,identity:'n'+(i+3)})),
    {...item,role:'AXStaticText',label:'下一页',depth:3,index:5,identity:'n6',value:'',actions:[]}];`)
  const { appId } = await f.bind()
  const run = computerRunner(f, async () => {})
  const source = data(await f.run({ operation: 'get_state', appId, scope: 'web' }))
  const before = (await f.events()).length
  const lookup = { operation: 'find', appId, query: '下一页' } as const
  const record = await run(lookup)
  const { data: found } = JSON.parse(record.content)
  const diagnostics = record.display!.computerDiagnostics!
  assert.notEqual(found.snapshotId, source.snapshotId)
  assert.deepEqual(found.find, { status: 'matched', matched: 1, shown: 1 })
  assert.equal(found.scope, 'web')
  assert.equal(diagnostics.observations, 1)
  assert.equal(diagnostics.mode, 'find')
  assert.match(found.text, /e4 link "下一页".*\n  in: webArea "Article" > group "Pages"; before: link "1", link "2"/)
  assert.doesNotMatch(JSON.stringify(found), /private window|other window|w2|boundsInPoints|coordinateSpace|e[1235] (link|group|text)/)
  const calls = (await f.events()).slice(before)
  assert.deepEqual(calls.map(e => [e.method, e.windowId]), [['observe', 'w1']])
  assert.doesNotMatch(JSON.stringify([calls, diagnostics]), /下一页/)
  await f.run({ operation: 'click', appId, ref: found.snapshotId + ':e4' })
  const [click] = (await f.events()).filter(e => e.method === 'click')
  assert.deepEqual([click?.index, click?.revision], [4, found.revision])
  await assert.rejects(f.run({ operation: 'click', appId, ref: found.snapshotId + ':e4' }), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
})

nativeTest('find searches beyond get_state output gaps but cannot inherit guessed, unrecorded or foreign roots', async t => {
  const nodes = Array.from({ length: 400 }, (_, index) => ({ ...node, index, identity: 'n' + (index + 1),
    // A shorter target could fit the remaining output budget after other rows were omitted.
    label: (index === 300 ? 'Needle' : '').padEnd(100, 'x'), value: 'v'.repeat(150) }))
  const f = await fixture(t, { hooks: textHooks(nodes) })
  const state = await f.bind()
  const { appId } = state
  assert.equal(state.truncated, true)
  assert.doesNotMatch(state.text, /Needle/)
  const lookup = { operation: 'find', appId, query: 'Needle', scope: 'window' } as const
  await assert.rejects(f.run({ ...lookup, rootRef: state.snapshotId + ':e300' }), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run(lookup, 'different-chat'), { code: 'SESSION_CLOSED' })
  const found = data(await f.run(lookup))
  assert.match(found.text, /e300 button "Needlex{94}"/)
  assert.equal(found.complete, true)
  assert.equal((await f.events()).filter(e => e.method === 'observe').at(-1)?.resampleMs, 1500)
  await assert.rejects(f.run({ ...lookup, rootRef: found.snapshotId + ':e299' }), { code: 'STALE_SNAPSHOT' })
  const recorded = data(await f.host.run({ sessionId: 'chat-1', timeoutMs: 5000, input: lookup, afterResultRecorded: () => {} }))
  await assert.rejects(f.run({ operation: 'click', appId, ref: recorded.snapshotId + ':e300' }), { code: 'STALE_SNAPSHOT' })
  const window = await f.host.run({ sessionId: 'chat-1', timeoutMs: 5000, input: { operation: 'get_state', appId }, afterResultRecorded: () => {} })
  await assert.rejects(f.run({ ...lookup, rootRef: data(window).snapshotId + ':e0' }), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).filter(e => e.method === 'observe').length, 4)
})

nativeTest('find grants neither hidden or adjacent indices nor window input, including batch preflight and repeated searches', async t => {
  const f = await fixture(t, { hooks: textHooks([
    { ...node, role: 'AXGroup', label: 'Preferences', actions: [] },
    { ...node, depth: 1, index: 1, identity: 'n2', label: 'Reset' },
    { ...node, depth: 1, index: 2, identity: 'n3', label: 'Apply' },
  ]) })
  const { appId, snapshotId } = await f.bind()
  const input = { operation: 'find', appId, scope: 'window', query: 'Apply' } as const
  const find = async () => data(await f.run(input))
  const hit = await find()
  assert.match(hit.text, /before: button "Reset"/)
  assert.doesNotMatch(hit.text, /e1 button/)
  const click = (id: string, index: number) => ({ operation: 'click', appId, ref: id + ':e' + index } as const)
  await assert.rejects(f.run(click(snapshotId, 2)), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run(click((await find()).snapshotId, 1)), { code: 'STALE_SNAPSHOT' })
  const batch = (await find()).snapshotId
  await assert.rejects(f.run({ operation: 'batch', appId, steps: [click(batch, 2), click(batch, 1)] }), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run({ operation: 'get_state', appId, rootRef: (await find()).snapshotId + ':e1' }), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run({ operation: 'press_key', appId, snapshotId: (await find()).snapshotId, key: 'a' }), { code: 'UNSUPPORTED' })
  const press = { operation: 'press_key', appId, snapshotId: (await find()).snapshotId, key: 'a' } as const
  await assert.rejects(f.run({ operation: 'batch', appId, steps: [click(press.snapshotId, 2), press] }), { code: 'UNSUPPORTED' })
  const last = await find()
  const miss = data(await f.run({ ...input, query: 'missing' }))
  assert.equal(miss.snapshotId, undefined)
  await assert.rejects(f.run(click(last.snapshotId, 2)), { code: 'STALE_SNAPSHOT' })
  await find()
  const fresh = data(await f.run({ operation: 'get_state', appId }))
  assert.equal(fresh.mode, 'full')
  assert.equal(fresh.baseRevision, null)
  assert.equal((await f.events()).some(e => ['click', 'press_key', 'screenshot'].includes(e.method)), false)
})

nativeTest('find validates the original scope and subtree revision; no silent broadening on a retry, unavailable root or invalid input', async t => {
  const f = await scopeFixture(t, `if(q.scope==='selection'){result.nodes=[];result.selectedText={text:'private',length:7,start:1};}`)
  const { appId } = await f.bind()
  const input = { operation: 'find', appId, query: 'same label' } as const
  const found = data(await f.run({ ...input, scope: 'web' }))
  const detail = data(await f.run({ ...input, rootRef: found.snapshotId + ':e1' })) as ScopedReceipt
  assert.match(detail.text, /e0 button/)
  assert.equal(detail.scope, 'web')
  const observed = (await f.events()).at(-1)!
  assert.deepEqual([observed.revision, Reflect.get(observed, 'rootIndex')], [found.revision, 1])
  await assert.rejects(f.run(input), { code: 'STALE_SNAPSHOT' })
  const second = data(await f.run({ ...input, scope: 'web' }))
  await assert.rejects(f.run({ ...input, scope: 'window', rootRef: second.snapshotId + ':e1' }), { code: 'STALE_SNAPSHOT' })
  const scalar = data(await f.run({ ...input, scope: 'selection' }))
  assert.equal(scalar.snapshotId, undefined)
  assert.equal(scalar.complete, false)
  assert.doesNotMatch(JSON.stringify(scalar), /private|other window/)
  const before = await f.events()
  await assert.rejects(f.run(input), { code: 'STALE_SNAPSHOT' })
  for (const bad of [{ ...input, query: ' ' }, { ...input, role: 'Button' }, { ...input, scope: 'global' },
    { operation: 'batch', appId, steps: [input] }])
    await assert.rejects(f.run(bad as ComputerOperation), { code: 'INVALID_INPUT' })
  assert.deepEqual(await f.events(), before)
})

nativeTest('find only grants continuation of a marked match, not an adjacent field or a superseded publication', async t => {
  const f = await fixture(t, { hooks: textHooks([clippedEditor, { ...clippedEditor, index: 1, identity: 'n2', label: 'another editor' }]) })
  const { appId } = await f.bind()
  const input = { operation: 'find', appId, query: clippedEditor.label, scope: 'window' } as const
  let publish!: () => void
  const pending = data(await f.host.run({ sessionId: 'chat-1', timeoutMs: 5000, input, afterResultRecorded: ack => { publish = ack } }))
  const current = data(await f.run(input))
  publish()
  assert.match(current.nextRead!, /read_text/)
  const page = data(await f.run(textInput(current)))
  assert.equal(page.revision, current.revision)
  await assert.rejects(f.run(textInput(pending)), { code: 'STALE_SNAPSHOT' })
  const newer = data(await f.run(input))
  await assert.rejects(f.run({ ...textInput(newer), ref: newer.snapshotId + ':e1' }), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).filter(e => e.method === 'read_text').length, 1)
})

nativeTest('find handles windowless application menus; malformed native addresses and lost pins never authorize a fallback', async t => {
  const menu = await fixture(t, { windows: [], hooks: `if(q.method==='observe' && q.scope==='application'){
    send({revision:++revision,scope:q.scope,processId:123,windows:[],sampledAt:Date.now(),truncated:false,nodes:[
      {...${JSON.stringify(node)},role:'AXMenuItem',label:'Print'}]});return;
  }` })
  const bound = await menu.bind()
  const search = { operation: 'find', appId: bound.appId, query: 'Print' } as const
  const item = data(await menu.run(search)) as ScopedReceipt
  assert.equal(item.scope, 'application')
  assert.match(item.text, /e0 menuItem "Print"/)
  assert.equal(item.windowId, undefined)
  await assert.rejects(menu.run({ ...search, scope: 'window' }), { code: 'WINDOW_CHANGED' })

  const f = await fixture(t, { hooks: `if(q.method==='observe' && revision>0){
    send({revision:++revision,sampledAt:0,scope:q.scope,processId:123,windows,bounds,windowId:q.windowId,
      truncated:false,nodes:[{...${JSON.stringify(node)},index:2}]});return;
  }` })
  const { appId } = await f.bind()
  await assert.rejects(f.run({ ...search, appId, windowId: 'w9' } as ComputerOperation), { code: 'INVALID_INPUT' })
  await assert.rejects(f.run({ ...search, appId, scope: 'window' }), { code: 'DRIVER_LOST' })
  assert.equal((await f.events()).filter(e => e.method === 'observe').length, 2)
})

nativeTest('find never grants credential or busy descendants via matches, adjacent indices or a chained rootRef', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe'){
    const item = ${JSON.stringify(node)};
    const nodes = q.rootIndex === undefined ? [
      {...item, role:'AXGroup', label:'API key', actions:[]},
      {...item, index:1, identity:'n2', depth:1, label:'needle'},
      {...item, index:2, identity:'n3', label:'Safe'},
      {...item, index:3, identity:'n4', label:'Busy', hints:{busy:true}},
      {...item, index:4, identity:'n5', depth:1, label:'needle'}
    ] : [{...item,label:'needle'}];
    send({revision:++revision,processId:123,scope:q.scope,windowId:q.windowId,sampledAt:0,windows,bounds,nodes,truncated:false});return;
  }` })
  const { appId, snapshotId } = await f.bind()
  const search = { operation: 'find', appId, query: 'needle', scope: 'window' } as const
  const nested = data(await f.run({ operation: 'get_state', appId, rootRef: snapshotId + ':e1' }))
  await assert.rejects(f.run({ ...search, rootRef: nested.snapshotId + ':e0' }), { code: 'UNSUPPORTED' })
  assert.equal((await f.events()).filter(e => e.method === 'observe').length, 2)
  const empty = data(await f.run(search))
  assert.equal(empty.snapshotId, undefined)
  assert.doesNotMatch(JSON.stringify(empty), /needle/)
  for (const index of [1, 4]) {
    const result = data(await f.run({ ...search, query: 'Safe' }))
    assert.match(result.text, /e2 button "Safe"/)
    await assert.rejects(f.run({ operation: 'click', appId, ref: result.snapshotId + ':e' + index }), { code: 'STALE_SNAPSHOT' })
  }
  assert.equal((await f.events()).some(e => e.method === 'click'), false)
})

nativeTest('find refuses protected hint and sibling-label roots across targeted get_state re-rooting', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe'){
    const item = ${JSON.stringify(node)};
    const nodes = q.rootIndex === undefined ? [
      {...item, role:'AXGroup', label:'', actions:[]},
      {...item, index:1, identity:'n2', depth:1, label:'', role:'AXGroup', hints:{kind:'ｔｏｋｅｎ＝hidden'}},
      {...item, index:2, identity:'n3', depth:2, label:'needle'},
      {...item, index:3, identity:'n4', depth:1, label:'API Key:', role:'AXStaticText', value:''},
      {...item, index:4, identity:'n5', depth:1, role:'AXTextField', label:'', value:'needle'}
    ] : [{...item,label:'needle'}];
    send({revision:++revision,processId:123,scope:q.scope,windowId:q.windowId,sampledAt:0,windows,bounds,nodes,truncated:false});return;
  }` })
  const { appId } = await f.bind()
  for (const index of [2, 4]) {
    const state = data(await f.run({ operation: 'get_state', appId }))
    const detail = data(await f.run({ operation: 'get_state', appId, rootRef: state.snapshotId + ':e' + index }))
    const calls = await f.events()
    await assert.rejects(f.run({ operation: 'find', appId, role: 'AXButton', rootRef: detail.snapshotId + ':e0' }), { code: 'UNSUPPORTED' })
    assert.deepEqual(await f.events(), calls)
  }
})

type PageReceipt = ComputerState & { nextCursor: string | null; omittedRows: number; remainingRows: number;
  returnedRows: number; scope: string; sampledAt: number }
const continuePage = ({ appId, snapshotId, nextCursor }: PageReceipt) =>
  ({ operation: 'read_page', appId, snapshotId, cursor: nextCursor! } as const)
const pageIndices = (state: ComputerState) => [...state.text.matchAll(/^\t*e(\d+) /gm)].map(match => Number(match[1]))

function pageFixture(t: test.TestContext, setup = '', check = '', extra = '') {
  return fixture(t, {
    windows: [{ ...windows[0], current: true }, { ...windows[0], id: 'w2', title: 'private window title' }],
    prelude: 'let last;',
    hooks: `
      ${extra}
      if(q.method==='observe') {
        const scope=q.scope, windowId=q.windowId;
        const role={window:'AXWindow',application:'AXApplication',web:'AXWebArea',focused:'AXList',selection:'AXRow'}[scope];
        const nodes=Array.from({length:500},(_,index)=>({... ${JSON.stringify(node)}, index, identity:'n'+(index+1),
          windowId:windowId??(index%2?'w1':'w2'), role:index?'AXButton':role, depth:index?1:0,
          label:'Row '+index+' '+'界'.repeat(80),value:'v'.repeat(150)}));
        const result={revision:++revision,scope,windowId,processId:processId(),sampledAt:12345,windows,
          bounds:windowId?bounds:undefined,nodes,truncated:false};
        ${setup}
        last=result;send(result);return;
      }
      if(q.method==='verify_page') {
        const lease={revision,scope:last.scope,windowId:last.windowId,processId:processId(),
          windows:windows.filter(w=>!last.windowId||w.id===last.windowId).map(({id,bounds})=>({id,bounds}))};
        ${check}
        send(lease);return;
      }`,
  })
}

nativeTest('read_page follows the same desktop, web, application, focused or selected capture without scroll or fresh AX', async t => {
  const f = await pageFixture(t)
  const { appId } = await f.bind()
  for (const scope of ['window', 'web', 'application', 'focused', 'selection'] as const) {
    const read = { operation: 'get_state', appId, scope } as const
    const initial = data(await f.run(read)) as PageReceipt
    const visible = new Set(pageIndices(initial))
    const missing = Array.from({ length: 500 }, (_, i) => i).filter(i => !visible.has(i))
    assert.equal(initial.omittedRows, missing.length)
    assert.ok(initial.nextCursor)
    const start = (await f.events()).length
    const seen = new Set<string>()
    let current = initial
    while (current.nextCursor !== null) {
      assert.ok(!seen.has(current.nextCursor))
      seen.add(current.nextCursor)
      const result = await f.run(continuePage(current))
      assert.equal(result.diagnostics?.observations, 0)
      assert.equal(result.diagnostics?.nativeRequests, 1)
      assert.equal(result.diagnostics?.mode, 'page')
      assert.doesNotMatch(JSON.stringify(result.diagnostics), /Row|界|private window title/)
      current = data(result) as PageReceipt
      assert.equal(current.snapshotId, initial.snapshotId)
      assert.equal(current.sampledAt, initial.sampledAt)
      assert.equal(current.revision, initial.revision)
      assert.equal(current.baseRevision, null)
      assert.equal(current.mode, 'page')
      assert.equal(current.windowId, initial.windowId)
      assert.equal(current.scope, scope)
      assert.equal(current.complete, false)
      assert.equal(current.truncated, true)
      assert.deepEqual(current.truncationReasons, ['output_budget'])
      assert.doesNotMatch(JSON.stringify(current), /private window title/)
      const indexes = pageIndices(current)
      assert.ok(indexes.length && indexes.length <= 64)
      assert.equal(current.returnedRows, indexes.length)
      assert.deepEqual(indexes, missing.splice(0, indexes.length))
      assert.equal(current.remainingRows, missing.length)
      if (scope === 'application') for (const line of current.text.split('\n').slice(1)) {
        const index = Number(line.match(/e(\d+) /)![1])
        assert.ok(line.includes('windowId=' + (index % 2 ? 'w1' : 'w2')))
      }
    }
    assert.equal(missing.length, 0)
    const requests = (await f.events()).slice(start)
    assert.equal(requests.length, seen.size)
    assert.ok(requests.every(event => event.method === 'verify_page' && event.revision === initial.revision &&
      !('cursor' in event) && !('index' in event)))
    const next = data(await f.run(read))
    assert.equal(next.mode, 'full')
    assert.equal(next.baseRevision, null)
  }
})

nativeTest('only acknowledged AX pages grant their exact rows, including readable markers, without widening to later rows', async t => {
  const f = await pageFixture(t, `
    for(const item of nodes.slice(1)){
      item.clipped={value:{shown:150,total:501,readable:true}};
    }`, '', `if(q.method==='read_text'){send({revision,processId:123,index:q.index,field:q.field,offset:q.offset,total:501,text:'page'});return;}`)
  const initial = await f.bind() as PageReceipt
  const { appId } = initial
  const read = { operation: 'get_state', appId } as const
  const firstIndex = (state: ComputerState) => Number(state.text.match(/… e(\d+)–/)![1])
  const click = (state: ComputerState, i: number) => ({ operation: 'click', appId, ref: state.snapshotId + ':e' + i } as const)
  await assert.rejects(f.run(click(initial, firstIndex(initial))), { code: 'STALE_SNAPSHOT' })
  const before = data(await f.run(read)) as PageReceipt
  let commit!: () => void
  const withheld = data(await f.host.run({ input: continuePage(before), sessionId: 'chat-1', timeoutMs: 5000,
    afterResultRecorded: ack => { commit = ack } })) as PageReceipt
  await assert.rejects(f.run(click(withheld, pageIndices(withheld)[0]!)), { code: 'STALE_SNAPSHOT' })
  const state = data(await f.run(read)) as PageReceipt
  commit() // A late acknowledgment cannot authorize a different generation.
  await assert.rejects(f.run({ operation: 'batch', appId, steps: [click(state, 0), click(state, firstIndex(state) + 2)] }),
    { code: 'STALE_SNAPSHOT' })
  const next = data(await f.run(read)) as PageReceipt
  const result = data(await f.run(continuePage(next))) as PageReceipt
  const shown = pageIndices(result)[0]!
  assert.deepEqual(result.truncationReasons, ['output_budget', 'text_limit'])
  const text = await f.run({ ...textInput(result, 150), ref: click(result, shown).ref })
  assert.equal(data(text).text, 'page')
  const later = data(await f.run(continuePage(result))) as PageReceipt
  await assert.rejects(f.run({ ...read, rootRef: click(later, 480).ref }), { code: 'STALE_SNAPSHOT' })
  const current = data(await f.run(read)) as PageReceipt
  const published = data(await f.run(continuePage(current))) as PageReceipt
  await f.run(continuePage(published))
  await f.run(click(published, shown))
  assert.deepEqual((await f.events()).filter(e => e.method === 'click').map(e => e.index), [shown])
  await assert.rejects(f.run(continuePage(published)), { code: 'STALE_SNAPSHOT' })
})

nativeTest('read_page rejects arbitrary ranges, forged cursors, replay, wrong chat, batch steps and unrecorded snapshots locally', async t => {
  const f = await pageFixture(t)
  const initial = await f.bind() as PageReceipt
  const { appId } = initial
  const read = { operation: 'get_state', appId } as const
  const refresh = async () => data(await f.run(read)) as PageReceipt
  await assert.rejects(f.run(continuePage(initial), 'chat-2'), { code: 'SESSION_CLOSED' })
  await assert.rejects(f.run({ ...continuePage(initial), offset: 10 } as ComputerOperation), { code: 'INVALID_INPUT' })
  await assert.rejects(f.run({ ...continuePage(await refresh()), cursor: initial.nextCursor! }), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run({ ...continuePage(await refresh()), snapshotId: initial.snapshotId }), { code: 'STALE_SNAPSHOT' })
  const pending = data(await f.host.run({ sessionId: 'chat-1', input: read, timeoutMs: 5000, afterResultRecorded: () => {} })) as PageReceipt
  await assert.rejects(f.run(continuePage(pending)), { code: 'STALE_SNAPSHOT' })
  const bad = continuePage(await refresh())
  await assert.rejects(f.run({ operation: 'batch', appId, steps: [bad] } as unknown as ComputerOperation), { code: 'INVALID_INPUT' })
  const once = continuePage(await refresh())
  await f.run(once)
  await assert.rejects(f.run(once), { code: 'STALE_SNAPSHOT' })
  const old = await refresh()
  await f.run({ operation: 'screenshot', appId })
  await assert.rejects(f.run(continuePage(old)), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).filter(e => e.method === 'verify_page').length, 1)
})

nativeTest('read_page fails closed on a changed lease, mixed-up helper replies, malformed second frames and deadlines', async t => {
  for (const [check, code] of [
    ["lease.revision++", 'STALE_SNAPSHOT'], ["lease.scope='application'", 'STALE_SNAPSHOT'],
    ["lease.windowId='w2'", 'WINDOW_CHANGED'], ["lease.windows[0].bounds.width++", 'WINDOW_CHANGED'],
    ["lease.processId++", 'PROCESS_CHANGED'], ["lease.nodes=[]", 'DRIVER_LOST'],
    ["fail('PERMISSION_REQUIRED');return", 'PERMISSION_REQUIRED'], ["fail('USER_TAKEOVER');return", 'USER_TAKEOVER'],
    ["process.stdout.write(JSON.stringify({id:q.id,result:lease})+'\\nINVALID\\n');return", 'DRIVER_LOST'],
    ["await new Promise(r=>setTimeout(r,3000))", 'ETIMEDOUT'],
  ]) {
    const f = await pageFixture(t, '', check!)
    const initial = await f.bind() as PageReceipt
    await assert.rejects(f.run(continuePage(initial), 'chat-1', { timeoutMs: code === 'ETIMEDOUT' ? 100 : 5000 }), { code })
    assert.equal((await f.events()).filter(e => e.method === 'observe').length, 1)
  }
  const f = await pageFixture(t, '', 'lease.windows[1].bounds={...bounds,x:99}')
  const { appId } = await f.bind()
  const app = data(await f.run({ operation: 'get_state', appId, scope: 'application' })) as PageReceipt
  await assert.rejects(f.run(continuePage(app)), { code: 'WINDOW_CHANGED' })
})

nativeTest('read_page never clears native loss, busy evidence or virtualization; page headers are independent of caller mutations', async t => {
  const f = await pageFixture(t, `
    if(scope==='web'){
      nodes[0].hints={busy:true};
      nodes.push({...nodes[1],index:500,identity:'n501',role:'AXList',virtualRows:{exposed:1,total:8}},
        {...nodes[1],index:501,identity:'n502',role:'AXRow',depth:2});
      result.truncated=true;result.nativeReasons=['unsafe_read','virtualized'];
    }`)
  const { appId } = await f.bind()
  let current = data(await f.run({ operation: 'get_state', appId, scope: 'web' })) as PageReceipt
  assert.equal(current.readiness?.status, 'pending')
  while (current.nextCursor) {
    current.truncationReasons.length = 0
    current.readiness!.status = 'ready'
    current = data(await f.run(continuePage(current))) as PageReceipt
    assert.deepEqual(current.truncationReasons, ['unsafe_read', 'virtualized', 'output_budget'])
    assert.equal(current.readiness?.status, 'pending')
    assert.equal(current.complete, false)
  }
  assert.equal(current.remainingRows, 0)
  assert.doesNotMatch(current.nextRead!, /scroll/)
})

nativeTest('ToolRunner records every escaped AX line and the next cursor within budget, never grants an unrecorded page', async t => {
  const f = await pageFixture(t, `
    for (const item of nodes.slice(1)) {
      item.value='"'.repeat(200);
      item.label='\\\\'.repeat(99);
    }`)
  const initial = await f.bind() as PageReceipt
  const records: ToolResultRecord[] = []
  const run = computerRunner(f, async record => { records.push(record) })
  await run(continuePage(initial))
  const receipt = records[0]!
  assert.equal(receipt.ok, true)
  assert.ok(receipt.content.length <= 40_000)
  const [header, ...lines] = receipt.content.split('\n')
  const page = JSON.parse(header!).data
  assert.equal(page.axTextLines, lines.length)
  assert.equal(page.returnedRows, lines.length - 1)
  assert.ok(page.nextCursor)
  assert.ok(page.text === undefined && lines.length > 20)
  const nextIndex = Number(lines.at(-1)!.match(/e(\d+) /)![1]) + 1
  const shortened = computerRunner(f, async record => { records.push(record) }, 1500)
  await shortened(continuePage(page))
  await assert.rejects(f.run({ operation: 'click', appId: initial.appId, ref: initial.snapshotId + ':e' + nextIndex }), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 0)
})

nativeTest('read_page preserves secure placeholders and rejects folded, forged or hidden find refs', async t => {
  const f = await pageFixture(t, `
    nodes[480]={...nodes[480],depth:2,role:'AXStaticText',actions:[],label:nodes[479].label,value:''};
    nodes[479].value='';
    nodes[490]={...nodes[490],role:'AXSecureTextField',label:'[secure field]',value:'[redacted]',actions:[],secure:true};
  `)
  let page = await f.bind() as PageReceipt
  const { appId } = page
  let sawRedaction = false
  while (page.nextCursor) {
    page = data(await f.run(continuePage(page))) as PageReceipt
    assert.ok(!pageIndices(page).includes(480))
    if (pageIndices(page).includes(490)) {
      assert.match(page.text, /e490 AXSecureTextField "\[secure field\]" value="\[redacted\]"/)
      sawRedaction = true
    }
  }
  assert.ok(sawRedaction)
  await assert.rejects(f.run({ operation: 'click', appId, ref: page.snapshotId + ':e480' }), { code: 'STALE_SNAPSHOT' })
  const read = async () => data(await f.run({ operation: 'get_state', appId })) as PageReceipt
  await assert.rejects(f.run({ operation: 'find', appId, role: 'AXButton', rootRef: (await read()).snapshotId + ':e401' }),
    { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run({ operation: 'click', appId, index: 401, ref: (await read()).snapshotId + ':e0' } as ComputerOperation),
    { code: 'INVALID_INPUT' })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 0)
})

nativeTest('an old receipt callback for the same snapshot cannot publish its next AX page or cursor', async t => {
  const f = await pageFixture(t)
  const { appId } = await f.bind()
  const callbacks: Array<() => void> = []
  const pending = async (input: ComputerOperation) => data(await f.host.run({ sessionId: 'chat-1', input, timeoutMs: 5000,
    afterResultRecorded: ack => callbacks.push(ack) })) as PageReceipt
  const first = await pending({ operation: 'get_state', appId })
  callbacks[0]!()
  const second = await pending(continuePage(first))
  callbacks[0]!()
  await assert.rejects(f.run(continuePage(second)), { code: 'STALE_SNAPSHOT' })
  callbacks[1]!()
  await assert.rejects(f.run({ operation: 'click', appId, ref: second.snapshotId + ':e' + pageIndices(second)[0] }),
    { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).filter(e => e.method === 'verify_page').length, 1)
})

nativeTest('failed batches and image attachment failures never offer a live cursor or trigger a second action', async t => {
  const f = await pageFixture(t, '', '', combinedHook(`observation.nodes=Array.from({length:400},(_,index)=>({
    ...observation.nodes[0],index,identity:'n'+(index+1),label:'x'.repeat(100)}));`) +
    "if(q.method==='click'){fail('STALE_SNAPSHOT');return;}")
  const { appId, snapshotId } = await f.bind()
  const batch = await f.run({ operation: 'batch', appId, steps: [{ operation: 'click', appId, ref: snapshotId + ':e0' }] })
  assert.equal(batch.envelope.ok, false)
  assert.ok(data(batch).truncated)
  assert.doesNotMatch(JSON.stringify(batch.envelope), /liveSnapshotId|nextCursor/)
  const tool = createComputerTool(f.host)
  const failed = await tool.execute({ operation: 'get_state', appId, includeScreenshot: true }, shotContext(f, { index: 1, throws: true }))
  assert.equal(failed.ok, false)
  assert.match(failed.content, /output_budget/)
  assert.doesNotMatch(failed.content, /nextCursor/)
  assert.equal((await f.events()).filter(event => event.method === 'click').length, 1)
})

nativeTest('a secure descendant hidden in a later AX page invalidates the source observation and all cursors', async t => {
  for (const scope of ['window', 'application', 'web'] as const) {
    const f = await pageFixture(t, `
      if (revision > 1) {
        nodes[490]={...nodes[490],role:scope==='window'?'AXSecureTextField':'AXTextField',
          secure:scope==='window'?undefined:true,label:'[secure field]',value:'[redacted]',actions:[]};
        nodes[491]={...nodes[491],depth:2,label:'private child',windowId:nodes[490].windowId};
      }`)
    const before = await f.bind() as PageReceipt
    assert.ok(before.nextCursor && !pageIndices(before).includes(491))
    await assert.rejects(f.run({ operation: 'get_state', appId: before.appId, scope }), { code: 'DRIVER_LOST' })
    await assert.rejects(f.run(continuePage(before)), { code: 'SESSION_CLOSED' })
    assert.ok(!(await f.events()).some(e => e.method === 'verify_page'))
  }
})

nativeTest('ToolRunner read_content returns a single pinned web sample, no action or continuation grants, no diff base', async t => {
  const f = await scopeFixture(t, `if(q.scope==='web') result.nodes=[
    {...web,value:''}, {...item,role:'AXHeading',label:'Notes',value:''},
    {...item,index:2,identity:'n3',role:'AXParagraph',label:'Reading only',value:''}
  ];`)
  const { appId } = await f.bind()
  const records: ToolResultRecord[] = []
  const run = computerRunner(f, async record => { records.push(record) })
  const state = { operation: 'get_state', appId, scope: 'web' } as const
  const old = data(await f.run(state))
  const start = (await f.events()).length
  const input = { operation: 'read_content', appId } as const
  assert.equal((await run(input)).ok, true)
  const { data: result } = JSON.parse(records[0]!.content)
  const diagnostics = records[0]!.display!.computerDiagnostics!
  assert.deepEqual([result.mode, result.scope, result.windowId, result.complete], ['content', 'web', 'w1', true])
  assert.equal(result.text, '[Web] "Article"\n # "Notes"\n "Reading only"')
  assert.equal(result.baseRevision, null)
  assert.equal(result.revision, old.revision + 1)
  assert.doesNotMatch(JSON.stringify(result), /window title|w2|snapshotId|nextCursor|coordinateSpace|:e\d|AXPress|bounds/)
  assert.deepEqual([diagnostics.mode, diagnostics.observations, diagnostics.imageBytes], ['content', 1, 0])
  assert.doesNotMatch(JSON.stringify(diagnostics), /Reading only|snapshotId/)
  await assert.rejects(f.run(input), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run({ operation: 'click', appId, ref: old.snapshotId + ':e1' }), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run({ operation: 'press_key', appId, key: 'a', snapshotId: old.snapshotId }), { code: 'STALE_SNAPSHOT' })
  assert.deepEqual((await f.events()).slice(start).map(e => [e.method, e.windowId]), [['observe', 'w1']])
  assert.equal(data(await f.run(state)).mode, 'full')
})

nativeTest('read_content on a native editor never auto-pages, captures, wakes or grants its clipped text', async t => {
  const f = await fixture(t, { hooks: textHooks([clippedEditor]) })
  const state = await f.bind()
  const { appId } = state
  const before = (await f.events()).length
  const output = data(await f.run({ operation: 'read_content', appId, scope: 'window' }))
  assert.match(output.text, /文{480}"…$/)
  assert.doesNotMatch(output.text, /结尾|writable|read_text/)
  assert.deepEqual(output.truncationReasons, ['text_limit'])
  assert.equal(output.complete, false)
  assert.equal(output.snapshotId, undefined)
  await assert.rejects(f.run(textInput(state)), { code: 'STALE_SNAPSHOT' })
  const calls = (await f.events()).slice(before)
  assert.deepEqual(calls.map(e => [e.method, e.windowId, e.resampleMs]), [['observe', 'w1', 1500]])
})

nativeTest('read_content respects published subtree ownership, selection and scope without fallback or batch input', async t => {
  const f = await scopeFixture(t, "if(q.scope==='selection'){result.nodes=[];result.selectedText={text:'Private',start:1,length:7}}")
  const { appId } = await f.bind()
  const state = { operation: 'get_state', appId, scope: 'web', windowId: 'w2' } as const
  const input = { operation: 'read_content', appId } as const
  const source = data(await f.run(state))
  const rootRef = source.snapshotId + ':e1'
  const result = data(await f.run({ ...input, rootRef })) as ScopedReceipt & { subtree: boolean }
  assert.deepEqual([result.windowId, result.scope, result.subtree], ['w2', 'web', true])
  assert.doesNotMatch(result.text, /Article/)
  const call = (await f.events()).at(-1)!
  assert.deepEqual([call.method, call.windowId, call.revision, Reflect.get(call, 'rootIndex')], ['observe', 'w2', source.revision, 1])
  const scalar = data(await f.run({ ...input, scope: 'selection' }))
  assert.equal(scalar.complete, false)
  assert.doesNotMatch(JSON.stringify(scalar), /Private|other window title/)
  const next = data(await f.run(state))
  const calls = await f.events()
  await assert.rejects(f.run({ ...input, rootRef: next.snapshotId + ':e1', scope: 'application' }), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run({ ...input, scope: 'window' }, 'another-chat'), { code: 'SESSION_CLOSED' })
  for (const invalid of [{ ...input, windowId: 'w1' }, { ...input, includeScreenshot: true },
    { ...input, scope: 'all' }, { ...input, query: 'read' }, { operation: 'batch', appId, steps: [input] }])
    await assert.rejects(f.run(invalid as ComputerOperation), { code: 'INVALID_INPUT' })
  assert.deepEqual(await f.events(), calls)
})

nativeTest('read_content refuses guessed or unrecorded refs and protected roots even through a get_state subtree', async t => {
  const f = await scopeFixture(t, `if(q.rootIndex===undefined) result.nodes=[
    web, {...item,role:'AXGroup',label:'API Key'}, {...item,index:2,identity:'n3',depth:2,label:'needle'}
  ];else result.nodes=[{...row,label:'needle'}]`)
  const { appId } = await f.bind()
  const state = { operation: 'get_state', appId, scope: 'web' } as const
  const input = { operation: 'read_content', appId } as const
  const pending = data(await f.host.run({ sessionId: 'chat-1', timeoutMs: 5000, input: state, afterResultRecorded: () => {} }))
  await assert.rejects(f.run({ ...input, rootRef: pending.snapshotId + ':e0' }), { code: 'STALE_SNAPSHOT' })
  const match = data(await f.run({ operation: 'find', appId, query: 'Article', scope: 'web' }))
  await assert.rejects(f.run({ ...input, rootRef: match.snapshotId + ':e2' }), { code: 'STALE_SNAPSHOT' })
  const fresh = data(await f.run(state))
  const detail = data(await f.run({ ...state, rootRef: fresh.snapshotId + ':e2' }))
  const calls = await f.events()
  await assert.rejects(f.run({ ...input, rootRef: detail.snapshotId + ':e0' }), { code: 'UNSUPPORTED' })
  assert.deepEqual(await f.events(), calls)
  const output = data(await f.run({ ...input, scope: 'web' }))
  assert.doesNotMatch(JSON.stringify(output), /needle|API Key/)
  assert.deepEqual(output.truncationReasons, ['unsafe_read'])
})

nativeTest('read_content rejects extra subtree roots, a switched owner and a changed process', async t => {
  const f = await fixture(t, {
    windows: [{ ...windows[0], current: true }, { ...windows[0], id: 'w2' }],
    hooks: `if(q.method==='observe' && q.scope==='application'){
      const item={...${JSON.stringify(node)},windowId:'w1'};
      const nodes=q.rootIndex===undefined?[item]:revision===2?[item,{...item,index:1,identity:'n2'}]:[{...item,windowId:'w2'}];
      send({revision:++revision,scope:q.scope,sampledAt:0,processId:revision>5?456:123,windows,nodes,truncated:false});return;
    }`,
  })
  const { appId } = await f.bind()
  const state = { operation: 'get_state', appId, scope: 'application' } as const
  const input = { operation: 'read_content', appId, scope: 'application' } as const
  for (let i = 0; i < 2; i++) {
    const source = data(await f.run(state))
    await assert.rejects(f.run({ ...input, rootRef: source.snapshotId + ':e0' }), { code: 'STALE_SNAPSHOT' })
  }
  await assert.rejects(f.run(input), { code: 'PROCESS_CHANGED' })
  assert.equal(f.host.listActiveBindings().length, 0)
})

nativeTest('read_content and find reject wrapped, adjacent, key/value and clipped credential roots after re-rooting', async t => {
  const f = await scopeFixture(t, `if(q.rootIndex===undefined){
    const part='a'.repeat(240);
    const group={...row,depth:1,actions:[],value:'',label:''};
    result.nodes=[
      web, {...group,role:'AXLabel',label:'API Key'}, {...group,role:'AXGroup'},
      {...group,role:'AXTextArea',depth:2,value:'needle1'}, {...group,role:'AXStaticText',label:'Access token'},
      {...group,role:'AXStaticText',value:'needle2'}, {...group,role:'AXRow'},
      {...group,role:'AXCell',depth:2,label:'Password'}, {...group,role:'AXCell',depth:2,value:'needle3'},
      {...group,role:'AXTextField',label:'API Key '+part,value:'needle4',clipped:{description:{shown:240,total:400,readable:true}}}
    ].map((node,index)=>({...node,index,identity:'n'+(index+1)}));
  }else result.nodes=[{...row,label:'needle'}];`)
  const { appId } = await f.bind()
  const state = { operation: 'get_state', scope: 'web', appId } as const
  for (const index of [3, 5, 8, 9]) {
    for (const op of [{ operation: 'read_content' }, { operation: 'find', query: 'needle' }] as const) {
      const fresh = data(await f.run(state))
      const detail = data(await f.run({ ...state, rootRef: fresh.snapshotId + ':e' + index }))
      const before = await f.events()
      await assert.rejects(f.run({ ...op, appId, rootRef: detail.snapshotId + ':e0' }), { code: 'UNSUPPORTED' })
      assert.deepEqual(await f.events(), before)
    }
  }
})

nativeTest('read_content and find cannot re-root an aggregate credential caption or its raw value', async t => {
  const f = await scopeFixture(t, `if(q.rootIndex===undefined){
    const text={...row,role:'AXStaticText',depth:2,actions:[],value:'',label:''};
    result.nodes=[web, {...text,role:'AXLink',depth:1,label:'API Key needle',actions:['AXPress']},
      {...text,label:'API Key'}, {...text,value:'needle'}, {...text,role:'AXHeading',depth:1,label:'API Key settings'}
    ].map((node,index)=>({...node,index,identity:'n'+(index+1)}));
    result.truncated=true;
    result.nativeReasons=['native_unknown'];
  }else result.nodes=[{...row,role:'AXHeading',label:'API Key settings'}];`)
  const { appId } = await f.bind()
  const state = { operation: 'get_state', scope: 'web', appId } as const
  for (const op of [{ operation: 'read_content' }, { operation: 'find', query: 'API Key' }] as const) {
    for (const index of [1, 3]) {
      const fresh = data(await f.run(state))
      const before = await f.events()
      await assert.rejects(f.run({ ...op, appId, rootRef: fresh.snapshotId + ':e' + index }), { code: 'UNSUPPORTED' })
      assert.deepEqual(await f.events(), before)
    }
    const fresh = data(await f.run(state))
    assert.match(data(await f.run({ ...op, appId, rootRef: fresh.snapshotId + ':e4' })).text, /API Key settings/)
  }
})

nativeTest('adaptive AX: one scoped read reaches past the old limit; pages and text retain exact high-index grants', async t => {
  const f = await pageFixture(t, `
    if(revision>1) {
      if(!q.adaptive || q.scope!=='focused') {fail('INVALID_INPUT');return}
      for(let index=nodes.length;index<2100;index++)nodes.push({...nodes[1],index,identity:'n'+(index+1),label:'Item '+index});
      for(const item of nodes.slice(1,101)){
        item.role='AXTextArea';item.actions=[];item.clipped={value:{shown:150,total:501,readable:true}};
      }
      nodes[2099]={...${JSON.stringify(clippedEditor)},label:'EditorSentinel',depth:1,index:2099,identity:'n2100',windowId};
    }`, '', `if(q.method==='read_text'){
      send({revision,processId:123,index:q.index,field:q.field,offset:q.offset,total:${textSource.length},text:'page'});return;
    }`)
  const { appId } = await f.bind()
  const input = { operation: 'get_state', appId, scope: 'focused' } as const
  const readEditor = (state: ComputerState) => f.run({ ...textInput(state), ref: state.snapshotId + ':e2099' })
  const hidden = data(await f.run(input))
  assert.doesNotMatch(hidden.text, /EditorSentinel/)
  await assert.rejects(readEditor(hidden), { code: 'STALE_SNAPSHOT' })
  const begin = (await f.events()).length
  let state = data(await f.run(input)) as PageReceipt
  assert.deepEqual(state.truncationReasons, ['output_budget', 'text_limit'])
  while (state.nextCursor && !pageIndices(state).includes(2099)) state = data(await f.run(continuePage(state))) as PageReceipt
  assert.match(state.text, /e2099 .*EditorSentinel/)
  assert.equal(data(await readEditor(state)).text, 'page')
  const observed = (await f.events()).slice(begin)
  assert.equal(observed.filter(e => e.method === 'observe').length, 1)
  assert.deepEqual(observed.filter(e => e.method === 'read_text').map(e => e.index), [2099])
  const found = data(await f.run({ ...input, operation: 'find', query: 'EditorSentinel' }))
  assert.match(found.text, /e2099 .*EditorSentinel/)
  assert.equal(data(await readEditor(found)).text, 'page')
  await assert.rejects(f.run({ operation: 'click', appId, ref: found.snapshotId + ':e2098' }), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).some(e => e.method === 'click'), false)
})

nativeTest('adaptive AX: large native menus, editors, chat rows and web controls stay in the selected scope', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe' && revision>0){
    const {windowId,scope}=q;
    const role={window:'AXWindow',application:'AXApplication',focused:'AXTextArea',selection:'AXRow',web:'AXWebArea'}[scope];
    const length=scope==='window'||scope==='application'?1800:2100;
    const nodes=Array.from({length},(_,index)=>({... ${JSON.stringify(node)},index,identity:'n'+(index+1),depth:index?1:0,
      role:index?index===length-1?'AXButton':'AXStaticText':role,actions:index===length-1?['AXPress']:[],
      label:index===length-1?'Target':'',value:'',windowId:windowId??'w1'}));
    send({revision:++revision,processId:123,sampledAt:0,scope,windowId,windows,bounds:windowId?bounds:undefined,nodes,truncated:false});
    return;
  }` })
  const { appId } = await f.bind()
  const start = (await f.events()).length
  for (const scope of ['window', 'application', 'focused', 'selection', 'web'] as const) {
    const found = data(await f.run({ operation: 'find', appId, scope, query: 'Target' }))
    const target = scope === 'window' || scope === 'application' ? 1799 : 2099
    assert.ok(found.text.includes('e' + target + ' button "Target"'))
    assert.equal(found.complete, true)
    const body = data(await f.run({ operation: 'read_content', appId, scope }))
    assert.match(body.text, /Target/)
    assert.equal(body.snapshotId, undefined)
  }
  const events = (await f.events()).slice(start)
  assert.ok(events.every(e => e.method === 'observe' && Reflect.get(e, 'adaptive') === true))
  assert.equal(events.length, 10)
  assert.deepEqual(events.filter(e => e.resampleMs).map(e => e.resampleMs), [1500, 1500])
})

nativeTest('adaptive AX: tight deadlines, waits, batches and post-action samples keep baseline caps', async t => {
  const f = await fixture(t)
  const { appId } = await f.bind()
  const read = { operation: 'get_state', appId } as const
  await f.run(read, 'chat-1', { timeoutMs: 2000 })
  await f.run({ operation: 'wait_for', appId, waitMs: 200, condition: { kind: 'element', state: 'present', role: 'AXButton' } })
  await f.run({ operation: 'batch', appId, steps: [read] })
  const before = data(await f.run(read))
  await f.run({ operation: 'click', appId, ref: before.snapshotId + ':e0' })
  const samples = (await f.events()).filter(e => e.method === 'observe').map(e => Reflect.get(e, 'adaptive'))
  assert.deepEqual(samples.slice(0, 5), [true, undefined, undefined, undefined, true])
  assert.ok(samples.length > 5 && samples.slice(5).every(value => value === undefined))
})

nativeTest('adaptive AX: no unsolicited depth expansion, spoofed node cap, changed process, late or cancelled grants', async t => {
  for (const mode of ['low', 'scope', 'pid', 'cancel', 'lane']) {
    const f = await fixture(t, { laneForSession: () => 'lane', hooks: `if(q.method==='observe' && revision>0) {
      const mode='${mode}';
      const nodes=Array.from({length:mode==='scope'?1801:49},(_,index)=>({... ${JSON.stringify(node)},
        index,identity:'n'+(index+1),depth:Math.min(index,48)}));
      if(mode==='cancel'||mode==='lane')await new Promise(r=>setTimeout(r,500));
      send({revision:++revision,processId:mode==='pid'?456:123,sampledAt:0,scope:q.scope,windowId:q.windowId,windows,bounds,nodes,truncated:false});return;
    }` })
    const { appId } = await f.bind()
    const abort = new AbortController()
    const expected = mode === 'pid' ? 'PROCESS_CHANGED' : mode === 'cancel' ? 'ABORTED' : mode === 'lane' ? 'SESSION_CLOSED' : 'DRIVER_LOST'
    const rejected = assert.rejects(f.run({ operation: 'get_state', appId }, 'chat-1',
      { timeoutMs: mode === 'low' ? 2000 : 5000, signal: abort.signal }), { code: expected })
    if (mode === 'cancel' || mode === 'lane') {
      const until = Date.now() + 2500
      while ((await f.events()).filter(e => e.method === 'observe').length < 2) {
        assert.ok(Date.now() < until)
        await sleep(5)
      }
      if (mode === 'cancel') abort.abort()
      else f.host.closeLane('lane')
    }
    await rejected
    assert.ok(!(await f.events()).some(e => ['click', 'scroll', 'press_key'].includes(e.method)))
    assert.equal(f.host['bindings'].get(appId)?.snapshot, undefined)
  }
})

nativeTest('adaptive AX: only a published deep parent grants a targeted expansion and only the found control can act', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe' && q.adaptive){
    const targeted=q.rootIndex!==undefined;
    if(targeted && (q.rootIndex!==48 || q.revision!==revision)){fail('STALE_SNAPSHOT');return}
    const nodes=Array.from({length:targeted?2100:49},(_,index)=>({
      ...${JSON.stringify(node)},index,identity:'n'+(index+1),depth:targeted?(index?1:0):index,
      role:index===2099?'AXButton':'AXGroup',label:index===2099?'Save document':index===48?'Pane':'',
      value:'',actions:index===2099?['AXPress']:[]}));
    send({revision:++revision,processId:123,sampledAt:0,scope:q.scope,windowId:q.windowId,windows,bounds,nodes,truncated:false});return;
  }` })
  const { appId } = await f.bind()
  const read = { operation: 'get_state', appId, disableDiffing: true } as const
  const pending = data(await f.host.run({ sessionId: 'chat-1', input: read, timeoutMs: 5000, afterResultRecorded: () => {} }))
  await assert.rejects(f.run({ operation: 'press_key', appId, snapshotId: pending.snapshotId, key: 'a' }), { code: 'STALE_SNAPSHOT' })
  const pane = data(await f.run(read))
  assert.match(pane.text, /e48 group "Pane"/)
  assert.equal(pane.complete, true)
  const result = data(await f.run({ operation: 'find', appId, rootRef: pane.snapshotId + ':e48', query: 'Save document' }))
  assert.match(result.text, /e2099 button "Save document"/)
  const changed = data(await f.run({ operation: 'click', appId, ref: result.snapshotId + ':e2099' }))
  assert.match(changed.text, /value="1"/)
  assert.equal(changed.complete, true)
  assert.deepEqual((await f.events()).filter(e => ['click', 'press_key'].includes(e.method)).map(e => [e.index, e.revision]),
    [[2099, result.revision]])
})

nativeTest('adaptive AX: monotonic deadline applies across sync parse/render and deferred publication, even after an input receipt', async t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const f = await fixture(t)
  const { appId } = data(await f.run({ operation: 'bind', app: 'example.app' }, 'chat-1', {
    approveApp: async () => { now += 30_000; return true }, // human consent does not spend AX time
  }))
  const read = { operation: 'get_state', appId, disableDiffing: true } as const
  const parse = observationSchema.parse.bind(observationSchema)
  let stage: 'schema' | 'render' | undefined
  t.mock.method(observationSchema, 'parse', (raw: unknown) => {
    const result = parse(raw)
    if (stage === 'schema') now += 5100
    if (stage === 'render') {
      const target = result.nodes[0]!
      const label = target.label
      Object.defineProperty(target, 'label', { get() { now += 5100; return label } })
    }
    return result
  })
  const discarded = () => {
    const binding = f.host['bindings'].get(appId)
    assert.equal(binding?.snapshot, undefined)
    assert.equal(binding?.previous, undefined)
  }
  for (stage of ['schema', 'render'] as const) {
    await assert.rejects(f.run(read), { code: 'ETIMEDOUT', delivery: 'not_delivered' })
    discarded()
  }
  stage = undefined
  let acknowledge!: () => void
  await f.host.run({ sessionId: 'chat-1', input: read, timeoutMs: 5000, afterResultRecorded: fn => { acknowledge = fn } })
  now += 5001
  acknowledge()
  discarded()
  const fresh = data(await f.run(read))
  stage = 'schema'
  await assert.rejects(f.run({ operation: 'click', appId, ref: fresh.snapshotId + ':e0' }),
    { code: 'ETIMEDOUT', delivery: 'delivered_unverified' })
  discarded()
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
})

nativeTest('semantic shifts: only acknowledged visible rows act in a window or application, even in a batch', async t => {
  for (const scope of ['window', 'application'] as const) {
    const f = await fixture(t, { prelude: 'let samples=0;', hooks: `if(q.method==='observe' && q.scope==='${scope}'){
      const rows=['Top','Save','Tune','Go','Help','Next','Done'].map((label,index)=>({
        ...${JSON.stringify(node)},index,identity:'n'+(index+1),depth:index?1:0,role:index?'AXButton':'AXWindow',
        label,value:'',windowId:'w1',actions:index?['AXPress']:[]}));
      if(++samples%2===0)rows.splice(2,0,{...rows[1],depth:2,identity:'n55',role:'AXStaticText',actions:[]});
      const nodes=rows.map((row,index)=>({...row,index}));
      if(value)nodes.find(row=>row.label==='Next').label='Next activated';
      send({revision:++revision,sampledAt:Date.now(),scope:q.scope,processId:123,windowId:q.windowId,
        windows,bounds:q.scope==='application'?undefined:bounds,nodes,truncated:false});return;
    }` })
    const bound = await f.bind()
    const appId = bound.appId
    const input = { operation: 'get_state', appId, scope } as const
    const first = scope === 'window' ? bound : data(await f.run(input))
    const click = (s: ComputerState, index: number) => ({ operation: 'click', appId, ref: s.snapshotId + ':e' + index } as const)
    const read = async () => data(await f.run(input))
    const shifted = await read()
    assert.ok(shifted.text.includes('shift ' + first.snapshotId + ':e2..e6 -> e3..e7'))
    await assert.rejects(f.run(click(first, 5)), { code: 'STALE_SNAPSHOT' })
    const reverse = await read()
    assert.ok(reverse.text.includes('shift ' + shifted.snapshotId + ':e3..e7 -> e2..e6'))
    const again = await read()
    await assert.rejects(f.run({ operation: 'batch', appId, steps: [click(again, 6), click(again, 2)] }), { code: 'STALE_SNAPSHOT' })
    await read()
    const folded = await read()
    await assert.rejects(f.run({ ...input, rootRef: folded.snapshotId + ':e2' }), { code: 'STALE_SNAPSHOT' })
    await read()
    const pending = data(await f.host.run({ sessionId: 'chat-1', timeoutMs: 5000, input, afterResultRecorded: () => {} }))
    assert.match(pending.text, /^shift /m)
    await assert.rejects(f.run(click(pending, 6)), { code: 'STALE_SNAPSHOT' })
    assert.equal((await read()).mode, 'full')
    const fresh = await read()
    const after = data(await f.run(click(fresh, 6)))
    assert.match(after.text, /Next activated/)
    assert.deepEqual((await f.events()).filter(e => e.method === 'click').map(e => [e.index, e.revision]), [[6, fresh.revision]])
  }
})

nativeTest('a failed batch refresh reports evidence without granting an unacknowledged action or diff baseline', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='click'){fail('STALE_SNAPSHOT');return;}" })
  const { appId, snapshotId } = await f.bind()
  const step = { operation: 'click', appId, ref: snapshotId + ':e0' } as const
  const batch = await f.run({ operation: 'batch', appId, steps: [step] })
  assert.equal(batch.envelope.ok, false)
  assert.ok(data(batch).snapshotId)
  assert.match(data(batch).nextRead!, /Refresh get_state/)
  assert.equal('liveSnapshotId' in (batch.envelope.batch as object), false)
  await assert.rejects(f.run({ ...step, ref: data(batch).snapshotId + ':e0' }), { code: 'STALE_SNAPSHOT' })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
  assert.equal(data(await f.run({ operation: 'get_state', appId })).mode, 'full')
})

// Real host/stdio/ToolRunner, deterministic AX fixtures. No GUI access.
// w1 and w2 intentionally have identical control labels AND native indices.
function localFixture(t: test.TestContext, scene: 'form' | 'editor' | 'table' | 'web', adjust = '', before = '', isTurnRunning?: () => boolean) {
  return fixture(t, {
    isTurnRunning,
    windows: [{ ...windows[0], current: true }, { ...windows[0], id: 'w2', title: 'Other-Sentinel' }],
    prelude: `const scene='${scene}',values={w1:0,w2:0};let selected,post=0,lists=0;`,
    hooks: `
    ${before}
    if(['set_value','select_text','click','click_at'].includes(q.method)){
      values[selected]++;post=0;
    }
    if(q.method==='observe'){
      const scope=q.scope, windowId=q.windowId;
      selected=windowId;
      const count=values[selected], web=scope==='web', table=scene==='table';
      const base={...${JSON.stringify(node)},windowId,value:'',actions:[]};
      const rows=[
        {...base,role:web?'AXWebArea':'AXWindow',label:'Page',hints:web?{url:'example.org/…'}:undefined},
        {...base,role:table?'AXTable':scene==='web'&&!web?'AXWebArea':'AXGroup',label:'Settings',depth:1,
          hints:scene==='web'&&!web?{url:'example.org/…'}:undefined},
        {...base,role:table?'AXRow':'AXGroup',label:'Record',depth:2},
        {...base,label:'Target',depth:3,exactState:true,...(table?{role:'AXCheckBox',hints:{checked:!!(count%2)},actions:['AXPress'],value:String(count%2)}:
          scene==='editor'?{role:'AXTextArea',writableAttributes:['AXSelectedTextRange'],value:'hello world',selectedTextRange:{start:count?6:0,length:5}}:
          {role:'AXTextField',settable:true,writableAttributes:['AXValue'],value:count?selected+'-'+count:'',hints:count?undefined:{placeholder:'Type here'}})},
        {...base,role:'AXButton',depth:3,actions:['AXPress'],label:'Sibling-Sentinel'},
        ...Array.from({length:scene==='form'?360:18},(_,i)=>({...base,role:table?'AXRow':'AXStaticText',depth:table?2:3,
          label:'Row '+i,value:'X'.repeat(100)})),
      ];
      const nodes=rows.map((row,index)=>({...row,index,identity:'n'+(index+1+(selected==='w2'?1000:0))}));
      const result={revision:++revision,processId:123,scope,sampledAt:Date.now(),windowId,windows,bounds,nodes,truncated:false,localGuard:true};
      if(count)post++;
      ${adjust}
      send(result);return;
    }`,
  })
}

const prepareProbe = `
  if(q.probeIndex===3)result.probeReady=true;
  result.metrics={elapsedMs:revision,initialWindowsMs:0,finalWindowsMs:0,traversalMs:revision,visitedNodes:nodes.length};
`
const acceptProbe = `
  if(q.method==='probe_target'){
    send({available:true,index:q.index,revision,windowId:selected,processId:123,windows});return;
  }
`

nativeTest('target probe checks an edit between full reads without granting an intermediate ref', async t => {
  const f = await localFixture(t, 'form', prepareProbe, acceptProbe)
  const { appId, snapshotId, revision } = await f.bind()
  const response = await f.run({ operation: 'set_value', appId, ref: snapshotId + ':e3', value: 'w1-1' })
  const receipt = data(response)
  const { diagnostics } = response
  assert.equal(receipt.mode, 'local')
  assert.equal(receipt.revision, revision + 2)
  assert.equal(receipt.wait?.status, 'settled')
  assert.equal(diagnostics?.verified, true)
  assert.equal(diagnostics?.observations, 2)
  assert.equal(diagnostics?.nativeSampling?.count, 2)
  assert.equal(diagnostics?.stages.probe_target?.count, 1)
  assert.doesNotMatch(JSON.stringify(receipt), /probeReady|metrics|visitedNodes/)
  const events = await f.events()
  const reads = events.filter(e => e.method === 'probe_target')
  assert.deepEqual(reads.map(e => [e.index, e.windowId, e.revision]), [[3, 'w1', revision + 1]])
  assert.equal(events.filter(e => e.method === 'set_value').length, 1)
})

nativeTest('target probe: uncertain control, transient popup and late sibling changes prevent verification', async t => {
  for (const cause of ['unavailable', 'popup', 'sibling']) {
    const hook = cause === 'unavailable' ? "if(q.method==='probe_target'){send({available:false});return;}" :
      cause === 'popup' ? acceptProbe.replace('windows}', "windows:[...windows,{...windows[0],id:'w3',role:'AXSheet'}]}") : acceptProbe
    const f = await localFixture(t, 'table', prepareProbe + (cause === 'sibling' ? "if(post>=2)nodes[4].label='Late change';" : ''), hook)
    const { appId, snapshotId } = await f.bind()
    const result = await f.run({ operation: 'click', appId, ref: snapshotId + ':e3' })
    assert.equal(result.diagnostics?.verified, false)
    assert.equal(result.diagnostics?.stages.probe_target?.count, 1)
    assert.ok(result.diagnostics!.observations >= 3)
    assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
    if (cause === 'sibling') assert.match(data(result).text, /Late change/)
  }
})

nativeTest('target probe rejects a stale revision after input without exposing or retrying the edit', async t => {
  const f = await localFixture(t, 'editor', prepareProbe, acceptProbe.replace('revision,', 'revision:revision-1,'))
  const { appId, snapshotId } = await f.bind()
  await assert.rejects(f.run({ operation: 'select_text', appId, ref: snapshotId + ':e3', selection: { start: 6, length: 5 } }),
    { code: 'DRIVER_LOST', delivery: 'delivered_unverified' })
  assert.equal((await f.events()).filter(e => e.method === 'select_text').length, 1)
})

nativeTest('local AX: dense form prints a bounded fresh row, then only that target can be edited; no diff seed', async t => {
  const f = await localFixture(t, 'form')
  const { appId, snapshotId, text, truncationReasons } = await f.bind()
  assert.deepEqual(truncationReasons, ['output_budget'])
  assert.match(text, /e3 textField "Target"/)
  const run = computerRunner(f, async () => {})
  let ref = snapshotId + ':e3'
  for (let n = 1; n <= 2; n++) {
    const value = 'w1-' + n
    const record = await run({ operation: 'set_value', appId, ref, value })
    const { data: receipt } = JSON.parse(record.content)
    const diagnostics = record.display!.computerDiagnostics!
    assert.equal(receipt.mode, 'local')
    assert.equal(receipt.baseRevision, null)
    assert.equal(receipt.complete, false)
    assert.equal(receipt.truncated, false)
    assert.equal(receipt.nextCursor, undefined)
    assert.equal(receipt.wait.status, 'settled')
    assert.equal(receipt.windowId, 'w1')
    assert.deepEqual(receipt.local, { ref: receipt.snapshotId + ':e3', field: 'value' })
    assert.deepEqual(receipt.action, { performed: true, delivery: 'delivered_unverified', verified: true, effect: { status: 'matched', field: 'value' } })
    assert.ok(receipt.text.includes('e3 textField "Target" value="' + value + '"'))
    assert.ok(receipt.text.length < 2048 && receipt.text.length * 50 < text.length)
    assert.doesNotMatch(JSON.stringify(receipt), /Sentinel|Other|localGuard|exactState|identity|boundsInPoints|coordinateSpace|w2/)
    assert.equal(diagnostics.mode, 'local')
    assert.equal(diagnostics.verified, true)
    assert.doesNotMatch(JSON.stringify(diagnostics), /Target|w1-|Sentinel/)
    assert.notEqual(receipt.local.ref, ref)
    ref = receipt.local.ref
  }
  assert.deepEqual((await f.events()).filter(e => e.method === 'set_value').map(e => e.index), [3, 3])
  assert.equal(data(await f.run({ operation: 'get_state', appId })).mode, 'full')
})

nativeTest('local AX: native table and editor, web form and same-label windows keep their exact target and scope', async t => {
  for (const scene of ['table', 'editor', 'web'] as const) {
    const f = await localFixture(t, scene)
    const { appId } = await f.bind()
    const scope = 'window'
    await f.run({ operation: 'get_state', appId, windowId: 'w2', scope })
    const found = data(await f.run({ operation: 'find', appId, query: 'Target' }))
    const ref = found.snapshotId + ':e3'
    const start = (await f.events()).length
    const action = scene === 'web' ? { operation: 'set_value', appId, ref, value: 'w2-1' } as const :
      scene === 'editor' ? { operation: 'select_text', appId, ref, selection: { start: 6, length: 5 } } as const :
      { operation: 'click', appId, ref } as const
    const current = data(await f.run(action)) as ScopedReceipt
    assert.equal(current.mode, 'local')
    assert.deepEqual(current.action, { performed: true, delivery: 'delivered_unverified', verified: true,
      effect: { status: 'matched', field: scene === 'web' ? 'value' : scene === 'editor' ? 'selection' : 'checked' } })
    assert.equal(current.scope, scope)
    assert.equal(current.windowId, 'w2')
    assert.match(current.text, scene === 'web' ? /value="w2-1"/ : scene === 'table' ? /value="1".* checked/ : /selectedTextRange={"start":6,"length":5}/)
    assert.doesNotMatch(JSON.stringify(current), /Sentinel|w1|localGuard|identity/)
    const events = (await f.events()).slice(start)
    assert.deepEqual(events.filter(e => e.method === action.operation).map(e => [e.index, e.revision]), [[3, found.revision]])
    assert.ok(events.filter(e => e.method === 'observe').every(e => e.windowId === 'w2'))
    const refreshed = data(await f.run({ operation: 'get_state', appId, scope }))
    assert.equal(refreshed.mode, 'full')
    assert.match(refreshed.text, /Sibling-Sentinel/)
    const other = data(await f.run({ operation: 'get_state', appId, scope, windowId: 'w1' }))
    assert.match(other.text, scene === 'web' ? /placeholder="Type here"/ : scene === 'table' ? /value="0".* unchecked/ : /selectedTextRange={"start":0,"length":5}/)
  }
})

nativeTest('local AX: no sibling, parent, physical or unacknowledged grant, not even in batches', async t => {
  const f = await localFixture(t, 'table')
  const { appId } = await f.bind()
  const click = (id: string, index: number) => ({ operation: 'click', appId, ref: id + ':e' + index } as const)
  const local = async (defer?: (fn: () => void) => void) => {
    const found = data(await f.run({ operation: 'find', appId, scope: 'window', query: 'Target' }))
    const response = data(await f.host.run({ sessionId: 'chat-1', timeoutMs: 5000, input: click(found.snapshotId, 3), afterResultRecorded: defer }))
    assert.equal(response.mode, 'local')
    return response.snapshotId
  }
  let ack!: () => void
  const pending = await local(fn => { ack = fn })
  await assert.rejects(f.run(click(pending, 3)), { code: 'STALE_SNAPSHOT' })
  ack()
  await assert.rejects(f.run(click(pending, 3)), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run(click(await local(), 4)), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run({ operation: 'get_state', appId, rootRef: (await local()) + ':e2' }), { code: 'STALE_SNAPSHOT' })
  await assert.rejects(f.run({ operation: 'click_at', appId, snapshotId: await local(), x: 1, y: 1 }), { code: 'UNSUPPORTED' })
  const id = await local()
  await assert.rejects(f.run({ operation: 'batch', appId, steps: [click(id, 3), click(id, 4)] }), { code: 'STALE_SNAPSHOT' })
  const snapshotId = await local()
  await assert.rejects(f.run({ operation: 'batch', appId, steps: [click(snapshotId, 3), { operation: 'press_key', appId, snapshotId, key: 'a' }] }), { code: 'UNSUPPORTED' })
  assert.deepEqual((await f.events()).filter(e => ['click', 'click_at', 'press_key'].includes(e.method)).map(e => e.index), [3, 3, 3, 3, 3, 3])
})

nativeTest('local AX: ordinary diff wins; confirm, batch and physical inputs use ordinary observations', async t => {
  const f = await localFixture(t, 'web')
  const { appId, snapshotId } = await f.bind()
  const write = (id: string, value: string) => ({ operation: 'set_value', appId, ref: id + ':e3', value } as const)
  const changed = data(await f.run(write(snapshotId, 'w1-1')))
  assert.equal(changed.mode, 'diff')
  assert.deepEqual(changed.action, { performed: true, delivery: 'delivered_unverified', verified: true, effect: { status: 'matched', field: 'value' } })
  const find = async () => data(await f.run({ operation: 'find', appId, query: 'Target' })).snapshotId
  const confirmed = data(await f.run({ ...write(await find(), 'w1-2'), confirm: true }))
  assert.equal(confirmed.mode, 'full')
  const unchecked = { performed: true, delivery: 'delivered_unverified', verified: false, effect: { status: 'unobservable' } }
  assert.deepEqual(confirmed.action, unchecked)
  const batch = data(await f.run({ operation: 'batch', appId, steps: [write(await find(), 'w1-3')] }))
  assert.equal(batch.mode, 'full')
  assert.deepEqual(batch.action, unchecked)
  const dense = await localFixture(t, 'form')
  const first = await dense.bind()
  assert.equal(data(await dense.run({ operation: 'click_at', appId: first.appId, snapshotId: first.snapshotId, x: 1, y: 1 })).mode, 'full')
})

nativeTest('local AX: transient modal, masked navigation, no change, loading or partial evidence falls back without replay', async t => {
  for (const [adjust, before] of [
    ["if(count && post===1)nodes[4].role='AXDialog';"],
    ["", "windows[1].role='AXSheet';"],
    ["", "windows[1].role='AXDialog';"],
    ["", "windows[1].current=true;"],
    ["if(!count)nodes[3].selectedTextRange={start:3,length:1};"],
    ["if(count && post===1)nodes[4].hints={busy:true};"],
    ["if(count)nodes[1].identity='n900';"],
    ["if(count)nodes[3].value='';"],
    ["if(count)delete result.localGuard;"],
    ["if(count){result.truncated=true;result.nativeReasons=['time_limit'];}"],
    ["", "if(q.method==='list_windows'&&value&&++lists===1){send([...windows,{...windows[0],id:'w3',role:'AXSheet'}]);return;}"],
  ]) {
    const f = await localFixture(t, 'web', adjust, before)
    const { appId } = await f.bind()
    const scope = 'window'
    const found = data(await f.run({ operation: 'find', appId, scope, query: 'Target' }))
    const after = data(await f.run({ operation: 'set_value', appId, ref: found.snapshotId + ':e3', value: 'w1-1' })) as ScopedReceipt
    assert.equal(after.mode, 'full', adjust)
    assert.equal(after.scope, scope)
    assert.match(after.text, /Sibling-Sentinel/)
    assert.equal(after.wait?.status, after.truncated ? 'unsupported' : 'settled')
    assert.deepEqual(after.action, { performed: true, delivery: 'delivered_unverified', verified: false, effect: { status: 'unobservable' } })
    assert.equal((await f.events()).filter(e => e.method === 'set_value').length, 1)
  }
})

nativeTest('local AX: web scope cannot rule out a changed modal ancestor, even with a spurious guard', async t => {
  // The WebArea can look identical after moving under a sheet or beside a
  // new modal. The helper must not walk the surrounding window to find out.
  const f = await localFixture(t, 'web', "if(value && q.scope!=='web'){fail('WINDOW_CHANGED');return;}")
  const { appId } = await f.bind()
  const found = data(await f.run({ operation: 'find', appId, scope: 'web', query: 'Target' }))
  const after = data(await f.run({ operation: 'set_value', appId, ref: found.snapshotId + ':e3', value: 'w1-1' })) as ScopedReceipt
  assert.equal(after.mode, 'full')
  assert.equal(after.scope, 'web')
  assert.deepEqual(after.action, { performed: true, delivery: 'delivered_unverified', verified: false, effect: { status: 'unobservable' } })
  assert.match(after.text, /Sibling-Sentinel/)
  assert.match(after.text, /value="w1-1"/)
  assert.doesNotMatch(JSON.stringify(after), /Other-Sentinel|w2/)
  assert.equal((await f.events()).filter(e => e.method === 'set_value').length, 1)
})

nativeTest('AX effect: delivery and a stable tree do not imply an edit, even with a same-label window', async t => {
  const f = await localFixture(t, 'web', `
    delete nodes[3].hints;
    nodes[3].value = windowId==='w1' ? 'Desired' : count<2 ? 'Original' : 'Different';
    if(count>=3)nodes[3].identity='n9999';
    if(count===4)nodes[3].value='token=private';`)
  const { appId } = await f.bind()
  let current = data(await f.run({ operation: 'get_state', appId, windowId: 'w2' }))
  const start = (await f.events()).length
  for (const [value, status] of [['Desired', 'unchanged'], ['Desired', 'different'], ['Different', 'unobservable'],
    ['token=private', 'unobservable']] as const) {
    const response = await f.run({ operation: 'set_value', appId, ref: current.snapshotId + ':e3', value })
    current = data(response)
    assert.equal(current.windowId, 'w2')
    assert.equal(current.wait?.status, 'settled')
    assert.deepEqual(current.action, { performed: true, delivery: 'delivered_unverified', verified: false,
      effect: status === 'unobservable' ? { status } : { status, field: 'value' } })
    assert.equal(response.diagnostics?.verified, false)
    assert.doesNotMatch(JSON.stringify(response.diagnostics), /token|private|Desired|Different|Original|Target/)
  }
  const events = (await f.events()).slice(start)
  assert.equal(events.filter(e => e.method === 'set_value').length, 4)
  assert.ok(events.filter(e => e.method === 'observe').every(e => e.windowId === 'w2'))
})

nativeTest('AX effect: already matching before input is not a verified transition', async t => {
  const f = await localFixture(t, 'web', "delete nodes[3].hints;nodes[3].value='Original';")
  const { appId, snapshotId } = await f.bind()
  const result = data(await f.run({ operation: 'set_value', appId, ref: snapshotId + ':e3', value: 'Original' }))
  assert.deepEqual(result.action, { performed: true, delivery: 'delivered_unverified', verified: false,
    effect: { status: 'already_matched', field: 'value' } })
})

nativeTest('AX effect: require exact selected replacement in the targeted background editor, not a substring or sibling', async t => {
  for (const [text, status] of [['A😀 world', 'matched'], ['B😀 world', 'different']] as const) {
    const f = await localFixture(t, 'editor', `
      nodes[3].value=count ? '${text}' : 'Aold world';
      nodes[3].selectedTextRange=count ? {start:3,length:0} : {start:1,length:3};`,
    "if(q.method==='type_text'){values[selected]++;send({performed:true,observeRequired:true,delivery:'bg_synthetic_focus'});return;}")
    const { appId } = await f.bind()
    const { snapshotId } = data(await f.run({ operation: 'get_state', appId, windowId: 'w2' }))
    const response = await f.run({ operation: 'type_text', appId, snapshotId, ref: snapshotId + ':e3', text: '😀' })
    const receipt = data(response)
    assert.equal(receipt.windowId, 'w2')
    assert.equal(receipt.mode, 'diff')
    assert.deepEqual(receipt.action, { performed: true, delivery: 'delivered_unverified', verified: status === 'matched',
      effect: { status, field: 'value' } })
    assert.equal(response.diagnostics?.verified, status === 'matched')
    assert.equal(response.diagnostics?.delivery, 'bg_synthetic_focus')
    assert.match(data(await f.run({ operation: 'get_state', appId, windowId: 'w1' })).text, /Aold world/)
    assert.equal((await f.events()).filter(e => e.method === 'type_text').length, 1)
  }
})

nativeTest('AX effect: only the requested radio choice turns on and its former peer turns off', async t => {
  for (const [consistent, selected] of [[true, true], [true, false], [false, false]] as const) {
    const f = await localFixture(t, 'table', `
      nodes[2].role='AXRadioGroup';
      nodes[3].role='AXRadioButton';
      const checked=!count||${!consistent};
      Object.assign(nodes[4],{role:'AXRadioButton',exactState:true,hints:{checked},value:checked?'1':'0'});
      if(${selected})nodes[count?3:4].hints.selected=true;`)
    const { appId, snapshotId } = await f.bind()
    const result = data(await f.run({ operation: 'click', appId, ref: snapshotId + ':e3' }))
    assert.equal(result.mode, 'diff')
    assert.deepEqual(result.action, { performed: true, delivery: 'delivered_unverified', verified: consistent,
      effect: consistent ? { status: 'matched', field: 'checked' } : { status: 'unobservable' } })
    assert.match(result.text, /Target.*checked/)
    if (consistent) assert.match(result.text, /Sibling-Sentinel.*unchecked/)
  }
})

nativeTest('AX effect: cancellation during settled-state sampling preserves delivery but never verifies or retries', async t => {
  const f = await localFixture(t, 'web', 'if(count&&post===2)await new Promise(r=>setTimeout(r,2000));')
  const { appId, snapshotId } = await f.bind()
  const controller = new AbortController()
  const pending = assert.rejects(f.run({ operation: 'set_value', appId, ref: snapshotId + ':e3', value: 'w1-1' },
    'chat-1', { signal: controller.signal }), error => {
    const e = error as { code: string; delivery: string; diagnostics: { verified: boolean } }
    assert.equal(e.code, 'ABORTED')
    assert.equal(e.delivery, 'delivered_unverified')
    assert.equal(e.diagnostics.verified, false)
    return true
  })
  const deadline = Date.now() + 3000
  while ((await f.events()).filter(e => e.method === 'observe').length < 3) {
    assert.ok(Date.now() < deadline)
    await sleep(5)
  }
  controller.abort()
  await pending
  assert.equal((await f.events()).filter(e => e.method === 'set_value').length, 1)
})

nativeTest('AX effect: user takeover during cleanup after matching readback revokes the pending receipt', async t => {
  const f = await localFixture(t, 'web', '',
    "if(q.method==='end_turn'){await new Promise(r=>setTimeout(r,1000));send({ok:true});return;}", () => false)
  const { appId, snapshotId } = await f.bind()
  const pending = assert.rejects(f.run({ operation: 'set_value', appId, ref: snapshotId + ':e3', value: 'w1-1' }), error => {
    const e = error as { code: string; delivery: string; diagnostics: { verified: boolean } }
    assert.equal(e.code, 'USER_TAKEOVER')
    assert.equal(e.delivery, 'delivered_unverified')
    assert.equal(e.diagnostics.verified, false)
    return true
  })
  await waitForEvent(f, 'end_turn')
  await f.host.releaseByUser(appId)
  await pending
  assert.equal((await f.events()).filter(e => e.method === 'set_value').length, 1)
})

nativeTest('window capture pairs a synthetic canvas with only safe published AX landmarks and top-left point mapping', async t => {
  // A red target at (500, 300) in a 2x raster; the control itself spans
  // x=240..260 and y=140..160 in window-local points on the left monitor.
  const raster = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: 'white' } })
    .composite([{ input: { create: { width: 40, height: 40, channels: 3, background: 'red' } }, left: 480, top: 280 }])
    .png().toBuffer()
  const f = await fixture(t, { hooks: combinedHook(`
    Object.assign(screenshot, { width:1600,height:1200,png:fs.readFileSync(log+'.png').toString('base64') });
    const button={...observation.nodes[0],windowId:'w1',bounds:{x:40,y:160,width:20,height:20}};
    const passive={...button,actions:[],value:'',bounds};
    observation.nodes=[
      {...passive,role:'AXWindow'}, {...passive,depth:1,role:'AXWebArea'}, {...button,depth:2,label:'Apply'},
      {...button,depth:2,enabled:false}, {...button,depth:2,bounds:{...button.bounds,x:-220}},
      {...button,depth:2,windowId:undefined}, {...button,depth:2,hints:{busy:true}},
      {...passive,depth:2,role:'AXSecureTextField',label:'[secure field]',value:'[redacted]',secure:true},
      {...passive,depth:1,role:'AXSheet'}, {...button,depth:2},
    ].map((n,index)=>({...n,index,identity:'n'+(index+1)}));`) })
  await writeFile(join(f.root, 'events.png'), raster)
  const { appId } = await f.bind()
  const context = shotContext(f)
  context.imageAttachments = { async importImage(sessionId, bytes, name) {
    const pixel = await sharp(bytes).resize(400, 300).removeAlpha().raw().toBuffer()
    const start = (75 * 400 + 125) * 3
    assert.deepEqual([...pixel.subarray(start, start + 3)], [255, 0, 0])
    const ref = makeImageAttachmentRef({ name, ownerSessionId: sessionId, width: 400, height: 300 })
    return { ok: true, value: { ref, metadata: { originalWidth: 1600, originalHeight: 1200,
      sentWidth: 400, sentHeight: 300, localPath: '/scratch/private.png' }, animated: false } }
  } }
  const tool = createComputerTool(f.host)
  const runner = new ToolRunner([tool], new PermissionGate(async () => true, [], { mode: 'bypass', cwd: f.root }), { onRecord: async () => {} })
  const input = { operation: 'get_state', appId, includeScreenshot: true }
  const result = await runner.run({ id: 'visual', name: 'Computer', input }, context, undefined, 'one')
  assert.equal(result.ok, true, result.content)
  const state = JSON.parse(result.content.split('\n')[0]!).data
  assert.equal(state.visual.ax, 'partial')
  assert.deepEqual(state.visual.landmarks, { e2: [240, 140, 20, 20] })
  assert.deepEqual(state.attachedSizeInPixels, { width: 400, height: 300 })
  assert.match(result.content, /x × 800\/400, y × 600\/300/)
  assert.doesNotMatch(result.content, /private.png|cached original|base64/)
  const clicked = data(await f.run({ operation: 'click_at', appId, snapshotId: state.snapshotId, x: 250, y: 150 }, 'chat-1', { turnId: 'one' }))
  assert.deepEqual(clicked.action, { performed: true, delivery: 'delivered_unverified', verified: false, effect: { status: 'unobservable' } })
  const clicks = (await f.events()).filter(e => e.method === 'click_at')
  assert.deepEqual(clicks.map(e => [e.revision, e.x, e.y]), [[state.revision, 250, 150]])
})

nativeTest('window capture preserves empty, partial and custom native AX evidence, not a new broad search or absence claim', async t => {
  for (const [ax, change] of [
    ['empty', "observation.nodes=[];observation.truncated=true;observation.nativeReasons=['native_unknown'];"],
    ['no_controls', "Object.assign(observation.nodes[0],{role:'AXGroup',actions:[],label:'Drawing'});"],
    ['partial', "observation.truncated=true;observation.nativeReasons=['time_limit'];"],
    ['controls', 'observation.nodes[0].windowId=q.windowId;'],
  ]) {
    const f = await fixture(t, { hooks: combinedHook(change) })
    const { appId } = await f.bind()
    const response = await f.run({ operation: 'get_state', appId, includeScreenshot: true })
    const state = data(response) as ComputerState & { visual: { ax: string; landmarks?: unknown } }
    assert.equal(state.visual.ax, ax)
    if (ax === 'partial' || ax === 'empty') assert.equal(state.complete, false)
    if (ax !== 'controls') assert.equal(state.visual.landmarks, undefined)
    assert.equal((await f.events()).filter(e => e.method === 'observe_with_screenshot').length, 1)
    assert.equal((await f.events()).filter(e => e.method === 'screenshot').length, 0)
    assert.ok(response.image?.bytes.length)
    if (ax === 'empty') await f.run({ operation: 'click_at', appId, snapshotId: state.snapshotId, x: 10, y: 20 })
  }
})

nativeTest('window capture rejects stale CG identity, mixed owner trees, changed frame, bad image scale or time', async t => {
  for (const [change, code] of [
    ['screenshot.windowNumber=10;', 'WINDOW_CHANGED'],
    ['screenshot.sampledAt+=5000;', 'DRIVER_LOST'],
    ['observation.revision++;', 'DRIVER_LOST'],
    ['observation.windows=[...windows,...windows];', 'WINDOW_CHANGED'],
    ['observation.windows=[...windows,{...windows[0],id:"w2"}];observation.nodes[0].windowId="w2";', 'WINDOW_CHANGED'],
    ['observation.windows[0].bounds.x+=0.5;', 'WINDOW_CHANGED'],
    ['observation.bounds={...bounds,x:bounds.x+0.5};', 'WINDOW_CHANGED'],
    ['screenshot.png=png.slice(0,40);', 'DRIVER_LOST'],
  ]) {
    const f = await fixture(t, { hooks: combinedHook(change) })
    const { appId, snapshotId } = await f.bind()
    await assert.rejects(f.run({ operation: 'get_state', appId, includeScreenshot: true }), { code })
    assert.equal(f.host['bindings'].get(appId)?.snapshot, undefined)
    await assert.rejects(f.run({ operation: 'click_at', appId, snapshotId, x: 2, y: 3 }))
    assert.ok(!(await f.events()).some(e => e.method === 'click_at'))
  }
  const f = await fixture(t, { windows: [{ ...windows[0], bounds: { ...bounds, height: 120 } }],
    hooks: combinedHook('screenshot.bounds=observation.bounds=windows[0].bounds;') })
  const { appId } = await f.bind()
  await assert.rejects(f.run({ operation: 'get_state', appId, includeScreenshot: true }), { code: 'DRIVER_LOST' })
})

nativeTest('window capture refuses narrow and subtree widening even after a failed retry or within one batch', async t => {
  const f = await fixture(t, { hooks: `if(q.method==='observe'&&q.scope==='selection'){
    send({revision:++revision,sampledAt:Date.now(),scope:q.scope,processId:123,windowId:q.windowId,windows,bounds,
      nodes:[],truncated:false,scopeIssue:'no_selection'});return;
  }` })
  const { appId } = await f.bind()
  const narrow = { operation: 'get_state', scope: 'selection', appId } as const
  const shot = { operation: 'screenshot', appId } as const
  await assert.rejects(f.run({ operation: 'batch', appId, steps: [narrow, shot] }), { code: 'UNSUPPORTED' })
  await f.run(narrow)
  await assert.rejects(f.run(shot), { code: 'UNSUPPORTED' })
  await assert.rejects(f.run({ operation: 'get_state', appId, includeScreenshot: true }), { code: 'UNSUPPORTED' })
  const { snapshotId } = data(await f.run({ operation: 'get_state', appId }))
  await f.run({ operation: 'get_state', appId, rootRef: snapshotId + ':e0' })
  await assert.rejects(f.run(shot), { code: 'UNSUPPORTED' })
  assert.equal((await f.events()).some(e => e.method.includes('screenshot')), false)
  await f.run({ operation: 'get_state', appId })
  assert.ok((await f.run(shot)).image)
})

nativeTest('window capture never reacquires the sole survivor implicitly or captures without a pinned CG number', async t => {
  const f = await fixture(t, { windows: [...windows, { ...windows[0], id: 'w2' }],
    hooks: "if(q.method==='list_windows'&&fs.existsSync(log+'.closed'))liveWindows=windows.slice(1);" })
  const { appId } = await f.bind()
  await f.run({ operation: 'get_state', appId, windowId: 'w1' })
  await writeFile(join(f.root, 'events.closed'), '')
  for (const operation of ['screenshot', 'get_state'] as const) {
    await assert.rejects(f.run(operation === 'screenshot' ? { operation, appId } : { operation, appId, includeScreenshot: true }), { code: 'WINDOW_CHANGED' })
  }
  assert.equal((await f.events()).some(e => e.method.includes('screenshot')), false)
  const g = await fixture(t, { hooks: "if(q.method==='set_target_window'){send({ok:true});return;}" })
  await assert.rejects(g.run({ operation: 'screenshot', appId: (await g.bind()).appId }), { code: 'WINDOW_CHANGED' })
  assert.equal((await g.events()).some(e => e.method.includes('screenshot')), false)
})

nativeTest('window capture coordinates require the final recorded delivery and survive neither a withheld ack nor supersession', async t => {
  const f = await fixture(t)
  const { appId } = await f.bind()
  const input = { operation: 'screenshot', appId } as const
  const tool = createComputerTool(f.host)
  let acknowledge!: () => void
  const pending = await tool.execute(input, { ...shotContext(f), afterResultRecorded: cb => { acknowledge = cb } })
  const { snapshotId } = JSON.parse(pending.content.split('\n')[0]!).data
  const click = { operation: 'click_at', appId, snapshotId, x: 3, y: 4 } as const
  await assert.rejects(f.run({ operation: 'batch', appId, steps: [click] }), { code: 'STALE_SNAPSHOT' })
  acknowledge()
  await assert.rejects(f.run(click), { code: 'STALE_SNAPSHOT' })
  const failed = await tool.execute(input, shotContext(f, { index: 1, throws: true }))
  assert.equal(failed.ok, false)
  assert.doesNotMatch(failed.content, /"snapshotId"/)
  assert.equal(f.host['bindings'].get(appId)?.snapshot?.published, undefined)
  assert.equal((await f.events()).some(e => e.method === 'click_at'), false)
})

nativeTest('window capture revocation during import suppresses pixels, metadata, AX content and acknowledgement', async t => {
  for (const mode of ['abort', 'newer']) {
    const f = await fixture(t, { hooks: combinedHook() })
    const { appId } = await f.bind()
    const context = shotContext(f)
    const abort = new AbortController()
    const store = context.imageAttachments!
    context.abortSignal = abort.signal
    context.afterResultRecorded = () => { assert.fail('no ack for expired images') }
    context.imageAttachments = { async importImage(...args) {
      if (mode === 'abort') abort.abort()
      else await f.run({ operation: 'get_state', appId })
      return store.importImage(...args)
    } }
    const result = await createComputerTool(f.host).execute({ operation: 'get_state', appId, includeScreenshot: true }, context)
    assert.equal(result.ok, false)
    assert.equal(result.images, undefined)
    assert.doesNotMatch(result.content, /增加|windowNumber|boundsInPoints|window-local points/)
  }
})

nativeTest('window capture output budget error never triggers a second capture, hidden AX recovery or input replay', async t => {
  const f = await fixture(t, { hooks: "if(q.method==='observe_with_screenshot'){fail('OUTPUT_BUDGET');return;}" })
  const { appId, snapshotId } = await f.bind()
  const result = await createComputerTool(f.host).execute({ operation: 'batch', appId, steps: [
    { operation: 'click', ref: snapshotId + ':e0' }, { operation: 'get_state', includeScreenshot: true },
  ] }, shotContext(f))
  assert.equal(result.ok, false)
  assert.match(result.content, /AX-only get_state/)
  assert.equal((result.errorDetails as { disposition: { delivery: string } }).disposition.delivery, 'delivered_unverified')
  assert.deepEqual((await f.events()).filter(e => ['observe', 'click', 'screenshot', 'observe_with_screenshot'].includes(e.method))
    .map(e => e.method), ['observe', 'click', 'observe_with_screenshot'])
  assert.equal(f.host['bindings'].get(appId)?.snapshot, undefined)
})

nativeTest('window capture fence survives wait, automatic find-action readback, batch and delayed recording', async t => {
  const f = await fixture(t)
  const { appId } = await f.bind()
  const read = { operation: 'get_state', appId } as const
  const shot = { operation: 'screenshot', appId } as const
  const fence = () => assert.rejects(f.run(shot), { code: 'UNSUPPORTED' })
  await f.run({ operation: 'read_content', scope: 'window', appId })
  await f.run({ operation: 'wait_for', appId, waitMs: 100, condition: { kind: 'element', state: 'present', role: 'AXButton' } })
  await fence()
  await f.run(read)
  const found = data(await f.run({ operation: 'find', role: 'AXButton', appId }))
  const feedback = data(await f.run({ operation: 'click', ref: found.snapshotId + ':e0', appId }))
  assert.equal(feedback.mode, 'full')
  await fence()
  await f.run({ operation: 'batch', appId, steps: [read] })
  await fence()
  let publish!: () => void
  const tool = createComputerTool(f.host)
  await tool.execute(read, { ...shotContext(f), afterResultRecorded: cb => { publish = cb } })
  await fence()
  publish() // superseded
  await fence()
  assert.equal((await f.events()).some(e => e.method.includes('screenshot')), false)
  const runner = new ToolRunner([tool], new PermissionGate(async () => true, [], { mode: 'bypass', cwd: f.root }), {
    onRecord: async () => { assert.equal(f.host['bindings'].get(appId)?.captureRestricted, true) },
  })
  assert.equal((await runner.run({ name: 'Computer', id: 'reset', input: read }, shotContext(f), undefined, 'one')).ok, true)
  assert.ok((await f.run(shot, 'chat-1', { turnId: 'one' })).image)
})

nativeTest('window capture ToolRunner revocation drops importer errors and earlier images, keeping action and failure receipts only', async t => {
  for (const mode of ['single', 'batch', 'failedBatch']) {
    const f = await fixture(t, { hooks: combinedHook() })
    const { appId, snapshotId } = await f.bind()
    const context = shotContext(f)
    const abort = new AbortController()
    const store = context.imageAttachments!
    let count = 0
    context.imageAttachments = { async importImage(...args) {
      if (++count === 1 && mode === 'batch') return store.importImage(...args)
      abort.abort()
      throw new Error('cannot open /Users/private/secret-attachment.png')
    } }
    const records: string[] = []
    const tool = createComputerTool(f.host)
    const runner = new ToolRunner([tool], new PermissionGate(async () => true, [], { mode: 'bypass', cwd: f.root }),
      { onRecord: async record => { records.push(JSON.stringify(record)) } })
    const combined = { operation: 'get_state', appId, includeScreenshot: true }
    const input = mode === 'single' ? combined : { operation: 'batch', appId, steps: [
      { operation: 'click', ref: snapshotId + ':e0' }, { operation: 'screenshot' },
      mode === 'failedBatch' ? { operation: 'screenshot', windowId: 'w2' } : { operation: 'get_state', includeScreenshot: true },
    ] }
    const result = await runner.run({ name: 'Computer', id: 'abort', input }, context, abort.signal, 'one')
    assert.equal(result.ok, false)
    assert.equal(result.images, undefined)
    const details = result.errorDetails as { code: string; completedSteps?: number; failedStepIndex?: number; disposition: unknown }
    assert.equal(details.code, mode === 'failedBatch' ? 'WINDOW_CHANGED' : 'ABORTED')
    assert.deepEqual(details.disposition, { delivery: mode === 'single' ? 'not_delivered' : 'delivered_unverified', retry: 'unsafe' })
    if (mode !== 'single') assert.equal(details.completedSteps, mode === 'failedBatch' ? 2 : 3)
    if (mode === 'failedBatch') assert.equal(details.failedStepIndex, 2)
    assert.doesNotMatch(JSON.stringify(result) + records.join(''), /snapshotId|secret-attachment|attachmentError|imageIndex|attachedSizeInPixels|boundsInPoints|增加|windowNumber|shot-1/)
    assert.ok(!f.host['bindings'].get(appId)?.snapshot?.published)
    assert.equal((await f.events()).filter(e => e.method === 'click').length, mode === 'single' ? 0 : 1)
  }
})

nativeTest('window capture image publication cannot survive a no-snapshot ABA on either successful or failed batches', async t => {
  for (const success of [true, false]) {
    const f = await fixture(t, { hooks: `if(q.method==='observe'&&q.scope==='selection'){
      send({revision:++revision,sampledAt:Date.now(),scope:q.scope,processId:123,windowId:q.windowId,windows,bounds,
        nodes:[],truncated:false,scopeIssue:'no_selection'});return;
    }
    if(q.method==='observe_with_screenshot'){fail('OUTPUT_BUDGET');return;}` })
    const { appId } = await f.bind()
    const context = shotContext(f)
    const store = context.imageAttachments!
    let superseded = false
    context.imageAttachments = { async importImage(...args) {
      assert.equal(f.host['bindings'].get(appId)?.snapshot, undefined)
      await f.run({ operation: 'get_state', appId }, 'chat-1', { turnId: 'one' })
      assert.ok(f.host['bindings'].get(appId)?.snapshot?.published)
      await f.run({ operation: 'read_content', scope: 'window', appId }, 'chat-1', { turnId: 'one' })
      assert.equal(f.host['bindings'].get(appId)?.snapshot, undefined)
      superseded = true
      return store.importImage(...args)
    } }
    const input = { operation: 'batch', appId, steps: [
      { operation: 'screenshot' }, success ? { operation: 'get_state', scope: 'selection' } : { operation: 'get_state', includeScreenshot: true },
    ] }
    const runner = new ToolRunner([createComputerTool(f.host)], new PermissionGate(async () => true, [],
      { mode: 'bypass', cwd: f.root }), { onRecord: async () => {} })
    const result = await runner.run({ name: 'Computer', id: 'aba', input }, context, undefined, 'one')
    assert.equal(superseded, true)
    assert.equal(result.ok, false)
    assert.equal(result.images, undefined)
    assert.equal((result.errorDetails as { code: string }).code, success ? 'STALE_SNAPSHOT' : 'OUTPUT_BUDGET')
    assert.doesNotMatch(JSON.stringify(result), /imageIndex|attachedSizeInPixels|boundsInPoints|shot-1|no_selection|snapshotId|attachmentError/)
  }
})

nativeTest('adaptive AX wait: a delayed verified edit on w2 must supersede early quiet without replay, wake, or budget growth', async t => {
  const f = await localFixture(t, 'editor', `
    if(count && post<=4)nodes[3].selectedTextRange={start:0,length:5};
  `)
  const { appId } = await f.bind()
  const scoped = data(await f.run({ operation: 'get_state', appId, windowId: 'w2' }))
  const start = (await f.events()).length
  const response = await f.run({ operation: 'select_text', appId, ref: scoped.snapshotId + ':e3', selection: { start: 6, length: 5 } })
  const result = data(response)
  assert.equal(result.windowId, 'w2')
  assert.equal(result.wait?.status, 'settled')
  assert.equal(result.baseRevision, scoped.revision)
  assert.deepEqual(result.action, { performed: true, delivery: 'delivered_unverified', verified: true,
    effect: { status: 'matched', field: 'selection' } })
  assert.match(result.text, /selectedTextRange={"start":6,"length":5}/)
  const events = (await f.events()).slice(start)
  assert.equal(events.filter(e => e.method === 'select_text').length, 1)
  assert.ok(events.filter(e => e.method === 'observe').length >= 5)
  assert.ok(events.filter(e => e.method === 'observe').every(e => e.windowId === 'w2' && e.scope === 'window' && !e.adaptive && !e.resampleMs))
  assert.ok(!events.some(e => e.method === 'set_target_window' || e.method === 'reopen_windows'))
  assert.equal(data(await f.run({ operation: 'get_state', appId })).baseRevision, result.revision)
})

nativeTest('adaptive AX wait: a failed delayed confirmation is not replaced by a previously quiet frame', async t => {
  const f = await localFixture(t, 'table', `
    if(count){
      if(post===4){fail('DRIVER_LOST');return}
      nodes[3].hints={checked:false};
      nodes[3].value='0';
    }
  `)
  const { appId, snapshotId } = await f.bind()
  await assert.rejects(f.run({ operation: 'click', appId, ref: snapshotId + ':e3' }),
    { code: 'DRIVER_LOST', delivery: 'delivered_unverified' })
  await assert.rejects(f.run({ operation: 'get_state', appId }), { code: 'SESSION_CLOSED' })
  assert.equal((await f.events()).filter(e => e.method === 'click').length, 1)
})

nativeTest('click chooses one background Return only for a focusable web grid row button, even with AXPress', async t => {
  const f = await fixture(t, { hooks: `
    if(q.method==='observe'){
      const nodes = [[0,'AXWindow'],[1,'AXWebArea'],[2,'AXGrid'],[3,'AXRow'],[4,'AXCell'],
        [5,'AXButton'],[2,'AXButton'],[1,'AXTable'],[2,'AXRow'],[3,'AXButton']].map(([depth,role],index)=>({
          ...${JSON.stringify(node)},index,identity:'n'+(index+1),role,depth,
          actions:role==='AXButton'?['AXPress']:[],writableAttributes:role==='AXButton'?['AXFocused']:[]
        }));
      return send({revision:++revision,sampledAt:Date.now(),scope:q.scope??'window',processId:123,
        windowId:q.windowId,windows,bounds,nodes,truncated:false});
    }
  ` })
  const { appId } = await f.bind()
  for (const index of [5, 6, 9]) {
    const state = data(await f.run({ operation: 'get_state', appId, disableDiffing: true }))
    await f.run({ operation: 'click', appId, ref: state.snapshotId + ':e' + index })
  }
  const actions = (await f.events()).filter(e => e.method === 'click' || e.method === 'press_key')
  assert.deepEqual(actions.map(e => [e.method, e.index, e.backgroundOnly]), [
    ['press_key', 5, true], ['click', 6, undefined], ['click', 9, undefined],
  ])
})

function targetFixture(t: test.TestContext, variant = '') {
  return localFixture(t, 'web', `
    const variant = ${JSON.stringify(variant)};
    nodes.length = 4;
    const add = (depth, role, label, actions = []) => nodes.push({
      ...base, depth, role, label, actions, index:nodes.length, identity:'n'+(nodes.length+1)
    });
    if (variant === 'otherDocument') {
      add(1, 'AXWebArea', 'Other');
      nodes[4].hints = { url: 'other.org/…' };
    }
    if (count && variant === 'ignored') nodes[3].value = '';
    if (count && variant === 'changed' && post === 1) {
      nodes[1].identity = 'n999';
      send(result);return;
    }
    if (count && variant === 'takeover') { fail('USER_TAKEOVER');return; }
    if (count && variant === 'partial') { result.truncated = true; result.nativeReasons = ['native_unknown']; delete result.localGuard; }
    if ((count === 1 && variant !== 'timeout') || variant === 'existing') {
      add(2, 'AXTable', 'Choices');
      for (const city of [variant === 'duplicate' ? 'Lyon' : 'Lima', 'Lyon']) {
        if (variant === 'otherTable' && city === 'Lyon') add(2, 'AXTable', 'History');
        add(3, 'AXRow', '');
        add(4, 'AXCell', city);
        add(4, 'AXButton', 'Choose', ['AXPress']);
      }
    }
  `, `
    if (q.method === 'click' && '${variant}' === 'rowChanged' && q.targetGuard) {
      fail('TARGET_UNVERIFIED');return;
    }
  `)
}

function chooseBatch({ appId, snapshotId }: ComputerState, windowId = 'w1'): ComputerOperation {
  return { operation: 'batch', appId, snapshotId, steps: [
    { operation: 'set_value', appId, ref: snapshotId + ':e3', value: 'w1-1' },
    { operation: 'wait_for', appId, windowId, waitMs: 200,
      condition: { kind: 'element', role: 'AXTable', labelIncludes: 'Choices', state: 'present' } },
    { operation: 'click', appId, target: { role: 'AXButton', label: 'Choose', rowText: 'Lyon' } },
  ] }
}

nativeTest('batch target uses only the new matching row and revision and publishes only the last receipt', async t => {
  const f = await targetFixture(t)
  const initial = await f.bind()
  const response = await f.run(chooseBatch(initial))
  assert.equal(response.envelope.ok, true, JSON.stringify(response.envelope.error))
  const state = data(response)
  assert.match(state.text, /w1-2/)
  const calls = await f.events()
  assert.deepEqual(calls.filter(e => e.retainClickPath).map(e => e.method), ['observe'])
  const events = calls.filter(e => ['set_value', 'click', 'press_key'].includes(e.method))
  assert.deepEqual(events.map(e => [e.method, e.index, e.revision]), [
    ['set_value', 3, initial.revision], ['click', 10, initial.revision + 1],
  ])
  assert.ok(!('target' in events[1]!))
  assert.deepEqual(events[1]!.targetGuard, { anchorIndex: 4, rowIndex: 8, contextIndex: 9 })
  assert.equal((await f.run({ operation: 'set_value', appId: initial.appId, ref: state.snapshotId + ':e3', value: 'w1-3' })).envelope.ok, true)
})

nativeTest('batch target rejects a preexisting match or window change before writing', async t => {
  for (const variant of ['existing', 'wrongWindow']) {
    const f = await targetFixture(t, variant)
    await assert.rejects(f.run(chooseBatch(await f.bind(), variant === 'existing' ? 'w1' : 'w2')),
      { code: 'TARGET_UNVERIFIED', delivery: 'not_delivered' })
    assert.ok(!(await f.events()).some(e => ['set_value', 'click', 'press_key'].includes(e.method)))
  }
})

nativeTest('batch target stops after one write on timeout, duplicate, changed document, ignored input or partial result', async t => {
  for (const variant of ['timeout', 'duplicate', 'changed', 'ignored', 'partial', 'takeover', 'otherTable', 'otherDocument', 'rowChanged']) {
    const f = await targetFixture(t, variant)
    const response = await f.run(chooseBatch(await f.bind()))
    const error = response.envelope.error as { code: string; disposition: { delivery: string } }
    const expected = variant === 'duplicate' ? 'TARGET_AMBIGUOUS' : variant === 'takeover' ? 'USER_TAKEOVER' : 'TARGET_UNVERIFIED'
    assert.equal(error?.code, expected, variant)
    assert.equal(error.disposition.delivery, 'delivered_unverified')
    const batch = response.envelope.batch as { failedStepIndex: number; completedSteps: number }
    const completed = variant === 'changed' || variant === 'takeover' ? 1 : 2
    assert.equal(batch.failedStepIndex, completed)
    assert.equal(batch.completedSteps, completed)
    const requests = (await f.events()).map(e => e.method).filter(m => ['set_value', 'click', 'press_key'].includes(m))
    // Only the native guard rejection reaches click IPC. No rejection retries input.
    assert.deepEqual(requests, variant === 'rowChanged' ? ['set_value', 'click'] : ['set_value'])
  }
})
