import assert from 'node:assert/strict'
import test from 'node:test'
import type { MenuItemConstructorOptions, NativeImage, Tray } from 'electron'
import { ComputerStatusTray } from '../src/desktop/computer/statusTray.js'

test('the macOS Computer tray follows approved bindings and routes its menu actions', async () => {
  const calls: unknown[] = []
  const image = {
    isEmpty: () => false,
    setTemplateImage: (value: boolean) => calls.push(['template', value]),
  } as unknown as NativeImage
  const tray = {
    setTitle: (title: string) => calls.push(['title', title]),
    setToolTip: (title: string) => calls.push(['tooltip', title]),
    destroy: () => calls.push('destroy'),
  } as unknown as Tray
  let menu: MenuItemConstructorOptions[] = []
  let available = true
  const status = new ComputerStatusTray('computer-trayTemplate.png', {
    loadTemplateImage: path => { calls.push(['load', path]); return image },
    create: icon => { assert.equal(icon, image); calls.push('create'); return tray },
    setMenu: (item, template) => { assert.equal(item, tray); menu = template },
  }, {
    available: () => available,
    showWindow: () => calls.push('show'),
    activateLane: lane => calls.push(['activate', lane]),
    release: async id => { calls.push(['release', id]) },
    setPreview: async (id, enabled) => { calls.push(['preview', id, enabled]) },
    releaseAll: async ids => { calls.push(['release all', ids]) },
    error: error => calls.push(['error', error]),
  })
  const binding = { appId: 'a', lane: 'lane-a', appName: '计算器', bundleId: 'calculator', windowTitle: '标准',
    executing: true, previewAvailable: true, previewOpen: false }
  const other = { appId: 'b', lane: 'lane-b', appName: '记事本', bundleId: 'editor', previewAvailable: false, previewOpen: false }
  const submenu = (index: number) => {
    const items = menu[index]?.submenu
    assert.ok(Array.isArray(items))
    return items
  }
  const click = async (label: string, items = menu) => {
    const item = items.find(item => item.label === label)
    assert.ok(item?.click)
    Reflect.apply(item.click, undefined, [])
    await Promise.resolve()
  }

  status.update('win32', [binding])
  status.update('darwin', [])
  assert.deepEqual(calls, [])
  status.update('darwin', [binding])
  assert.deepEqual(calls.splice(0), [
    ['load', 'computer-trayTemplate.png'], ['template', true], 'create',
    ['tooltip', 'Hanekawa · 桌面控制 · 1 个应用'],
  ])
  assert.equal(menu[0]?.label, '桌面控制 · 1 个应用')
  assert.equal(menu[1]?.label, '计算器  ·  正在操作')
  assert.equal(menu[1]?.toolTip, '计算器\n标准')
  assert.equal(menu.some(item => item.label === '释放全部控制'), false)
  assert.equal(submenu(1)[1]?.type, 'checkbox')
  assert.equal(submenu(1)[1]?.checked, false)
  await click('窗口预览', submenu(1))
  await click('打开会话', submenu(1))
  await click('释放控制', submenu(1))
  assert.deepEqual(calls.splice(0), [['preview', 'a', true], 'show', ['activate', 'lane-a'], ['release', 'a']])

  status.update('darwin', [{ ...binding, previewOpen: true }, other])
  assert.equal(menu[0]?.label, '桌面控制 · 2 个应用')
  assert.equal(menu[2]?.label, '记事本  ·  已连接')
  assert.equal(submenu(1)[1]?.checked, true)
  assert.equal(submenu(2)[1]?.enabled, false)
  await click('窗口预览', submenu(1))
  assert.deepEqual(calls.pop(), ['preview', 'a', false])
  await click('释放控制', submenu(2))
  assert.deepEqual(calls.pop(), ['release', 'b'])
  status.update('darwin', [binding, { ...other, executing: true, takenOver: true }])
  assert.equal(menu[2]?.label, '记事本  ·  由你操作')
  status.update('darwin', [{ ...binding, pausedReason: 'locked', takenOver: true, previewAvailable: false }, other])
  assert.equal(menu[1]?.label, '计算器  ·  锁屏暂停')
  assert.equal(submenu(1)[1]?.enabled, false)
  const appName = 'A'.repeat(13) + '👩‍💻' + '应用'.repeat(40) + ' Beta1'
  const windowTitle = '用于验证标题省略的窗口'.repeat(14)
  status.update('darwin', [{ ...binding, appName, windowTitle }])
  assert.equal(menu[1]?.label, 'A'.repeat(13) + '👩‍💻…Beta1  ·  正在操作')
  assert.equal(menu[1]?.toolTip, appName + '\n' + windowTitle)
  assert.equal(menu[1]?.accessibilityLabel, appName + '，正在操作')
  status.update('darwin', [binding, other])
  assert.equal(calls.filter(call => call === 'create').length, 0, 'the same tray stays present')
  assert.equal(calls.some(call => Array.isArray(call) && call[0] === 'title'), false)
  calls.length = 0
  await click('释放全部控制')
  await click('显示 Hanekawa')
  available = false
  await click('释放控制', submenu(2))
  status.update('darwin', [])
  status.dispose()
  assert.deepEqual(calls, [['release all', ['a', 'b']], 'show', 'destroy'])
})
