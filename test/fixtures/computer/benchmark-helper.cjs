// Synthetic stdio provider. The runner gives it a private directory and
// a fixed scenario. Dispatch is by native index, never the driver's labels.
const { readFileSync, renameSync, writeFileSync } = require('node:fs')
const { dirname, join } = require('node:path')
const { createInterface } = require('node:readline')
const root = dirname(process.argv[1])
const { scenario, condition, bundleId, processId } = JSON.parse(readFileSync(join(root, 'config.json')))
const bounds = { x: 0, y: 0, width: 800, height: 600 }
const native = scenario === 'appkit'
const windows = (native ? ['A', 'B'] : ['Page']).map((name, i) => ({
  id: 'w' + (i + 1), role: 'AXWindow', bounds, title: 'Hanekawa Computer Fixture — ' + name,
  ...(i === Number(native) && { current: true }),
}))
const panel = () => ({ count: 0, text: '', selection: { start: 0, length: 0 },
  items: ['item-0', 'item-1', 'item-2', 'item-3'], selectedRow: -1 })
const state = native ? { A: panel(), B: panel() } : { values: ['', ''], clicks: [0, 0], expanded: false }
if (condition) {
  state.expanded = condition === 'preexisting'
  state.writes = [0, 0]
}
// The delayed expansion can race the driver's independent state check.
function save() {
  writeFileSync(join(root, 'state.tmp'), JSON.stringify(state))
  renameSync(join(root, 'state.tmp'), join(root, 'state.json'))
}
let revision = 0
let handlers = new Map()
function observe(windowId) {
  const nodes = []
  const result = { revision: ++revision, sampledAt: Date.now(), scope: 'window', processId, windowId,
    windows, bounds, nodes, truncated: false }
  handlers = new Map()
  function add(depth, role, label = '', props = {}, handle) {
    const index = nodes.length
    nodes.push({ index, identity: 'n' + (index + 1), depth, windowId, role, label, value: '',
      enabled: true, actions: role === 'AXButton' ? ['AXPress'] : [], settable: false, writableAttributes: [], ...props })
    if (handle) handlers.set(index, handle)
  }
  if (scenario === 'canvas') return { ...result, truncated: true, nativeReasons: ['native_unknown'] }
  add(0, 'AXWindow')
  if (native) {
    result.localGuard = true
    const p = windowId === 'w1' ? state.A : state.B
    add(1, 'AXButton', 'Increment', {}, () => p.count++)
    add(1, 'AXStaticText', 'Count: ' + p.count)
    add(1, 'AXTextArea', 'Editable text', { value: p.text, settable: true, exactState: true,
      writableAttributes: ['AXValue', 'AXSelectedTextRange'], selectedTextRange: p.selection }, q => {
      if (q.method === 'set_value') p.text = q.value
      else p.selection = { start: p.text.indexOf(q.selection.text), length: q.selection.text.length }
    })
    add(1, 'AXButton', 'Reverse rows', {}, () => { p.items.reverse(); p.selectedRow = 1 })
    add(1, 'AXTable', 'Fixture list')
    p.items.forEach((item, i) => {
      add(2, 'AXRow', '', i === p.selectedRow ? { hints: { selected: true } } : {})
      add(3, 'AXTextField', '', { value: item })
      add(3, 'AXTextField', '', { value: 'cost-' + item.at(-1) })
    })
    return result
  }
  if (scenario === 'chat') {
    add(1, 'AXList', 'Thread', { virtualRows: { exposed: 2, total: 500 } })
    for (const i of [revision, revision + 1]) {
      add(2, 'AXRow')
      add(3, 'AXStaticText', 'Message ' + i)
    }
    return { ...result, truncated: true, nativeReasons: ['virtualized'] }
  }
  if (scenario === 'settings') {
    add(1, 'AXGroup', 'Accounts', { hints: { expanded: true } })
    add(2, 'AXCheckBox', 'Sync', { hints: { checked: false }, value: '0', actions: ['AXPress'] })
    add(2, 'AXCheckBox', 'Backups', { hints: { checked: true }, value: '1', actions: ['AXPress'] })
    return result
  }
  if (scenario === 'web-cold' && revision === 1) return { ...result, webShell: 'ax_wake' }
  if (condition) result.localGuard = true
  add(1, 'AXWebArea', '', condition ? { hints: { url: 'example.org/…' } } : {})
  if (scenario === 'article') {
    for (let i = 0; i < 180; i++) add(2, 'AXStaticText', '', { value: 'P' + i + ':' + '文'.repeat(190) })
    return result
  }
  if (condition === 'noisy') add(2, 'AXStaticText', 'Tick ' + revision)
  for (const [i, name] of ['Origin', 'Destination'].entries()) {
    add(2, 'AXComboBox', name, { value: state.values[i], settable: true, exactState: true,
      writableAttributes: ['AXValue'], hints: { expanded: i === 1 && state.expanded } }, q => {
      if (condition) state.writes[i]++
      if (condition === 'preexisting') return
      state.values[i] = q.value
      if (i !== 1 || condition === 'never') return
      if (condition === 'delayed') setTimeout(() => { state.expanded = true; save() }, 350)
      else state.expanded = true
    })
  }
  if (state.expanded) {
    add(2, 'AXTable', 'Choices')
    for (const [i, city] of ['Lima', 'Lyon'].entries()) {
      add(3, 'AXRow')
      add(4, 'AXCell', '', { value: city })
      add(4, 'AXCell')
      const keyboard = scenario === 'web-cold'
      add(5, 'AXButton', 'Choose', keyboard ? { actions: [], writableAttributes: ['AXFocused'] } : {}, q => {
        if (keyboard ? q.method !== 'press_key' || q.key !== 'Return' || !q.backgroundOnly : q.method !== 'click') process.exit(1)
        state.values[1] = city
        state.clicks[i]++
        state.expanded = false
      })
    }
  }
  return result
}
createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line)
  const send = result => process.stdout.write(JSON.stringify({ id: q.id, result }) + '\n')
  if (q.method === 'bind') {
    save()
    send({ protocol: 'hanekawa-computer/28', bundleId, processId, launchTimeMs: 17, name: 'Synthetic', windows })
  } else if (q.method === 'list_windows') send(windows)
  else if (q.method === 'set_target_window') send({ ok: true, windowNumber: 9 })
  else if (q.method === 'end_turn') send({ ok: true })
  else if (q.method === 'observe' && condition === 'slow') setTimeout(() => send(observe(q.windowId)), 300)
  else if (q.method === 'observe') send(observe(q.windowId))
  else if (q.method === 'verify_page') send({ revision, processId, windowId: 'w1', scope: 'window', windows: [{ id: 'w1', bounds }] })
  else if (q.method === 'observe_with_screenshot' && scenario === 'canvas') {
    const screenshot = { revision: ++revision, sampledAt: Date.now(), processId, windowId: q.windowId,
      bounds, windowNumber: q.windowNumber, width: 8, height: 6, png: readFileSync(join(root, 'blank.png')).toString('base64') }
    send({ screenshot, observation: observe(q.windowId) })
  } else if (['click', 'press_key', 'set_value', 'select_text'].includes(q.method) && q.revision === revision && handlers.has(q.index)) {
    handlers.get(q.index)(q)
    save()
    send({ performed: true, observeRequired: true, delivery: q.method === 'press_key' ? 'bg_synthetic_focus' : 'ax_semantic' })
  } else process.exit(1)
})
