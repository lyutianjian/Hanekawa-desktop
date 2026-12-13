import assert from 'node:assert/strict'
import test from 'node:test'
import { findElements } from '../src/desktop/computer/find.js'
import { observationSchema, type ComputerNode, type ComputerObservation } from '../src/desktop/computer/nativeSchema.js'

function element(role: string, depth = 0, label = '', fields: Partial<ComputerNode> = {}) {
  return { role, label, depth, value: '', actions: role === 'AXButton' ? ['AXPress'] : [], settable: false,
    enabled: true, writableAttributes: [], windowId: 'w1', ...fields }
}

function sample(elements: ReturnType<typeof element>[], fields: Partial<ComputerObservation> = {}) {
  const bounds = { x: 0, y: 0, width: 400, height: 500 }
  return observationSchema.parse({ revision: 2, processId: 123, scope: 'window', sampledAt: 0, windowId: 'w1', bounds,
    windows: ['w1', 'w2'].map(id => ({ id, bounds, title: 'never searched', role: 'AXWindow' })),
    nodes: elements.map((node, index) => ({ ...node, index, identity: 'n' + (index + 1) })), truncated: false, ...fields })
}

test('find ranks exact, prefix and interior matches stably without merging ambiguous native controls or folded captions', () => {
  const data = sample([
    element('AXWindow', 0, 'Settings'),
    element('AXButton', 1, 'My Save'),
    element('AXButton', 1, 'Save as'),
    element('AXStaticText', 1, 'Save'),
    element('AXButton', 1, 'SAVE'),
    element('AXStaticText', 2, 'SAVE'),
    element('AXButton', 1, 'Save'),
    element('AXButton', 1, 'Save', { enabled: false }),
    element('AXSearchField', 1, '', { hints: { placeholder: 'Save' } }),
  ])
  const lookup = findElements(data, ' save ')
  assert.deepEqual([...lookup.visible!], [4, 6, 3, 7, 8, 2, 1])
  assert.deepEqual(lookup.result.find, { status: 'matched', matched: 7, shown: 7 })
  assert.match(lookup.result.text, /e7 button "Save".* disabled/)
  assert.deepEqual([...findElements(data, 'SAVE', 'AXButton').visible!], [4, 6, 7, 2, 1])
  assert.deepEqual([...findElements(data, undefined, 'AXButton').visible!], [1, 2, 4, 6, 7])
  assert.deepEqual(findElements(data, 'never searched').result.find, { status: 'no_match', matched: 0, shown: 0 })
})

test('literal Unicode fields, grapheme boundaries, escaped row separators and clipped gaps are not regexes or synthetic text', () => {
  const data = sample([
    element('AXTextArea', 0, 'Ｆｉｌｅ  １', { value: 'Café\n\t中文 😀 👨‍👩‍👧 ²' }),
    element('AXTextField', 0, '', { hints: { placeholder: 'Account' } }),
    element('AXButton', 0, '.*\u2028e90'),
    element('AXButton', 0, 'left right', { clipped: { title: { shown: 4, total: 260, readable: true } } }),
  ])
  for (const query of ['File 1', 'CAFE\u0301 中文', '😀', '👨‍👩‍👧']) assert.deepEqual([...findElements(data, query).visible!], [0])
  assert.deepEqual([...findElements(data, 'Account').visible!], [1])
  assert.deepEqual([...findElements(data, '.*').visible!], [2])
  assert.doesNotMatch(findElements(data, '.*').result.text, /\u2028/)
  assert.deepEqual([...findElements(data, 'right').visible!], [3])
  for (const query of ['left right', 'file 1 café', 'cafe', '👨', '2', 'press', 'AXButton', 'account.*', 'e0', 'n1']) {
    const { result } = findElements(data, query)
    assert.deepEqual(result.find, { status: 'incomplete', matched: 0, shown: 0 }, query)
    assert.deepEqual(result.truncationReasons, ['text_limit'])
  }
})

test('table and web context use real owners, not the preceding flattened row, frame or selection', () => {
  const table = sample([
    element('AXTable', 0, 'Purchases'), element('AXRow', 1, 'Other customer'), element('AXCell', 2, 'Private'),
    element('AXRow', 1, 'Order 23'), element('AXCell', 2), element('AXStaticText', 3, 'Basket'),
    element('AXCell', 2), element('AXButton', 3, 'Remove'), element('AXCell', 2, '35 USD'),
    element('AXRow', 1, 'Other row'),
  ])
  const match = findElements(table, 'remove')
  assert.deepEqual([...match.visible!], [7])
  assert.match(match.result.text, /row "Order 23" > cell; before: text "Basket"; after: cell "35 USD"/)
  assert.doesNotMatch(match.result.text, /Other|Private|e[1456789] (?:cell|row|text)/)

  const page = sample([
    element('AXWebArea', 0, 'Forum'), element('AXGroup', 1, 'Pagination'),
    element('AXLink', 2, '1'), element('AXLink', 2, '2'), element('AXLink', 2, '下一页'),
    element('AXWebArea', 2, 'another frame'), element('AXGroup', 1, 'unrelated'), element('AXWebArea', 0, 'second root'),
  ], { scope: 'web' })
  const web = findElements(page, '下一页')
  assert.match(web.result.text, /webArea "Forum" > group "Pagination"; before: link "1", link "2"/)
  assert.doesNotMatch(web.result.text, /another frame|unrelated|second root/)
  const selection = sample([element('AXRow', 0, 'A'), element('AXRow', 0, 'B')], { scope: 'selection' })
  assert.doesNotMatch(findElements(selection, 'A').result.text, /"B"/)
})

test('find omits unsafe fields and targets before matching, counting and showing context', () => {
  const data = sample([
    element('AXGroup', 0, 'Main'),
    element('AXTextField', 1, 'https://host.org/?sig=needle'),
    element('AXButton', 1, 'Go'),
    element('AXButton', 1, 'token:needle'),
    element('AXLink', 1, 'Help', { hints: { url: 'needle.org/docs' } }),
    element('AXSecureTextField', 1, '[secure field]', { value: '[redacted]', secure: true }),
    element('AXButton', 1, 'needle'),
    element('AXGroup', 1, 'Foreign', { windowId: 'w2' }),
    element('AXButton', 2, 'needle'),
    element('AXButton', 1, 'needle', { hostedBy: 'open_save_panel' }),
    element('AXButton', 1, 'needle', { clipped: { title: { shown: 6, total: 101, readable: false } } }),
  ])
  // A secure parent is now rejected at the wire boundary. Also exercise
  // find's independent protection against malformed in-memory trees.
  data.nodes[6]!.depth = 2
  assert.equal(observationSchema.safeParse(data).success, false)
  for (const query of ['needle', 'secure field', 'redacted', 'host.org', 'Foreign']) {
    const result = findElements(data, query).result
    assert.deepEqual(result.find, { status: 'incomplete', matched: 0, shown: 0 })
    assert.deepEqual(result.truncationReasons, ['unsafe_read', 'text_limit'])
  }
  const buttons = findElements(data, undefined, 'AXButton')
  assert.deepEqual([...buttons.visible!], [2])
  assert.doesNotMatch(buttons.result.text, /needle|secure|token|Foreign/)
})

test('partial, virtualized, loading and unavailable observations never prove absence', () => {
  const data = sample([element('AXList', 0, 'Tasks', { virtualRows: { exposed: 1, total: 900 } }), element('AXRow', 1, 'Now')],
    { truncated: true, nativeReasons: ['virtualized', 'native_unknown'] })
  const result = findElements(data, 'Later').result
  assert.equal(result.complete, false)
  assert.equal(result.find.status, 'incomplete')
  assert.deepEqual(result.truncationReasons, data.nativeReasons)
  assert.match(result.nextRead!, /virtualized/)
  const partial = findElements(data, 'Now')
  assert.deepEqual([...partial.visible!], [1])
  assert.equal(partial.result.complete, false)
  for (const input of [
    sample([element('AXWebArea', 0, 'Loading', { hints: { busy: true } })]),
    sample([], { scope: 'web', scopeIssue: 'no_web_area' }),
    sample([], { scope: 'selection', selectedText: { start: 1, length: 6, text: 'secret' } }),
    sample([], { truncated: true, nativeReasons: ['time_limit'] }),
  ]) {
    const output = findElements(input, 'secret')
    assert.equal(output.result.find.status, 'unavailable')
    assert.equal(output.visible, undefined)
    assert.equal(output.result.complete, false)
    assert.doesNotMatch(JSON.stringify(output.result), /secret/)
  }
})

test('find limits repeated and heavily escaped results to intact JSON-safe blocks', () => {
  const many = sample(Array.from({ length: 1500 }, (_, i) => element('AXButton', 0, 'Match ' + i)))
  const repeated = findElements(many, 'match')
  assert.deepEqual(repeated.result.find, { status: 'matched', matched: 1500, shown: 12 })
  assert.deepEqual(repeated.result.truncationReasons, ['output_budget'])
  assert.equal(repeated.visible?.has(12), false)
  const escaped = sample(Array.from({ length: 50 }, () => element('AXTextArea', 0, 'Match', { value: '\u0001'.repeat(480) })))
  const output = findElements(escaped, 'match')
  assert.ok(JSON.stringify(output.result).length <= 15_000)
  assert.ok(output.visible!.size > 0 && output.visible!.size < 12)
  assert.equal(output.visible!.size, output.result.text.match(/^e\d+ /gm)?.length)
})

test('find suppresses credential fields, width variants and protected descendants without hiding ordinary settings', () => {
  const data = sample([
    element('AXGroup', 0, 'Account'),
    element('AXTextField', 1, 'Password', { value: 'needleA' }),
    element('AXButton', 1, 'Change password'),
    element('AXTextField', 1, 'ＡＰＩ Ｋｅｙ', { value: 'needleB' }),
    element('AXGroup', 1, 'ｔｏｋｅｎ＝needleC'), element('AXButton', 2, 'needleD'),
    element('AXGroup', 1, 'Access token'), element('AXStaticText', 2, 'needleE'),
    element('AXTextArea', 1, 'Notes', { value: 'The password manager is enabled' }),
    element('AXGroup', 1, '密码：'), element('AXButton', 2, 'needleF'),
    element('AXTextField', 1, '账号', { value: 'Test user' }),
    element('AXStaticText', 1, '', { value: 'ｔｏｋｅｎ=needleG' }),
  ])
  for (const query of ['needle', 'needleD', 'ｔｏｋｅｎ', 'API key']) {
    const { result, visible } = findElements(data, query)
    assert.deepEqual(result.find, { status: 'incomplete', matched: 0, shown: 0 })
    assert.equal(visible!.size, 0)
  }
  const output = findElements(data, 'password')
  assert.deepEqual([...output.visible!], [2, 8])
  assert.doesNotMatch(output.result.text, /needle/)
  assert.deepEqual([...findElements(data, undefined, 'AXTextField').visible!], [11])
  assert.deepEqual([...findElements(data, 'Test user').visible!], [11])
})

test('a busy subtree does not erase stable web or native controls, but never proves absence or supplies refs', () => {
  for (const busy of [
    element('AXWebArea', 1, 'Busy frame', { hints: { busy: true } }),
    element('AXGroup', 1, 'Background sync', { hints: { busy: true } }),
    element('AXBusyIndicator', 1, 'Working', { value: '1' }),
    element('AXProgressIndicator', 1, 'Progress', { value: '0.4' }),
  ]) {
    const data = sample([element('AXWebArea'), element('AXButton', 1, 'Save'), busy, element('AXButton', 2, 'Save unsynced')])
    const output = findElements(data, 'save')
    assert.deepEqual(output.result.find, { status: 'matched', matched: 1, shown: 1, pending: true })
    assert.equal(output.result.complete, false)
    assert.equal(output.result.truncated, false)
    assert.deepEqual([...output.visible!], [1])
    assert.doesNotMatch(output.result.text, /unsynced|Background sync|Busy frame/)
    assert.equal(findElements(data, 'missing').result.find.status, 'incomplete')
    assert.match(output.result.nextRead!, /Wait/)
  }
  const settled = sample([element('AXWindow'), element('AXBusyIndicator', 1, '', { value: '0' }),
    element('AXProgressIndicator', 1, '', { value: '1' })])
  assert.equal(findElements(settled, 'missing').result.find.status, 'no_match')
})

test('duplicate application hits carry explicit ownership even under identically named web roots', () => {
  const data = sample(['w1', 'w2'].flatMap(windowId => [
    element('AXWebArea', 0, 'Documents', { windowId }), element('AXButton', 1, 'Save', { windowId }),
  ]), { scope: 'application', windowId: undefined, bounds: undefined })
  const output = findElements(data, 'Save')
  assert.deepEqual(output.result.find, { status: 'matched', matched: 2, shown: 2, owners: { e1: 'w1', e3: 'w2' } })
  assert.match(output.result.text, /e1 button "Save" windowId=w1/)
  assert.match(output.result.text, /e3 button "Save" windowId=w2/)
})

test('find screens every public control hint before role-only queries, context extraction and narrow matching', () => {
  const data = sample([
    element('AXGroup', 0, 'Tools'),
    element('AXButton', 1, '', { hints: { help: 'ｔｏｋｅｎ＝needleA' } }),
    element('AXButton', 1, 'Save'),
    element('AXTextField', 1, '', { hints: { placeholder: 'ｈｔｔｐｓ：／／site.org／needleB' } }),
    element('AXGroup', 1, '', { hints: { kind: 'Ｐａｓｓｗｏｒｄ' } }),
    element('AXButton', 2, 'needleC'),
    element('AXTextField', 1, '', { hints: { identifier: 'pinField' }, value: 'needleD' }),
  ], { scope: 'focused' })
  assert.deepEqual([...findElements(data, 'needle').visible!], [])
  const safe = findElements(data, undefined, 'AXButton')
  assert.deepEqual([...safe.visible!], [2])
  assert.doesNotMatch(safe.result.text, /needle|ｔｏｋｅｎ|ｈｔｔｐｓ/)
})

test('a credential caption protects only its adjacent nameless input, not unrelated labels, prose or later controls', () => {
  const data = sample([
    element('AXGroup', 0, 'Account'),
    element('AXStaticText', 1, 'API Key:'), element('AXTextField', 1, '', { value: 'needleA' }),
    element('AXButton', 1, 'Save'), element('AXTextField', 1, '', { value: 'visibleA' }),
    element('AXStaticText', 1, 'Password manager is enabled'), element('AXTextField', 1, '', { value: 'visibleB' }),
    element('AXStaticText', 1, '', { value: 'Password' }), element('AXTextField', 1, 'Name', { value: 'visibleC' }),
    element('AXStaticText', 1, '', { value: 'ＡＰＩ Ｋｅｙ：' }), element('AXTextArea', 1, '', { value: 'needleB' }),
    element('AXGroup', 1, 'Form'), element('AXStaticText', 2, 'API Key:'), element('AXTextField', 1, '', { value: 'visibleD' }),
  ])
  assert.equal(findElements(data, 'needle').visible!.size, 0)
  assert.deepEqual([...findElements(data, 'visible').visible!], [4, 6, 8, 13])
  assert.doesNotMatch(findElements(data, 'Save').result.text, /needle/)
})
