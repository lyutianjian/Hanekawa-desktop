import test from 'node:test'
import assert from 'node:assert/strict'
import { approveFileClose, filePosition, FileEditorBuffer, workspaceRelativeLink, type FileCloseTarget } from '../src/desktop/renderer/model/fileEditor.js'
import type { WorkspaceSaveResult } from '../src/runtime/protocol/workspaceFiles.js'
import { parseFileMarkdownBlocks, parseMarkdownBlocks } from '../src/desktop/renderer/model/markdown.js'

const file = { kind: 'text' as const, path: 'a.txt', size: 4, content: 'base', revision: 'r1' }

test('typing during an in-flight save drains the newer version without a false clean state', async () => {
  let settle!: (result: WorkspaceSaveResult) => void
  const calls: Array<[string, string]> = []
  const buffer = new FileEditorBuffer(file, (content, revision) => {
    calls.push([content, revision])
    return calls.length === 1 ? new Promise((resolve) => { settle = resolve }) : Promise.resolve({ kind: 'saved', revision: 'r3' })
  }, () => {})
  buffer.edit('first')
  const saving = buffer.flush()
  buffer.edit('second')
  assert.equal(buffer.status, 'saving')
  settle({ kind: 'saved', revision: 'r2' })
  assert.equal(await saving, true)
  assert.deepEqual(calls, [['first', 'r1'], ['second', 'r2']])
  assert.equal(buffer.base.content, 'second')
  assert.equal(buffer.status, 'clean')
  buffer.dispose()
})

test('conflicts suspend autosave and explicit overwrite checks the shown disk revision', async () => {
  const calls: string[] = []
  const disk = { ...file, content: 'external', revision: 'external-r' }
  const buffer = new FileEditorBuffer(file, async (_, revision) => {
    calls.push(revision)
    return calls.length === 1 ? { kind: 'conflict', disk } : { kind: 'saved', revision: 'saved-r' }
  }, () => {}, 5)
  buffer.edit('mine')
  assert.equal(await buffer.flush(), false)
  buffer.edit('mine2')
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(calls.length, 1)
  assert.equal(await buffer.overwrite(), true)
  assert.deepEqual(calls, ['r1', 'external-r'])
  assert.equal(buffer.base.content, 'mine2')
  buffer.dispose()
})

test('IME pauses autosave; composition end saves; failed saves retain input', async () => {
  let attempts = 0
  const buffer = new FileEditorBuffer(file, async () => { attempts++; throw new Error('disk full') }, () => {}, 5)
  buffer.composition(true)
  buffer.edit('中文')
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(attempts, 0)
  buffer.composition(false)
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(attempts, 1)
  assert.equal(buffer.status, 'error')
  assert.equal(buffer.content, '中文')
  assert.equal(buffer.dirty, true)
  buffer.dispose()
})

test('external refresh reloads clean buffers and preserves dirty buffers', async () => {
  const buffer = new FileEditorBuffer(file, async () => ({ kind: 'saved', revision: 'saved' }), () => {})
  await buffer.refresh(async () => ({ ...file, content: 'disk', revision: 'r2' }))
  assert.equal(buffer.content, 'disk')
  buffer.edit('mine')
  await buffer.refresh(async () => ({ ...file, content: 'new disk', revision: 'r3' }))
  assert.equal(buffer.content, 'mine')
  assert.equal(buffer.status, 'conflict')
  buffer.dispose()
})

test('a refresh begun before a successful save cannot restore stale disk content', async () => {
  let resolve!: (value: typeof file) => void
  const buffer = new FileEditorBuffer(file, async () => ({ kind: 'saved', revision: 'saved' }), () => {})
  const refreshing = buffer.refresh(() => new Promise((settle) => { resolve = settle }))
  buffer.edit('new version')
  await buffer.flush()
  resolve(file)
  await refreshing
  assert.equal(buffer.content, 'new version')
  assert.equal(buffer.base.revision, 'saved')
  buffer.dispose()
})

test('local Markdown links and images are enabled only for file previews', () => {
  const content = '[file](./other.md) **![photo](../a.png)**'
  const normal = JSON.stringify(parseMarkdownBlocks(content))
  const preview = JSON.stringify(parseFileMarkdownBlocks(content))
  assert.ok(!normal.includes('"kind":"image"'))
  assert.ok(!normal.includes('"href":"./other.md"'))
  assert.ok(preview.includes('"kind":"image"'))
  assert.ok(preview.includes('"href":"./other.md"'))
  assert.equal(workspaceRelativeLink('docs/a.md', '../中文%20file.md'), '中文 file.md')
  assert.equal(workspaceRelativeLink('a.md', '../outside'), undefined)
  assert.equal(workspaceRelativeLink('a.md', 'https://example.com/a'), undefined)
})

function conflictingDraft(sessionId: string, label: string): FileCloseTarget {
  const buffer = new FileEditorBuffer({ ...file, path: sessionId + '.txt' }, async () => ({
    kind: 'conflict', disk: { ...file, revision: 'on-disk', content: 'external' },
  }), () => {})
  buffer.edit('draft-' + sessionId)
  return { sessionId, label, buffer }
}

test('one quit review lists every conflict; cancelling or approving the preflight never resets a buffer', async (t) => {
  const drafts = [conflictingDraft('s1', '项目甲'), conflictingDraft('s2', '项目乙')]
  t.after(() => drafts.forEach(({ buffer }) => buffer.dispose()))
  for (const answer of [false, true]) {
    const prompts: string[] = []
    const result = await approveFileClose(() => drafts, '退出应用', (prompt) => { prompts.push(prompt); return answer })
    assert.equal(result, answer)
    assert.equal(prompts.length, 1)
    assert.match(prompts[0]!, /退出应用/)
    assert.match(prompts[0]!, /项目甲.*s1\.txt.*外部修改冲突/)
    assert.match(prompts[0]!, /项目乙.*s2\.txt.*外部修改冲突/)
    assert.doesNotMatch(prompts[0]!, /draft-/)
    for (const { buffer, sessionId } of drafts) {
      assert.equal(buffer.content, 'draft-' + sessionId)
      assert.equal(buffer.status, 'conflict')
      assert.equal(buffer.dirty, true)
      assert.equal(buffer.disk?.kind, 'text')
    }
  }
})

test('project removal checks all and only its sessions, rejects a changed or new draft after consent', async (t) => {
  const a = conflictingDraft('a', '相同项目')
  const b = conflictingDraft('b', '相同项目')
  const other = conflictingDraft('c', '其他项目')
  const targets = [a, b, other]
  t.after(() => targets.forEach(({ buffer }) => buffer.dispose()))
  const atProject = () => targets.filter((entry) => entry !== other)
  assert.equal(await approveFileClose(atProject, '移除项目', (message) => {
    assert.match(message, /a\.txt/)
    assert.match(message, /b\.txt/)
    assert.doesNotMatch(message, /其他项目/)
    a.buffer.edit('newer')
    return true
  }), false)
  assert.equal(a.buffer.content, 'newer')
  assert.equal(b.buffer.content, 'draft-b')
  assert.equal(other.buffer.status, 'dirty', 'no flush outside the removal scope')
  assert.equal(await approveFileClose(atProject, '移除项目', () => {
    targets.push(conflictingDraft('d', '相同项目'))
    return true
  }), false)
  assert.equal(b.buffer.content, 'draft-b')
})

test('close first flushes cleanly saveable edits and only asks about the remaining failures', async (t) => {
  const good = new FileEditorBuffer(file, async () => ({ kind: 'saved', revision: 'r2' }), () => {})
  const bad = new FileEditorBuffer({ ...file, path: 'bad.txt' }, async () => { throw new Error('disk full') }, () => {})
  t.after(() => { good.dispose(); bad.dispose() })
  good.edit('ready')
  bad.edit('unsaved')
  const targets = [good, bad].map((buffer) => ({ buffer, sessionId: 's', label: '项目' }))
  assert.equal(await approveFileClose(() => targets, '退出应用', (message) => {
    assert.doesNotMatch(message, /a\.txt/)
    assert.match(message, /bad\.txt.*保存失败/)
    return false
  }), false)
  assert.equal(good.status, 'clean')
  assert.equal(bad.dirty, true)
  assert.equal(await approveFileClose(() => [targets[0]!], '退出应用', () => assert.fail('no prompt for a clean scope')), true)
})

test('one-based file locations stay within their line; stale lines never trigger a document lookup', () => {
  const doc = { lines: 2, line: (n: number) => { assert.equal(n, 2); return { from: 5, to: 9 } } }
  assert.deepEqual(filePosition(doc, 2), { from: 5, anchor: 5 })
  assert.deepEqual(filePosition(doc, 2, 3), { from: 5, anchor: 7 })
  assert.deepEqual(filePosition(doc, 2, 300), { from: 5, anchor: 9 })
  for (const line of [0, 1.5, 3, Infinity]) assert.equal(filePosition(doc, line), undefined)
})

test('a missing file blocks external launch even when its buffer has no edits', async t => {
  const buffer = new FileEditorBuffer(file, async () => assert.fail('no writes'), () => {})
  t.after(() => buffer.dispose())
  await buffer.refresh(async () => { throw new Error('deleted') })
  assert.equal(buffer.dirty, false)
  await assert.rejects(buffer.saveForOpen(), /冲突/)
})

test('editor selection uses unsaved document positions across a virtual viewport, including reverse selection', async () => {
  const { EditorState, EditorSelection } = await import('@codemirror/state')
  const { editorQuote } = await import('../src/desktop/renderer/model/editorSelection.js')
  const original = EditorState.create({ doc: 'one\n' + 'abcdefgh\n'.repeat(2000) + 'end' })
  const { doc } = original.update({ changes: { from: 4, to: 7, insert: '脏缓冲' } }).state
  const quote = editorQuote('src/a.ts', doc, EditorSelection.single(doc.length - 1, 4))
  assert.deepEqual(quote?.source, { kind: 'file', path: 'src/a.ts', startLine: 2, endLine: 2002, startColumn: 1, endColumn: 3 })
  assert.equal(quote?.text, '脏缓冲defgh\n' + 'abcdefgh\n'.repeat(1999) + 'en')
  assert.equal(editorQuote('x', doc, EditorSelection.single(2)), undefined)
  assert.equal(editorQuote('x', doc, EditorSelection.create([EditorSelection.range(1, 2), EditorSelection.range(5, 7)])), undefined)
  assert.deepEqual(editorQuote('x', doc, EditorSelection.single(0, 4))?.source,
    { kind: 'file', path: 'x', startLine: 1, endLine: 1, startColumn: 1, endColumn: 4 })
})

test('preview source lines distinguish repeated blocks, blank lines, CRLF and fence labels', async () => {
  const { fileMarkdownSegments } = await import('../src/desktop/renderer/model/markdown.js')
  const lines = fileMarkdownSegments('**same**\r\n\r\nsame\r\n\r\n```ts\r\none\r\ntwo\r\n```')
  assert.deepEqual(lines.map(({ startLine, endLine }) => [startLine, endLine]), [[1, 1], [3, 3], [6, 7]])
})
