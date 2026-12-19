import assert from 'node:assert/strict'
import test from 'node:test'
import { hasButtonTarget, locateButton } from '../src/desktop/computer/locator.js'
import { observationSchema, type ComputerNode, type ComputerObservation } from '../src/desktop/computer/nativeSchema.js'

const bounds = { x: 5, y: 10, width: 450, height: 300 }
const choose = { role: 'AXButton', label: 'Choose' } as const
const waitButton = { kind: 'element', state: 'present', role: 'AXButton' } as const
const waitTable = { kind: 'element', state: 'present', role: 'AXTable' } as const
const lyon = { ...choose, rowText: 'Lyon' }
function item(role: string, depth: number, fields: Partial<ComputerNode> = {}) {
  return { role, depth, windowId: 'w1', label: '', value: '', actions: [], enabled: true,
    settable: false, writableAttributes: [], ...fields }
}

function button(depth: number, fields: Partial<ComputerNode> = {}) {
  return item('AXButton', depth, { label: 'Choose', actions: ['AXPress'], ...fields })
}

function sample(items: ReturnType<typeof item>[], fields: Partial<ComputerObservation> = {}) {
  const tree = [item('AXWindow', 0, { windowId: undefined }), ...items]
  const data = observationSchema.parse({
    revision: 2, scope: 'window', processId: 100, sampledAt: 123, localGuard: true, bounds, windowId: 'w1',
    windows: ['w1', 'w2'].map(id => ({ id, title: 'Cities', bounds, role: 'AXWindow' })),
    nodes: tree.map((node, index) => ({ ...node, index, identity: 'n' + (index + 1) })),
    truncated: false, ...fields,
  })
  return { data, visible: new Set(data.nodes.map(n => n.index)) }
}

test('literal AXButton labels exclude names in values, hints, other roles and partial matches', () => {
  const { data, visible } = sample([button(1, { label: 'Choose…' }), button(1, { label: 'choose' }),
    button(1, { label: '', value: 'Choose', hints: { help: 'Choose' } }), item('AXLink', 1, { label: 'Choose' })])
  assert.equal(hasButtonTarget(data.nodes, choose), false)
  assert.throws(() => locateButton(data, visible, choose, waitButton), { code: 'TARGET_NOT_FOUND' })
})

test('cell text identifies the nearest row, including a separate static text leaf', () => {
  const { data, visible } = sample([item('AXTable', 1),
    item('AXRow', 2), item('AXCell', 3, { value: 'Lima' }), item('AXCell', 3), button(4),
    item('AXRow', 2), item('AXCell', 3), item('AXStaticText', 4, { value: 'Lyon' }), item('AXCell', 3), button(4)])
  assert.equal(hasButtonTarget(data.nodes, lyon), true)
  assert.throws(() => locateButton(data, visible, choose, waitButton), { code: 'TARGET_AMBIGUOUS' })
  assert.equal(locateButton(data, visible, lyon, waitTable).button, data.nodes[10])
  assert.equal(locateButton(data, visible, { ...choose, rowText: 'Lima' }, waitTable).button, data.nodes[5])
  visible.delete(8)
  assert.throws(() => locateButton(data, visible, lyon, waitTable), { code: 'TARGET_UNVERIFIED' })
})

test('a nested row, a neighboring row and a button caption cannot supply cell context', () => {
  const { data, visible } = sample([item('AXRow', 1), item('AXCell', 2, { label: 'Lyon' }),
    item('AXRow', 2), button(3), item('AXRow', 1), item('AXCell', 2), button(3), item('AXStaticText', 4, { value: 'Lyon' })])
  assert.equal(hasButtonTarget(data.nodes, lyon), false)
  assert.throws(() => locateButton(data, visible, lyon, waitTable), { code: 'TARGET_NOT_FOUND' })
})

test('preexisting and duplicate matches count before actionability and publication checks', () => {
  const disabled = button(2, { enabled: false })
  const row = [item('AXRow', 1), item('AXCell', 2, { label: 'Lyon' })]
  assert.equal(hasButtonTarget(sample([...row, disabled]).data.nodes, lyon), true)
  const { data, visible } = sample([...row, disabled, button(2)])
  visible.delete(3)
  assert.throws(() => locateButton(data, visible, lyon, waitTable), { code: 'TARGET_AMBIGUOUS' })
})

test('unpublished, protected, disabled and keyboard-only controls are never returned', () => {
  for (const fields of [{ enabled: false }, { actions: [] }, { windowId: 'w2' }, { windowId: undefined }]) {
    const { data, visible } = sample([button(1, fields)])
    assert.throws(() => locateButton(data, visible, choose, waitButton), { code: 'TARGET_UNVERIFIED' })
  }
  const { data, visible } = sample([item('AXGroup', 1, { label: 'Password' }), button(2)])
  assert.throws(() => locateButton(data, visible, choose, waitButton), { code: 'TARGET_UNVERIFIED' })
  const single = sample([button(1)])
  assert.equal(locateButton(single.data, single.visible, choose, waitButton).button, single.data.nodes[1])
  single.visible.delete(1)
  assert.throws(() => locateButton(single.data, single.visible, choose, waitButton), { code: 'TARGET_UNVERIFIED' })
})

test('unready, partial, unguarded and modal observations cannot establish uniqueness', () => {
  for (const { data, visible } of [
    sample([button(1)], { localGuard: undefined }),
    sample([button(1)], { truncated: true, nativeReasons: ['native_unknown'] }),
    sample([button(1), item('AXGroup', 1, { hints: { busy: true } })]),
    sample([button(1), item('AXDialog', 1)]),
    sample([button(1), item('AXSheet', 1)]),
  ]) assert.throws(() => locateButton(data, visible, choose, waitButton), { code: 'TARGET_UNVERIFIED' })
})
