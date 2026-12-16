import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createMemoryIndexWatch } from '../src/services/memory/memoryIndexWatch.js'

async function memoryDir(t: test.TestContext, index: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'memory-watch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'MEMORY.md'), index, 'utf8')
  return dir
}

test("another session's index change arrives once, as added and removed lines", async (t) => {
  const dir = await memoryDir(t, '- [A](a.md) — one\n- [B](b.md) — two')
  const watch = createMemoryIndexWatch(dir, '- [A](a.md) — one\n- [B](b.md) — two')
  assert.equal(watch.peek(), undefined)

  await writeFile(path.join(dir, 'MEMORY.md'), '- [A](a.md) — one\n- [C](c.md) — three\n', 'utf8')
  const update = watch.peek()
  assert.equal(update?.content, [
    `${path.join(dir, 'MEMORY.md')} changed since you last saw it.`,
    '',
    'Added:',
    '- [C](c.md) — three',
    '',
    'Removed:',
    '- [B](b.md) — two',
  ].join('\n'))
  update?.ack()
  assert.equal(watch.peek(), undefined)
})

test('only a delivered snapshot is acknowledged when writers interleave', async (t) => {
  const dir = await memoryDir(t, 'A')
  const file = path.join(dir, 'MEMORY.md')
  const watch = createMemoryIndexWatch(dir, 'A')
  await writeFile(file, 'A\nB')
  const first = watch.peek()!
  assert.equal(watch.peek()?.content, first.content)
  await writeFile(file, 'A\nB\nC')
  first.ack()
  assert.match(watch.sinceOpening()!, /Added:\nB$/)
  assert.match(watch.peek()!.content, /Added:\nC$/)
})

test('only readers of a changed note get a reminder, including on deletion', async (t) => {
  const dir = await memoryDir(t, '')
  const versions = new Map<string, number>()
  const reader = createMemoryIndexWatch(dir, '', versions)
  const writer = createMemoryIndexWatch(dir, '', versions)
  const file = path.join(dir, 'packaging.md')
  writer.noteFile(file, 'write')
  assert.equal(reader.peek(), undefined)
  reader.noteFile(file, 'read')
  writer.noteFile(file, 'write')
  const changed = reader.peek()!
  assert.ok(changed.content.includes(file))
  writer.noteFile(file, 'delete')
  changed.ack()
  assert.ok(reader.peek()?.content.includes(file))
  reader.peek()?.ack()
  assert.equal(reader.peek(), undefined)
  assert.equal(writer.peek(), undefined)
})

test('after compaction every change since the opening snapshot is restated', async (t) => {
  const dir = await memoryDir(t, '- [A](a.md) — one')
  const watch = createMemoryIndexWatch(dir, '- [A](a.md) — one')
  await writeFile(path.join(dir, 'MEMORY.md'), '- [A](a.md) — one\n- [B](b.md) — two', 'utf8')
  watch.peek()!.ack()

  const restore = watch.sinceOpening()
  assert.match(restore ?? '', /has changed since the conversation began\.\n\nAdded:\n- \[B\]\(b\.md\) — two$/)
  assert.equal(watch.peek(), undefined)
})
