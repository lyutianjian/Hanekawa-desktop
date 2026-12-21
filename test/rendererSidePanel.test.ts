import assert from 'node:assert/strict'
import test from 'node:test'
import { FileEditorBuffer } from '../src/desktop/renderer/model/fileEditor.js'
import { FileNavigation, type FileDestination, type FileSource } from '../src/desktop/renderer/model/fileNavigation.js'

import {
  isSectionCollapsed,
  keepSelectedSubagent,
  parsePanelClosed,
  parseSectionsCollapsed,
  serializePanelClosed,
  serializeSectionsCollapsed,
  sidePanelView,
  threadStripText,
  threadStripView,
  threadsHeadView,
  withSectionCollapsed,
  type SidePanelInput,
} from '../src/desktop/renderer/model/sidePanel.js'
import type { WireCoordinationThreads, WireThreadInfo, WireThreadStatus } from '../src/desktop/shellProtocol.js'

type Has = SidePanelInput['has']
type Overrides = Partial<Omit<SidePanelInput, 'has'>> & { has?: Partial<Has> }

function input(overrides: Overrides = {}): SidePanelInput {
  const { has, ...rest } = overrides
  return {
    coordinated: false,
    laneOpen: false,
    mode: 'tasks',
    panelClosed: false,
    ...rest,
    has: { plan: false, running: false, finished: false, ...has },
  }
}

test('an ordinary session follows its lane switch and always offers its three pages', () => {
  const pages = ['tasks', 'changes', 'files', 'sidechat', 'browser']
  const cases: Array<[Overrides, unknown]> = [
    [{}, { open: false, mode: 'tasks', modes: pages, sections: [] }],
    [{ laneOpen: true, mode: 'browser' }, { open: true, mode: 'browser', modes: pages, sections: [] }],
    [{ laneOpen: true, mode: 'changes', has: { plan: true, running: true, finished: true } }, { open: true, mode: 'changes', modes: pages, sections: ['plan', 'running', 'finished'] }],
    // A previous 线程 selection cannot expose that page in an ordinary session.
    [{ laneOpen: true, mode: 'threads' }, { open: true, mode: 'tasks', modes: pages, sections: [] }],
    [{ panelClosed: true, laneOpen: true }, { open: true, mode: 'tasks', modes: pages, sections: [] }],
  ]
  for (const [overrides, expected] of cases) assert.deepEqual(sidePanelView(input(overrides)), expected)
})

test('a coordination session follows its project switch, whatever the lane switch says', () => {
  const pages = ['tasks', 'threads', 'changes', 'files', 'sidechat', 'browser']
  const cases: Array<[Overrides, unknown]> = [
    [{ mode: 'threads' }, { open: true, mode: 'threads', modes: pages, sections: [] }],
    [{ mode: 'threads', panelClosed: true }, { open: false, mode: 'threads', modes: pages, sections: [] }],
    [{ mode: 'browser', laneOpen: true, panelClosed: true }, { open: false, mode: 'browser', modes: pages, sections: [] }],
    [{ mode: 'tasks', has: { plan: true, finished: true } }, { open: true, mode: 'tasks', modes: pages, sections: ['plan', 'finished'] }],
  ]
  for (const [overrides, expected] of cases) {
    assert.deepEqual(sidePanelView(input({ ...overrides, coordinated: true })), expected)
  }
})

test('folds are remembered per project and survive bad storage', () => {
  let folded = parseSectionsCollapsed(null)
  assert.equal(isSectionCollapsed(folded, '/a', 'plan'), false)
  assert.equal(isSectionCollapsed(folded, '/a', 'finished'), true)
  assert.equal(isSectionCollapsed(folded, undefined, 'finished'), true)
  folded = withSectionCollapsed(folded, '/a', 'plan', true)
  folded = withSectionCollapsed(folded, '/b', 'running', true)
  folded = withSectionCollapsed(folded, '/b', 'finished', false)
  assert.equal(isSectionCollapsed(folded, '/a', 'plan'), true)
  assert.equal(isSectionCollapsed(folded, '/a', 'running'), false)
  assert.equal(isSectionCollapsed(folded, '/b', 'finished'), false)
  assert.equal(isSectionCollapsed(folded, undefined, 'plan'), false)
  const again = parseSectionsCollapsed(serializeSectionsCollapsed(folded))
  assert.deepEqual([...again.get('/a')!], ['plan'])
  assert.deepEqual([...again.get('/b')!], ['running', 'finished'])
  assert.equal(isSectionCollapsed(again, '/b', 'finished'), false)
  assert.equal(isSectionCollapsed(withSectionCollapsed(again, '/b', 'finished', true), '/b', 'finished'), true)
  // Opening the last folded section drops the project's entry; the input is untouched.
  const opened = withSectionCollapsed(folded, '/a', 'plan', false)
  assert.equal(opened.has('/a'), false)
  assert.equal(isSectionCollapsed(folded, '/a', 'plan'), true)
  // Retired kind-based sections do not change the new groups' defaults.
  for (const raw of [null, '', 'nope', '[]', '{"/a":"plan"}', '{"/a":["threads"]}', '{"/a":["commands","subagents"]}', '{"/a":["plan",3]}']) {
    const parsed = parseSectionsCollapsed(raw)
    assert.deepEqual([...(parsed.get('/a') ?? [])], raw === '{"/a":["plan",3]}' ? ['plan'] : [])
    assert.equal(isSectionCollapsed(parsed, '/a', 'finished'), true)
  }
})

test('the closed set round-trips and survives bad storage', () => {
  assert.deepEqual([...parsePanelClosed(serializePanelClosed(new Set(['/a', '/b'])))], ['/a', '/b'])
  for (const raw of [null, '', 'not json', '{"a":1}', '[1,"/a"]']) {
    assert.deepEqual([...parsePanelClosed(raw)], raw === '[1,"/a"]' ? ['/a'] : [])
  }
})

function thread(id: string, status: WireThreadStatus): WireThreadInfo {
  return { threadId: id, sessionId: `s-${id}`, title: id, status, lastActivityAt: '2026-10-10T11:59:30Z' }
}
function state(...threads: WireThreadInfo[]): WireCoordinationThreads {
  return { projectRoot: '/repo', coordinatorSessionId: 'coord', threads }
}

test('the thread strip counts every live thread, finished or not, and picks its click target', () => {
  const overview = { kind: 'overview' }
  const cases: Array<[boolean, WireCoordinationThreads | undefined, unknown]> = [
    [false, state(thread('a', 'running')), undefined],
    [true, undefined, undefined],
    [true, state(), undefined],
    [true, state(thread('a', 'stale')), undefined],
    [true, state(thread('a', 'idle'), thread('b', 'resolved'), thread('c', 'stale')), { total: 2, running: 0, blocked: 0, target: overview }],
    [true, state(thread('a', 'running'), thread('b', 'running')), { total: 2, running: 2, blocked: 0, target: overview }],
    [true, state(thread('a', 'needs-you')), { total: 1, running: 0, blocked: 1, target: { kind: 'thread', sessionId: 's-a' } }],
    [true, state(thread('a', 'running'), thread('b', 'awaiting-coordinator')), { total: 2, running: 1, blocked: 1, target: overview }],
    [true, state(thread('a', 'awaiting-coordinator'), thread('b', 'needs-you')), { total: 2, running: 0, blocked: 2, target: { kind: 'thread', sessionId: 's-b' } }],
    [true, state(thread('a', 'needs-you'), thread('b', 'needs-you')), { total: 2, running: 0, blocked: 2, target: overview }],
  ]
  for (const [coordinated, table, expected] of cases) assert.deepEqual(threadStripView(coordinated, table), expected)
})

test('the chip leaves out the counts that are zero', () => {
  const overview = { kind: 'overview' } as const
  assert.deepEqual(threadStripText({ total: 3, running: 2, blocked: 1, target: overview }), { total: '3 个线程', running: '· 2 个运行中', blocked: '· 1 个需要你' })
  assert.deepEqual(threadStripText({ total: 3, running: 0, blocked: 0, target: overview }), { total: '3 个线程', running: undefined, blocked: undefined })
})

test('the thread page head joins the chip\'s words and offers 全部停止 while anything can stop', () => {
  const overview = { kind: 'overview' } as const
  assert.equal(threadsHeadView(undefined), undefined)
  assert.deepEqual(threadsHeadView({ total: 3, running: 2, blocked: 1, target: overview }), { summary: '3 个线程 · 2 个运行中 · 1 个需要你', canStopAll: true })
  assert.deepEqual(threadsHeadView({ total: 2, running: 0, blocked: 1, target: overview }), { summary: '2 个线程 · 1 个需要你', canStopAll: true })
  assert.deepEqual(threadsHeadView({ total: 2, running: 0, blocked: 0, target: overview }), { summary: '2 个线程', canStopAll: false })
})

test('switching sessions drops a sub-agent selection with nothing behind it', () => {
  assert.equal(keepSelectedSubagent('a', ['a', 'b']), 'a')
  assert.equal(keepSelectedSubagent('c', ['a', 'b']), undefined)
  assert.equal(keepSelectedSubagent(undefined, ['a']), undefined)
})

function navigationFixture() {
  const navigation = new FileNavigation()
  const calls: string[] = []
  const source: FileSource = {
    sessionId: 's1',
    client: {
      getSession: () => ({ id: 's1', shortId: 's1', createdAt: 'now', updatedAt: 'now', messageCount: 0 }),
      async resolveWorkspaceTarget(id, path) {
        assert.equal(id, 's1')
        return { path: path.replace('/root/', ''), kind: path.endsWith('/') ? 'directory' : 'file' }
      },
      async readWorkspaceFile(_, path) { return { kind: 'text', path, size: 0, content: '', revision: '1' } },
      async listWorkspaceApplications(id, path) {
        calls.push('list:' + id + ':' + path)
        return { apps: [], recommendedId: 'mac:safari' }
      },
      async openWorkspaceWith(id, path, app) { calls.push([app, id, path].join(':')); return true },
      async openWorkspaceFile(id, path, action) { calls.push([action, id, path].join(':')); return true },
    },
  }
  const actions = {
    async show(d: FileDestination) { calls.push([d.preview ? 'preview' : 'editor', d.path, d.line, d.column].join(':')) },
    buffer: (_path: string): FileEditorBuffer | undefined => undefined,
    confirmReveal: (path: string) => { calls.push('ask:' + path); return false },
  }
  return { source, navigation, calls, actions }
}

test('workspace navigation resolves the source session before routing and never executes unknown targets', async () => {
  const { source, navigation, calls, actions } = navigationFixture()
  await navigation.open(source, { path: '/root/code.ts', line: 8, column: 3 }, actions)
  for (const path of ['a.md', 'a.svg', 'docs/', 'x.exe']) await navigation.open(source, { path }, actions)
  assert.deepEqual(calls, ['editor:code.ts:8:3', 'preview:a.md::', 'preview:a.svg::', 'reveal:s1:docs/', 'ask:x.exe'])
})

test('only the newest navigation may finish a lazy open, even after returning to the original session', async () => {
  const { source, navigation, actions, calls } = navigationFixture()
  const delayed: FileDestination[] = []
  actions.show = async d => { delayed.push(d) }
  await navigation.open(source, { path: 'a.ts', line: 2 }, actions)
  await navigation.open(source, { path: 'a.ts', line: 8 }, actions)
  assert.deepEqual(delayed.map(d => d.current()), [false, true])
  navigation.cancel()
  assert.equal(delayed[1]!.current(), false)
  source.client.listWorkspaceApplications = async () => { navigation.cancel(); return { apps: [], recommendedId: 'system' } }
  await navigation.open(source, { path: 'a.html' }, actions)
  const pending = navigation.open(source, { path: 'late.ts' }, actions)
  source.client.getSession = () => undefined
  await pending
  assert.equal(delayed.length, 2)
  assert.deepEqual(calls, [])
})

test('HTML launches only after saving the target buffer; conflicts retain the draft and block launch', async t => {
  const { source, navigation, actions, calls } = navigationFixture()
  const path = 'a.html'
  const buffer = new FileEditorBuffer({ kind: 'text', path, content: '', revision: '1', size: 0 }, async content => {
    calls.push('save:' + content)
    return content === 'draft' ? { kind: 'saved', revision: '2' } : { kind: 'conflict', disk: null }
  }, () => {})
  t.after(() => buffer.dispose())
  actions.buffer = key => key === path ? buffer : undefined
  buffer.edit('draft')
  await navigation.open(source, { path: '/root/a.html' }, actions)
  assert.deepEqual(calls, ['list:s1:a.html', 'save:draft', 'mac:safari:s1:a.html'])
  buffer.edit('later')
  await assert.rejects(navigation.open(source, { path }, actions), /冲突/)
  assert.equal(buffer.content, 'later')
  assert.equal(calls.at(-1), 'save:later')
})

test('file menu commits format preference only on successful always, across navigation instances and independent of editor', async t => {
  const { preference } = await import('../src/desktop/renderer/model/fileActions.js')
  const values = new Map([['hanekawa.preferredEditor', 'Zed']])
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } })
  t.after(() => previous ? Object.defineProperty(globalThis, 'localStorage', previous) : Reflect.deleteProperty(globalThis, 'localStorage'))
  const { source, navigation, calls, actions } = navigationFixture()
  source.client.listWorkspaceApplications = async () => ({ apps: [{ id: 'mac:a', name: 'App' }, { id: 'other', name: '其他' }] })
  const choose = (kind: 'once' | 'always' | 'reset') => navigation.open(source, { path: 'a.TS' },
    { ...actions, menu: async () => ({ kind, id: 'mac:a' }) }, 'menu')
  await choose('once')
  assert.equal(preference('a.ts'), undefined)
  const open = source.client.openWorkspaceWith
  source.client.openWorkspaceWith = async () => false
  await choose('always')
  source.client.openWorkspaceWith = async () => { throw new Error('uninstalled') }
  await assert.rejects(choose('always'), /uninstalled/)
  assert.equal(preference('a.ts'), undefined)
  source.client.openWorkspaceWith = open
  await choose('always')
  assert.equal(preference('other.ts'), 'mac:a')
  assert.equal(preference('b.js'), undefined)
  await new FileNavigation().open(source, { path: 'other.ts' }, actions)
  assert.equal(calls.at(-1), 'mac:a:s1:other.ts')
  source.client.listWorkspaceApplications = async () => ({ apps: [] })
  await navigation.open(source, { path: 'other.ts' }, actions)
  assert.equal(calls.at(-1), 'editor:other.ts::')
  await choose('reset')
  assert.deepEqual([...values], [['hanekawa.preferredEditor', 'Zed']])
})

test('menus use actual content, save only the target, and reject late selection or conflict', async t => {
  const { source, navigation, calls, actions } = navigationFixture()
  source.client.readWorkspaceFile = async (_, path) => ({ kind: 'unsupported', path, reason: 'binary', size: 2 })
  await navigation.open(source, { path: 'binary.txt' }, { ...actions, menu: async input => {
    assert.equal(input.text, false)
    return { kind: 'copy' }
  } }, 'menu')
  let current = true
  await navigation.open(source, { path: 'script.exe' }, { ...actions, menu: async input => {
    assert.equal(input.extension, undefined)
    current = false
    return { kind: 'reveal' }
  } }, 'open', () => current)
  assert.ok(calls.every(item => item.startsWith('list:')))
  const path = 'x.html'
  const draft = new FileEditorBuffer({ kind: 'text', path, size: 0, revision: '1', content: '' },
    async () => ({ kind: 'conflict', disk: null }), () => {})
  t.after(() => draft.dispose())
  draft.edit('unsaved')
  actions.buffer = () => draft
  await navigation.open(source, { path }, { ...actions, menu: async () => ({ kind: 'copy' }),
    copy: async value => { assert.equal(value, 'unsaved'); return true } }, 'menu')
  await assert.rejects(navigation.open(source, { path }, { ...actions, menu: async () => ({ kind: 'save-as' }) }, 'menu'), /冲突/)
  assert.equal(draft.content, 'unsaved')
  assert.ok(!calls.some(item => item.startsWith('save-as:')))
})

test('returning to a quote always targets local source, never an external app or Finder', async () => {
  const { source, navigation, actions, calls } = navigationFixture()
  const intent = { kind: 'quote' as const, expectedText: 'unsaved' }
  for (const path of ['example.html', 'readme.md', 'unknown.xyz']) {
    await navigation.open(source, { path, line: 3, column: 7 }, actions, intent)
  }
  await navigation.open(source, { path: 'readme.md', line: 4 }, actions, { ...intent, textOffset: 12 })
  await assert.rejects(navigation.open(source, { path: 'gone/' }, actions, intent), /目录/)
  assert.deepEqual(calls, ['editor:example.html:3:7', 'editor:readme.md:3:7', 'editor:unknown.xyz:3:7', 'preview:readme.md:4:'])
})
