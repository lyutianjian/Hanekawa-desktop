import assert from 'node:assert/strict'
import test from 'node:test'
import { installDomStub } from './helpers/domStub.js'
import { createComputerPipView } from '../src/desktop/renderer/dom/computerPipView.js'
import { createComputerPopoverView } from '../src/desktop/renderer/dom/computerPopoverView.js'
import type { WireComputerBinding } from '../src/desktop/shellProtocol.js'

test('the titlebar popup includes other lanes and closes outside, on focus departure and on Escape', t => {
  const stub = installDomStub()
  t.after(() => stub.uninstall())
  const outside = stub.createContainer('outside')
  const calls: unknown[][] = []
  const popover = createComputerPopoverView({
    preview: (id, enabled) => calls.push(['preview', id, enabled]),
    jump: lane => calls.push(['jump', lane]),
    release: ids => calls.push(['release', ...ids]),
    onOpenChanged: open => calls.push(['open', open]),
  })
  const [trigger, panel] = stub.inspect(popover.host).children.map(child => child.node) as [HTMLElement, HTMLElement]
  const binding = { lane: 'lane-a', appId: 'a', bundleId: 'fixture', appName: '测试应用',
    windowTitle: '长'.repeat(150), executing: true, previewAvailable: true, previewOpen: false }
  const rows = [binding, { ...binding, lane: 'lane-b', appId: 'b', appName: '备忘录', takenOver: true },
    { ...binding, appId: 'c', appName: '计算器' }]
  const render = (bindings = rows, pending = new Set<string>()) => popover.render(bindings, 'lane-a', pending, new Set())
  const action = (key: string) => [...panel.querySelectorAll('button')].find(button => button.dataset.action === key)!
  assert.equal(popover.host.hidden, true)
  render()
  assert.equal(popover.host.hidden, false)
  assert.equal(trigger.dataset.state, 'takenOver')
  assert.equal(trigger.title, '桌面控制 · 3 个应用')
  assert.equal(action('a:jump'), undefined)
  const target = panel.querySelector<HTMLElement>('.computer-popover-target')!
  assert.equal(target.title, '测试应用\n' + binding.windowTitle)
  assert.equal(panel.textContent?.includes(binding.windowTitle), false)
  const labels = () => [...panel.querySelectorAll('.computer-popover-status')].map(node => node.textContent)
  assert.deepEqual(labels(), ['正在操作', '由你操作', '正在操作'])
  const locked: WireComputerBinding = { ...binding, pausedReason: 'locked', takenOver: true, previewAvailable: false }
  popover.render([locked, { ...rows[2]!, executing: false }], 'lane-a', new Set(), new Set())
  assert.deepEqual(labels(), ['锁屏暂停', '已连接'])
  assert.equal(trigger.dataset.state, 'locked')
  assert.equal(action('a:preview').disabled, true)
  assert.equal(action('a:release').disabled, false)
  popover.render(rows, 'lane-a', new Set(), new Set(['a']))
  assert.equal(action('a:preview').disabled, true)
  assert.equal(action('a:release').disabled, false)
  render()
  stub.click(trigger)
  assert.equal(panel.hidden, false)
  assert.equal(stub.activeElement(), action('a:preview'))
  stub.dispatch(popover.host, 'focusout', { relatedTarget: null })
  assert.equal(panel.hidden, false)
  stub.dispatch(popover.host, 'focusout', { relatedTarget: trigger })
  assert.equal(panel.hidden, false)
  stub.dispatchDocument('click', { target: trigger })
  assert.equal(panel.hidden, false, 'the trigger remains inside the popup dismissal scope')
  stub.dispatchDocument('click', { target: outside })
  assert.equal(panel.hidden, true)

  stub.click(trigger)
  stub.dispatch(popover.host, 'focusout', { relatedTarget: outside })
  assert.equal(panel.hidden, true)
  stub.click(trigger)
  assert.equal(stub.dispatch(popover.host, 'keydown', { key: 'Escape' }).propagationStopped, true)
  assert.equal(panel.hidden, true)
  assert.equal(stub.activeElement(), trigger)

  stub.click(trigger)
  stub.click(action('b:preview'))
  stub.click(action('b:jump'))
  stub.click(trigger)
  stub.click(action('c:release'))
  render(rows, new Set(['c']))
  assert.equal(action('c:release').disabled, true)
  stub.click(action('all'))
  assert.deepEqual(calls.filter(([kind]) => kind !== 'open'), [
    ['preview', 'b', true], ['jump', 'lane-b'], ['release', 'c'], ['release', 'a', 'b'],
  ])
  render([])
  assert.equal(panel.hidden, true)
  assert.equal(popover.host.hidden, true)
})

test('PiP clears a lost stream, retries from its notice and ignores stale frames', t => {
  const stub = installDomStub()
  const previousResize = globalThis.ResizeObserver
  const previousCancel = globalThis.cancelAnimationFrame
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.cancelAnimationFrame = () => {}
  t.after(() => {
    globalThis.ResizeObserver = previousResize
    globalThis.cancelAnimationFrame = previousCancel
    stub.uninstall()
  })
  const host = stub.createContainer()
  const canvas = stub.createContainer()
  const input = stub.createContainer()
  stub.onLayout(view => view.node === canvas ? { top: 0, bottom: 800, left: 0, right: 1000 }
    : { top: 700, bottom: 800, left: 0, right: 1000 })
  const requests: [string, boolean][] = []
  const view = createComputerPipView(host, canvas, input, {
    preview: (id, enabled) => requests.push([id, enabled]),
    surface() {},
  })
  const binding = { lane: 'a', appId: 'app', appName: 'Example', bundleId: 'example', previewAvailable: true, previewOpen: true }
  const image = host.querySelector<HTMLImageElement>('.computer-pip-image')!
  const retry = host.querySelector<HTMLButtonElement>('.computer-pip-retry')!
  const frame = (streamId: number, jpeg: string) => view.accept({
    type: 'computer-preview-frame', appId: 'app', streamId, width: 8, height: 6, jpeg,
  })
  view.render('a', 'session', [{ ...binding, previewStreamId: 1 }])
  frame(1, 'AAAA')
  assert.equal(image.hidden, false)
  view.render('a', 'session', [{ ...binding, previewError: '窗口画面采集已停止' }])
  assert.equal(image.hidden, true)
  assert.equal(host.querySelector('.computer-pip-notice')?.textContent, '窗口画面采集已停止')
  assert.equal(retry.hidden, false)
  stub.click(retry)
  assert.deepEqual(requests, [['app', true]])
  frame(1, 'BBBB')
  assert.equal(image.hidden, true)
  view.render('a', 'session', [{ ...binding, previewStreamId: 2 }])
  assert.equal(retry.hidden, true)
  frame(2, 'CCCC')
  frame(1, 'DDDD')
  assert.equal(image.hidden, false)
  assert.equal(image.src, 'data:image/jpeg;base64,CCCC')

  const toolbar = host.querySelector('.computer-pip-toolbar')!
  const tabs = toolbar.querySelector('.computer-pip-tabs') as HTMLElement
  const close = toolbar.querySelector('.computer-pip-close')!
  assert.equal(tabs.hidden, true)
  assert.deepEqual([...toolbar.querySelectorAll('button')].filter(node => !tabs.contains(node)), [close])
  const other = { ...binding, appId: 'other', appName: 'Other', previewOpen: false }
  view.render('a', 'session', [binding, other])
  assert.equal(tabs.hidden, false)
  const buttons = tabs.querySelectorAll('button')
  assert.equal(buttons.length, 2)
  stub.click(buttons[1]!)
  view.render('a', 'session', [{ ...binding, previewOpen: false }, { ...other, previewOpen: true }])
  stub.click(close)
  assert.deepEqual(requests, [['app', true], ['other', true], ['other', false]])
})
