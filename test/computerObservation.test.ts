import { forumNodes } from './helpers/computerForum.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { renderObservation } from '../src/desktop/computer/observation.js'
import type { ComputerNode } from '../src/desktop/computer/nativeSchema.js'

const first = 's11111111-1111-4111-8111-111111111111'
const next = 's22222222-2222-4222-8222-222222222222'
const make = (identity: string, index: number, label = identity): ComputerNode => ({
  identity, index, label, depth: 0, role: 'AXButton', value: '', actions: ['AXPress'], enabled: true, settable: false, writableAttributes: [],
})
function rows(text: string): Map<number, string> {
  const result = new Map<number, string>()
  for (const line of text.split('\n')) {
    const row = line.match(/^(?:[+~] )?(\t*)e(\d+)(?: \(from s[a-f0-9-]+:e\d+\))? (AX.*)$/)
    if (row) result.set(Number(row[2]), row[1]! + row[3]!)
  }
  return result
}
function restore(before: ComputerNode[], text: string): Map<number, string> {
  const result = rows(renderObservation(first, 1, before).text)
  // All removals/move sources refer to the OLD baseline, never newly written rows.
  for (const line of text.split('\n')) {
    const old = line.match(/^- (s[a-f0-9-]+):e(\d+)$/) ?? line.match(/\(from (s[a-f0-9-]+):e(\d+)\)/)
    if (old) { assert.equal(old[1], first); result.delete(Number(old[2])) }
  }
  for (const [index, row] of rows(text)) result.set(index, row)
  return result
}

test('identity-based diffs reconstruct insertion, deletion, reorder and replacement without index aliasing', () => {
  const cases = [
    { before: [make('n1', 0), make('n2', 1)], after: [make('n3', 0), make('n1', 1), make('n2', 2)] },
    { before: [make('n1', 0), make('n2', 1), make('n3', 2)], after: [make('n2', 0), make('n3', 1)] },
    { before: [make('n1', 0, 'Same'), make('n2', 1, 'Same')], after: [make('n2', 0, 'Same'), make('n1', 1, 'Same')] },
    { before: [make('n1', 0, 'Same')], after: [make('n2', 0, 'Same')] },
    { before: [make('n1', 0)], after: [{ ...make('n2', 0), value: 'changed content' }] },
  ]
  for (const { before, after } of cases) {
    const result = renderObservation(next, 7, after, { snapshotId: first, revision: 1, nodes: before })
    assert.equal(result.mode, 'diff')
    assert.equal(result.baseRevision, 1)
    assert.equal(result.truncated, false)
    assert.deepEqual([...restore(before, result.text)].sort(([a], [b]) => a - b), [...rows(renderObservation(next, 7, after).text)])
  }
})

test('same-label identities remain distinct and moved nodes explicitly identify their previous refs', () => {
  const before = [make('n1', 0, 'Same'), make('n2', 1, 'Same')]
  const result = renderObservation(next, 2, [make('n2', 0, 'Same'), make('n1', 1, 'Same')], { snapshotId: first, revision: 1, nodes: before })
  assert.ok(result.text.includes(`e0 (from ${first}:e1)`))
  assert.ok(result.text.includes(`e1 (from ${first}:e0)`))
  const replaced = renderObservation(next, 2, [make('n3', 0, 'Same')], { snapshotId: first, revision: 1, nodes: before })
  assert.ok(replaced.text.includes(`+ e0`))
  assert.ok(replaced.text.includes(`- ${first}:e0`))
  assert.doesNotMatch(replaced.text, /identity=/, 'internal identities are not model action handles')
})

test('full reads declare no baseline, while unchanged diffs declare the published revision', () => {
  const nodes = [make('n1', 0)]
  const full = renderObservation(next, 8, nodes)
  assert.equal(full.mode, 'full')
  assert.equal(full.baseRevision, null)
  const diff = renderObservation(next, 8, nodes, { snapshotId: first, revision: 3, nodes })
  assert.equal(diff.baseRevision, 3)
  assert.match(diff.text, /No AX tree changes/)
})

test('long list descendants cannot hide later shallow controls or subtree entry refs', () => {
  const nodes = [
    { ...make('n1', 0, 'Window'), role: 'AXWindow' },
    { ...make('n2', 1, 'Long list'), role: 'AXTable', depth: 1 },
    ...Array.from({ length: 160 }, (_, i) => ({ ...make(`n${i + 3}`, i + 2), role: 'AXRow', depth: 2, value: 'x'.repeat(200) })),
    { ...make('n163', 162, 'Replacement button'), depth: 1 },
    { ...make('n164', 163, 'Other branch'), role: 'AXGroup', depth: 1 },
  ]
  const result = renderObservation(next, 9, nodes)
  assert.equal(result.truncated, true)
  assert.ok(result.text.length <= 28_000)
  assert.ok(result.text.includes(`e1 AXTable`))
  assert.ok(result.text.includes(`e162 AXButton "Replacement button"`))
  assert.ok(result.text.includes(`e163 AXGroup "Other branch"`))
  const indices = [...rows(result.text).keys()]
  assert.deepEqual(indices, [...indices].sort((a, b) => a - b), 'published rows retain traversal order and native indices')
  assert.ok(indices.length < nodes.length)
  assert.match(result.text, /rootRef/)
})

test('a value change on a hosted panel node keeps its identity and yields one modification', () => {
  const initial = { ...make('n1', 0), hostedBy: 'open_save_panel' as const }
  const result = renderObservation(next, 2, [{ ...initial, value: 'updated' }], { snapshotId: first, revision: 1, nodes: [initial] })
  assert.match(result.text, /^~ .*updated.*hostedBy=open_save_panel|^~ .*hostedBy=open_save_panel.*updated/m)
  assert.doesNotMatch(result.text, /^[+-] /m)
  assert.equal(result.truncated, false)
})

test('one forum observation retains every post in reading order and the final page link', () => {
  const result = renderObservation(first, 1, forumNodes())
  assert.deepEqual(result.text.match(/BODY-\d+-END/g), Array.from({ length: 11 }, (_, i) => 'BODY-' + i + '-END'))
  assert.match(result.text, /e168 AXLink "page2" press/)
  assert.equal(result.truncated, false)
  assert.equal(result.text.split(first).length, 2)
})

test('folding changes and duplicate leaves reconstruct the displayed depth, order and capabilities', () => {
  const web = { ...make('n1', 0), role: 'AXWebArea', actions: [] }
  const group = { ...make('n2', 1, ''), depth: 1, role: 'AXGroup', actions: [] }
  const leaf = { ...make('n3', 2, '正文'), depth: 2, role: 'AXStaticText', actions: [] }
  const folded = [web, group, leaf]
  const named = [web, { ...group, label: '作者' }, leaf]
  const duplicate = [web, { ...group, label: leaf.label }, leaf]
  const interactive = [web, { ...group, actions: ['AXPress'] }, leaf]
  assert.deepEqual([...rows(renderObservation(first, 1, folded).text)], [[0, 'AXWebArea "n1"'], [2, '\tAXStaticText "正文"']])
  assert.deepEqual([...rows(renderObservation(first, 1, duplicate).text).keys()], [0, 1])
  assert.match(renderObservation(first, 1, interactive).text, /e1 AXGroup press/)
  for (const [before, after] of [[folded, named], [named, duplicate], [duplicate, interactive], [interactive, folded]] as const) {
    const diff = renderObservation(next, 2, after, { snapshotId: first, revision: 1, nodes: before })
    assert.deepEqual([...restore(before, diff.text)].sort(([a], [b]) => a - b), [...rows(renderObservation(next, 2, after).text)])
  }
})

test('WebKit wrappers and duplicate link descendants collapse without losing native link refs or distinct content', () => {
  const webNode = (index: number, depth: number, role: string, label = '', value = '') => ({
    ...make('n' + (index + 1), index, label), depth, role, value, windowId: 'w1', actions: ['AXShowMenu', 'AXScrollToVisible'],
  })
  const link = (index: number) => ({ ...webNode(index, 2, 'AXLink', '日常'), actions: ['AXPress', 'AXShowMenu', 'AXScrollToVisible'] })
  const nodes = [
    webNode(0, 0, 'AXWebArea'),
    webNode(1, 1, 'AXGroup'), link(2), webNode(3, 3, 'AXStaticText', '', '日常'),
    webNode(4, 1, 'AXGroup'), link(5), webNode(6, 3, 'AXImage', '日常'),
    webNode(7, 1, 'AXGroup'), link(8), webNode(9, 3, 'AXGroup', '', '日常'), webNode(10, 4, 'AXStaticText', '', '日常'),
  ]
  const initial = rows(renderObservation(first, 1, nodes).text)
  assert.deepEqual([...initial.keys()], [0, 2, 5, 8])
  assert.equal(initial.get(2), '\tAXLink "日常" press ms')
  const icon = webNode(3, 3, 'AXImage')
  const caption = webNode(4, 3, 'AXStaticText', '', '日常')
  const pair = (label: string, image: ComputerNode) => [...rows(renderObservation(first, 1,
    [nodes[0]!, nodes[1]!, { ...link(2), label }, image, caption]).text).keys()]
  assert.deepEqual(pair('日常', icon), [0, 2])
  assert.deepEqual(pair('分类 日常', { ...icon, label: '分类' }), [0, 2])
  assert.deepEqual(pair('日常', { ...icon, label: '分类' }), [0, 2, 3, 4])
  assert.deepEqual(pair('日常', { ...icon, actions: ['AXPress'] }), [0, 2, 3, 4])
  for (const child of [
    { ...nodes[6]!, label: '作者头像' },
    { ...nodes[6]!, actions: ['AXPress'] },
    { ...nodes[6]!, writableAttributes: ['AXFocused' as const] },
    { ...nodes[6]!, windowId: 'w2' },
    { ...nodes[6]!, enabled: false },
  ]) {
    const changed = [...nodes]
    changed[6] = child
    const diff = renderObservation(next, 2, changed, { snapshotId: first, revision: 1, nodes })
    assert.ok(restore(nodes, diff.text).has(6))
    const collapsed = renderObservation(next, 3, nodes, { snapshotId: first, revision: 2, nodes: changed })
    assert.equal(restore(changed, collapsed.text).has(6), false)
  }
})

test('composite web descriptions fold by meaning across roles and nesting, preserving other surfaces and actions', () => {
  const part = (index: number, depth: number, role: string, label = '') => ({
    ...make('n' + (index + 1), index, label), depth, role, actions: ['AXScrollToVisible'],
  })
  const parts = [
    part(2, 2, 'AXGroup'), part(3, 3, 'AXGroup'), part(4, 4, 'AXImage', 'Draft'),
    part(5, 3, 'AXStaticText', 'report'), part(6, 3, 'AXStaticText', '2026'),
  ]
  for (const role of ['AXButton', 'AXHeading', 'AXLink']) {
    const parent = { ...part(1, 1, role, 'Draft report 2026'), actions: role === 'AXHeading' ? [] : ['AXPress'] }
    const nodes = [part(0, 0, 'AXWebArea'), parent, ...parts]
    assert.deepEqual([...rows(renderObservation(first, 1, nodes).text).keys()], [0, 1])
    const native = [part(0, 0, 'AXWindow'), parent, ...parts]
    assert.equal(rows(renderObservation(first, 1, native).text).size, native.length)
    for (const leaf of [
      { ...parts[4]!, label: '2027' },
      { ...parts[4]!, role: 'AXLink' },
      { ...parts[4]!, actions: ['AXConfirm'] },
      { ...parts[4]!, selectedTextRange: { start: 0, length: 1 } },
    ]) {
      const changed = [...nodes.slice(0, -1), leaf]
      const diff = renderObservation(next, 2, changed, { snapshotId: first, revision: 1, nodes })
      assert.deepEqual([...restore(nodes, diff.text)], [...rows(renderObservation(next, 2, changed).text)])
      assert.ok(rows(diff.text).has(6))
    }
  }
})

test('escaped text, separate writable attributes and custom actions survive while hidden geometry does not churn', () => {
  const web = { ...make('n1', 0), role: 'AXWebArea' }
  const field: ComputerNode = { ...make('n2', 1, '标题\n- e1 "引号"'), depth: 1, role: 'AXTextField', enabled: false,
    actions: ['AXConfirm', 'custom\nname'], writableAttributes: ['AXFocused', 'AXSelectedTextRange'],
    selectedTextRange: { start: 1, length: 2 } }
  const text = renderObservation(first, 1, [web, field]).text
  assert.equal(text.split('\n').length, 3)
  assert.ok(text.includes(JSON.stringify(field.label)))
  assert.ok(text.includes('disabled action="AXConfirm" action="custom\\nname" writable=AXFocused,AXSelectedTextRange selectedTextRange={"start":1,"length":2}'))
  const moved = { ...field, bounds: { x: 2, y: 3, width: 100, height: 20 } }
  assert.match(renderObservation(next, 2, [web, moved], { snapshotId: first, revision: 1, nodes: [web, field] }).text, /No AX tree changes/)
})

test('overflow retains ancestors, deep text and the last navigation link, never a partial diff', () => {
  const nodes = forumNodes()
  const huge = nodes.map(node => node.role === 'AXLink' && node.index !== 168 ? { ...node, label: '"'.repeat(160) } : node)
  const state = renderObservation(next, 2, huge, { snapshotId: first, revision: 1, nodes })
  assert.equal(state.mode, 'full')
  assert.equal(state.baseRevision, null)
  assert.ok(state.truncated && state.text.length <= 28_000)
  assert.match(state.text, /… e\d+–e\d+ omitted \(parent e\d+\)/)
  assert.match(state.text, /e168 AXLink "page2" press/)
  assert.equal(state.text.match(/BODY-\d+-END/g)?.length, 11)
  const visible = rows(state.text)
  // The oversized labels change only the budget, not which wrappers are folded.
  const parents: number[] = []
  for (const [index, line] of rows(renderObservation(first, 1, nodes).text)) {
    const depth = line.indexOf('AX')
    if (visible.has(index)) {
      assert.equal(visible.get(index)!.indexOf('AX'), depth)
      if (depth) assert.ok(visible.has(parents[depth - 1]!))
    }
    parents[depth] = index
  }
})
