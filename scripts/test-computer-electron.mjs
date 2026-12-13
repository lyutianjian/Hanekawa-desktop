import { app, BrowserWindow } from 'electron'
import assert from 'node:assert/strict'
import { computerRows } from './computer-finder-name-wait.mjs'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createTestEnvironment, killTestProcess, onTestExit } from './test-environment.mjs'
import { DesktopComputerHost } from '../dist/desktop/computer/host.js'

const env = createTestEnvironment('hanekawa-electron-ax-')
const profile = join(env.root, 'profile')
mkdirSync(profile)
app.setPath('userData', profile)
app.setPath('sessionData', profile)
const repo = fileURLToPath(new URL('..', import.meta.url))
const host = new DesktopComputerHost({ executable: join(repo, 'dist/desktop/computer/native/hanekawa-computer') })
const sessionId = 'isolated-electron'
const run = async input => {
  const response = await host.run({ sessionId, input, timeoutMs: 12000, approveApp: async target => target.processId === process.pid })
  assert.equal(response.envelope.ok, true)
  return response.envelope.data
}
app.whenReady().then(async () => {
  let anchor
  let unregister
  let closed
  let win
  let code = 1
  try {
    assert.equal(process.platform, 'darwin')
    assert.ok((await run({ operation: 'status' })).accessibility, 'Accessibility is required for the isolated fixture')
    const root = join(env.root, 'ForegroundFixture.app', 'Contents')
    mkdirSync(join(root, 'MacOS'), { recursive: true })
    writeFileSync(join(root, 'Info.plist'), `<plist version="1.0"><dict><key>CFBundleExecutable</key><string>anchor</string><key>CFBundleIdentifier</key><string>org.hanekawa.fixture.focus.p${process.pid}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`)
    const binary = join(root, 'MacOS', 'anchor')
    execFileSync('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-module-cache-path', join(env.root, 'modules'),
      join(repo, 'test/fixtures/computer/ForegroundFixture.swift'), '-o', binary], { env: env.env, timeout: 120000 })
    const status = join(env.root, 'focus')
    anchor = spawn(binary, [status], { detached: true, stdio: 'ignore', env: env.env })
    closed = new Promise(resolve => anchor.once('close', resolve))
    unregister = onTestExit(() => killTestProcess(anchor.pid))
    for (let i = 0; i < 100 && (!existsSync(status) || readFileSync(status, 'utf8') !== 'active'); i++) await delay(50)
    assert.equal(readFileSync(status, 'utf8'), 'active')

    win = new BrowserWindow({ width: 480, height: 320, show: false, webPreferences: { nodeIntegration: false, sandbox: true, contextIsolation: true } })
    let gainedFocus = 0
    win.on('focus', () => gainedFocus++)
    const page = join(env.root, 'target.html')
    writeFileSync(page, '<!doctype html><meta charset="utf-8"><title>Hanekawa AX fixture</title><button onclick="this.textContent=\'Clicked\'">Fixture increment</button><input aria-label="Fixture title"><input type="password" value="fixture-secret-value">')
    await win.loadFile(page)
    win.showInactive()
    assert.equal(app.isAccessibilitySupportEnabled(), false, 'fixture must start cold')
    const target = await run({ operation: 'bind', app: dirname(dirname(dirname(process.execPath))) })
    assert.equal(target.processId, process.pid)
    assert.ok(app.isAccessibilitySupportEnabled(), 'production observation woke Chromium AX')
    const appId = target.appId
    const full = () => run({ operation: 'get_state', appId, disableDiffing: true })
    let ready = target
    if (!computerRows(ready).some(row => row.role === 'AXWebArea')) {
      const waited = await run({ operation: 'wait_for', appId, waitMs: 5000,
        condition: { kind: 'element', state: 'present', role: 'AXWebArea' } })
      assert.equal(waited.wait.status, 'matched', 'Chromium AX tree must appear after the cold binding')
      ready = await full()
    }
    assert.ok(computerRows(ready).some(row => row.role === 'AXWebArea'))
    assert.match(ready.text, /\[redacted\]/)
    assert.doesNotMatch(ready.text, /fixture-secret-value/)
    const ref = (state, label, role) => {
      const row = computerRows(state).find(row => row.role === role && row.line.includes(label))
      assert.ok(row, `missing ${role} ${label}`)
      return row.ref
    }
    await run({ operation: 'click', appId, ref: ref(ready, 'Fixture increment', 'AXButton') })
    const changed = await run({ operation: 'set_value', appId, ref: ref(await full(), 'Fixture title', 'AXTextField'), value: 'Hello 😀 fixture' })
    assert.equal(changed.mode, 'diff')
    assert.ok(computerRows(changed).some(row => row.line.startsWith('~ ') && row.role === 'AXTextField'
      && row.label.includes('Fixture title') && row.value === 'Hello 😀 fixture'))
    await run({ operation: 'select_text', appId, ref: ref(await full(), 'Fixture title', 'AXTextField'), selection: { text: '😀' } })
    const keyboard = await full()
    await assert.rejects(run({ operation: 'press_key', appId, snapshotId: keyboard.snapshotId,
      key: 'cmd+q', backgroundOnly: true }),
    { code: 'UNSUPPORTED', delivery: 'not_delivered' })
    const actual = await win.webContents.executeJavaScript(`(() => { const input = document.querySelector('input'); return [document.querySelector('button').textContent, input.value, input.selectionStart, input.selectionEnd] })()`)
    assert.deepEqual(actual, ['Clicked', 'Hello 😀 fixture', 6, 8])
    const posts = Array.from({ length: 11 }, (_, i) => {
      const links = Array.from({ length: 12 }, (_, j) => `<a href="#${j}">control-${j}</a>`).join(' ')
      return `<article style="min-height:240px"><h2>Author-${i}</h2>${links}<p>BODY-${i}-END</p></article>`
    })
    const forum = join(env.root, 'forum.html')
    writeFileSync(forum, '<!doctype html><title>Forum</title>' + posts.join('') + '<a href="second.html">page2</a>')
    writeFileSync(join(env.root, 'second.html'), '<!doctype html><title>Second</title><p>PAGE-TWO-READY</p>')
    await win.loadFile(forum)
    const loaded = await run({ operation: 'wait_for', appId, waitMs: 5000,
      condition: { kind: 'element', state: 'present', role: 'AXLink', labelIncludes: 'page2' } })
    assert.equal(loaded.wait.status, 'matched', loaded.text.slice(0, 1000))
    const forumState = await full()
    assert.equal(await win.webContents.executeJavaScript('scrollY'), 0)
    assert.equal(forumState.complete, true, forumState.truncationReasons.join(', '))
    let offset = 0
    for (let i = 0; i <= 10; i++) {
      for (const marker of [`Author-${i}`, `BODY-${i}-END`]) {
        const found = forumState.text.indexOf(marker, offset)
        assert.ok(found >= 0, `Missing or misplaced ${marker}`)
        offset = found + marker.length
      }
    }
    const pageRef = ref(forumState, 'page2', 'AXLink')
    await run({ operation: 'click', appId, ref: pageRef })
    assert.match((await full()).text, /PAGE-TWO-READY/)
    await assert.rejects(run({ operation: 'click', appId, ref: pageRef }), { code: 'STALE_SNAPSHOT' })
    console.log(`PASS forum 11/11 at scrollY=0, ${forumState.text.length} AX characters, verified page 2 and stale ref`)
    assert.equal(gainedFocus, 0)
    assert.equal(readFileSync(status, 'utf8'), 'active')
    console.log('PASS cold AX wake, secure-field redaction, background AXPress/value/selection, background-only app-lifecycle shortcut refusal, and zero focus events')
    code = 0
  } catch (error) { console.error(error) }
  finally {
    await host.dispose()
    win?.destroy()
    if (anchor) { killTestProcess(anchor.pid); await closed }
    unregister?.()
    if (env.cleanup()) code = 1
    app.exit(code)
  }
})
