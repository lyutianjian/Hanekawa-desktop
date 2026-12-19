import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { DesktopBrowserHost } from '../src/desktop/browser/host.js'
import { cdpSessionFor } from '../src/desktop/browser/cdpSession.js'
import type { BrowserTabHost } from '../src/desktop/browser/tabs.js'

class FakeDebugger extends EventEmitter {
  attached = false
  sent: string[] = []
  wait: (() => Promise<void>) | undefined
  isAttached() { return this.attached }
  attach() { this.attached = true }
  detach() { this.attached = false; this.emit('detach', {}, 'closed') }
  async sendCommand(method: string, _params?: Record<string, unknown>) {
    this.sent.push(method)
    await this.wait?.()
    return {}
  }
}

class FakeContents extends EventEmitter {
  debugger = new FakeDebugger()
  reads = 0
  isDestroyed() { return false }
  isDevToolsOpened() { return false }
  getURL() { return 'https://browser.test' }
  async executeJavaScriptInIsolatedWorld(): Promise<unknown> { this.reads++; return { w: 390, h: 844, dpr: 3 } }
}

const caller = { sessionId: 'browser-session', turnId: 'browser-turn' }

test('page input stays shared and explicit takeover updates the whole session in one push', async () => {
  type Listener = (tabId: string) => void
  let input!: Listener
  let takeOver!: Listener
  let release!: Listener
  const noop = () => {}
  const updates: unknown[] = []
  const rows: { lane: string; tabId: string }[] = []
  const host = new DesktopBrowserHost({
    laneForSession: () => 'lane',
    tabs: {
      onTakeOver(listener: Listener) { takeOver = listener; return noop },
      onUserInput(listener: Listener) { input = listener; return noop },
      onRelease(listener: Listener) { release = listener; return noop },
      createTab(lane: string) {
        const tabId = String(rows.length + 1)
        rows.push({ lane, tabId })
        return tabId
      },
      describe: () => rows,
      takeConsoleErrors: () => [],
      setDriver: (ids: readonly string[], driver: string) => updates.push([ids, driver]),
    } as unknown as BrowserTabHost,
  })
  try {
    await host.createTab(caller)
    await host.createTab(caller)
    updates.length = 0
    input('1')
    assert.deepEqual(updates, [])
    await host.listTabs(caller)

    updates.length = 0
    takeOver('1')
    assert.deepEqual(updates, [[['1', '2'], 'user']])
    await assert.rejects(host.listTabs(caller), { code: 'BROWSER_USER_TAKEOVER' })

    updates.length = 0
    release('2')
    assert.deepEqual(updates, [[['1', '2'], 'agent']])
    await host.listTabs(caller)
    host.turnEnded(caller.sessionId)
    assert.deepEqual(updates.at(-1), [['1', '2'], 'idle'])
  } finally {
    host.dispose()
  }
})

test('full-page capture scales the document before rasterizing and never substitutes a viewport', async () => {
  const contents = new FakeContents()
  const size = { x: 0, y: 0, width: 1400, height: 4000 }
  const png = Buffer.alloc(24)
  png.writeUInt32BE(700, 16)
  png.writeUInt32BE(2000, 20)
  contents.executeJavaScriptInIsolatedWorld = async () => 2
  let capture: unknown
  let fail = false
  contents.debugger.sendCommand = async (method, params) => {
    if (method === 'Page.getLayoutMetrics') return { cssContentSize: size }
    assert.equal(method, 'Page.captureScreenshot')
    capture = params
    return fail ? {} : { data: png.toString('base64') }
  }
  const noop = () => {}
  const host = new DesktopBrowserHost({
    laneForSession: () => 'lane',
    tabs: {
      onTakeOver: () => noop, onUserInput: () => noop, onRelease: () => noop,
      describe: () => [{ tabId: 'tab', lane: 'lane', url: 'https://browser.test', loading: false }],
      pageFor: () => ({ tabId: 'tab', contents, generation: 1, domReady: true }),
      setDriver: noop, takeConsoleErrors: () => [],
    } as unknown as BrowserTabHost,
  })
  try {
    const take = () => host.screenshot(caller, 'tab', { fullPage: true, settle: false })
    const shot = await take()
    assert.deepEqual(capture, { format: 'png', captureBeyondViewport: true, clip: { ...size, scale: 0.25 } })
    assert.deepEqual([shot.cssWidth, shot.cssHeight, shot.width, shot.height], [1400, 4000, 700, 2000])
    fail = true
    await assert.rejects(take(), { code: 'PAGE_NOT_READY' })
  } finally {
    host.dispose()
    contents.debugger.detach()
  }
})

test('input waits for a first frame once per document and retries after capture failure', async () => {
  const contents = new FakeContents()
  let generation = 1, fail = true, captures = 0
  contents.debugger.sendCommand = async (method: string) => {
    contents.debugger.sent.push(method)
    await contents.debugger.wait?.()
    if (method === 'Page.captureScreenshot') {
      captures++
      if (fail) throw new Error('not painted')
      return { data: Buffer.from('frame').toString('base64') }
    }
    return {}
  }
  const noop = () => {}
  const host = new DesktopBrowserHost({
    laneForSession: () => 'lane',
    tabs: {
      onTakeOver: () => noop, onUserInput: () => noop, onRelease: () => noop,
      describe: () => [{ tabId: 'tab', lane: 'lane', url: 'https://browser.test', loading: false }],
      pageFor: () => ({ tabId: 'tab', contents, generation, domReady: true }),
      setDriver: noop,
    } as unknown as BrowserTabHost,
  })
  try {
    await assert.rejects(host.pressKey(caller, 'tab', { keys: ['Enter'] }), { code: 'PAGE_NOT_READY' })
    assert.equal(contents.debugger.sent.some((method) => method.startsWith('Input.')), false)
    fail = false
    await host.pressKey(caller, 'tab', { keys: ['Enter'] })
    const firstInput = contents.debugger.sent.findIndex((method) => method.startsWith('Input.'))
    assert.ok(firstInput > contents.debugger.sent.lastIndexOf('Page.captureScreenshot'))
    await host.pressKey(caller, 'tab', { keys: ['Enter'] })
    assert.equal(captures, 2)
    generation++
    await host.pressKey(caller, 'tab', { keys: ['Enter'] })
    assert.equal(captures, 3)
    generation++
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    contents.debugger.wait = () => gate
    const abort = new AbortController()
    const inputCount = () => contents.debugger.sent.filter((method) => method.startsWith('Input.')).length
    const before = inputCount()
    const pending = host.pressKey(caller, 'tab', { keys: ['Enter'], signal: abort.signal })
    await new Promise((resolve) => setImmediate(resolve))
    abort.abort()
    await assert.rejects(pending, { code: 'OPERATION_ABORTED' })
    release()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(inputCount(), before, 'a frame arriving after Stop cannot dispatch input')
  } finally {
    host.dispose()
    contents.debugger.detach()
  }
})

test('the browser host propagates Stop through emulation and restoration before another action can run', { timeout: 2_000 }, async () => {
  const contents = new FakeContents()
  const noop = () => {}
  const host = new DesktopBrowserHost({
    laneForSession: () => 'lane',
    tabs: {
      onTakeOver: () => noop, onUserInput: () => noop, onRelease: () => noop,
      describe: () => [{ tabId: 'tab', lane: 'lane', url: 'https://browser.test', loading: false }],
      pageFor: () => ({ contents, generation: 1, domReady: true }), setDriver: noop,
    } as unknown as BrowserTabHost,
  })
  let release = noop
  try {
    for (const restore of [false, true]) {
      if (restore) {
        contents.debugger.wait = undefined
        await host.emulate(caller, 'tab', { preset: 'iphone' })
        contents.debugger.detach()
      }
      contents.debugger.sent = []
      contents.reads = 0
      const gate = new Promise<void>((resolve) => { release = resolve })
      contents.debugger.wait = () => gate
      const controller = new AbortController()
      const pending = restore
        ? host.type(caller, 'tab', { text: 'must not type', signal: controller.signal })
        : host.emulate(caller, 'tab', { preset: 'iphone', signal: controller.signal })
      const outcome = pending.then(() => 'success', (error: { code: string }) => error.code)
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(contents.debugger.sent.length, 1)
      controller.abort()
      assert.equal(await Promise.race([outcome, new Promise((resolve) => setTimeout(() => resolve('pending'), 60))]), 'OPERATION_ABORTED')
      assert.equal((cdpSessionFor(contents) as unknown as { users: number }).users, 0)
      release()
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(contents.debugger.sent.length, 1)
      assert.equal(contents.reads, 0)
    }
    contents.debugger.wait = undefined
    await host.emulate(caller, 'tab', { preset: 'desktop' })
    assert.equal(contents.reads, 1, 'a later action still works')
  } finally {
    release()
    host.dispose()
    contents.debugger.detach()
  }
})
