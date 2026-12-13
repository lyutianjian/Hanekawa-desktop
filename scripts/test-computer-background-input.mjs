import { app, BrowserWindow, powerMonitor, powerSaveBlocker, screen } from 'electron'
import assert from 'node:assert/strict'
import { parseComputerReceipt } from './computer-native-observation.mjs'
import { computerRows } from './computer-finder-name-wait.mjs'
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { createTestEnvironment, killTestProcess, onTestExit } from './test-environment.mjs'
import { ComputerClient } from '../dist/desktop/computer/client.js'
import { ComputerStatusTray } from '../dist/desktop/computer/statusTray.js'
import { DesktopComputerHost } from '../dist/desktop/computer/host.js'
import { watchComputerDesktop } from '../dist/desktop/computer/lifecycle.js'
import { PowerSaveController } from '../dist/desktop/powerSave.js'
import { createComputerTool } from '../dist/tools/ComputerTool/ComputerTool.js'

const environment = createTestEnvironment('hanekawa-background-input-')
const profile = join(environment.root, 'profile')
mkdirSync(profile)
app.setPath('userData', profile)
app.setPath('sessionData', profile)
const sheetOnly = process.argv.includes('--sheet')
const hoverOnly = process.argv.includes('--hover')
const electronDragOnly = process.argv.includes('--electron-drag')
const turnFocusOnly = process.argv.includes('--turn-focus')
const pipOnly = process.argv.includes('--pip')
const root = fileURLToPath(new URL('..', import.meta.url))
const helper = join(root, 'dist/desktop/computer/native/hanekawa-computer')
const fixtures = []
const clients = []
const report = { appKit: [], electron: [], misses: [], userTakeovers: 0 }
const executable = join(environment.root, 'BackgroundInputFixture')
const exec = promisify(execFile)

async function until(read, accept, label) {
  const end = performance.now() + 5000
  let actual
  do {
    actual = await read()
    if (accept(actual)) return actual
    await delay(40)
  } while (performance.now() < end)
  throw new Error(`${label}: ${JSON.stringify(actual)}`)
}

function launchFixture(role, frame, targetPIDs = []) {
  const bundleId = `com.hanekawa.backgroundinput.${role}.p${process.pid}`
  const bundle = join(environment.root, `${role}.app`, 'Contents')
  const binary = join(bundle, 'MacOS', 'Fixture')
  const output = join(environment.root, `${role}.json`)
  mkdirSync(dirname(binary), { recursive: true })
  copyFileSync(executable, binary)
  writeFileSync(join(bundle, 'Info.plist'), `<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture</string><key>CFBundleDisplayName</key><string>${role}</string><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`)
  const child = spawn(binary, [role, output, frame.x, frame.y, frame.width, frame.height, ...targetPIDs],
    { env: environment.env, detached: true, stdio: 'inherit' })
  const closed = new Promise(resolve => child.once('close', resolve))
  let startError
  child.on('error', error => { startError = error })
  const unregister = onTestExit(() => killTestProcess(child.pid))
  const state = async () => {
    if (startError) throw startError
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${role} fixture exited early`)
    try { return JSON.parse(await readFile(output, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  fixtures.push({ child, closed, unregister })
  return { bundleId, pid: child.pid, state }
}

function connect() {
  const client = new ComputerClient(helper)
  clients.push(client)
  return async (method, params = {}) => {
    try { return await client.request(method, params, AbortSignal.timeout(12000)) }
    catch (error) {
      if (error.code === 'USER_TAKEOVER') report.userTakeovers++
      throw error
    }
  }
}

async function bind(request, bundle, pid, title) {
  const binding = await request('bind', { app: bundle })
  assert.equal(binding.processId, pid)
  const windows = await request('list_windows')
  const window = windows.find(window => window.title === title)
  assert.ok(window, JSON.stringify(windows))
  return window
}

function driver(request, windowId) {
  const observe = () => request('observe', { windowId })
  const send = async (method, params, snapshot) => {
    const { revision } = snapshot ?? await observe()
    const reply = await request(method, { ...params, revision, backgroundOnly: true })
    assert.equal(reply.performed, true)
  }
  return { send, observe }
}

function hit(event, kind, x, y) {
  return event.kind === kind && Math.abs(event.x - x) <= 2 && Math.abs(event.y - y) <= 2
}

async function pointerTrial(fixture, input, read, offset, verify, checks) {
  for (const [operation, args, label] of [
    ['click_at', { x: 96, y: 70, button: 'left', clickCount: 1 }, 'single click'],
    ['click_at', { x: 126, y: 80, button: 'left', clickCount: 2 }, 'double click'],
    ['click_at', { x: 160, y: 90, button: 'right', clickCount: 1 }, 'right click'],
    ['drag', { fromX: 84, fromY: 96, toX: 232, toY: 128, durationMs: 240 }, 'drag'],
    ['scroll', { x: 200, y: 116, direction: 'down', amount: 120 }, 'pixel scroll'],
  ]) {
    const before = (await read()).length
    const params = { ...args }
    for (const key of ['y', 'fromY', 'toY']) if (key in params) params[key] += offset
    if (await input.send(operation, params) === false) continue
    try {
      await until(async () => (await read()).slice(before), events => verify(label, events), `${fixture} ${label}`)
      checks.push(label)
    } catch (error) {
      report.misses.push({ fixture, action: label, detail: error.message })
    }
  }
}

async function assertObserver(observer, baseline) {
  const final = await observer.state()
  assert.ok(final.active && final.key, JSON.stringify(final))
  assert.equal(final.resigns - baseline.resigns, 0)
  assert.equal(final.deactivations - baseline.deactivations, 0)
  assert.equal(final.maxCursorOffset, 0)
  assert.deepEqual(final.events, [])
  assert.equal(report.userTakeovers, 0)
  report.observer = { focusLosses: 0, cursorOffsetPx: 0 }
}

async function verifyTurnFocus(request, fixture, input, frame, titlebar) {
  const script = (...args) => exec(executable, args.map(String), { env: environment.env, timeout: 3000 })
  const order = async () => JSON.parse((await script('window-order')).stdout)
  const primary = launchFixture('z-observer', { x: frame.x - 10, y: frame.y - 35,
    width: Math.ceil(frame.width / 2), height: frame.height + 50 })
  const covering = await until(primary.state, state => state?.active && state.key && state.cursorMeasured, 'same-level observer ready')
  const targetWindowID = (await fixture.state()).windowID
  await input.send('click_at', { x: 96, y: 70 + titlebar, button: 'left', clickCount: 1 })
  await until(fixture.state, state => state.events.some(event => hit(event, 'down', 96, 70)), 'first background click reaches the target')
  const ordered = await until(order, windows => windows.some(window => window.title === 'Hanekawa 虚拟光标'), 'desktop cursor visible')
  const targetIndex = ordered.findIndex(window => window.id === targetWindowID)
  const cursorIndex = ordered.findIndex(window => window.title === 'Hanekawa 虚拟光标')
  assert.equal(cursorIndex + 1, targetIndex, JSON.stringify(ordered))
  assert.equal(ordered[cursorIndex].level, ordered[targetIndex].level)
  assert.ok(ordered.some((window, index) => window.id === covering.windowID && window.level === ordered[cursorIndex].level && index < cursorIndex))
  const cursorImage = join(environment.root, 'virtual-cursor.png')
  await exec('/usr/sbin/screencapture', ['-l', String(ordered[cursorIndex].id), '-o', '-x', cursorImage], { timeout: 5000 })
  const { data, info } = await sharp(cursorImage).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.ok(data.some((channel, index) => index % info.channels === info.channels - 1 && channel > 128), 'virtual cursor renders visible pixels')

  await input.observe()
  await until(fixture.state, state => state?.key && state.appKitActive && !state.active, 'synthetic focus is held between requests')
  await until(order, windows => windows.every(window => window.id !== ordered[cursorIndex].id), 'idle cursor fades out')
  assert.ok((await fixture.state()).key, 'idle cursor fade keeps turn focus')
  await request('end_turn')
  await until(fixture.state, state => !state.key && !state.appKitActive, 'end_turn resets synthetic focus')

  await input.send('click_at', { x: 350, y: 70 + titlebar, button: 'left', clickCount: 1 })
  await until(fixture.state, state => state.menuOpen, 'background click opens transient AppKit menu')
  await input.observe()
  await delay(250)
  assert.ok((await fixture.state()).menuOpen, 'menu survives a separate observe request in the same turn')
  await request('end_turn')
  await until(fixture.state, state => !state.appKitActive && !state.menuOpen, 'turn end closes the transient menu')

  const offset = (await fixture.state()).events.length
  const pending = input.send('drag', { fromX: 84, fromY: 96 + titlebar, toX: 232, toY: 128 + titlebar, durationMs: 1800 })
  await until(fixture.state, state => state.events.slice(offset).some(event => event.kind === 'drag'), 'background drag is in flight')
  const alternate = launchFixture('alternate-observer', { ...frame, x: frame.x + 30 })
  await until(alternate.state, state => state?.active && state.key, 'unrelated foreground switch')
  await pending
  await until(fixture.state, state => state.events.slice(offset).some(event => hit(event, 'up', 232, 128)), 'drag reaches its endpoint across foreground switch')
  assert.equal((await primary.state()).maxCursorOffset, 0)
  assert.equal((await alternate.state()).maxCursorOffset, 0)

  const secondOffset = (await fixture.state()).events.length
  const takenOver = assert.rejects(input.send('drag', {
    fromX: 84, fromY: 96 + titlebar, toX: 232, toY: 128 + titlebar, durationMs: 2000,
  }), { code: 'USER_TAKEOVER' })
  await until(fixture.state, state => state.events.slice(secondOffset).some(event => event.kind === 'drag'), 'second drag is in flight')
  await script('activate', fixture.pid)
  await takenOver
  await until(fixture.state, state => state.active && state.key && state.events.slice(secondOffset).some(event => event.kind === 'up'),
    'real target activation keeps real focus and releases the held button')
  await request('end_turn')
  assert.ok((await input.observe()).windows.length > 0)
  assert.ok((await fixture.state()).key, 'end_turn preserves real foreground focus')
  report.turnFocus = { sameLevelRelativeOrder: true, cursorFadesWhileFocusIsHeld: true, endTurnClearsFocus: true,
    menuSurvivesObservation: true, unrelatedSwitchKeepsInput: true, targetActivationTakesOver: true, cursorOffsetPx: 0 }
}

async function verifyRemoteSheet(input, fixture) {
  const cancelButton = observation => observation.nodes.find(node =>
    node.role === 'AXButton' && node.label === 'Cancel' && node.bounds)
  const snapshot = await until(input.observe, value =>
    value.nodes.some(node => node.role === 'AXSheet') && cancelButton(value), 'open panel AX readiness')
  const { x, y, width, height } = cancelButton(snapshot).bounds
  await input.send('click_at', { x: x + width / 2 - snapshot.bounds.x, y: y + height / 2 - snapshot.bounds.y,
    button: 'left', clickCount: 1 }, snapshot)
  await until(fixture.state, state => state?.panelResult === 'cancelled', 'coordinate click on the temporary open panel')
  report.appKit.push('NSOpenPanel Cancel')
}

async function verifyElectronDrag(frame) {
  const relay = join(environment.root, 'drag-fixture-bridge')
  const nativeDir = join(root, 'native/computer')
  const application = join(environment.root, 'Hanekawa Electron Drag Fixture.app')
  const bundle = join(application, 'Contents')
  const appSource = join(bundle, 'Resources', 'app')
  const appState = join(environment.root, 'electron-drag.json')
  const activate = join(environment.root, 'activate-electron-drag-target')
  const bundleId = `com.hanekawa.dragsuite.p${process.pid}`
  execFileSync('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-D', 'COMPUTER_FIXTURE', '-module-cache-path',
    join(environment.root, 'modules'), ...readdirSync(nativeDir).filter(file => file.endsWith('.swift')).map(file => join(nativeDir, file)),
    join(root, 'test/fixtures/computer/ElectronDragFixtureBridge.swift'), '-o', relay], { env: environment.env, timeout: 120000 })
  execFileSync('/usr/bin/ditto', [dirname(dirname(dirname(process.execPath))), application], { timeout: 120000 })
  execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', bundleId, join(bundle, 'Info.plist')])
  mkdirSync(appSource, { recursive: true })
  writeFileSync(join(appSource, 'package.json'), '{"name":"hanekawa-electron-drag-fixture","main":"main.cjs"}')
  writeFileSync(join(appSource, 'main.cjs'), `
    const { app, BrowserWindow } = require('electron')
    const { existsSync, renameSync, unlinkSync, writeFileSync } = require('node:fs')
    app.setPath('userData', ${JSON.stringify(join(environment.root, 'drag-profile'))})
    app.whenReady().then(async () => {
      const window = new BrowserWindow({ ...${JSON.stringify(frame)}, show: false, webPreferences: { backgroundThrottling: false } })
      const path = ${JSON.stringify(appState)}
      await window.loadFile(${JSON.stringify(join(root, 'test/fixtures/computer/background-input.html'))})
      window.showInactive()
      const update = async () => {
        const activation = ${JSON.stringify(activate)}
        if (existsSync(activation)) {
          unlinkSync(activation)
          app.focus({ steal: true })
          window.focus()
        }
        const content = window.getContentBounds()
        const data = await window.webContents.executeJavaScript('({ stroke: window.strokes, events: window.events })')
        writeFileSync(path + '.tmp', JSON.stringify({ ...data, pid: process.pid, focused: window.isFocused(), content }))
        renameSync(path + '.tmp', path)
        setTimeout(update, 35)
      }
      await update()
    })
  `)
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', application], { timeout: 120000, stdio: 'ignore' })
  const state = async () => {
    try { return JSON.parse(await readFile(appState, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  const host = new DesktopComputerHost({ executable: relay })
  const tool = createComputerTool(host)
  let approved = 0
  const context = { cwd: environment.root, sessionId: 'chromium-drag', readFiles: new Set(), currentTurnId: 'drag-turn',
    askUserQuestionBridge: { async ask({ questions: [question] }) {
      approved++
      return { kind: 'answers', answers: { [question.question]: '允许' } }
    } } }
  const execute = input => tool.execute({ ...input, timeoutMs: 20000 }, context)
  const call = async input => {
    const result = await execute(input)
    assert.equal(result.ok, true, result.content)
    return parseComputerReceipt(result.content)
  }
  let pid
  let stopFixture
  try {
    const bound = await call({ operation: 'launch', app: application, backgroundDrag: true })
    assert.equal(approved, 1)
    assert.equal(bound.data.backgroundDrag, true)
    pid = bound.data.processId
    stopFixture = onTestExit(() => killTestProcess(pid))
    const target = await until(state, fixture => fixture?.pid === pid, 'launched Electron fixture')
    const observer = launchFixture('observer', { x: frame.x - 45, y: frame.y - 55, width: frame.width + 100,
      height: frame.height + 100 }, [pid])
    const baseline = await until(observer.state, fixture => fixture?.key && fixture.active && fixture.coveredPIDs.includes(pid),
      'foreground observer covers the managed Electron window')
    const appId = bound.data.appId
    let current = (await call({ operation: 'get_state', appId, disableDiffing: true })).data
    const y = target.content.y - current.boundsInPoints.y
    assert.ok(y > 0, 'titled fixture exercises content coordinate conversion')
    const invalid = await execute({ operation: 'drag', appId, snapshotId: current.snapshotId,
      fromX: 84, fromY: 0, toX: 232, toY: 128 + y, backgroundOnly: true })
    assert.equal(invalid.errorDetails?.code, 'INVALID_INPUT', invalid.content)
    assert.deepEqual((await state()).events, [])
    const started = performance.now()
    for (let completed = 0; completed < 100;) {
      current = (await call({ operation: 'get_state', appId })).data
      const size = Math.min(8, 100 - completed)
      const drag = { operation: 'drag', fromX: 84, fromY: 96 + y, toX: 232, toY: 128 + y,
        durationMs: 115, backgroundOnly: true }
      const batch = await call({ operation: 'batch', appId, snapshotId: current.snapshotId, steps: Array.from({ length: size }, () => drag) })
      assert.equal(batch.data.batch.completedSteps, size)
      completed += size
    }
    const sample = await until(state, fixture => fixture?.stroke.length === 100, '100 actual canvas strokes')
    for (const stroke of sample.stroke) {
      assert.deepEqual(stroke.from, [84, 96])
      assert.deepEqual(stroke.to, [232, 128])
      assert.ok(stroke.moves >= 6 && stroke.released && stroke.trusted, JSON.stringify(stroke))
    }
    report.electronDrag = { strokes: sample.stroke.length, elapsedMs: Math.round(performance.now() - started) }
    await assertObserver(observer, baseline)

    const begin = async () => {
      current = (await call({ operation: 'get_state', appId })).data
      const pending = execute({ operation: 'drag', appId, snapshotId: current.snapshotId,
        fromX: 84, fromY: 96 + y, toX: 232, toY: 128 + y, durationMs: 3000, backgroundOnly: true })
      await until(state, fixture => fixture?.events.slice(-1)[0]?.buttons === 1, 'managed drag holds the button')
      return { pending }
    }
    const focused = await begin()
    writeFileSync(activate, '')
    assert.equal((await focused.pending).errorDetails?.code, 'USER_TAKEOVER')
    await until(state, fixture => fixture?.stroke.length === 101 && fixture.focused, 'raising the app releases the held button')
    assert.equal((await execute({ operation: 'get_state', appId })).errorDetails?.code, 'USER_TAKEOVER')
    context.currentTurnId = 'drag-turn-after-takeover'
    const resumed = await call({ operation: 'get_state', appId })
    assert.equal(resumed.data.appId, appId)
    assert.equal(resumed.data.backgroundDrag, true)
    const foreground = launchFixture('resume-observer', { x: frame.x - 45, y: frame.y - 55, width: frame.width + 100,
      height: frame.height + 100 }, [pid])
    const foregroundBaseline = await until(foreground.state, fixture => fixture?.key && fixture.active && fixture.coveredPIDs.includes(pid),
      'a fresh observer covers Electron after foreground takeover')

    const release = await begin()
    await host.releaseByUser(appId)
    assert.equal((await release.pending).errorDetails?.code, 'USER_TAKEOVER')
    const released = await until(state, fixture => fixture?.stroke.length === 102, 'takeover releases the held button')
    assert.equal(released.stroke[101].released, true)
    assert.ok(released.stroke[101].to[0] < 232)
    await delay(400)
    process.kill(pid, 0)
    assert.equal((await state()).focused, false)
    await assertObserver(foreground, foregroundBaseline)
    report.electronDrag.resumedAfterForegroundTakeover = true
    report.electronDrag.releasedOnTakeover = true
    report.electronDrag.appSurvivedRelease = true
  } finally {
    await host.dispose()
    pid ??= (await state())?.pid
    if (pid) killTestProcess(pid)
    stopFixture?.()
  }
}

async function verifyCombined(fixture, appKitTitlebar, electronPath, electronTarget, evaluate) {
  const sessionId = 'covered-windows'
  const lane = 'covered-lane'
  let open = true
  let currentTurnId = 'first-turn'
  let approvals = 0
  const host = new DesktopComputerHost({ executable: helper, laneForSession: id => open && id === sessionId ? lane : undefined })
  const unwatch = watchComputerDesktop(host, powerMonitor)
  let powerRequest
  const powerSave = new PowerSaveController({
    start(type) {
      const id = powerSaveBlocker.start(type)
      powerRequest = { id, type }
      return id
    },
    stop: id => powerSaveBlocker.stop(id),
  }, (_message, error) => { if (error) console.error(error) })
  powerSave.watch(host, host.displayActivity)
  const tool = createComputerTool(host)
  const context = { cwd: environment.root, sessionId, readFiles: new Set(), askUserQuestionBridge: {
    async ask({ questions: [question] }) {
      approvals++
      return { kind: 'answers', answers: { [question.question]: '允许' } }
    },
  } }
  const execute = input => tool.execute({ ...input, timeoutMs: 8000 }, { ...context, currentTurnId })
  const call = async input => {
    const result = await execute(input)
    assert.equal(result.ok, true, result.content)
    return parseComputerReceipt(result.content).data
  }
  const state = appId => host.listActiveBindings().find(binding => binding.appId === appId)
  const frames = new Map()
  const cursors = new Map()
  host.onPreview(event => {
    if (event.type === 'computer-preview-frame') frames.set(event.appId, event)
    if (event.type === 'computer-preview-cursor') cursors.set(event.appId, event)
  })
  host.setPreviewSurface(lane)
  host.setPreviewVisible(true)
  const show = async appId => {
    await host.setPreviewByUser(appId, true)
    const streamId = state(appId).previewStreamId
    assert.ok(streamId)
    return until(() => frames.get(appId), frame => frame?.streamId === streamId, 'preview receives current stream frames')
  }
  const activePreview = () => host.listActiveBindings().some(binding => binding.previewStreamId !== undefined)
  const countGreen = async frame => {
    const image = Buffer.from(frame.jpeg, 'base64')
    const { data, info } = await sharp(image).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true })
    let green = 0
    for (let i = 0; i < data.length; i += 3) {
      const r = data[i], g = data[i + 1], b = data[i + 2]
      if (g > 95 && g > r + 60 && g > b + 30) green++
    }
    return green / (info.width * info.height)
  }
  const combined = report.combined = []
  let otherTarget
  try {
    const appKit = await call({ operation: 'bind', app: fixture.bundleId })
    const electron = await call({ operation: 'bind', app: electronPath })
    assert.equal(approvals, 2)
    assert.equal(powerRequest?.type, 'prevent-display-sleep')
    assert.equal(powerSaveBlocker.isStarted(powerRequest.id), true)
    const appId = appKit.appId
    const before = (await fixture.state()).events.length
    const batch = await call({ operation: 'batch', appId, snapshotId: appKit.snapshotId, steps: [
      { operation: 'click_at', x: 96, y: 70 + appKitTitlebar, backgroundOnly: true },
      { operation: 'drag', fromX: 84, fromY: 96 + appKitTitlebar, toX: 232, toY: 128 + appKitTitlebar, durationMs: 240, backgroundOnly: true },
      { operation: 'move', x: 75, y: 54 + appKitTitlebar, backgroundOnly: true },
    ] })
    assert.equal(batch.batch.completedSteps, 3)
    await until(async () => (await fixture.state()).events.slice(before), events =>
      events.some(event => hit(event, 'down', 96, 70)) &&
      events.some(event => hit(event, 'up', 232, 128)) &&
      events.some(event => hit(event, 'move', 75, 54)), 'covered AppKit batch and drag')
    combined.push('three covered AppKit batch steps independently observed')

    try {
      await call({ operation: 'click_at', appId: electron.appId, snapshotId: electron.snapshotId,
        x: 80, y: 264, backgroundOnly: true })
      await until(() => evaluate('document.activeElement.getAttribute("aria-label")'),
        value => value === 'Rich text editor', 'Chromium focuses the rich editor')
      const rich = await call({ operation: 'get_state', appId: electron.appId, disableDiffing: true })
      const ref = computerRows(rich).find(row => row.line.includes('Rich text editor'))?.ref
      assert.ok(ref, 'rich editor exposes its own AX reference')
      const html = '<strong>Hanekawa fixture rich text</strong>'
      await call({ operation: 'paste', appId: electron.appId, snapshotId: rich.snapshotId, ref, text: html, format: 'html', backgroundOnly: true })
      await until(() => evaluate('document.querySelector("[contenteditable] strong")?.textContent'),
        value => value === 'Hanekawa fixture rich text', 'Chromium rich HTML paste readback')
      combined.push('covered Electron contenteditable receives rich HTML via the standard clipboard')
    } catch (error) {
      report.misses.push({ fixture: 'Electron', action: 'rich paste', detail: error.message })
    }

    await show(appId)
    await host.setPreviewByUser(appId, false)
    assert.equal(state(appId).previewOpen, false)
    assert.equal(activePreview(), false)
    const frame = await show(appId)
    assert.ok(Math.max(frame.width, frame.height) <= 560)
    assert.ok(await countGreen(frame) > 0.5, 'stream shows the covered AppKit canvas')
    combined.push('preview stream displays the covered canvas and stops on dismiss')

    const drag = { operation: 'drag', appId, fromX: 84, fromY: 96 + appKitTitlebar,
      toX: 232, toY: 128 + appKitTitlebar, durationMs: 2000, backgroundOnly: true }
    const beginDrag = async () => {
      const { snapshotId } = await call({ operation: 'get_state', appId })
      const offset = (await fixture.state()).events.length
      const pending = execute({ ...drag, snapshotId })
      await until(async () => (await fixture.state()).events.slice(offset), events => events.some(event => event.kind === 'drag'),
        'drag is in progress before interrupting')
      return { pending, offset }
    }
    const afterClose = await beginDrag()
    const cursor = await until(() => cursors.get(appId), cursor => cursor?.cue === 'drag',
      'drag emits a cursor event independent of preview frames')
    assert.ok(cursor.toX > cursor.x && cursor.durationMs === 2000)
    await host.setPreviewByUser(appId, false)
    assert.equal(activePreview(), false)
    const finished = await afterClose.pending
    assert.equal(finished.ok, true, finished.content)
    assert.equal(state(appId).previewOpen, false)
    combined.push('drag emits normalized cursor motion; dismiss leaves the drag running')

    await show(appId)
    const interrupted = await beginDrag()
    powerMonitor.emit('lock-screen')
    assert.equal(powerSaveBlocker.isStarted(powerRequest.id), false)
    assert.ok(host.listActiveBindings().every(binding => binding.pausedReason === 'locked' && !binding.previewOpen))
    assert.equal((await interrupted.pending).errorDetails?.code, 'DESKTOP_LOCKED_PAUSED')
    await until(async () => (await fixture.state()).events.slice(interrupted.offset),
      events => events.some(event => event.kind === 'up'), 'lock releases held button')
    assert.equal(activePreview(), false)
    powerMonitor.emit('unlock-screen')
    await until(() => host.listActiveBindings(), bindings => bindings.length === 2 && bindings.every(binding => !binding.pausedReason),
      'both original app bindings resume')
    assert.equal((await call({ operation: 'get_state', appId })).appId, appId)
    assert.equal((await call({ operation: 'get_state', appId: electron.appId })).appId, electron.appId)
    assert.equal(approvals, 2)
    assert.equal(powerSaveBlocker.isStarted(powerRequest.id), true)
    assert.equal(activePreview(), false)
    combined.push('injected lock releases held input and closes preview; both app IDs resume with retained approval')

    await show(appId)
    const takeover = await beginDrag()
    await host.releaseByUser(appId)
    assert.equal((await takeover.pending).errorDetails?.code, 'USER_TAKEOVER')
    await until(async () => (await fixture.state()).events.slice(takeover.offset),
      events => events.some(event => event.kind === 'up'), 'user release lifts the held button')
    await until(fixture.state, state => !state.active && !state.key, 'AppKit returns to background focus state')
    assert.equal((await execute({ operation: 'get_state', appId: electron.appId })).errorDetails?.code, 'USER_TAKEOVER')
    assert.equal(state(appId), undefined)
    assert.equal(powerSaveBlocker.isStarted(powerRequest.id), false)
    combined.push('user release during drag lifts input and blocks other Computer work for the turn')

    currentTurnId = 'second-turn'
    await call({ operation: 'get_state', appId: electron.appId })
    await show(electron.appId)
    const bounds = electronTarget.getBounds()
    otherTarget = new BrowserWindow({ x: bounds.x + 20, y: bounds.y + 20,
      width: 260, height: 150, frame: false, title: 'Hanekawa Second Electron Target', show: false })
    otherTarget.showInactive()
    const otherWindow = await until(async () => (await call({ operation: 'get_state', appId: electron.appId })).windows
      .find(window => window.title === 'Hanekawa Second Electron Target'), Boolean, 'second Electron window is listed')
    await call({ operation: 'get_state', appId: electron.appId, windowId: otherWindow.id })
    assert.equal(state(electron.appId).previewOpen, false)
    assert.equal(activePreview(), false)
    await show(electron.appId)
    open = false
    host.closeLane(lane)
    assert.equal(activePreview(), false)
    assert.deepEqual(host.listActiveBindings(), [])
    assert.equal(powerSaveBlocker.isStarted(powerRequest.id), false)
    assert.equal(electronTarget.isFocused() || otherTarget.isFocused(), false)
    otherTarget.destroy()
    otherTarget = undefined
    combined.push('switching Electron windows closes the old preview; session close clears preview, focus and power state')

    open = true
    currentTurnId = 'third-turn'
    const suspended = await call({ operation: 'bind', app: electronPath })
    await show(suspended.appId)
    powerMonitor.emit('suspend')
    assert.equal(powerSaveBlocker.isStarted(powerRequest.id), false)
    assert.equal((await execute({ operation: 'get_state', appId: suspended.appId })).errorDetails?.code, 'DESKTOP_UNAVAILABLE')
    assert.equal(activePreview(), false)
    powerMonitor.emit('resume')
    assert.equal((await execute({ operation: 'get_state', appId: suspended.appId })).errorDetails?.code, 'SESSION_CLOSED')
    assert.notEqual((await call({ operation: 'bind', app: electronPath })).appId, suspended.appId)
    assert.equal(approvals, 4)
    combined.push('injected system suspend removes the preview; resume requires a new binding and approval')
  } finally {
    unwatch()
    powerSave.dispose()
    await host.dispose()
    otherTarget?.destroy()
  }
}

async function verifyDesktopPip(area) {
  const frame = { x: area.x + 120, y: area.y + 130, width: 440, height: 305 }
  const primary = launchFixture('pip-target', frame)
  const secondary = launchFixture('pip-secondary', { ...frame, x: frame.x + 24 })
  await until(primary.state, Boolean, 'primary AppKit window')
  await until(secondary.state, Boolean, 'secondary AppKit window')
  await exec(executable, ['activate', String(secondary.pid)])
  await until(secondary.state, state => state.active && state.key, 'secondary window draws before Hanekawa covers it')
  const project = join(environment.root, 'project')
  const settings = join(environment.home, '.hanekawa')
  mkdirSync(project)
  mkdirSync(settings)
  writeFileSync(join(settings, 'config.json'), JSON.stringify({
    defaultModel: 'fixture',
    models: { fixture: { provider: 'openai', model: 'fixture', apiKey: 'fixture', supportsImageInput: true, contextWindow: 200000 } },
  }))
  process.env.HOME = environment.home
  process.env.HANEKAWA_TEST_HOME = environment.home
  app.setPath('appData', profile)
  process.argv.push(`--cwd=${project}`)

  const { OpenAIProvider } = await import('../dist/config/providers/openaiProvider.js')
  const originalProvider = OpenAIProvider.prototype.createMessage
  const originalSurface = DesktopComputerHost.prototype.setPreviewSurface
  const originalRequest = ComputerClient.prototype.request
  const originalTray = ComputerStatusTray.prototype.update
  let trayTitle
  let host
  let win
  let plan = []
  const results = new Map()
  const capture = []
  const captureIssues = []
  const frames = new Map()
  const cursorEvents = []
  const surfaceStops = () => capture.filter(event => !event.enabled && event.open === false).length
  const checks = report.desktopPip = []
  DesktopComputerHost.prototype.setPreviewSurface = function (...args) {
    if (!host) {
      host = this
      this.onPreview(event => {
        if (event.type === 'computer-preview-frame') frames.set(event.streamId, (frames.get(event.streamId) ?? 0) + 1)
        if (event.type === 'computer-preview-cursor') cursorEvents.push(event)
      })
      this.onStateChange(() => {
        for (const { previewError } of this.listActiveBindings()) {
          if (previewError && !captureIssues.includes(previewError)) captureIssues.push(previewError)
        }
      })
    }
    return originalSurface.apply(this, args)
  }
  ComputerClient.prototype.request = async function (method, params, signal) {
    let value
    try { value = await originalRequest.call(this, method, params, signal) }
    catch (error) {
      if (method === 'set_preview') captureIssues.push({ ...params, error: error.message, code: error.code })
      throw error
    }
    if (method === 'set_preview') capture.push({ ...params, ...value })
    return value
  }
  ComputerStatusTray.prototype.update = function (...args) {
    originalTray.apply(this, args)
    if (this.tray) trayTitle = this.tray.getTitle()
  }
  OpenAIProvider.prototype.createMessage = async function (request) {
    if (!request.onTextDelta) return { content: '画中画验证', toolCalls: [] }
    for (const item of request.contextItems ?? []) if (item.kind === 'tool_result' && item.tool === 'Computer') {
      try { results.set(item.toolUseId, JSON.parse(item.content.split('\n', 1)[0])) }
      catch { results.set(item.toolUseId, { ok: false, error: item.content }) }
    }
    const next = plan.shift()
    if (!next) return { content: '夹具步骤完成', toolCalls: [] }
    return { content: '', toolCalls: [{ id: next.id, name: 'Computer', input: next.input() }] }
  }

  const evaluate = source => win.webContents.executeJavaScript(source)
  const query = (selector, expression = 'Boolean(node)') => evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    return ${expression};
  })()`)
  const click = async selector => {
    assert.equal(await query(selector, 'node ? (node.click(), true) : false'), true, selector)
  }
  const beginTurn = async (message, steps) => {
    plan = steps.map(step => ({ id: randomUUID(), input: step }))
    const ids = plan.map(step => step.id)
    await evaluate(`(() => {
      const input = document.querySelector('#input');
      input.focus();
      document.execCommand('insertText', false, ${JSON.stringify(message)});
      document.querySelector('#submit').click();
    })()`)
    return ids
  }
  const approve = async bundleId => {
    await until(() => query('.ask-title', 'node?.textContent'), text => text?.includes(bundleId), 'app approval for ' + bundleId)
    await click('.ask-option')
    await click('.ask-card [data-focus-key="submit"]')
  }
  const waitResult = async id => {
    const result = await until(async () => ({ result: results.get(id), transcript: await query('.transcript', 'node?.textContent?.slice(-800)') }),
      value => Boolean(value.result), 'Computer transcript result').then(value => value.result)
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.data
  }
  const waitTurn = () => until(() => query('#stop', 'node?.hidden'), Boolean, 'turn settles')
  const binding = appId => host.listActiveBindings().find(item => item.appId === appId)
  const pip = () => evaluate(`(() => {
    const card = document.querySelector('#computer-pip');
    const box = node => node.getBoundingClientRect().toJSON();
    const image = card.querySelector('img');
    return { visible: !card.hidden, corner: card.dataset.corner, img: image.complete && image.naturalWidth > 0,
      card: box(card), canvas: box(document.querySelector('#canvas')), input: box(document.querySelector('#input-row')) };
  })()`)
  const assertPreview = async () => {
    try { return await until(pip, value => value.visible && value.img, 'real preview image in the chat canvas') }
    catch (error) {
      const placeholder = await query('.computer-pip-placeholder', 'node.textContent')
      throw new Error(`${error.message}\n${JSON.stringify({ placeholder, bindings: host.listActiveBindings(), capture, captureIssues, frames: [...frames] })}`,
        { cause: error })
    }
  }
  const assertNoPreview = () => until(pip, value => !value.visible, 'preview is hidden')
  const sendShell = (type, fields) => evaluate(`new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timeout = setTimeout(() => { off(); reject(new Error('Shell command timed out')); }, 5000);
    const off = window.hanekawa.onMessage(({ body }) => {
      if (body?.id !== id) return;
      clearTimeout(timeout);
      off();
      if (body.type === 'reply') resolve(body.result);
      else reject(new Error(body.message));
    });
    window.hanekawa.send({ kind: 'data', lane: '__shell', body: { id, type: ${JSON.stringify(type)}, ...${JSON.stringify(fields)} } });
  })`)
  const mouse = (type, x, y, held = false) => win.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y),
    ...(type === 'mouseMove' ? { modifiers: held ? ['leftButtonDown'] : [] } : { button: 'left', clickCount: 1 }) })
  const drag = async (from, to) => {
    mouse('mouseMove', from.x, from.y)
    await delay(40)
    mouse('mouseDown', from.x, from.y)
    for (let step = 1; step <= 8; step++) {
      mouse('mouseMove', from.x + (to.x - from.x) * step / 8, from.y + (to.y - from.y) * step / 8, true)
      await delay(16)
    }
    await delay(90)
    mouse('mouseUp', to.x, to.y)
  }

  try {
    await import('../dist/desktop/main.js')
    win = await until(() => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/renderer/index.html')),
      Boolean, 'production Hanekawa window')
    win.setBounds({ x: area.x + 30, y: area.y + 40, width: Math.min(area.width - 60, 1100), height: Math.min(area.height - 75, 760) })
    app.focus({ steal: true })
    win.focus()
    await until(() => Boolean(host) && win.isFocused(), Boolean, 'focused Hanekawa preview surface')

    const first = await beginTurn('连接两个隔离窗口', [
      () => ({ operation: 'bind', app: primary.bundleId }),
      () => ({ operation: 'bind', app: secondary.bundleId }),
    ])
    await approve(primary.bundleId)
    const target = await waitResult(first[0])
    await approve(secondary.bundleId)
    const other = await waitResult(first[1])
    await waitTurn()
    const initial = await assertPreview()
    assert.ok(initial.card.top >= initial.canvas.top + 15 && initial.card.right <= initial.canvas.right - 19)
    assert.equal(await query('#canvas > #computer-pip'), true)
    assert.equal(trayTitle, '', 'real macOS status tray has no text title')
    const transcript = await query('.transcript', 'node.textContent')
    assert.match(transcript, /连接|截取窗口/)
    assert.doesNotMatch(transcript, /操作电脑\s*\{/)
    const previewColor = async () => {
      const base64 = await query('.computer-pip-image', "node.src.split(',')[1]")
      const { channels } = await sharp(Buffer.from(base64, 'base64')).stats()
      return channels[2].mean > channels[1].mean + 40 ? 'blue' : channels[1].mean > channels[0].mean + 40 ? 'green' : 'other'
    }
    assert.equal(await previewColor(), 'green', 'covered window JPEG retains its green canvas')
    const order = JSON.parse((await exec(executable, ['window-order'])).stdout)
    const position = pid => order.findIndex(window => window.pid === pid && window.level === 0)
    assert.ok(position(process.pid) >= 0 && position(primary.pid) > position(process.pid), 'the Hanekawa window covers the selected target')
    assert.ok(position(secondary.pid) > position(process.pid), 'the second AppKit window is also covered')
    assert.ok(order.every(window => window.title !== 'Hanekawa 窗口预览'))
    checks.push('real Hanekawa renderer shows an obscured target JPEG')
    const idleStream = binding(target.appId).previewStreamId
    await delay(3200)
    let idleFrames = frames.get(idleStream)
    let lastFrameAt = performance.now()
    await until(() => {
      const current = frames.get(idleStream)
      if (current !== idleFrames) { idleFrames = current; lastFrameAt = performance.now() }
      return performance.now() - lastFrameAt
    }, quietMs => quietMs >= 1400, 'an unchanged idle window sends no more frames')

    for (const [side, vertical] of [['left', 'top'], ['left', 'bottom'], ['right', 'top'], ['right', 'bottom']]) {
      const before = await pip()
      await drag({ x: before.card.x + before.card.width / 2, y: before.card.y + before.card.height / 2 },
        { x: side === 'left' ? before.canvas.left + 50 : before.canvas.right - 50,
          y: vertical === 'top' ? before.canvas.top + 55 : before.input.top - 45 })
      await until(pip, value => value.corner === `${vertical}-${side}`, 'preview snaps to selected corner')
      await delay(300)
    }
    const grip = await query('.computer-pip-grip', 'node.getBoundingClientRect().toJSON()')
    const beforeResize = await pip()
    await drag({ x: grip.left + 3, y: grip.top + 3 }, { x: grip.left - 54, y: grip.top - 18 })
    const bottom = await until(pip, value => value.card.width >= beforeResize.card.width + 30, 'resize grip enlarges preview')
    assert.equal(bottom.corner, 'bottom-right')
    assert.ok(bottom.card.bottom <= bottom.input.top - 15)
    await evaluate("document.getElementById('input-row').style.paddingBottom = '110px'")
    await until(pip, value => value.input.top < bottom.input.top - 50 && value.card.bottom <= value.input.top - 15, 'composer ResizeObserver avoidance')
    await evaluate("document.getElementById('input-row').style.removeProperty('padding-bottom')")
    const beforePanel = await pip()
    await click('#titlebar button[data-mode="tasks"]')
    await until(pip, value => value.canvas.width < beforePanel.canvas.width, 'side panel narrows the chat canvas')
    assert.equal(await query('#input-row #computer-bar'), false)
    await click('#titlebar button[data-mode="tasks"]')
    checks.push('four magnets, composer resize avoidance and no desktop controls above the composer')

    await click('#computer-pip .computer-pip-tab[aria-pressed="false"]')
    await until(() => binding(other.appId), value => value?.previewOpen && value.previewStreamId, 'other app selected')
    await assertPreview()
    await click('#computer-pip .computer-pip-tab[aria-pressed="false"]')
    await until(() => binding(target.appId), value => value?.previewOpen && value.previewStreamId, 'primary app reselected')
    await assertPreview()
    let stops = surfaceStops()
    await sendShell('open-session', { projectRoot: project })
    await assertNoPreview()
    await until(surfaceStops, count => count > stops, 'session switch stops native capture')
    const trigger = '.computer-popover-shell:not([hidden]) > button'
    await until(() => query(trigger, 'node?.offsetWidth'), width => width > 0, 'desktop control stays accessible in the other session')
    const menu = await query(trigger, `(() => {
      const panel = document.getElementById('computer-popover');
      const focus = [];
      const onFocus = event => focus.push([event.type, event.target.className, event.relatedTarget?.className]);
      document.addEventListener('focusin', onFocus);
      document.addEventListener('focusout', onFocus);
      node.click();
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', onFocus);
      return { hidden: panel.hidden, rows: panel.querySelectorAll('.computer-popover-row').length,
        active: document.activeElement?.className, focus, expanded: node.getAttribute('aria-expanded') };
    })()`)
    assert.ok(!menu.hidden && menu.rows === 2, JSON.stringify(menu))
    const layout = await query('#computer-popover', `(() => {
      const row = node.querySelector('.computer-popover-row');
      const target = row.querySelector('.computer-popover-target');
      return {
        fullTitle: target.title.includes('用于验证标题省略的窗口'),
        compact: !node.innerText.includes('用于验证标题省略的窗口'),
        fits: node.scrollWidth <= node.clientWidth && [...node.querySelectorAll('button')].every(button => {
          const rect = button.getBoundingClientRect();
          return rect.width > 0 && rect.right <= node.getBoundingClientRect().right;
        }),
      };
    })()`)
    assert.deepEqual(layout, { fullTitle: true, compact: true, fits: true })
    await click('#computer-popover button[aria-label^="跳转到"]')
    await assertPreview()
    checks.push('tabs, cross-session status menu and native session-scoped stop')

    for (const [hide, show, label] of [
      [() => win.hide(), () => win.show(), 'hide'],
      [() => win.minimize(), () => win.restore(), 'minimize'],
    ]) {
      stops = surfaceStops()
      await hide()
      await until(() => win.isFocused(), focused => !focused, label + ' changes window focus')
      await until(surfaceStops, count => count > stops, label + ' stops ScreenCaptureKit')
      await show()
      win.focus()
      await assertPreview()
    }
    checks.push('hide and minimize stop the native stream and resume on return')

    const stream = binding(target.appId).previewStreamId
    assert.ok(stream)
    const transitions = capture.length
    for (const fixture of [secondary, primary, secondary]) {
      await exec(executable, ['activate', String(fixture.pid)])
      await until(fixture.state, state => state.active && state.key, 'another app takes focus')
      await until(() => query('html', 'node.dataset.windowActive'), value => value === 'false', 'renderer sees blur')
      await assertPreview()
      await until(previewColor, color => color === (fixture === primary ? 'blue' : 'green'), 'background preview receives the new canvas color')
      assert.equal(binding(target.appId).previewStreamId, stream)
    }
    app.focus({ steal: true })
    win.focus()
    await until(() => query('html', 'node.dataset.windowActive'), value => value === 'true', 'renderer sees focus')
    await assertPreview()
    assert.equal(binding(target.appId).previewStreamId, stream)
    assert.equal(capture.length, transitions)
    checks.push('switching foreground apps and returning keeps the same native stream, with green, blue and green frames')

    const observed = await beginTurn('读取第一个窗口的状态', [() => ({ operation: 'get_state', appId: target.appId })])
    const snapshot = await waitResult(observed[0])
    await waitTurn()
    if (await evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches")) {
      win.webContents.debugger.attach()
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
      })
    }
    await evaluate(`(() => {
      const cursor = document.querySelector('.computer-pip-cursor');
      window.fixtureCursorSamples = new Promise(resolve => {
        const samples = [];
        let start;
        const sample = now => {
          if (cursor.classList.contains('pressed')) {
            start ??= now;
            samples.push([now, parseFloat(cursor.style.getPropertyValue('--pip-cursor-x'))]);
          }
          if (start !== undefined && now - start >= 450) resolve(samples);
          else requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
    })()`)
    const stroke = await beginTurn('在遮挡的窗口上拖拽', [() => ({ operation: 'drag', appId: target.appId, snapshotId: snapshot.snapshotId,
      fromX: 75, fromY: 90, toX: 310, toY: 155, durationMs: 1800, backgroundOnly: true })])
    await until(async () => ({ pressed: await query('.computer-pip-cursor', 'node.classList.contains("pressed")'),
      reducedMotion: await evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches"), result: results.get(stroke[0]),
      cursorEvents, transcript: await query('.transcript:not([hidden])', 'node?.innerText?.slice(-450)') }),
    value => value.pressed, 'drag cursor animates')
    const samples = await evaluate('window.fixtureCursorSamples')
    const distinct = new Set(samples.map(([, x]) => x))
    const elapsed = samples.at(-1)[0] - samples[0][0]
    assert.ok(distinct.size >= 19, `only ${distinct.size} cursor positions in ${elapsed}ms`)
    checks.push({ cursorFps: Math.round((distinct.size - 1) * 1000 / elapsed), elapsedMs: Math.round(elapsed) })
    stops = surfaceStops()
    await click('.computer-pip-close')
    await assertNoPreview()
    await until(surfaceStops, count => count > stops, 'dismiss while drag is held stops native stream')
    const afterStroke = await waitResult(stroke[0])
    await waitTurn()
    const next = await beginTurn('再移动一次指针', [() => ({ operation: 'move', appId: target.appId,
      snapshotId: afterStroke.snapshotId, x: 110, y: 110, backgroundOnly: true })])
    await waitResult(next[0])
    await waitTurn()
    await assertNoPreview()
    const menuAction = async (id, action) => {
      await click(trigger)
      await click(`#computer-popover button[data-action="${id}:${action}"]`)
      if (await query('#computer-popover', '!node.hidden')) await click(trigger)
    }
    await menuAction(target.appId, 'preview')
    await assertPreview()
    await exec(executable, ['minimize', String(primary.pid)])
    await until(() => query('.computer-pip-placeholder', 'node.hidden ? "" : node.innerText'),
      text => text === '窗口已最小化', 'minimized target stops preview and shows its placeholder')
    await menuAction(target.appId, 'release')
    await assertNoPreview()
    assert.equal(binding(target.appId), undefined)
    checks.push('dismiss keeps the drag running and persists until reopen, release works from the titlebar menu')
    await menuAction(other.appId, 'preview')
    await assertPreview()
    const controls = await query('.computer-pip-toolbar',
      '[...node.querySelectorAll("button")].filter(button => button.checkVisibility()).map(button => button.className)')
    assert.deepEqual(controls, ['computer-pip-close'])
    const screenshot = await beginTurn('截取第二个窗口', [() => ({ operation: 'screenshot', appId: other.appId })])
    await waitResult(screenshot[0])
    await waitTurn()
    await until(() => query('.transcript', `({ text: node.innerText, thumbs: [...node.querySelectorAll('.step-thumb')]
      .map(img => ({ hasSource: img.hasAttribute('src'), loaded: img.naturalWidth > 0 })) })`),
      value => value.thumbs.some(thumb => thumb.loaded), 'decoded transcript screenshot thumbnail')
    await assertPreview()
    checks.push('transcript decodes the Computer screenshot and live preview resumes')
  } finally {
    OpenAIProvider.prototype.createMessage = originalProvider
    DesktopComputerHost.prototype.setPreviewSurface = originalSurface
    ComputerClient.prototype.request = originalRequest
    ComputerStatusTray.prototype.update = originalTray
    await host?.dispose()
    for (const window of BrowserWindow.getAllWindows()) window.destroy()
  }
}

app.whenReady().then(async () => {
  let target
  let code = 1
  try {
    assert.equal(process.platform, 'darwin')
    assert.ok(process.argv.slice(2).length <= 1 && process.argv.slice(2).every(arg => ['--sheet', '--hover', '--electron-drag', '--turn-focus', '--pip'].includes(arg)))
    const native = connect()
    const permissions = await native('status')
    assert.equal(permissions.protocol, 'hanekawa-computer/18')
    for (const name of ['accessibility', 'postEvent', ...(!sheetOnly && !hoverOnly ? ['screenRecording'] : [])]) {
      if (!permissions[name]) {
        report.blocked = `Real-window test requires ${name} permission`
        code = 77
        return
      }
    }
    execFileSync('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-O', '-module-cache-path',
      join(environment.root, 'modules'), join(root, 'test/fixtures/computer/BackgroundInputFixture.swift'), '-o', executable],
    { env: environment.env, timeout: 120000 })
    const area = screen.getPrimaryDisplay().workArea
    const width = sheetOnly ? 800 : 440
    const height = sheetOnly ? 580 : 305
    assert.ok(area.width >= width + 160 && area.height >= height + 130)
    const frame = { x: area.x + 120, y: area.y + 100, width, height }
    if (pipOnly) {
      await verifyDesktopPip(area)
      code = 0
      return
    }
    if (electronDragOnly) {
      await verifyElectronDrag(frame)
      code = 0
      return
    }
    const nativeFixture = launchFixture(sheetOnly ? 'sheet-target' : turnFocusOnly ? 'turn-target' : 'target', frame)
    await until(nativeFixture.state, state => state?.pid === nativeFixture.pid, 'AppKit target readiness')
    const observer = launchFixture(sheetOnly ? 'sheet-observer' : 'observer',
      { x: frame.x - 50, y: frame.y - 50, width: width + 110, height: height + 95 }, [nativeFixture.pid, process.pid])
    const baseline = await until(observer.state, state => state?.active && state.key && state.cursorMeasured &&
      (sheetOnly || state.coveredPIDs.includes(nativeFixture.pid)), 'foreground observer readiness')

    const nativeWindow = await bind(native, nativeFixture.bundleId, nativeFixture.pid, 'Hanekawa AppKit Input Target')
    const appKitInput = driver(native, nativeWindow.id)
    if (sheetOnly) {
      await verifyRemoteSheet(appKitInput, nativeFixture)
      await assertObserver(observer, baseline)
      code = 0
      return
    }
    const appKitTitlebar = frame.y - nativeWindow.bounds.y
    assert.ok(appKitTitlebar >= 0 && appKitTitlebar <= 40)
    if (turnFocusOnly) {
      await verifyTurnFocus(native, nativeFixture, appKitInput, frame, appKitTitlebar)
      code = 0
      return
    }
    const { revision } = await appKitInput.observe()
    const hover = await native('move', { revision, x: 75, y: 54 + appKitTitlebar, backgroundOnly: true })
    assert.equal(hover.delivery, 'bg_post_to_pid')
    await until(async () => (await nativeFixture.state()).events, events => events.some(event => hit(event, 'move', 75, 54)),
      'directed hover reaches the AppKit window')
    report.appKit.push('window received background hover')
    if (hoverOnly) {
      await assertObserver(observer, baseline)
      const [foregroundObserver] = fixtures.splice(fixtures.findIndex(fixture => fixture.child.pid === observer.pid), 1)
      killTestProcess(foregroundObserver.child.pid)
      await foregroundObserver.closed
      foregroundObserver.unregister()
      const snapshot = await appKitInput.observe()
      const canvas = snapshot.nodes.find(node => node.label === 'Fixture canvas' && node.bounds)
      assert.ok(canvas, 'fixture canvas exposes an AX ref')
      const before = (await nativeFixture.state()).events.length
      const result = await native('move', { revision: snapshot.revision, index: canvas.index, foreground: true })
      assert.equal(result.delivery, 'fg_physical')
      await until(async () => (await nativeFixture.state()).events.slice(before),
        events => events.some(event => hit(event, 'hover', width / 2, height / 2)), 'foreground AppKit hover by AX ref')
      report.appKit.push('foreground hover by AX ref')
      code = 0
      return
    }
    await pointerTrial('AppKit', appKitInput, async () => (await nativeFixture.state()).events, appKitTitlebar, (label, events) => {
      const downs = events.filter(event => event.kind === 'down')
      if (label === 'single click') return downs.length === 1 && downs[0].count === 1 && hit(downs[0], 'down', 96, 70) && events.some(event => hit(event, 'up', 96, 70))
      if (label === 'double click') return downs.length === 2 && downs.every((event, i) => event.count === i + 1 && hit(event, 'down', 126, 80)) && events.filter(event => hit(event, 'up', 126, 80)).length === 2
      if (label === 'right click') return events.some(event => hit(event, 'right', 160, 90))
      if (label === 'drag') return events.filter(event => event.kind === 'drag').length >= 3 && events.some(event => hit(event, 'down', 84, 96)) && events.some(event => hit(event, 'up', 232, 128))
      const wheel = events.filter(event => event.kind === 'wheel')
      return wheel.length > 0 && wheel.every(event => event.precise && hit(event, 'wheel', 200, 116)) && wheel.reduce((sum, event) => sum + event.dy, 0) === -120
    }, report.appKit)

    target = new BrowserWindow({ ...frame, frame: false, show: false,
      webPreferences: { nodeIntegration: false, sandbox: true, contextIsolation: true, backgroundThrottling: false } })
    await target.loadFile(join(root, 'test/fixtures/computer/background-input.html'))
    target.showInactive()
    await until(observer.state, state => state?.active && state.key && state.coveredPIDs.includes(process.pid), 'foreground observer covers Electron target')
    const request = connect()
    const electronPath = dirname(dirname(dirname(process.execPath)))
    const electronWindow = await bind(request, electronPath, process.pid, 'Hanekawa Electron Input Target')
    const electronInput = driver(request, electronWindow.id)
    const evaluate = source => target.webContents.executeJavaScript(source)
    assert.ok((await electronInput.observe()).nodes.some(node => node.role === 'AXWebArea'))
    await pointerTrial('Electron', electronInput, () => evaluate('window.events'), 0, (label, events) => {
      if (label === 'single click') return events.some(event => hit(event, 'click', 96, 70) && event.count === 1)
      if (label === 'double click') return events.some(event => hit(event, 'dblclick', 126, 80) && event.count === 2)
      if (label === 'right click') return events.some(event => hit(event, 'contextmenu', 160, 90) && event.button === 2)
      if (label === 'drag') return events.some(event => event.trusted && hit(event, 'mousedown', 84, 96)) &&
        events.filter(event => event.trusted && event.kind === 'mousemove').length >= 3 &&
        events.some(event => event.trusted && hit(event, 'mouseup', 232, 128))
      const wheel = events.filter(event => event.kind === 'wheel')
      return wheel.length > 0 && wheel.every(event => event.deltaMode === 0 && hit(event, 'wheel', 200, 116)) && wheel.reduce((sum, event) => sum + event.dy, 0) === 120
    }, report.electron)

    await electronInput.send('click_at', { x: 80, y: 220, button: 'left', clickCount: 1 })
    const snapshot = await electronInput.observe()
    const editor = snapshot.nodes.find(node => node.role === 'AXTextArea' && node.label.includes('Input editor'))
      ?? snapshot.nodes.find(node => node.role === 'AXTextField' && node.label.includes('Input editor'))
    assert.ok(editor, JSON.stringify(snapshot.nodes))
    const sample = '后台 English 😀'
    await electronInput.send('type_text', { text: sample, index: editor.index }, snapshot)
    await until(() => evaluate('document.querySelector("textarea").value'), value => value === sample, 'Electron Unicode input')
    report.electron.push('Unicode type_text')
    await electronInput.send('press_key', { key: 'cmd+a' })
    await until(() => evaluate('[document.querySelector("textarea").selectionStart, document.querySelector("textarea").selectionEnd]'),
      range => range[0] === 0 && range[1] === sample.length, 'Electron Cmd+A selection')
    report.electron.push('Cmd+A')
    await electronInput.send('press_key', { key: 'Backspace' })
    await until(() => evaluate('document.querySelector("textarea").value'), value => value === '', 'Electron Backspace')
    report.electron.push('Backspace')
    for (const key of ['cmd+tab', 'cmd+space', 'cmd+q', 'cmd+h', 'cmd+m', 'ctrl+up']) {
      await assert.rejects(electronInput.send('press_key', { key }), { code: 'UNSUPPORTED', delivery: 'not_delivered' })
    }

    await verifyCombined(nativeFixture, appKitTitlebar, electronPath, target, evaluate)
    await assertObserver(observer, baseline)
    assert.equal(report.misses.length, 0, 'One or more directed actions missed the fixture')
    code = 0
  } catch (error) {
    console.error(error)
  } finally {
    console.log(JSON.stringify(report))
    await Promise.all(clients.map(client => client.close()))
    target?.destroy()
    await Promise.all(fixtures.map(async ({ child, closed, unregister }) => {
      killTestProcess(child.pid)
      await closed
      unregister()
    }))
    if (environment.cleanup()) code = 1
    app.exit(code)
  }
})
