import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createTestEnvironment, killTestProcess, onTestExit } from './test-environment.mjs'

if (process.platform !== 'darwin') {
  console.log('Directed input probe requires macOS')
  process.exit(77)
}

const environment = createTestEnvironment('hanekawa-computer-directed-')
const executable = join(environment.root, 'DirectedInputProbe')
const source = fileURLToPath(new URL('../test/fixtures/computer/DirectedInputProbe.swift', import.meta.url))
const receivers = []
const keyboardWindow = process.argv.includes('--keyboard-window')

async function readReady(receiver) {
  const deadline = performance.now() + 5000
  while (performance.now() < deadline) {
    if (receiver.error) throw receiver.error
    if (receiver.child.exitCode !== null || receiver.child.signalCode !== null) throw new Error('Receiver exited before readiness')
    try {
      const state = JSON.parse(await readFile(receiver.statePath, 'utf8'))
      assert.equal(state.pid, receiver.child.pid)
      return state
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    await delay(30)
  }
  throw new Error('Timed out waiting for an isolated event receiver')
}

function launchReceiver(label, withEditor = false) {
  const bundleId = `com.hanekawa.computerprobe.${label}.${randomUUID().replaceAll('-', '')}`
  const contents = join(environment.root, `${label}.app`, 'Contents')
  const bin = join(contents, 'MacOS', 'DirectedInputProbe')
  const statePath = join(environment.root, `${label}.json`)
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  copyFileSync(executable, bin)
  writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleExecutable</key><string>DirectedInputProbe</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>${withEditor ? 'LSUIElement' : 'LSBackgroundOnly'}</key><true/>
</dict></plist>`)
  const child = spawn(bin, [withEditor ? 'receive-keyboard' : 'receive', statePath], { env: environment.env, detached: true, stdio: 'ignore' })
  const receiver = { child, bundleId, statePath, exited: new Promise(resolve => child.once('close', resolve)) }
  child.on('error', error => { receiver.error = error })
  receiver.unregister = onTestExit(() => killTestProcess(child.pid))
  receivers.push(receiver)
  return receiver
}

try {
  assert.ok(process.argv.slice(2).every(arg => arg === '--keyboard-window'), 'Only --keyboard-window is accepted')
  execFileSync('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-O', '-module-cache-path', join(environment.root, 'swift-cache'), source, '-o', executable],
    { env: environment.env, timeout: 120000 })
  const target = launchReceiver('target', keyboardWindow)
  const control = launchReceiver('control')
  for (const receiver of receivers) assert.equal((await readReady(receiver)).active, false)
  const post = JSON.parse(execFileSync(executable, [keyboardWindow ? 'send-keyboard' : 'send', String(target.child.pid), target.bundleId],
    { env: environment.env, encoding: 'utf8', timeout: 5000 }))
  await delay(750)
  const received = await readReady(target)
  const controlState = await readReady(control)
  assert.equal(received.active || controlState.active, false)
  assert.equal(received.activations + controlState.activations, 0)
  assert.deepEqual(controlState.events, {})
  console.log(JSON.stringify({ scope: keyboardWindow ? 'inactive AppKit editor, directed Unicode only' : 'two non-activating AppKit processes without windows; local event delivery only',
    ...post, targetEvents: received.events, controlEvents: controlState.events, targetActivations: received.activations,
    ...(keyboardWindow ? { targetHasKeyWindow: received.hasKeyWindow, targetEditorMatched: received.editorMatched,
      targetEditorCodeUnits: received.editorCodeUnits } : {}) }, null, 2))
} catch (error) {
  if (error.status === 77) {
    console.log('Directed input probe blocked: posting permission or confirmed background receiver unavailable')
    process.exitCode = 77
  } else throw error
} finally {
  await Promise.all(receivers.map(async receiver => {
    killTestProcess(receiver.child.pid)
    await receiver.exited
    receiver.unregister()
  }))
  const cleanupError = environment.cleanup()
  if (cleanupError) throw new Error(cleanupError)
}
