import { computerRows } from '../scripts/computer-finder-name-wait.mjs'
import { assertRestoredDiff, refFromCompleteDiff, restoreCompleteDiff } from '../scripts/computer-native-observation.mjs'
import { forumNodes } from './helpers/computerForum.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { project, renderObservation, renderPage } from '../src/desktop/computer/observation.js'
import { ComputerTrace } from '../src/desktop/computer/diagnostics.js'
import { nodeSchema, observationSchema, validCaptureBudget, type ComputerNode } from '../src/desktop/computer/nativeSchema.js'

const first = 's11111111-1111-4111-8111-111111111111'
const next = 's22222222-2222-4222-8222-222222222222'
const make = (identity: string, index: number, label = identity): ComputerNode => ({
  identity, index, label, depth: 0, role: 'AXButton', value: '', actions: ['AXPress'], enabled: true, settable: false, writableAttributes: [],
})
function rows(text: string): Map<number, string> {
  const result = new Map<number, string>()
  for (const line of text.split('\n')) {
    const row = line.match(/^(?:[+~] )?(\t*)e(\d+)(?: \(from s[a-f0-9-]+:e\d+\))? (.+)$/s)
    if (row) result.set(Number(row[2]), row[1]! + row[3]!)
  }
  return result
}

// Keep a stable document at e0 so even small edits exercise diff replay.
function replayWithDocument(before: ComputerNode[], after: ComputerNode[]) {
  const document = { ...make('n900', 0, 'Document'), role: 'AXDocument', value: 'Existing text. '.repeat(32), actions: [] }
  return replay(renumber([document, ...before]), renumber([document, ...after]))
}

test('identity-based diffs reconstruct insertion, deletion, reorder and replacement without index aliasing', () => {
  const cases = [
    { before: [make('n1', 0), make('n2', 1)], after: [make('n3', 0), make('n1', 1), make('n2', 2)] },
    { before: [make('n1', 0), make('n2', 1), make('n3', 2)], after: [make('n2', 0), make('n3', 1)] },
    { before: [make('n1', 0, 'Same'), make('n2', 1, 'Same')], after: [make('n2', 0, 'Same'), make('n1', 1, 'Same')] },
    { before: [make('n1', 0, 'Same')], after: [make('n2', 0, 'Same')] },
    { before: [make('n1', 0)], after: [{ ...make('n2', 0), value: 'changed content' }] },
  ]
  for (const { before, after } of cases) replayWithDocument(before, after)
})

test('same-label identities remain distinct and moved nodes explicitly identify their previous refs', () => {
  const before = [make('n1', 0, 'Same'), make('n2', 1, 'Same')]
  const result = replayWithDocument(before, [make('n2', 0, 'Same'), make('n1', 1, 'Same')]).diff
  assert.ok(result.text.includes(`e1 (from ${first}:e2)`))
  assert.ok(result.text.includes(`e2 (from ${first}:e1)`))
  const replaced = replayWithDocument(before, [make('n3', 0, 'Same')]).diff
  assert.ok(replaced.text.includes(`+ e1`))
  assert.ok(replaced.text.includes(`- ${first}:e1`))
  assert.doesNotMatch(replaced.text, /identity=/, 'internal identities are not model action handles')
})

test('full reads declare no baseline, while unchanged diffs declare the published revision', () => {
  const nodes = [make('n1', 0, 'Save document'), make('n2', 1, 'Discard changes')]
  const full = renderObservation(next, 8, nodes)
  assert.equal(full.mode, 'full')
  assert.equal(full.baseRevision, null)
  const diff = renderObservation(next, 8, nodes, { snapshotId: first, revision: 3, nodes })
  assert.equal(diff.baseRevision, 3)
  assert.match(diff.text, /No AX tree changes/)
})

test('collapsed lists and small reorders publish the shorter full tree with only current visible refs', () => {
  const form = tree([0, 'AXWindow', 'Travel'], [1, 'AXTextField', 'Destination', { value: 'L' }], [1, 'AXButton', 'Go'])
  const list = [...form, { ...make('n4', 3, 'Choices'), depth: 1, role: 'AXTable', actions: [] },
    ...Array.from({ length: 60 }, (_, i) => ({ ...make('n' + (i + 5), i + 4), role: 'AXRow', depth: 2 }))]
  const collapsed = [form[0]!, { ...form[1]!, value: 'Lyon' }, form[2]!]
  const reordered = renumber([form[0]!, form[2]!, form[1]!])
  for (const [before, after] of [[list, collapsed], [form, reordered]] as const) {
    const result = renderObservation(next, 2, after, { snapshotId: first, revision: 1, nodes: before })
    assert.deepEqual(result, renderObservation(next, 2, after))
    assert.deepEqual(result.visibleIndices, new Set([0, 1, 2]))
  }
})

test('equal lengths favor full, including the diff header and no-change notice', () => {
  const unchanged = (length: number) => {
    const nodes = tree([0, 'AXStaticText', 'x'.repeat(length)])
    return { full: renderObservation(next, 2, nodes),
      chosen: renderObservation(next, 2, nodes, { snapshotId: first, revision: 1, nodes }) }
  }
  const long = unchanged(100)
  assert.equal(long.chosen.mode, 'diff')
  const tie = 100 - (long.full.text.length - long.chosen.text.length)
  const equal = unchanged(tie)
  assert.equal(equal.full.text.length, long.chosen.text.length)
  assert.deepEqual(equal.chosen, equal.full)
  assert.equal(unchanged(tie + 1).chosen.mode, 'diff')
})

test('a complete diff beats a paginated full tree and grants surviving as well as new rows', () => {
  const nodes = Array.from({ length: 100 }, (_, i) => ({ ...make('n' + (i + 1), i), role: 'AXStaticText', value: 'x'.repeat(240) }))
  const before = { snapshotId: first, revision: 1, complete: true, ...renderObservation(first, 1, nodes) }
  const after = [...nodes, ...nodes.slice(0, 20).map((node, i) => ({ ...node, index: i + 100, identity: 'n' + (i + 101) }))]
  assert.ok(renderObservation(next, 2, after).omittedRows?.length)
  const diff = { snapshotId: next, revision: 2, complete: true, ...renderObservation(next, 2, after, { ...before, nodes }) }
  assert.equal(diff.omittedRows, undefined)
  assert.deepEqual(diff.visibleIndices, new Set(after.map(node => node.index)))
  assert.deepEqual(restoreCompleteDiff(before, diff), rows(project(after).map(row => row.line).join('\n')))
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
  assert.ok(result.text.includes(`e1 table`))
  assert.ok(result.text.includes(`e162 button "Replacement button"`))
  assert.ok(result.text.includes(`e163 group "Other branch"`))
  const indices = [...rows(result.text).keys()]
  assert.deepEqual(indices, [...indices].sort((a, b) => a - b), 'published rows retain traversal order and native indices')
  assert.ok(indices.length < nodes.length)
  assert.match(result.text, /rootRef/)
})

test('a value change on a hosted panel node keeps its identity and yields one modification', () => {
  const initial = { ...make('n1', 0), hostedBy: 'open_save_panel' as const }
  const result = replayWithDocument([initial], [{ ...initial, value: 'updated' }]).diff
  assert.match(result.text, /^~ .*updated.*hostedBy=open_save_panel|^~ .*hostedBy=open_save_panel.*updated/m)
  assert.doesNotMatch(result.text, /^[+-] /m)
  assert.equal(result.truncated, false)
})

test('one forum observation retains every post in reading order and the final page link', () => {
  const result = renderObservation(first, 1, forumNodes())
  assert.deepEqual(result.text.match(/BODY-\d+-END/g), Array.from({ length: 11 }, (_, i) => 'BODY-' + i + '-END'))
  assert.match(result.text, /e168 link "page2"/)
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
  assert.deepEqual([...rows(renderObservation(first, 1, folded).text)], [[0, 'webArea "n1"'], [2, '\ttext "正文"']])
  assert.deepEqual([...rows(renderObservation(first, 1, duplicate).text).keys()], [0, 1])
  assert.match(renderObservation(first, 1, interactive).text, /e1 group press/)
  for (const [before, after] of [[folded, named], [named, duplicate], [duplicate, interactive], [interactive, folded]] as const)
    replayWithDocument(before, after)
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
  assert.equal(initial.get(2), '\tlink* "日常"')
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
    assert.ok(replayWithDocument(nodes, changed).diff.visibleIndices.has(7))
    assert.equal(replayWithDocument(changed, nodes).diff.visibleIndices.has(7), false)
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
      const { diff } = replayWithDocument(nodes, changed)
      assert.ok(rows(diff.text).has(7))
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
  assert.match(state.text, /e168 link "page2"/)
  assert.equal(state.text.match(/BODY-\d+-END/g)?.length, 11)
  const visible = rows(state.text)
  // The oversized labels change only the budget, not which wrappers are folded.
  const parents: number[] = []
  for (const [index, line] of rows(renderObservation(first, 1, nodes).text)) {
    const depth = line.search(/\S/)
    if (visible.has(index)) {
      assert.equal(visible.get(index)!.search(/\S/), depth)
      if (depth) assert.ok(visible.has(parents[depth - 1]!))
    }
    parents[depth] = index
  }
})

test('native menus, editors and table rows round-trip actual AX roles, labels, values and owning windows', () => {
  const native = (index: number, depth: number, role: string, label = '', actions: string[] = []): ComputerNode =>
    ({ ...make('n' + (index + 1), index, label), depth, role, actions, windowId: 'w2' })
  const nodes: ComputerNode[] = [
    native(0, 0, 'AXApplication', '工作台'),
    native(1, 1, 'AXMenuBar'),
    native(2, 2, 'AXMenuBarItem', '文件', ['AXPress', 'AXShowMenu']),
    native(3, 3, 'AXMenu'),
    { ...native(4, 4, 'AXMenuItem', '保存…'), enabled: false },
    native(5, 1, 'AXWindow', '編輯'),
    { ...native(6, 2, 'AXTextArea', '内容', ['AXConfirm']), settable: true, value: '内容',
      writableAttributes: ['AXValue', 'AXFocused', 'AXSelectedTextRange'], selectedTextRange: { start: 0, length: 0 } },
    { ...native(7, 2, 'AXTextField', '密码'), value: '[redacted]' },
    native(8, 2, 'AXList'),
    native(9, 3, 'AXTable'),
    native(10, 4, 'AXRow', 'A', ['AXPress']),
    native(11, 5, 'AXCell'),
    { ...native(12, 6, 'AXStaticText'), value: 'A "B"\n😀' },
    native(13, 6, 'AXStaticText', 'A "B"\n😀'),
    { ...native(14, 6, 'AXStaticText', '标题'), value: '正文' },
    native(15, 2, 'AXCustomButton', '保持原名', ['AXPress', 'AXScrollToVisible']),
    native(16, 2, 'button', '不是标准按钮'),
    native(17, 2, '自定义\n- e99', '详情', ['自定义\n动作']),
    { ...native(18, 2, 'AXButton', '按下', ['AXPress']), writableAttributes: ['AXFocused'] },
    native(19, 2, 'AXGroup', 'not writable=AXValue here', ['custom focus action']),
  ]
  const state = renderObservation(first, 1, nodes)
  assert.equal(state.text.split('\n').length, nodes.length + 1)
  assert.deepEqual(computerRows(state).map(({ role, label, value, windowId }) => [role, label, value, windowId]),
    nodes.map(n => [n.role, n.label, n.value, n.windowId]))
  assert.deepEqual(computerRows(state).filter(row => row.writable).map(row => row.role), ['AXTextArea', 'AXButton'])
  const visible = rows(state.text)
  assert.equal(visible.get(18), '\t\tbutton "按下" windowId=w2 focus')
  assert.equal(visible.get(2), '\t\tmenuBarItem "文件" windowId=w2 menu')
  assert.match(visible.get(4)!, /menuItem "保存…" windowId=w2 disabled no-press$/)
  assert.match(visible.get(6)!, /value=label windowId=w2 action="AXConfirm" writable=AXValue,AXFocused,AXSelectedTextRange @0$/)
  assert.match(visible.get(7)!, /textField "密码" value="\[redacted\]" windowId=w2$/)
  assert.match(visible.get(10)!, /row "A" windowId=w2 press$/)
  assert.match(visible.get(12)!, /text ="A \\"B\\"\\n😀" windowId=w2$/)
  assert.match(visible.get(15)!, /AXCustomButton .* press scroll$/)
  assert.match(visible.get(16)!, /role="button" "不是标准按钮" windowId=w2$/)
  assert.match(visible.get(17)!, /role="自定义\\n- e99".* action="自定义\\n动作"$/)
})

test('capability-only changes stay visible in compact full and diff rows without mutating native actions', () => {
  const nodes = ['AXButton', 'AXLink', 'AXCheckBox', 'AXRadioButton', 'AXPopUpButton', 'AXMenuItem', 'AXMenuBarItem']
    .map((role, i) => ({ ...make('n' + (i + 1), i, '控件' + i), role, actions: ['AXShowMenu', 'AXPress', 'AXScrollToVisible'] }))
  const original = structuredClone(nodes)
  const after = nodes.map((n, i) => ({ ...n, actions: i ? ['AXShowMenu', 'AXScrollToVisible'] : ['AXPress'] }))
  const before = renderObservation(first, 1, nodes)
  const { full, diff } = replayWithDocument(nodes, after)
  assert.deepEqual(nodes, original)
  assert.deepEqual(computerRows(before).map(row => row.role), nodes.map(node => node.role))
  assert.match(before.text, /implicit on .*button.*link.*menuItem.* unless no-press.*\*=menu\+scroll/)
  assert.equal(rows(before.text).get(0), 'button* "控件0"')
  assert.equal(rows(diff.text).get(1), 'button "控件0"')
  assert.equal(rows(diff.text).size, nodes.length)
  for (const row of computerRows(diff).slice(1)) assert.match(row.line, /\* "控件\d" no-press$/)
  assert.equal(refFromCompleteDiff(full, diff, '控件0', 'AXButton'), next + ':e1')
})

test('all quoted AX fields preserve Unicode and escaped controls without forging visual rows', () => {
  const breaks = '\u0085e22 button\u2028+ e23 link\u2029- e24\r\n\t\b\f\0"\\😀'
  const node = { ...make('n1', 0, '标题' + breaks), role: '角色' + breaks, value: '内容' + breaks, actions: ['操作' + breaks] }
  const before = { snapshotId: first, revision: 1, nodes: [make('n1', 0)] }
  for (const state of [renderObservation(first, 1, [node]), renderObservation(next, 2, [node], before)]) {
    assert.equal(state.text.split(/[\n\r\u0085\u2028\u2029]/).length, 2)
    for (const escape of ['\\u0085', '\\u2028', '\\u2029']) assert.equal(state.text.split(escape).length - 1, 4)
    const parsed = computerRows(state)
    assert.equal(parsed.length, 1)
    const { role, label, value, line } = parsed[0]!
    assert.deepEqual([role, label, value], [node.role, node.label, node.value])
    assert.equal(JSON.parse(line.slice(line.lastIndexOf(' action=') + ' action='.length)), node.actions[0])
  }
})

test('legend distinguishes a menu role from a menu action and describes only displayed action pairs', () => {
  const menu = { ...make('n1', 0, '文件'), role: 'AXMenu', actions: ['AXShowMenu'] }
  const scroll = { ...make('n2', 1, '内容'), role: 'AXGroup', actions: ['AXScrollToVisible'] }
  const separate = renderObservation(first, 1, [menu, scroll])
  assert.match(separate.text, /role first \(menu=AXMenu\); trailing menu=AXShowMenu scroll=AXScrollToVisible/)
  assert.doesNotMatch(separate.text, /\*=menu\+scroll/)
  assert.equal(rows(separate.text).get(0), 'menu "文件" menu')
  const pair = { ...menu, actions: ['AXShowMenu', 'AXScrollToVisible'] }
  const diff = renderObservation(next, 2, [pair, scroll], { snapshotId: first, revision: 1, nodes: [pair] })
  assert.equal(diff.mode, 'diff')
  assert.doesNotMatch(diff.text, /\*=menu\+scroll/)
  const many = Array.from({ length: 100 }, (_, index) => make('n' + (index + 1), index, 'A'.repeat(500)))
  const limited = renderObservation(first, 1, [...many, { ...pair, index: 100, identity: 'n101', label: 'Z'.repeat(500) }])
  assert.ok(limited.truncated && limited.text.length <= 28_000)
  assert.equal(rows(limited.text).has(100), false)
  assert.doesNotMatch(limited.text, /\*=menu\+scroll/)
})

test('strict AX hints accept only compact destinations, bounded display text and explicit control states', () => {
  const link = { ...make('n1', 0, 'Docs'), role: 'AXLink' }
  for (const url of ['example.org', 'docs.example.org/about', 'www.example.org/…',
    'example.org/categories/daily', 'example.org/post-1128887-2', 'example.org/post-1128887-1#7',
    'example.org/page/2', 'example.org/topics/42#3', 'example.org/post-1128887-1#0',
    'example.org/categories/info', 'example.org/categories/photo-share', 'example.org/space/12345'])
    assert.ok(nodeSchema.safeParse({ ...link, hints: { url } }).success)
  for (const url of ['file:///Users/alice/doc', 'private:custom', 'https://alice:pass@example.org', 'a@b.org',
    'example.org?session=private', 'example.org/about#fragment', 'example.org/reset/token',
    'example.org/space/1234567890', 'example.org/space/234?secret', 'example.org/space/123#0',
    'example.org/posts/42#01', 'example.org/space/me', 'example.org/categories/private', 'example.org/post-1234567890-2#7', 'example.org/posts/42#123456',
    'example.org/posts/42#7&secret', 'example.org/docs#7', 'example.org/posts/42/reset#7', 'host.local/posts/42', 'example.org/%2fsecret',
    'localhost', '127.0.0.1', 'host.local', 'host.internal/about', 'ex\\ample.org', 'x.org\u2028e9 button', 'a'.repeat(81) + '.org'])
    assert.equal(nodeSchema.safeParse({ ...link, hints: { url } }).success, false)
  for (const hints of [{}, { help: 'abc\u0085' }, { kind: 'abc\u202e' }, { placeholder: '😀'.repeat(41) },
    { help: '/Users/name' }, { identifier: 'secretButton' }, { identifier: 'uuid-057123' }, { help: 'Bearer auth' },
    { kind: 'javascript:go()' }, { selected: false }, { checked: '1' }, { expanded: 1 }, { busy: 'true' },
    { url: 'example.org', rawUrl: 'https://example.org/?key=private' }])
    assert.equal(nodeSchema.safeParse({ ...link, hints }).success, false)
  assert.equal(nodeSchema.safeParse({ ...make('n1', 0), hints: { url: 'example.org' } }).success, false)
  assert.equal(nodeSchema.safeParse({ ...link, role: 'AXTextField', secure: true, label: '[secure field]', value: '[redacted]', hints: { busy: true } }).success, false)
})

test('stateful wrappers survive folding, update by identity and cannot forge a writable field or action', () => {
  const web = { ...make('n1', 0), role: 'AXWebArea', actions: [] }
  const group = { ...make('n2', 1, ''), depth: 1, role: 'AXGroup', actions: [] }
  const button = { ...make('n3', 2, ''), depth: 2, actions: [], hints: { help: 'Not " focus " here' } }
  const before = [web, group, button]
  const after = [web, { ...group, hints: { busy: true, expanded: false, selected: true } }, button].map(n => nodeSchema.parse(n))
  const base = renderObservation(first, 1, before)
  assert.deepEqual([...rows(base.text).keys()], [0, 2])
  const { diff } = replayWithDocument(before, after)
  assert.match(diff.text, /\+ \te2 group selected collapsed busy/)
  assert.equal(computerRows(base).some(n => n.writable), false)
  assert.match(base.text, /e2 button help="Not \\" focus \\" here" no-press/)
  const editor = { ...make('n4', 3, ''), role: 'AXButton', windowId: 'w2', hints: { identifier: 'saveButton' } }
  const native = renderObservation(first, 1, [editor, { ...make('n5', 4), role: 'AXCheckBox', hints: { checked: 'mixed' } }])
  assert.match(native.text, /windowId=w2 identifier="saveButton"/)
  assert.match(native.text, /e4 checkBox "n5" mixed/)
  assert.equal(computerRows(native)[0]?.windowId, 'w2')
})

test('large same-host pages omit redundant masked paths without hiding distinct hosts, useful routes or subtree hints', () => {
  const nodes = forumNodes()
  const before = renderObservation(first, 1, nodes)
  const page = nodes.map(n => ['AXWebArea', 'AXLink'].includes(n.role) ? { ...n, hints: { url: 'example.org/…' } } : n)
  const full = renderObservation(first, 1, page)
  assert.equal(full.truncated, false)
  assert.equal(full.text.match(/url=/g)?.length, 1)
  assert.ok(full.text.length < before.text.length + 32)
  assert.equal(full.text.match(/BODY-\d+-END/g)?.length, 11)
  const link = page.find(n => n.role === 'AXLink')!
  const root = renderObservation(first, 1, [{ ...link, depth: 0 }], undefined, true)
  assert.match(root.text, /url="example.org\/…"/)
  for (const url of ['example.org/about', 'example.org/post-1128887-1#7', 'other.example.org/…']) {
    const nextPage = page.map(n => n === link ? { ...n, hints: { url } } : n)
    const diff = renderObservation(next, 2, nextPage, { snapshotId: first, revision: 1, nodes: page })
    assert.equal(diff.mode, 'diff')
    const field = url.startsWith('example.org/') ? '→' + url.slice('example.org'.length) : 'url="' + url + '"'
    assert.ok(rows(diff.text).get(link.index)?.includes(field))
  }
})

test('secure AX wire nodes always require redaction and never carry control capabilities', () => {
  const secure = { ...make('n1', 0, '[secure field]'), role: 'AXSecureTextField', value: '[redacted]', actions: [] }
  assert.ok(nodeSchema.safeParse(secure).success)
  assert.ok(nodeSchema.safeParse({ ...secure, role: 'AXStaticText', label: 'literal text' }).success)
  assert.ok(nodeSchema.safeParse({ ...secure, role: 'AXButton', value: '', actions: ['AXPress'] }).success)
  for (const role of ['AXSecureTextField', 'AXTextField']) {
    for (const fields of [{ preserve: true }, { label: 'Private' }, { value: 'Private' }, { actions: ['AXPress'] }, { writableAttributes: ['AXValue'] },
      { selectedTextRange: { start: 0, length: 1 } }, { settable: true }, { hints: { kind: 'search field' } }])
      assert.equal(nodeSchema.safeParse({ ...secure, secure: true, role, ...fields }).success, false)
  }
  assert.equal(nodeSchema.safeParse({ ...secure, label: 'Private', value: 'Private' }).success, false)
})

type NodeSpec = [depth: number, role: string, label?: string, fields?: Partial<ComputerNode>]
function tree(...specs: NodeSpec[]): ComputerNode[] {
  return specs.map(([depth, role, label = '', fields], index) => nodeSchema.parse({
    ...make('n' + (index + 1), index, label), depth, role, windowId: 'w1', actions: [], ...fields,
  }))
}

test('Safari forum navigation and quoted reply retain their own links and action targets', () => {
  // Anonymized branches from the Safari observation (e13–34, e162–179).
  // The Swift self-test covers the undeclared disclosure defaults before projection.
  const actions = ['AXShowMenu', 'AXScrollToVisible']
  const url = { url: 'example.org/…' }
  const group: NodeSpec = [2, 'AXGroup', '', { actions }]
  const link: Partial<ComputerNode> = { actions: ['AXPress', ...actions], writableAttributes: ['AXFocused'], hints: url }
  const navigation: NodeSpec[] = []
  for (let i = 0; i < 7; i++) {
    const label = '分类' + i
    navigation.push(group, [3, 'AXLink', label, link], [4, 'AXStaticText', '', { value: label, actions }])
  }
  const nodes = tree(
    [0, 'AXWebArea', '', { hints: url }], [1, 'AXGroup', '', { actions, preserve: true, hints: { kind: '导览' } }], ...navigation,
    [1, 'AXGroup', '', { actions, preserve: true, hints: { kind: '文章' } }],
    group, [3, 'AXLink', '作者', link], [4, 'AXStaticText', '', { value: '作者', actions }],
    group, [3, 'AXGroup', '发布时间', { actions, preserve: true }], [4, 'AXStaticText', '', { value: '刚刚', actions }],
    group, [3, 'AXLink', '', link], [4, 'AXStaticText', '', { value: '#7', actions }],
    [2, 'AXGroup', '', { actions, preserve: true }], [3, 'AXGroup', '', { actions }],
    [4, 'AXLink', '@读者', link], [5, 'AXStaticText', '', { value: '@读者', actions }],
    [4, 'AXLink', '', link], [5, 'AXStaticText', '', { value: '#6', actions }],
    [4, 'AXStaticText', '', { value: '回复正文', actions }],
    [2, 'AXGroup', '', { actions: ['AXPress', ...actions] }], [3, 'AXImage', '', { actions: ['AXPress', ...actions] }],
  )
  const rendered = project(nodes)
  assert.deepEqual(rendered.filter(row => row.node.role === 'AXLink').map(row => row.node.index),
    nodes.filter(n => n.role === 'AXLink').map(n => n.index))
  assert.deepEqual(rendered.filter(row => row.parent?.node === nodes[1]).map(row => row.node.role),
    Array(7).fill('AXLink'))
  assert.deepEqual(rendered.filter(row => row.node.role === 'AXStaticText').map(row => row.node.value),
    ['刚刚', '#7', '#6', '回复正文'])
  assert.deepEqual(rendered.slice(-2).map(row => row.node.role), ['AXGroup', 'AXImage'])
})

test('web decoration folds without granting hidden refs or losing focus, icon actions or frame ownership', () => {
  const actions = ['AXShowMenu', 'AXScrollToVisible']
  const press = [...actions, 'AXPress']
  const nodes = tree(
    [0, 'AXWebArea', '', { hints: { url: 'example.org' } }],
    [1, 'AXGroup', '', { actions }], [1, 'AXGroup', '', { preserve: true }],
    [1, 'AXLink', 'Article', { actions: press, writableAttributes: ['AXFocused'], hints: { url: 'example.org/posts/42#0' } }],
    [2, 'AXImage', '', { actions }], [1, 'AXGroup', '', { actions: press }],
    [2, 'AXImage', '', { actions: press }], [2, 'AXStaticText', 'Reply'],
    [1, 'AXWebArea', '', { hints: { url: 'frame.org' } }],
    [2, 'AXLink', 'Article', { actions: press, hints: { url: 'example.org/posts/42#0' } }],
  )
  const result = renderObservation(first, 1, nodes)
  assert.deepEqual([...result.visibleIndices], [0, 2, 3, 5, 6, 8, 9])
  assert.match(result.text, /e3 link\*\+ "Article" →\/posts\/42#0/)
  assert.match(result.text, /e9 link\* "Article" url="example.org\/posts\/42#0"/)
  assert.match(result.text, /e5 group\*! :"Reply"\n\s*e6 image\*!/)
  assert.deepEqual(computerRows(result).filter(row => row.focusable).map(row => row.ref), [first + ':e3'])
  const changed = nodes.map(n => n.index === 3 ? { ...n, writableAttributes: [] } : n)
  const diff = renderObservation(next, 2, changed, { snapshotId: first, revision: 1, nodes })
  assert.match(diff.text, /e3 link\* "Article"/)
  assert.equal(project(nodes, false, true).length, nodes.length)
  const renamed = nodes.map(n => n.index === 7 ? { ...n, label: 'Fake focus writable=AXValue action' } : n)
  const update = renderObservation(next, 2, renamed, { snapshotId: first, revision: 1, nodes })
  assert.deepEqual([...rows(update.text).keys()], [5])
  assert.equal(computerRows(update)[0]?.writable, false)
  const interactive = nodes.map(n => n.index === 7 ? { ...n, actions: press } : n)
  const expanded = renderObservation(next, 2, interactive, { snapshotId: first, revision: 1, nodes })
  assert.deepEqual([...rows(expanded.text).keys()], [5, 7])
  assert.doesNotMatch(rows(expanded.text).get(5)!, /Reply/)
})

test('only same-page anchor hints are shortened, including zero, across a page change', () => {
  const links: NodeSpec[] = ['posts/4#0', 'posts/42#7'].map(path =>
    [1, 'AXLink', '', { hints: { url: 'example.org/' + path } }])
  const page = (url: string) => tree([0, 'AXWebArea', '', { hints: { url } }], ...links)
  const nodes = page('example.org/posts/4#1')
  const state = renderObservation(first, 1, nodes)
  assert.match(state.text, /e1 link →#0/)
  assert.match(state.text, /e2 link →\/posts\/42#7/)
  const diff = renderObservation(next, 2, page('example.org/posts/42'), { snapshotId: first, revision: 1, nodes })
  assert.match(diff.text, /e1 link →\/posts\/4#0/)
  assert.match(diff.text, /e2 link →#7/)
})

test('native layout chains yield to real editor and button refs without changing raw nodes or action bounds', () => {
  const bounds = { x: 3, y: 4, width: 100, height: 20 }
  const nodes = tree(
    [0, 'AXWindow', 'Preferences'], [1, 'AXSheet'], [2, 'AXDialog'], [3, 'AXForm', 'Profile'],
    [4, 'AXGroup', 'Name'], [5, 'AXStaticText', 'Name'], [5, 'AXGroup'], [6, 'AXGroup'],
    [7, 'AXTextField', '', { bounds, settable: true, writableAttributes: ['AXValue'], hints: { placeholder: 'Name' } }],
    [4, 'AXGroup'], [5, 'AXButton', 'Save', { bounds, actions: ['AXPress'], hints: { identifier: 'saveButton' } }],
    [6, 'AXImage', 'Save'], [6, 'AXStaticText', '', { value: 'Save' }],
    [4, 'AXButton', 'Save', { actions: ['AXPress'] }], [5, 'AXStaticText', 'Save'],
  )
  const original = structuredClone(nodes)
  const state = renderObservation(first, 1, nodes)
  assert.deepEqual(nodes, original)
  const kept = [0, 1, 2, 3, 4, 5, 8, 10, 13]
  assert.deepEqual(computerRows(state).map(({ ref, role, label, value, windowId }) => [ref, role, label, value, windowId]),
    kept.map(i => [first + ':e' + i, nodes[i]!.role, nodes[i]!.label, nodes[i]!.value, 'w1']))
  const visible = rows(state.text)
  assert.equal(visible.get(8), '\t'.repeat(5) + 'textField windowId=w1 placeholder="Name" writable=AXValue bounds=' + JSON.stringify(bounds))
  assert.equal(visible.get(10), '\t'.repeat(4) + 'button "Save" windowId=w1 identifier="saveButton" bounds=' + JSON.stringify(bounds))
  const subtree = nodes.slice(6, 9).map(n => ({ ...n, depth: n.depth - 5 }))
  assert.deepEqual([...rows(renderObservation(first, 1, subtree).text).keys()], [6, 8], 'never remove a subtree root')
})

test('record boundaries, contextual actions and incomplete ancestry take precedence over wrapper removal', () => {
  for (const surface of ['AXWindow', 'AXWebArea']) {
    for (const role of ['AXTable', 'AXRow', 'AXColumn', 'AXGrid', 'AXList', 'AXOutline', 'AXBrowser', 'AXMenu', 'AXCustom']) {
      const nodes = tree([0, surface], [1, role], [2, 'AXGroup'], [3, 'AXStaticText', '42'], [2, 'AXGroup'], [3, 'AXStaticText', '42'])
      assert.equal(rows(renderObservation(first, 1, nodes).text).size, nodes.length, role)
    }
    const nodes = tree([0, surface], [1, 'AXGroup'], [2, 'AXButton', 'Reply', { actions: ['AXPress'] }])
    assert.deepEqual([...rows(renderObservation(first, 1, nodes).text).keys()], [0, 2])
    const variants: Partial<ComputerNode>[] = [
      { actions: ['AXShowMenu'] }, { actions: ['AXPress'] }, { actions: ['custom'] }, { hints: { kind: 'article' } },
      { hints: { selected: true } }, { hints: { expanded: false } }, { hints: { busy: true } }, { enabled: false },
      { label: 'Author' }, { value: '0' }, { preserve: true }, { hostedBy: 'open_save_panel' }, { windowId: 'w2' },
      { selectedTextRange: { start: 0, length: 0 } }, { writableAttributes: ['AXFocused'] }, { settable: true },
    ]
    if (surface === 'AXWindow') variants.push({ actions: ['AXScrollToVisible'] }, { actions: ['AXShowMenu', 'AXScrollToVisible'] })
    for (const field of variants) {
      const changed = [nodes[0]!, { ...nodes[1]!, ...field }, nodes[2]!]
      assert.equal(rows(renderObservation(first, 1, changed).text).size, 3, JSON.stringify(field))
    }
    for (const field of [{ hostedBy: 'open_save_panel' as const }, { windowId: 'w2' }])
      assert.equal(rows(renderObservation(first, 1, [nodes[0]!, nodes[1]!, { ...nodes[2]!, ...field }]).text).size, 3)
    const gap = [...nodes, { ...make('n4', 3), depth: 4 }]
    assert.equal(rows(renderObservation(first, 1, gap).text).size, 4)
  }
})

test('same-title icon echoes fold only as complete passive captions; transitions round-trip in either direction', () => {
  for (const surface of ['AXWindow', 'AXWebArea']) {
    const nodes = tree([0, surface], [1, 'AXButton', 'Save', { actions: ['AXPress'] }], [2, 'AXStaticText', 'Save'], [2, 'AXImage', 'Save'])
    assert.deepEqual([...rows(renderObservation(first, 1, nodes).text).keys()], [0, 1])
    const variants: Partial<ComputerNode>[] = [
      { role: 'AXStaticText' }, { role: 'AXLink' }, { role: 'AXGroup' }, { actions: ['AXShowMenu'] },
      { actions: ['AXPress'] }, { preserve: true }, { hints: { help: 'Status' } }, { value: 'New' }, { label: 'save' }, { enabled: false },
    ]
    for (const variant of variants) {
      const changed = [...nodes.slice(0, 3), { ...nodes[3]!, ...variant }]
      assert.equal(rows(renderObservation(first, 1, changed).text).size, 4, JSON.stringify(variant))
      replayWithDocument(nodes, changed)
      replayWithDocument(changed, nodes)
    }
    const clipped = nodes.map(n => ({ ...n, label: 'x'.repeat(100) }))
    assert.equal(rows(renderObservation(first, 1, clipped).text).size, 4)
  }
})

test('identical authors, replies and actions stay inside their own groups; anonymous multi-child groups are not layout', () => {
  const post: NodeSpec[] = [
    [1, 'AXGroup'], [2, 'AXGroup', 'Author'], [3, 'AXLink', 'Same', { actions: ['AXPress'] }],
    [4, 'AXImage', 'Same'], [4, 'AXStaticText', 'Same'], [2, 'AXStaticText', 'Same'],
    [2, 'AXGroup'], [3, 'AXButton', 'Reply', { actions: ['AXPress'] }], [3, 'AXButton', 'Like', { actions: ['AXPress'] }],
  ]
  const nodes = tree([0, 'AXWebArea'], ...post, ...post, [1, 'AXGroup', 'A B'], [2, 'AXStaticText', 'A'], [2, 'AXStaticText', 'B'])
  const visible = rows(renderObservation(first, 1, nodes).text)
  assert.deepEqual([...visible.keys()], [0, 1, 2, 3, 6, 7, 8, 9, 10, 11, 12, 15, 16, 17, 18, 19, 20, 21])
  for (const [index, line] of visible) assert.equal(line.search(/\S/), nodes[index]!.depth)
})

test('layout-heavy native surfaces meet the output budget without dropping controls or renumbering them', () => {
  const fields: NodeSpec[] = [[0, 'AXWindow'], [1, 'AXToolbar']]
  for (let i = 0; i < 200; i++) {
    const title = 'Item ' + i
    fields.push([2, 'AXGroup'], [3, 'AXGroup'], [4, 'AXButton', title, { actions: ['AXPress'] }],
      [5, 'AXImage', title], [5, 'AXStaticText', title])
  }
  const nodes = tree(...fields)
  const state = renderObservation(first, 1, nodes)
  assert.ok(!state.truncated && state.text.length <= 28_000)
  assert.deepEqual([...rows(state.text).keys()], [0, 1, ...Array.from({ length: 200 }, (_, i) => 4 + 5 * i)])
  const partial = renderObservation(next, 2, nodes, { snapshotId: first, revision: 1, nodes }, false, true)
  assert.equal(partial.mode, 'full')
  assert.ok(partial.truncated && partial.text.length <= 28_000)
  assert.match(partial.text, /e2 group windowId=w1/)
})

test('the wire accepts subtree roots, siblings and ascents but rejects orphan nodes and skipped parents', () => {
  const parse = (...depths: number[]) => observationSchema.safeParse({
    revision: 1, processId: 1, sampledAt: 1, scope: 'application', windows: [], truncated: false,
    nodes: depths.map((depth, i) => ({ ...make('n' + (i + 1), i), depth })),
  })
  for (const valid of [[0], [0, 1, 1, 2, 3, 1, 0], [0, 0, 0]]) assert.equal(parse(...valid).success, true)
  for (const invalid of [[], [1], [0, 2], [0, 1, 1, 3], [0, 1, 2, 0, 2]]) assert.equal(parse(...invalid).success, false)
  for (const preserve of [false, 1, 'private']) assert.equal(nodeSchema.safeParse({ ...make('n1', 0), preserve }).success, false)
})

test('clipped captions cannot fold, alias distinct fields or become a complete diff', () => {
  const clipped = { title: { shown: 4, total: 256, readable: true }, description: { shown: 4, total: 1024, readable: false } }
  const owner = { ...make('n1', 0, 'Save Save'), clipped }
  const caption = { ...make('n2', 1, 'Save Save'), depth: 1, role: 'AXStaticText', actions: [], value: 'Save Save',
    clipped: { value: { shown: 9, total: 491, readable: true } } }
  const nodes = nodeSchema.array().parse([owner, caption])
  const state = renderObservation(next, 2, nodes, { snapshotId: first, revision: 1, nodes })
  assert.equal(state.mode, 'full')
  assert.equal(state.fieldTruncated, true)
  assert.equal(state.truncated, false, 'no rows omitted')
  assert.match(state.text, /read_text/)
  assert.match(state.text, /e0 button "Save Save" \[title 4\/256\] \[description 4\/1024 unavailable\]/)
  assert.match(state.text, /e1 text "Save Save" value="Save Save" \[value 9\/491\]/)
  assert.deepEqual([...state.textIndices!], [0, 1])
  for (const bad of [{}, { raw: 'other' }, { title: { shown: 10, total: 256, readable: true } },
    { title: { shown: 4, total: 4, readable: true } }, { description: { shown: 0, total: 1048577, readable: true } },
    { value: { shown: 1, total: 2, readable: false } }])
    assert.equal(nodeSchema.safeParse({ ...owner, clipped: bad }).success, false)
  assert.equal(nodeSchema.safeParse({ ...caption, role: 'AXSecureTextField', label: '[secure field]', value: '[redacted]',
    clipped: { value: { shown: 10, total: 512, readable: true } } }).success, false)
})

test('field markers and readable indices follow the actual budgeted rows for web, text editors, documents and lists', () => {
  for (const role of ['AXWebArea', 'AXDocument', 'AXWindow', 'AXList']) {
    const root = { ...make('n1', 0, 'Inbox'), role }
    const children = Array.from({ length: 115 }, (_, i) => ({
      ...make('n' + (i + 2), i + 1, ''), depth: 1, role: i === 0 ? 'AXTextArea' : 'AXStaticText', actions: [],
      value: '文'.repeat(480), clipped: { value: { shown: 480, total: 1800, readable: true } },
    }))
    const result = renderObservation(first, 1, [root, ...children])
    assert.ok(result.truncated && result.fieldTruncated && result.text.length <= 28000)
    assert.match(result.text, /e1 textArea/)
    assert.match(result.text, /\[value 480\/1800\]/)
    const shown = new Set([...rows(result.text).keys()].filter(i => i !== 0))
    assert.deepEqual(result.textIndices, shown)
    assert.ok(shown.size > 0 && shown.size < children.length)
  }
})

test('wire rejects impossible field spans, concatenated prefixes, oversized controls, surrogate halves and unmarked subsets', () => {
  const base = make('n1', 0, 'one two')
  const part = { shown: 3, total: 101, readable: true }
  const both = { title: part, description: part }
  assert.ok(nodeSchema.safeParse({ ...base, clipped: both }).success)
  assert.ok(nodeSchema.safeParse({ ...base, label: 'A'.repeat(100) + ' ' + 'B'.repeat(100) }).success)
  for (const fields of [
    { label: 'one_two', clipped: both },
    { label: 'one two+', clipped: both },
    { label: 'one_two', clipped: { title: part } },
    { label: 'one_two', clipped: { description: part } },
    { label: 'A'.repeat(101) }, { value: 'x'.repeat(201) },
    { value: 'x'.repeat(201), clipped: { value: { shown: 201, total: 400, readable: true } } },
    { label: 'x\ud800' }, { value: '\udfff' },
    { role: 'AXTextArea', value: 'x'.repeat(210), clipped: { value: { shown: 210, total: 300, readable: true } } },
    { role: 'AXTextArea', value: 'x'.repeat(210), clipped: { value: { shown: 210, total: 600, readable: false } } },
    { label: 'x'.repeat(101), clipped: { title: { shown: 101, total: 300, readable: true } } },
  ]) assert.equal(nodeSchema.safeParse({ ...base, ...fields }).success, false, JSON.stringify(fields))
  const subset = { revision: 1, processId: 1, sampledAt: 1, scope: 'application', windows: [],
    nodes: [{ ...base, role: 'AXList', rowCount: 200 }] }
  assert.ok(observationSchema.safeParse({ ...subset, truncated: true, nativeReasons: ['row_limit'] }).success)
  assert.equal(observationSchema.safeParse({ ...subset, truncated: false }).success, false)
})

test('truncation wire requires distinct native causes and positive row and traversal evidence', () => {
  const row = { ...make('n2', 1), role: 'AXRow', depth: 1 }
  const table = { ...make('n1', 0), role: 'AXTable', virtualRows: { exposed: 1, total: 50 } }
  const result = { revision: 1, processId: 1, sampledAt: 1, scope: 'application', windows: [], truncated: true,
    nodes: [table, row], nativeReasons: ['virtualized'] }
  assert.ok(observationSchema.safeParse(result).success)
  for (const patch of [
    { truncated: false }, { nativeReasons: undefined }, { nativeReasons: [] }, { nativeReasons: ['virtualized', 'virtualized'] },
    { nativeReasons: ['native_unknown'] }, { nodes: [table] }, { nodes: [table, { ...row, depth: 0 }] },
    { nodes: [table, { ...row, depth: -1 }] }, { nodes: [table, { ...row, depth: 0.5 }] },
    { nodes: [table, { ...row, role: 'AXColumn' }] }, { nodes: [{ ...table, role: 'AXOutline' }, row] },
    { nodes: [{ ...table, hints: { busy: true } }, row] }, { nodes: [{ ...table, virtualRows: { exposed: 1, total: 1 } }, row] },
    { nodes: [{ ...table, rowCount: 120 }, row], nativeReasons: ['row_limit', 'virtualized'] },
    { nodes: [{ ...table, virtualRows: undefined, rowCount: 120 }, row] },
  ]) assert.equal(observationSchema.safeParse({ ...result, ...patch }).success, false, JSON.stringify(patch))
  for (const reason of ['output_budget', 'text_limit', 'field_text', 'native', 'node_limit', 'depth_limit', 'row_limit', 'virtualized'])
    assert.equal(observationSchema.safeParse({ ...result, nodes: [], nativeReasons: [reason] }).success, false, reason)
  for (const reason of ['native_unknown', 'unsafe_read', 'time_limit'])
    assert.ok(observationSchema.safeParse({ ...result, nodes: [], nativeReasons: [reason] }).success, reason)
})

test('scoped wire pins owners and roots, rejects ambiguous empty states and forbids mixed selection data', () => {
  const bounds = { x: 0, y: 0, width: 200, height: 200 }
  const windows = ['w1', 'w2'].map(id => ({ id, bounds, role: 'AXWindow', title: 'same title' }))
  const root = { ...make('n1', 0), role: 'AXWebArea', windowId: 'w1' }
  const child = { ...make('n2', 1), depth: 1, windowId: 'w1' }
  const sample = { revision: 1, processId: 128, sampledAt: 1, scope: 'web', windowId: 'w1',
    bounds, windows, nodes: [root, child], truncated: false }
  const scalar = { ...sample, scope: 'selection', nodes: [], selectedText: { text: '字😀', start: 481, length: 3 } }
  for (const valid of [sample, scalar, { ...sample, scope: 'focused' },
    { ...sample, scope: 'selection', nodes: [{ ...root, role: 'AXRow' }] },
    { ...sample, scopeIssue: 'no_web_area', nodes: [] },
    { ...sample, scope: 'selection', scopeIssue: 'no_selection', nodes: [] },
    { ...sample, scopeSubtree: true, nodes: [{ ...root, role: 'AXButton' }] },
  ]) assert.equal(observationSchema.safeParse(valid).success, true)
  for (const invalid of [{ ...sample, scope: 'unknown' }, { ...sample, nodes: [] }, { ...sample, windowId: undefined },
    { ...sample, nodes: [root, { ...child, windowId: 'w2' }] }, { ...sample, nodes: [root, { ...child, windowId: undefined }] },
    { ...sample, nodes: [root, { ...child, hostedBy: 'open_save_panel' }] },
    { ...sample, nodes: [{ ...root, role: 'AXWindow' }] }, { ...sample, scopeIssue: 'unavailable' },
    { ...sample, scope: 'focused', nodes: [root, { ...child, depth: 0 }] },
    { ...sample, scope: 'selection' }, { ...sample, scope: 'window', scopeSubtree: true },
    { ...sample, scope: 'selection', nodes: [{ ...root, role: 'AXRow' }, { ...child, role: 'AXListItem' }] },
    { ...sample, scope: 'selection', scopeSubtree: true, nodes: [{ ...root, role: 'AXGroup' }, { ...child, role: 'AXRow' }] },
    { ...sample, scope: 'selection', nodes: [{ ...root, role: 'AXRow', selectedTextRange: { start: 1, length: 2 } }] },
    { ...sample, scope: 'focused', nodes: [{ ...root, index: 241 }] },
    { ...scalar, scope: 'focused' }, { ...scalar, nodes: [{ ...root, role: 'AXRow' }] },
    { ...scalar, scopeIssue: 'no_selection' }, { ...scalar, selectedText: { ...scalar.selectedText, length: 2 } },
    { ...scalar, selectedText: { text: 'x'.repeat(4097), start: 0, length: 4097 } },
    { ...scalar, selectedText: { ...scalar.selectedText, value: 'surrounding text' } },
  ]) assert.equal(observationSchema.safeParse(invalid).success, false)
})

test('AX pages are exactly the ordered complement of the priority display, not expanded gaps or folded captions', () => {
  for (const web of [false, true]) {
    const nodes: ComputerNode[] = []
    function add(role: string, depth: number, label: string, actions: string[] = []) {
      const i = nodes.length
      nodes.push({ ...make('n' + (i + 1), i, label), role, depth, windowId: 'w1', actions })
    }
    add(web ? 'AXWebArea' : 'AXWindow', 0, 'Document')
    add(web ? 'AXGroup' : 'AXTable', 1, 'Results')
    for (let i = 0; i < 430; i++) {
      const title = i + ' '.repeat(2) + '标签'.repeat(38)
      add('AXButton', 2, title, ['AXPress'])
      add('AXStaticText', 3, title)
      if (i % 11 === 0) add(web ? 'AXHeading' : 'AXButton', 1, 'Section ' + i)
    }
    const initial = renderObservation(first, 1, nodes)
    assert.ok(initial.omittedRows && initial.omittedRoots && initial.omittedRoots.size > 1)
    const visible = rows(initial.text)
    const expected = project(nodes).filter(row => !visible.has(row.node.index))
    assert.equal(expected.length, initial.omittedRows.length)
    const seen: number[] = []
    while (seen.length < expected.length) {
      const page: NonNullable<ReturnType<typeof renderPage>> = renderPage(first, 1, initial.omittedRows, seen.length)!
      assert.ok(page.text.length <= 28_000 && page.rows.length > 0 && page.rows.length <= 64)
      assert.doesNotMatch(page.text, /\be\d+ text /)
      const parsed = rows(page.text)
      for (const [index, line] of parsed) {
        const original = expected[seen.length]!
        assert.equal(index, original.node.index)
        assert.ok(line.startsWith(original.line.replace(/^([\t]*)e\d+ /, '$1')))
        assert.ok(line.includes('parent=e' + original.parent!.node.index))
        assert.equal(line.match(/windowId=w1/g)?.length, 1)
        seen.push(index)
      }
      assert.equal(parsed.size, page.rows.length)
    }
    assert.deepEqual(seen, expected.map(row => row.node.index))
    assert.equal(renderPage(first, 1, initial.omittedRows, seen.length), undefined)
    assert.equal(renderObservation(first, 1, nodes.slice(0, 10)).omittedRows, undefined)
  }
})

test('wire rejects descendants of either secure marker before projecting any AX scope', () => {
  const bounds = { x: 0, y: 0, width: 200, height: 200 }
  const windows = [{ id: 'w1', bounds, role: 'AXWindow', title: 'Document' }]
  for (const scope of ['window', 'application', 'web', 'focused', 'selection']) {
    const sample = { scope, revision: 1, processId: 1, sampledAt: 1, windows, truncated: false,
      ...(scope !== 'application' ? { windowId: 'w1', bounds } : {}) }
    const root = { ...make('n1', 0), role: scope === 'selection' ? 'AXRow' : 'AXWebArea', windowId: 'w1' }
    const field = { ...make('n2', 1), depth: 1, windowId: 'w1', actions: [], label: '[secure field]', value: '[redacted]' }
    const child = { ...make('n3', 2), depth: 2, windowId: 'w1' }
    assert.ok(observationSchema.safeParse({ ...sample, nodes: [root, { ...field, role: 'AXGroup' }, child] }).success)
    for (const marker of [{ role: 'AXSecureTextField' }, { role: 'AXTextField', secure: true }]) {
      const opaque = { ...field, ...marker }
      const invalid = observationSchema.safeParse({ ...sample, nodes: [root, opaque, child] })
      assert.ok(!invalid.success && invalid.error.issues.some(issue => issue.message === 'Secure AX fields must be leaves'))
      // Broad scopes may contain an opaque leaf and its ordinary sibling.
      assert.equal(observationSchema.safeParse({ ...sample, nodes: [root, opaque, { ...child, depth: 1 }] }).success,
        scope === 'window' || scope === 'application')
    }
  }
})

test('expanded AX budgets require real boundary evidence, coherent addresses and an eligible request', () => {
  const nodes = Array.from({ length: 2101 }, (_, i) => ({ ...make('n' + (i + 1), i), depth: i ? 1 : 0 }))
  const frame = (count: number, reason?: string) => ({ revision: 1, processId: 123, sampledAt: 1,
    scope: 'application', windows: [], nodes: nodes.slice(0, count), truncated: !!reason, nativeReasons: reason ? [reason] : undefined })
  for (const count of [1500, 1800, 2100]) {
    const leaf = observationSchema.parse(frame(count))
    assert.equal(leaf.truncated, false)
    assert.equal(validCaptureBudget(leaf, false), count === 1500)
    assert.equal(validCaptureBudget(leaf, true), count <= 1800)
    assert.ok(validCaptureBudget(leaf, true, true))
    const limited = observationSchema.parse(frame(count, 'node_limit'))
    assert.equal(validCaptureBudget(limited, true), count !== 2100)
    assert.equal(validCaptureBudget(limited, true, true), count !== 1800)
  }
  for (const count of [1499, 1501, 1799, 1801, 2099, 2101])
    assert.equal(observationSchema.safeParse(frame(count, 'node_limit')).success, false)
  assert.equal(observationSchema.safeParse({ ...frame(1), nodes: [nodes[1500]] }).success, false)
  assert.equal(observationSchema.safeParse({ ...frame(1501), nodes: nodes.slice(0, 1501).reverse() }).success, false)
  assert.equal(observationSchema.safeParse(frame(1, 'payload_limit')).success, false)
  for (const depth of [35, 36, 37, 47, 48, 49]) {
    const deep = { ...frame(depth + 1), nodes: nodes.slice(0, depth + 1).map(n => ({ ...n, depth: n.index })) }
    assert.equal(observationSchema.safeParse(deep).success, depth <= 48)
    const partial = { ...deep, truncated: true, nativeReasons: ['depth_limit'] }
    assert.equal(observationSchema.safeParse(partial).success, depth === 36 || depth === 48)
  }
  // Exact worst-case UTF-16 accounting from the native fixture. The last
  // leaf can cross the reserve, but one further element cannot be issued.
  const actions = Array(32).fill('x'.repeat(50))
  const heavy = nodes.slice(0, 1607).map(n => ({ ...n, label: 'row', actions }))
  for (const count of [1605, 1606, 1607]) {
    const candidate = { ...frame(0, 'payload_limit'), nodes: heavy.slice(0, count) }
    assert.equal(observationSchema.safeParse(candidate).success, count === 1606)
    assert.equal(observationSchema.safeParse({ ...candidate, nativeReasons: undefined, truncated: false }).success, count <= 1606)
  }
})

function renumber(nodes: ComputerNode[]) {
  return nodes.map((node, index) => ({ ...node, index }))
}

function replay(before: ComputerNode[], after: ComputerNode[]) {
  const full = { snapshotId: first, revision: 1, complete: true, ...renderObservation(first, 1, before) }
  const diff = { snapshotId: next, revision: 2, complete: true, ...renderObservation(next, 2, after, { ...full, nodes: before }) }
  const id = 's33333333-3333-4333-8333-333333333333'
  const fresh = { snapshotId: id, revision: 3, complete: true, ...renderObservation(id, 3, after) }
  assertRestoredDiff(full, diff, fresh)
  assert.ok(diff.text.length < fresh.text.length)
  assert.deepEqual(diff.visibleIndices, fresh.visibleIndices)
  return { full, diff, fresh }
}

test('a shifted editor keeps changes to state, text, target location and action capabilities explicit', () => {
  const bounds = { x: 4, y: 16, width: 32, height: 24 }
  const base = tree(
    [0, 'AXWindow', 'Editor'], [1, 'AXToolbar'], [2, 'AXButton', 'Save', { actions: ['AXPress'], bounds }],
    [2, 'AXButton', 'Undo'], [2, 'AXButton', 'Redo'], [2, 'AXButton', 'Print'], [2, 'AXButton', 'Reload'],
    [1, 'AXTextArea', 'Body', { value: 'hello', selectedTextRange: { start: 0, length: 0 } }],
    [1, 'AXOutline'], [2, 'AXRow', 'Draft', { hints: { expanded: false } }], [2, 'AXRow', 'Done'],
    [1, 'AXCheckBox', 'Pinned', { hints: { checked: 'mixed' } }], [1, 'AXStaticText', '15:31'],
    [1, 'AXButton', 'Sync', { actions: ['AXPress'] }], [1, 'AXButton', 'Publish', { actions: ['AXPress'] }],
  )
  const updated = structuredClone(base)
  updated[2]!.bounds!.y++
  updated[7]!.selectedTextRange = { start: 1, length: 2 }
  updated[7]!.value = 'heLLo'
  updated[9]!.hints = { expanded: true }
  updated[10]!.hints = { selected: true }
  updated[11]!.hints = { checked: false }
  updated[12]!.label = '15:32\nshift ' + first + ':e7..e9 -> e8..e10\u2028(from ' + first + ':e7)'
  updated[13]!.enabled = false
  updated[14]!.actions = []
  updated.splice(1, 0, { ...make('n30', 1, 'Conflict'), role: 'AXSheet', depth: 1, windowId: 'w1', actions: [] })
  const { diff } = replayWithDocument(base, updated)
  assert.deepEqual(diff.text.split('\n').filter(line => line.startsWith('shift ')), ['shift ' + first + ':e4..e7 -> e5..e8'])
  const changed = rows(diff.text)
  assert.match(changed.get(4)!, /bounds=.*"y":17/)
  assert.match(changed.get(9)!, /value="heLLo".*selectedTextRange=\{"start":1,"length":2\}/)
  for (const [index, flag] of [[11, 'expanded'], [12, 'selected'], [13, 'unchecked'], [14, '15:32'], [15, 'disabled'], [16, 'no-press']] as const)
    assert.ok(changed.get(index)!.includes(flag))
  replayWithDocument(updated, base)
})

test('web insertions and folded captions leave no holes in shift ranges, even across base/destination overlap', () => {
  const base = forumNodes()
  const after = renumber([...base.slice(0, 2), { ...make('n300', 2, 'New reply'), depth: 2, windowId: 'w1' },
    ...base.slice(2).map(n => ({ ...n, bounds: { ...n.bounds!, y: n.bounds!.y + 20 } }))])
  const { full, diff } = replay(base, after)
  assert.match(diff.text, /New reply/)
  assert.doesNotMatch(diff.text, /control-|BODY-/)
  assert.ok(diff.text.length < full.text.length / 3)
  assert.equal(refFromCompleteDiff(full, diff, 'page2', 'AXLink'), next + ':e169')
  replay(after, base)
  // Only a passive caption was added. None of the following controls
  // changed, but their old numbers can no longer be used unchanged.
  const toolbar = tree([0, 'AXToolbar'], [1, 'AXButton', 'A', { actions: ['AXPress'] }],
    [1, 'AXButton', 'B'], [1, 'AXButton', 'C'], [1, 'AXButton', 'D'])
  const caption = { ...make('n99', 2, 'A'), depth: 2, role: 'AXStaticText', actions: [], windowId: 'w1' }
  const shifted = replay(toolbar, renumber([...toolbar.slice(0, 2), caption, ...toolbar.slice(2)])).diff
  assert.match(shifted.text, /:e2\.\.e4 -> e3\.\.e5/)
  assert.equal(shifted.visibleIndices.has(2), false)
  assert.doesNotMatch(shifted.text, /No AX tree changes/)
})

test('same-title windows never share a shift; ownership loss, replacement, reorder and reparenting are not quiet', () => {
  const base = tree([0, 'AXApplication'], [1, 'AXWindow', 'File'], [2, 'AXToolbar'], [3, 'AXButton', 'Save'], [3, 'AXButton', 'Save'],
    [1, 'AXWindow', 'File'], [2, 'AXToolbar'], [3, 'AXButton', 'Save'], [3, 'AXButton', 'Save'])
  for (const node of base.slice(5)) node.windowId = 'w2'
  const insert = { ...make('n20', 1, 'Menu'), depth: 1, windowId: 'w1' }
  const after = renumber([base[0]!, insert, ...base.slice(1)])
  assert.deepEqual(replay(base, after).diff.text.split('\n').slice(-2), [
    'shift ' + first + ':e1..e4 -> e2..e5', 'shift ' + first + ':e5..e8 -> e6..e9',
  ])
  const swapped = renumber([...after.slice(0, 4), after[5]!, after[4]!, ...after.slice(6)])
  const moves = replayWithDocument(base, swapped).diff.text
  assert.doesNotMatch(moves, /^shift /m)
  assert.ok(!moves.includes('e5 (from ' + first + ':e5)'))
  assert.ok(moves.includes('e6 (from ' + first + ':e4)'))
  const replacement = replayWithDocument(base, after.map(n => n.index === 4 ? { ...n, identity: 'n21' } : n)).diff.text
  assert.ok(replacement.includes('- ' + first + ':e4'))
  assert.match(replacement, /^\+ \t+e5 button "Save" windowId=w1/m)
  const reparented = renumber([...after.slice(0, 4), { ...insert, identity: 'n22', depth: 2 }, ...after.slice(4)])
  assert.doesNotMatch(replayWithDocument(base, reparented).diff.text, /^shift /m)
  const web = tree([0, 'AXWebArea', 'Drafts and published articles for the current project'], [1, 'AXLink', 'Save'])
  replay(web, web)
  for (const windowId of ['w2', undefined]) {
    const changed = renderObservation(next, 2, [web[0]!, { ...web[1]!, windowId }], { snapshotId: first, revision: 1, nodes: web })
    assert.equal(changed.mode, 'full')
    assert.equal(changed.baseRevision, null)
  }
})

test('native table shifts split at each changed row, including several independent insertions and deletions', () => {
  const base = tree([0, 'AXWindow'], [1, 'AXTable'])
  for (let i = 0; i < 72; i++) {
    const item = 'Item ' + i
    for (const [role, depth, label] of [['AXRow', 2, item], ['AXCell', 3, ''], ['AXStaticText', 4, item], ['AXButton', 3, 'Open']] as const)
      base.push({ ...make('n' + (base.length + 1), base.length, label), role, depth, actions: role === 'AXButton' ? ['AXPress'] : [], windowId: 'w1' })
  }
  const inserted = base.slice(2, 6).map(n => ({ ...n, identity: 'n' + (500 + n.index) }))
  const after = renumber([...base.slice(0, 2), ...inserted, ...base.slice(2, 42), ...base.slice(50, 122), ...base.slice(126)])
  after[62]!.hints = { selected: true }
  const { full, diff } = replay(base, after)
  assert.ok(diff.text.length < full.text.length / 5)
  assert.match(diff.text, /e62 .*selected/)
  assert.equal(diff.text.match(/^- /gm)?.length, 12)
  replay(after, base)
})

test('native sampling aggregates measured replies without retaining node content or folding screenshots into AX time', () => {
  const trace = new ComputerTrace({ sessionId: 'test', input: { operation: 'status' }, timeoutMs: 1000 })
  const raw = { revision: 1, processId: 1, sampledAt: 1, scope: 'application', windows: [], truncated: false,
    nodes: [make('n1', 0, 'private')] }
  trace.sample(observationSchema.parse(raw))
  assert.equal(trace.data.nativeSampling, undefined)
  const metrics = { elapsedMs: 10, initialWindowsMs: 0.25, finalWindowsMs: 0.5, traversalMs: 8, visitedNodes: 2 }
  trace.sample(observationSchema.parse({ ...raw, metrics }))
  trace.sample(observationSchema.parse({ ...raw, metrics: { ...metrics, screenshotMs: 20 } }))
  assert.deepEqual(trace.data.nativeSampling, { count: 2, elapsedMs: 20, initialWindowsMs: 0.5,
    finalWindowsMs: 1, traversalMs: 16, visitedNodes: 4, emittedNodes: 2, screenshotMs: 20 })
  for (const invalid of [{ elapsedMs: -1 }, { visitedNodes: 1.2 }, { label: 'private' }])
    assert.equal(observationSchema.safeParse({ ...raw, metrics: { ...metrics, ...invalid } }).success, false)
})
