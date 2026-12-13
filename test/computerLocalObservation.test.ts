import assert from 'node:assert/strict'
import test from 'node:test'
import { trackLocalAction } from '../src/desktop/computer/localObservation.js'
import { observationSchema, type ComputerObservation } from '../src/desktop/computer/nativeSchema.js'

const bounds = { x: 30, y: 30, width: 500, height: 200 }
const input = { operation: 'set_value', appId: 'app', ref: 's1:e2', value: 'Paris' } as const

function sample(value: string) {
  const node = { windowId: 'w1', actions: [], settable: false, writableAttributes: [], enabled: true, value: '' }
  return observationSchema.parse({
    revision: value ? 2 : 1, scope: 'window', processId: 100, sampledAt: 123, localGuard: true,
    bounds, windowId: 'w1', windows: [
      { id: 'w1', title: 'Details', bounds, role: 'AXWindow', current: true },
      { id: 'w2', title: 'Details', bounds, role: 'AXWindow' },
    ],
    truncated: false, nodes: [
      { ...node, index: 0, identity: 'n1', depth: 0, role: 'AXWindow', label: 'Details' },
      { ...node, index: 1, identity: 'n2', depth: 1, role: 'AXGroup', label: 'Address' },
      { ...node, index: 2, identity: 'n3', depth: 2, role: 'AXTextField', exactState: true, label: 'City', settable: true, writableAttributes: ['AXValue'], value },
      { ...node, index: 3, identity: 'n4', depth: 1, role: 'AXStaticText', label: 'Preview' },
    ],
  })
}

test('local AX: guards cover unlabelled ownership, duplicate controls, document and privacy boundaries', () => {
  const cases: Record<string, (o: ComputerObservation) => void> = {
    marker: o => { delete o.localGuard },
    missingState: o => { delete o.nodes[2]!.exactState },
    modal: o => { o.nodes[1]!.role = 'AXSheet' },
    document: o => { o.nodes[1]!.role = 'AXDocument' },
    duplicates: o => { o.nodes[3] = { ...o.nodes[2]!, index: 3, identity: 'n4', label: ' Ｃｉｔｙ ' } },
    ambiguousOwner: o => { o.windows.push(o.windows[0]!) },
    multipleCurrent: o => { o.windows[1]!.current = true },
    menu: o => { o.windows[1]!.role = 'AXMenu' },
    dialog: o => { o.windows[1]!.role = 'AXDialog' },
    range: o => { o.nodes[2]!.selectedTextRange = { start: 9, length: 2 } },
    surrogate: o => { o.nodes[2]!.value = '😀'; o.nodes[2]!.selectedTextRange = { start: 0, length: 1 } },
    otherOwner: o => { o.nodes[1]!.windowId = 'w2' },
    missingOwner: o => { delete o.nodes[2]!.windowId },
    unsafeAncestor: o => { o.nodes[1]!.label = 'API Key' },
    disabled: o => { o.nodes[2]!.enabled = false },
    hosted: o => { o.nodes[2]!.hostedBy = 'open_save_panel' },
    subtree: o => { o.scopeSubtree = true },
    partial: o => { o.truncated = true; o.nativeReasons = ['time_limit'] },
    busy: o => { o.nodes[3]!.hints = { busy: true } },
    clipped: o => { o.nodes[3]!.clipped = { title: { shown: 7, total: 300, readable: false } } },
  }
  for (const [name, vary] of Object.entries(cases)) {
    const before = sample('')
    vary(before)
    assert.equal(trackLocalAction(before, 2, input), undefined, name)
  }
  assert.equal(observationSchema.safeParse({ ...sample(''), localGuard: 1 }).success, false)
})

test('local AX: structural or broad changes in even one poll irrevocably veto the shortcut', () => {
  const cases: Record<string, (o: ComputerObservation) => void> = {
    focus: o => { delete o.windows[0]!.current; o.windows[1]!.current = true },
    pid: o => { o.processId++ },
    range: o => { o.nodes[2]!.selectedTextRange = { start: 2, length: 22 } },
    owner: o => { o.nodes[2]!.windowId = 'w2' },
    size: o => { o.bounds!.width++ },
    action: o => { o.nodes[2]!.actions.push('AXConfirm') },
    renamed: o => { o.nodes[2]!.label = 'Address' },
    lostProof: o => { delete o.nodes[2]!.exactState },
    replay: o => { o.revision = 1 },
    replaced: o => { o.nodes[2]!.identity = 'n20' },
    relaid: o => { o.nodes[2]!.depth = 1 },
    ancestor: o => { o.nodes[1]!.identity = 'n10' },
    removed: o => { o.nodes.pop() },
    unrelated: o => { o.nodes[3]!.label = 'Saved' },
    scope: o => { o.scope = 'focused' },
    busy: o => { o.nodes[2]!.hints = { busy: true } },
  }
  const last = sample('Paris')
  last.revision = 3
  for (const [name, vary] of Object.entries(cases)) {
    const probe = trackLocalAction(sample(''), 2, input)!
    const transient = sample('Paris')
    vary(transient)
    probe.sample({ observation: transient, windows: transient.windows })
    probe.sample({ observation: last, windows: last.windows })
    assert.equal(probe.finish(last), undefined, name)
  }
})

test('local AX: no evidence without distinct visible state, a safe result and the exact checked sample', () => {
  for (const value of ['Paris', 'London', 'token=private', 'https://example.org/private']) {
    const probe = trackLocalAction(sample(''), 2, { ...input, value })!
    const observed = sample('Paris' === value ? 'London' : value)
    assert.equal(probe.finish(observed)?.render('s2'), undefined)
    probe.sample({ observation: observed, windows: observed.windows })
    assert.equal(probe.finish(observed)?.render('s2') !== undefined, value === 'London')
    assert.equal(probe.finish(sample(value)), undefined)
  }
})

test('AX effect: empty, canonically equivalent, masked and uncertain editor values are distinct', () => {
  for (const [before, requested, actual, status] of [
    ['Paris', '', '', 'matched'],
    ['A', 'é', 'e\u0301', 'different'],
    ['A', 'secret=hidden', 'secret=hidden', undefined],
    ['A', 'https://site.example/private', 'https://site.example/private', undefined],
  ] as const) {
    const source = sample(before)
    const probe = trackLocalAction(source, 2, { ...input, value: requested })!
    const result = sample(actual)
    result.revision = source.revision + 1
    probe.sample({ observation: result, windows: result.windows })
    assert.equal(probe.finish(result)?.effect.status, status)
    assert.equal(probe.finish(result)?.render('s3'), undefined)
  }
  for (const change of [
    { role: 'AXStaticText' }, { enabled: false }, { exactState: false }, { role: 'AXRadioButton', hints: { checked: 'mixed' } },
    { hints: { checked: true } }, { hints: { checked: 'mixed' } }, { role: 'AXCheckBox', value: '0', hints: { checked: true } },
  ]) {
    const data = sample('')
    Object.assign(data.nodes[2]!, change)
    assert.equal(observationSchema.safeParse(data).success, false)
  }
})
