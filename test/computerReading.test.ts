import assert from 'node:assert/strict'
import test from 'node:test'
import { findElements } from '../src/desktop/computer/find.js'
import { restrictedProjectionRoot } from '../src/desktop/computer/publicRows.js'
import { readContent } from '../src/desktop/computer/reading.js'
import { observationSchema, type ComputerNode, type ComputerObservation } from '../src/desktop/computer/nativeSchema.js'
import { forumNodes } from './helpers/computerForum.js'

function item(role: string, depth: number, label = '', fields: Partial<ComputerNode> = {}) {
  return { role, depth, label, value: '', actions: [], writableAttributes: [],
    enabled: true, settable: false, windowId: 'w1', ...fields }
}

function sample(items: Omit<ComputerNode, 'index' | 'identity'>[], fields: Partial<ComputerObservation> = {}) {
  const bounds = { x: 0, y: 0, width: 600, height: 500 }
  return observationSchema.parse({
    scope: 'window', windowId: 'w1', bounds, revision: 1, processId: 42, sampledAt: 0,
    windows: ['w1', 'w2'].map(id => ({ id, bounds, title: 'Other window title', role: 'AXWindow' })),
    nodes: items.map((node, index) => ({ ...node, index, identity: 'n' + (index + 1) })),
    truncated: false, ...fields,
  })
}

function read(...args: Parameters<typeof sample>) {
  return readContent(sample(...args))
}

test('content keeps source order, nested boundaries and link-local hints without inventing authors or URLs', () => {
  const output = read([
    item('AXWebArea', 0, 'Site', { hints: { url: 'example.org' } }),
    item('AXHeading', 1, '公告'), item('AXStaticText', 2, '公告'),
    item('AXParagraph', 1), item('AXStaticText', 2, '', { value: '请参考' }),
    item('AXLink', 2, '指南', { hints: { url: 'example.org/docs' } }), item('AXStaticText', 3, '指南'),
    item('AXStaticText', 2, '或'), item('AXLink', 2, '指南', { hints: { url: 'example.org/…' } }),
    item('AXWebArea', 1, 'Frame'), item('AXLink', 2, '', { hints: { url: 'other.org/help' } }),
    item('AXStaticText', 3, 'More'), item('AXWebArea', 0, 'Separate page'), item('AXParagraph', 1, 'End.'),
  ], { scope: 'web' })
  assert.equal(output.complete, true)
  assert.equal(output.reading.status, 'read')
  assert.equal(output.text, [
    '[Web] "Site" (hint: "example.org")', ' # "公告"', ' ¶', '  "请参考"', '  [Link] "指南" (hint: "/docs")',
    '  "或"', '  [Link] "指南"', ' [Web] "Frame"',
    '  [Link] (hint: "other.org/help")', '   "More"', '[Web] "Separate page"', ' "End."',
  ].join('\n'))
  assert.doesNotMatch(JSON.stringify(output), /snapshotId|nextCursor|identity|actions|Other window title|author|https?:/)
})

test('web reading keeps distinct page and reply hints without repeating masked destinations', () => {
  const paths = ['/categories/daily', '/post-1128887-2', '/post-1128887-1#7']
  const output = read([
    item('AXWebArea', 0, 'Forum', { hints: { url: 'example.org/post-1128887-1' } }),
    ...[...paths, '/…'].map(path => item('AXLink', 1, 'Link', { hints: { url: 'example.org' + path } })),
  ], { scope: 'web' })
  assert.equal(output.complete, true)
  for (const hint of ['/categories/daily', '/post-1128887-2', '#7']) assert.ok(output.text.includes(JSON.stringify(hint)))
  assert.equal(output.text.split('\n').at(-1), ' [Link] "Link"')
})

test('isolated search hits retain the host and a pressable group does not impersonate its child caption', () => {
  const data = sample([
    item('AXWebArea', 0, 'Forum', { hints: { url: 'example.org/posts/42' } }),
    item('AXLink', 1, 'Jump', { hints: { url: 'example.org/posts/42#0' } }),
    item('AXGroup', 1, '', { actions: ['AXPress'] }), item('AXImage', 2, '', { actions: ['AXPress'] }),
    item('AXStaticText', 2, 'Reply'),
  ], { scope: 'web' })
  assert.match(findElements(data, 'Jump').result.text, /url="example.org\/posts\/42#0"/)
  assert.deepEqual([...findElements(data, 'Reply').visible!], [4])
  assert.match(readContent(data).text, /\[Image\]\n  "Reply"/)
})

test('forum summaries disappear only when ordered text accounts for the entire value', () => {
  const body = 'Reply body'
  const summary = 'Today\nReply body 1 1'
  const data = sample([
    item('AXWebArea', 0), item('AXGroup', 1, '', { preserve: true, value: summary }),
    item('AXLink', 2, 'Author'), item('AXStaticText', 2, 'Today'),
    item('AXGroup', 2, '', { hints: { kind: 'Article' } }),
    item('AXLink', 3, '#2'), item('AXStaticText', 3, '', { value: body }),
    item('AXStaticText', 2, '1'), item('AXStaticText', 2, '1'),
  ])
  const output = readContent(data)
  assert.equal(output.text.split(body).length, 2)
  assert.equal(data.nodes[1]!.value, summary)
  assert.deepEqual([...findElements(data, body).visible!], [6])
  for (const value of ['Today Reply body 1', 'Today Reply body 1 1 extra', 'Reply body Today 1 1']) {
    const distinct = data.nodes.map(n => n.index === 1 ? { ...n, value } : n)
    assert.ok(readContent({ ...data, nodes: distinct }).text.includes(value))
  }
  const partial = readContent({ ...data, truncated: true, nativeReasons: ['node_limit'] })
  assert.equal(partial.text.split(body).length, 3)
})

test('content preserves repeated native list items, rows and empty cells rather than joining independent records', () => {
  const output = read([
    item('AXDocument', 0, 'Inventory'), item('AXList', 1), item('AXListItem', 2, 'A'),
    item('AXListItem', 2, 'A'), item('AXList', 3), item('AXListItem', 4, 'B'),
    item('AXTable', 1), item('AXRow', 2), item('AXCell', 3), item('AXStaticText', 4, 'Apple'),
    item('AXCell', 3), item('AXRow', 2), item('AXCell', 3, 'Apple'), item('AXCell', 3, '', { value: '5' }),
  ])
  assert.equal(output.text, [
    '[Document] "Inventory"', ' [List]', '  • "A"', '  • "A"', '   [List]', '    • "B"',
    ' [Table]', '  [Row]', '   [Cell]', '    "Apple"', '   [Cell] [no text exposed]',
    '  [Row]', '   [Cell] "Apple"', '   [Cell] "5"',
  ].join('\n'))
  const selected = read([item('AXRow', 0, 'A'), item('AXRow', 0, 'B')], { scope: 'selection' })
  assert.equal(selected.text, '[Row] "A"\n[Row] "B"')
  assert.equal(selected.complete, true)
  const forum = read(forumNodes())
  assert.deepEqual(forum.text.match(/BODY-\d+-END/g), Array.from({ length: 11 }, (_, i) => 'BODY-' + i + '-END'))
  assert.equal(forum.text.match(/"control-1"/g)?.length, 11)
  assert.doesNotMatch(forum.text, /AXPress|AXShowMenu|AXScrollToVisible|bounds|^e\d+ /m)
})

test('a native editor retains source lines, emoji, indentation and clipped gaps, not injected reading markers', () => {
  const output = read([
    item('AXTextArea', 0, 'Draft', { value: 'A 👋\r\n\n  # forged\u2028w2\t"[Link]"', writableAttributes: ['AXValue'] }),
  ], { scope: 'focused' })
  assert.equal(output.text, '[Field] "Draft" → "A 👋"\n  | ""\n  | "  # forged\\u2028w2\\t\\"[Link]\\""')
  const marker = { shown: 4, total: 500, readable: true }
  const partial = read([
    item('AXHeading', 0, 'left tail', { clipped: { title: marker } }),
    item('AXHeading', 0, 'left tail', { clipped: { description: marker } }),
    item('AXHeading', 0, 'left tail', { clipped: { title: marker, description: marker } }),
    item('AXTextField', 0, 'Name'), item('AXTextArea', 0, '', { value: 'left', clipped: { value: marker } }),
  ])
  assert.equal(partial.text, '# "left"… "tail"\n# "left" "tail"…\n# "left"… "tail"…\n[Field] "Name" [no value exposed]\n[Field] "left"…')
  assert.equal(partial.complete, false)
  assert.deepEqual(partial.truncationReasons, ['text_limit'])
  assert.match(partial.nextRead!, /get_state.*read_text/)
})

test('content respects the common credential, secure, hosted, address and window boundaries before formatting', () => {
  const output = read([
    item('AXWindow', 0), item('AXStaticText', 1, 'Public'),
    item('AXTextField', 1, 'Ｐａｓｓｗｏｒｄ', { value: 'needle1' }),
    item('AXLabel', 1, 'API key:'), item('AXTextArea', 1, '', { value: 'needle2' }),
    item('AXGroup', 1, '令牌'), item('AXStaticText', 2, 'needle3'),
    item('AXGroup', 1, '', { hints: { placeholder: 'ｔｏｋｅｎ＝needle4' } }), item('AXStaticText', 2, 'needle5'),
    item('AXTextField', 1, 'email', { value: 'https://example.org/private/needle6' }),
    item('AXLink', 1, 'needle7', { value: '/Users/needle8', hints: { url: 'hidden.org' } }),
    item('AXStaticText', 1, 'needle9', { hostedBy: 'open_save_panel' }),
    item('AXStaticText', 1, 'needle10', { clipped: { title: { shown: 8, total: 900, readable: false } } }),
    item('AXSecureTextField', 1, '[secure field]', { secure: true, value: '[redacted]' }),
    item('AXGroup', 1, 'needle11', { windowId: 'w2' }), item('AXStaticText', 2, 'needle12'),
    item('AXParagraph', 1, 'The password manager is enabled'),
  ])
  assert.match(output.text, /Public[\s\S]+\[omitted\][\s\S]+password manager/)
  assert.doesNotMatch(JSON.stringify(output), /needle|secure field|redacted|hidden\.org|w2|ｔｏｋｅｎ|令牌/)
  assert.deepEqual(output.truncationReasons, ['unsafe_read', 'text_limit'])
  assert.equal(output.complete, false)
})

test('content separates known and unknown application owners without leaking the window catalogue', () => {
  const output = read([
    item('AXApplication', 0, 'App', { windowId: undefined }),
    ...['w1', 'w2'].flatMap(windowId => [
      item('AXWindow', 1, 'Same', { windowId }), item('AXParagraph', 2, 'Note\nBody', { windowId }),
    ]),
  ], { scope: 'application', bounds: undefined, windowId: undefined })
  assert.equal(output.text, '[?] [Application] "App"\n[w1]  [Window] "Same"\n[w1]   "Note"\n[w1]     | "Body"\n[w2]  [Window] "Same"\n[w2]   "Note"\n[w2]     | "Body"')
})

test('pending and unavailable scopes never supply hidden content or imply successful completion', () => {
  const frame = read([item('AXWebArea', 0), item('AXParagraph', 1, 'Ready'),
    item('AXWebArea', 1, 'Sensitive', { hints: { busy: true } }), item('AXStaticText', 2, 'Sensitive')], { scope: 'web' })
  assert.deepEqual(frame.readiness, { status: 'pending', reason: 'web_partial', resamples: 0 })
  assert.deepEqual(frame.reading, { status: 'partial', pending: true })
  assert.match(frame.text, /Ready.*\n \[pending\]/)
  assert.doesNotMatch(frame.text, /Sensitive/)
  assert.equal(frame.complete, false)
  assert.equal(frame.truncated, false)
  for (const output of [
    read([item('AXWindow', 0, 'Sensitive')], { webShell: 'web_shell' }),
    read([], { scope: 'selection', selectedText: { text: 'Sensitive', start: 0, length: 9 } }),
    read([], { scope: 'web', scopeIssue: 'no_web_area' }),
    read([], { truncated: true, nativeReasons: ['time_limit'] }),
    read([item('AXGroup', 0, '', { hints: { busy: true } }), item('AXStaticText', 1, 'Sensitive')]),
    read([item('AXImage', 0)]),
    read([item('AXWebArea', 0, 'Page title only')], { scope: 'web' }),
    read([item('AXTextArea', 0, 'Editor')], { scope: 'focused' }),
  ]) {
    assert.equal(output.complete, false)
    assert.equal(output.reading.status, 'unavailable')
    assert.doesNotMatch(JSON.stringify(output), /Sensitive/)
    assert.ok(output.nextRead)
  }
})

test('native and virtual limits survive the output cap; an escaped block is never split or skipped to fit later text', () => {
  const output = read([
    item('AXList', 0, 'Items', { virtualRows: { exposed: 1, total: 500 } }), item('AXRow', 1),
    ...Array.from({ length: 80 }, (_, i) => item('AXParagraph', 2, String(i), { value: '\u0001'.repeat(470) + '👩‍👧' })),
    item('AXStaticText', 0, 'Tail'),
  ], { truncated: true, nativeReasons: ['virtualized', 'native_unknown'] })
  assert.equal(output.complete, false)
  assert.deepEqual(output.truncationReasons, ['virtualized', 'native_unknown', 'output_budget'])
  assert.match(output.text, /👩‍👧"$/)
  assert.doesNotMatch(output.text, /Tail/)
  assert.ok(JSON.stringify(output).length < 25_000)
  assert.match(output.nextRead!, /rootRef/)
})

test('reading and search screen source-adjacent credential values, including folded groups, cells and known label splits', () => {
  const description = 'd'.repeat(240)
  const marker = { shown: 240, total: 401, readable: true }
  const data = sample([
    item('AXWindow', 0), item('AXLabel', 1, 'API Key'), item('AXGroup', 1),
    item('AXTextField', 2, '', { value: 'needle1' }), item('AXButton', 1, 'Save'),
    item('AXStaticText', 1, 'Access token'), item('AXStaticText', 1, '', { value: 'needle2' }), item('AXButton', 1, 'Save'),
    item('AXRow', 1), item('AXCell', 2, 'Password'), item('AXCell', 2, 'needle3'), item('AXButton', 2, 'Save'),
    item('AXRow', 1), item('AXCell', 2), item('AXStaticText', 3, 'ＰＩＮ'),
    item('AXCell', 2), item('AXStaticText', 3, '', { value: 'needle4' }), item('AXButton', 2, 'Save'),
    item('AXTextField', 1, 'API Key ' + description, { value: 'needle5', clipped: { description: marker } }),
    item('AXTextArea', 1, description + ' API Key', { value: 'needle6', clipped: { title: marker } }),
    item('AXButton', 1, 'Save'),
  ])
  for (const truncated of [false, true]) {
    const input: ComputerObservation = truncated ? { ...data, truncated, nativeReasons: ['native_unknown'] } : data
    const content = readContent(input)
    const find = findElements(input, 'Save')
    assert.equal(content.complete, false)
    assert.deepEqual(find.result.find, { status: 'matched', matched: 5, shown: 5 })
    assert.deepEqual(findElements(input, 'needle').result.find, { status: 'incomplete', matched: 0, shown: 0 })
    assert.doesNotMatch(JSON.stringify([find.result, content]), /needle|d{240}/)
    assert.deepEqual([...findElements(input, undefined, 'AXTextField').visible!], [])
    for (const index of [2, 3, 6, 10, 15, 16, 18, 19])
      assert.equal(restrictedProjectionRoot(input.nodes, index), true, String(index))
    assert.equal(restrictedProjectionRoot(input.nodes, 4), false)
  }
})

test('a label does not spread across windows, named or multi-child groups, rows, or ambiguous prose', () => {
  const data = sample([
    item('AXApplication', 0), item('AXLabel', 1, 'Password'),
    item('AXStaticText', 1, '', { value: 'public1', windowId: 'w2' }),
    item('AXLabel', 1, 'PIN'), item('AXGroup', 1, 'Another record'), item('AXTextArea', 2, '', { value: 'public2' }),
    item('AXLabel', 1, 'Access token'), item('AXGroup', 1), item('AXTextField', 2, '', { value: 'public3' }),
    item('AXStaticText', 2, '', { value: 'public4' }),
    item('AXRow', 1), item('AXCell', 2, 'Password'), item('AXRow', 1), item('AXCell', 2, 'public5'),
    item('AXParagraph', 1, 'Password'), item('AXParagraph', 1, 'public6'),
    item('AXStaticText', 1, 'Password manager setup'), item('AXStaticText', 1, '', { value: 'public7' }),
    item('AXTextArea', 1, 'API Key settings', { value: 'public8' }),
  ], { scope: 'application', windowId: undefined, bounds: undefined })
  assert.deepEqual(readContent(data).text.match(/public\d/g), Array.from({ length: 8 }, (_, i) => 'public' + (i + 1)))
  assert.equal(findElements(data, 'public').visible?.size, 8)
})

test('a proven credential echo cannot bypass screening on a folded or incomplete heading, link or transparent wrapper', () => {
  for (const role of ['AXLink', 'AXHeading']) for (const wrapped of [false, true]) for (const truncated of [false, true]) {
    const data = sample([
      item('AXWebArea', 0, 'Docs'),
      item(role, 1, 'API Key needle', { actions: role === 'AXLink' ? ['AXPress'] : [] }),
      ...(wrapped ? [item('AXGroup', 2)] : []),
      item('AXStaticText', wrapped ? 3 : 2, 'API Key'),
      item('AXStaticText', wrapped ? 3 : 2, '', { value: 'needle' }),
      item('AXHeading', 1, 'API Key settings'), item('AXButton', 1, 'Save'),
      item('AXLink', 1, '', { value: 'needle' }), item('AXLabel', 2, 'Password'),
      item('AXTextField', 2, '', { value: 'needle' }),
      item(role, 1, 'Icon API Key needle'), item('AXImage', 2, 'Icon'), item('AXStaticText', 2, 'API Key'),
      item('AXStaticText', 2, '', { value: 'needle' }),
    ], { scope: 'web', truncated, nativeReasons: truncated ? ['time_limit'] : undefined })
    const content = readContent(data)
    assert.match(content.text, /# "API Key settings"/)
    assert.deepEqual(findElements(data, 'needle').result.find, { status: 'incomplete', matched: 0, shown: 0 })
    assert.doesNotMatch(JSON.stringify([content, findElements(data, 'Save').result, findElements(data, 'API Key').result]), /needle/)
    const heading = wrapped ? 5 : 4
    assert.deepEqual([...findElements(data, 'API Key').visible!], [heading])
    for (const { index } of data.nodes) {
      const protectedNode = index !== 0 && index !== heading && index !== heading + 1
      assert.equal(restrictedProjectionRoot(data.nodes, index), protectedNode, role + ' index ' + index)
    }
  }
})
