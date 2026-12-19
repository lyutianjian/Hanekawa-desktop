import assert from 'node:assert/strict'
import test from 'node:test'
import { computerParams, computerResultOf, computerRow, computerRuns, computerStepOf } from '../src/desktop/renderer/model/computerSteps.js'
import type { ImageAttachmentRef } from '../src/media/types.js'

const appId = 'app-11111111-1111-1111-1111-111111111111'
const ref = 's11111111-1111-1111-1111-111111111111:e12'
const shot: ImageAttachmentRef = { id: 'shot', ownerSessionId: 'chat', name: '窗口.png', mimeType: 'image/png', width: 960, height: 600, byteLength: 100 }

test('Computer names every action in words, with compact coordinates, keys, text and refs', () => {
  const examples: [string, Record<string, unknown>, string, string][] = [
    ['status', {}, '检查桌面权限', ''],
    ['list_apps', {}, '枚举桌面应用', ''],
    ['bind', { app: 'Safari' }, '连接', 'Safari'],
    ['launch', { app: '备忘录' }, '启动', '备忘录'],
    ['get_state', {}, '查看', 'Safari浏览器'],
    ['get_state', { includeScreenshot: true }, '查看并截取', 'Safari浏览器'],
    ['wait_for', {}, '等待界面就绪', 'Safari浏览器'],
    ['screenshot', {}, '截取窗口', 'Safari浏览器'],
    ['click', { ref }, '点击', 'Safari浏览器 · #e12'],
    ['click', { target: { role: 'AXButton', label: '打开', rowText: '发票' } }, '点击', 'Safari浏览器 · “发票” · “打开”'],
    ['click_at', { x: 320, y: 180 }, '点击坐标', '(320, 180)'],
    ['click_at', { x: 320, y: 180, button: 'right' }, '右键点击', '(320, 180)'],
    ['click_at', { x: 320, y: 180, clickCount: 2 }, '双击', '(320, 180)'],
    ['move', { ref }, '悬停', '#e12'],
    ['move', { x: 320, y: 180 }, '悬停', '(320, 180)'],
    ['drag', { fromX: 100, fromY: 120, toX: 340, toY: 120 }, '拖拽', '(100, 120) → (340, 120)'],
    ['scroll', { direction: 'down' }, '向下滚动', 'Safari浏览器'],
    ['scroll', { direction: 'up' }, '向上滚动', 'Safari浏览器'],
    ['type_text', { text: '搜索\n关键词' }, '输入文本', '“搜索 关键词”'],
    ['set_value', { value: '文'.repeat(25) }, '填入内容', `“${'文'.repeat(23)}…”`],
    ['paste', { format: 'html' }, '粘贴富文本', 'Safari浏览器'],
    ['paste', {}, '粘贴文本', 'Safari浏览器'],
    ['press_key', { key: 'cmd+l' }, '按下快捷键', '⌘L'],
    ['press_key', { key: 'Return' }, '按下快捷键', '↩'],
    ['select_text', { selection: { text: '标题' } }, '选择文本', '“标题”'],
    ['select_text', { selection: { start: 5, length: 8 } }, '选择文本', '5–13'],
    ['focus', { ref }, '聚焦控件', '#e12'],
    ['perform_action', { action: 'AXConfirm' }, '执行控件动作', 'AXConfirm'],
    ['batch', { steps: [{}, {}] }, '在 Safari浏览器 中执行', '2 步操作'],
    ['release', {}, '释放控制', 'Safari浏览器'],
  ]
  const resolved = (app: string) => computerResultOf(JSON.stringify({ ok: true, data: { app } }), false)
  for (const [operation, input, verb, target] of examples) {
    const { computer } = computerStepOf({ operation, appId, ...input })
    assert.deepEqual(computerRow(computer, input.app ? undefined : resolved('Safari浏览器')), { verb, target }, operation)
  }
  const bind = computerStepOf({ operation: 'bind', app: 'Safari' }).computer
  assert.deepEqual(computerRow(bind, resolved('Safari浏览器')), { verb: '连接', target: 'Safari浏览器' })
  assert.deepEqual(computerRow(computerStepOf({ operation: 'click', appId, ref }).computer), { verb: '点击', target: '#e12' })
  assert.deepEqual(computerRow(computerStepOf(null).computer), { verb: '操作电脑', target: '' })
})

test('Computer receipts expose the selected window and AX text without diagnostics or screenshot captions', () => {
  const ax = 'snapshotId=test\n  AXButton "新建"\n  AXTextArea "{内容}"'
  const result = computerResultOf(JSON.stringify({ ok: true, data: {
    app: '备忘录', windowId: 'w2', windows: [{ id: 'w1', title: '第一个窗口' }, { id: 'w2', title: '第二个窗口' }],
    text: ax, action: { delivery: 'delivered_unverified' },
  }, diagnostics: { delivery: 'ax_semantic', stages: { native: 10 } } }) + '\nImage #1\nAttached size: 960×600.', false)
  const { computer } = computerStepOf({ operation: 'get_state', includeScreenshot: true, appId })
  assert.equal(result.axText, ax)
  assert.deepEqual(computerParams(computer, result), [
    { label: '应用', value: '备忘录' }, { label: '窗口', value: '第二个窗口' }, { label: '投递方式', value: '后台辅助功能操作' },
  ])
  const truncated = computerResultOf('{"ok":true,"data":{"text":"\n\n[Tool result truncated: exceeded 40000 chars; original 43000 chars]', false)
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.axText, undefined)
})

test('Computer batches keep partial progress, image indexes and recovery advice', () => {
  const { computer } = computerStepOf({ operation: 'batch', steps: [
    { operation: 'screenshot' }, { operation: 'wait_for' }, { operation: 'click', ref }, { operation: 'press_key', key: 'Return' },
  ] })
  const batch = { completedSteps: 2, failedStepIndex: 2, skippedSteps: 1, steps: [
    { index: 0, ok: true, imageIndex: 1 }, { index: 1, ok: true, wait: { status: 'matched' } }, { index: 2, ok: false },
  ] }
  const error = '窗口已更换。\n请重新获取快照。'
  const content = `${error}\n${JSON.stringify({ batch, data: { app: '备忘录', text: 'AXButton' } })}\nImage #1`
  const result = computerResultOf(content, true)
  assert.equal(result.error, error)
  assert.equal(result.axText, 'AXButton')
  const runs = computerRuns(computer, result, [shot])
  assert.deepEqual(runs.map(run => run.status), ['done', 'done', 'failed', 'skipped'])
  assert.deepEqual(runs.map(run => run.index), [1, 2, 3, 4])
  assert.equal(runs[0]?.image, shot)
  assert.equal(runs[1]?.wait, '条件已满足')
  assert.equal(runs[2]?.row.target, '备忘录 · #e12')
  assert.deepEqual(computerRuns(computer, computerResultOf(error, true, batch)).map(run => run.status), runs.map(run => run.status))
  assert.ok(computerRuns(computer).every(run => run.status === 'pending'))
})

test('Computer distinguishes observed field transitions from dispatch and never renders an arbitrary receipt field', () => {
  const parse = (verified: boolean, field: string, status: string, failed = false) => computerResultOf(JSON.stringify({
    ok: true, data: { action: { delivery: 'delivered_unverified', verified, effect: { status, field } } },
    diagnostics: { delivery: 'ax_semantic' },
  }), failed)
  const step = computerStepOf({ operation: 'click', appId, ref }).computer
  assert.deepEqual(computerParams(step, parse(true, 'checked', 'matched')), [
    { label: '投递方式', value: '后台辅助功能操作' }, { label: '控件读回', value: '勾选状态 · 已变为预期状态' },
  ])
  assert.equal(parse(false, 'value', 'unchanged').effect, '内容 · 未观察到变化')
  assert.equal(parse(false, 'value', 'already_matched').effect, '内容 · 此前已符合预期')
  assert.equal(parse(false, '', 'unobservable').effect, '无法核实控件变化')
  assert.equal(parse(false, 'value', 'matched').effect, undefined)
  assert.equal(parse(true, 'untrusted', 'matched').effect, undefined)
  assert.equal(parse(true, 'value', 'matched', true).effect, undefined)
})
