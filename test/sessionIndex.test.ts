import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { SessionStore } from '../src/sessions/service.js'
import { peekSessionIndex } from '../src/sessions/readonlyReader.js'
import { getSessionsDir } from '../src/utils/paths.js'
import { createSessionReferenceHost } from '../src/runtime/sessionReferences.js'

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'sqlite-sessions-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const dir = getSessionsDir(cwd)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'index.sqlite')
  const sql = (statement: string) => {
    const db = new DatabaseSync(file)
    try { db.exec(statement) } finally { db.close() }
  }
  return { cwd, dir, file, sql, backup: join(dir, 'index.json'), store: new SessionStore(cwd) }
}

const createdAt = '2026-12-10T00:00:00.000Z'
const message = (id: string) => ({ id, type: 'message', role: 'user', content: id, createdAt } as const)
const line = (id: string) => JSON.stringify(message(id)) + '\n'
const coordination = { role: 'thread', projectKey: 'key', threadId: 'worker', modelOverride: 'custom' } as const

test('migration is retryable, preserves the original index and merges only missing sessions', async t => {
  const { cwd, dir, file, backup, store } = await fixture(t)
  const meta = { id: 'a123', shortId: 'a1', title: 'manual', createdAt, updatedAt: createdAt, messageCount: 1, coordination }
  const source = JSON.stringify({ sessions: [meta, { ...meta, id: 'a123.metrics' }] })
  await writeFile(backup, source)
  await writeFile(join(dir, 'a123.jsonl'), line('first'))
  await writeFile(join(dir, 'a123.metrics.jsonl'), line('ignore'))
  await writeFile(join(dir, 'a124.jsonl'), line('second'))
  await writeFile(join(dir, 'old.json'), '{')
  await assert.rejects(store.init())
  assert.equal(fs.existsSync(file), false)
  assert.equal(await readFile(backup, 'utf8'), source)
  await writeFile(join(dir, 'old.json'), JSON.stringify({ meta: { id: 'old' }, records: [message('legacy')] }))
  await Promise.all([store.init(), new SessionStore(cwd).init()])
  assert.equal((await store.list()).length, 3)
  assert.equal(await store.resolve('a12'), undefined)
  assert.deepEqual(await store.resolve('a1'), meta)
  assert.equal((await store.loadRecords('old'))[0]?.id, 'legacy')
  await store.rename('a123', 'new')
  await writeFile(join(dir, 'late.jsonl'), line('later'))
  await store.init()
  assert.equal((await store.load('late'))?.title, 'later')
  assert.equal((await store.load('a123'))?.title, 'new')
  assert.equal(await readFile(backup, 'utf8'), source)
})

test('append touches only the target, serializes records and merges concurrent metadata', async t => {
  const { cwd, store, sql } = await fixture(t)
  await store.init()
  const { id } = await store.create()
  const other = await store.create('unchanged')
  sql(`CREATE TRIGGER only_target BEFORE UPDATE ON sessions WHEN OLD.id != '${id}'
       BEGIN SELECT RAISE(ABORT,'unrelated update'); END`)
  const peer = new SessionStore(cwd)
  const scan = t.mock.method(fs.promises, 'readdir', () => { throw new Error('unexpected scan') })
  syncBuiltinESMExports()
  const ids = Array.from({ length: 12 }, (_, i) => String(i))
  try {
    await Promise.all([
      ...ids.map(key => store.appendRecord(id, message(key))),
      peer.rename(id, '人工标题'), peer.setCoordination(id, coordination), peer.setCompactFailureCount(id, 3),
    ])
    assert.equal(scan.mock.callCount(), 0)
  } finally {
    scan.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual((await peer.loadRecords(id)).map(record => record.id), ids)
  const meta = await peer.load(id)
  assert.equal(meta?.messageCount, ids.length)
  assert.equal(meta?.title, '人工标题')
  assert.deepEqual(meta?.coordination, coordination)
  assert.equal(meta?.compactFailureCount, 3)
  assert.deepEqual(await peer.load(other.id), other)
  const refs = createSessionReferenceHost({ cwd })
  assert.equal((await refs.resolve(id)).title, '人工标题')
})

test('a failed SQLite commit replays the UTF-8 tail once, including failure and retry', async t => {
  const { cwd, store, sql } = await fixture(t)
  await store.init()
  const { id } = await store.create('保留标题')
  await store.appendRecord(id, message('你好'))
  await store.setCoordination(id, coordination)
  sql("CREATE TRIGGER stop BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT,'stop'); END")
  await assert.rejects(store.appendRecord(id, message('尾部')), /stop/)
  sql('DROP TRIGGER stop')
  const reopened = new SessionStore(cwd)
  await reopened.init()
  sql("CREATE TRIGGER stop BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT,'stop'); END")
  await assert.rejects(store.appendRecord(id, {
    type: 'turn_failure', id: 'f', userMessageId: '尾部', error: 'failed', createdAt,
  }), /stop/)
  sql('DROP TRIGGER stop')
  await reopened.init()
  const meta = await reopened.load(id)
  assert.equal(meta?.messageCount, 2)
  assert.equal(meta?.lastTurnFailed, true)
  assert.deepEqual(meta?.coordination, coordination)
  assert.equal(meta?.title, '保留标题')
  await reopened.appendRecord(id, { type: 'turn_retry', id: 'r', failureId: 'f', userMessageId: '尾部', createdAt })
  await reopened.init()
  assert.equal((await reopened.load(id))?.lastTurnFailed, undefined)
  assert.deepEqual((await reopened.loadRecords(id)).map(r => r.id), ['你好', '尾部', 'f', 'r'])
})

test('same-size replacement and interrupted rewrite recover derived fields without losing a rename', async t => {
  const { store, dir, sql } = await fixture(t)
  await store.init()
  const { id } = await store.create()
  await store.appendRecord(id, message('one'))
  await store.addCheckpointMapping(id, 'one', 'hash')
  await writeFile(join(dir, 'replacement'), line('two'))
  await rename(join(dir, 'replacement'), join(dir, id + '.jsonl'))
  await store.init()
  assert.equal((await store.load(id))?.title, 'two')
  assert.deepEqual(await store.getCheckpointMappings(id), [])
  await store.rename(id, 'keep')
  sql("CREATE TRIGGER stop BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT,'stop'); END")
  await assert.rejects(store.replaceRecords(id, [message('a'), message('b')]), /stop/)
  sql('DROP TRIGGER stop')
  await store.init()
  assert.equal((await store.load(id))?.title, 'keep')
  assert.equal((await store.load(id))?.messageCount, 2)
})

test('interrupted deletion completes before discovery and never revives a backup row', async t => {
  const { dir, store, backup, file } = await fixture(t)
  await store.init()
  const meta = await store.create()
  await store.appendRecord(meta.id, message('a'))
  await writeFile(backup, JSON.stringify({ sessions: [meta] }))
  const obstacle = join(dir, meta.id + '.json')
  await mkdir(obstacle)
  await assert.rejects(store.delete(meta.id))
  assert.deepEqual(await store.list(), [])
  await rm(obstacle, { recursive: true })
  await store.init()
  assert.equal(fs.existsSync(join(dir, meta.id + '.jsonl')), false)
  await rm(file)
  await store.init()
  assert.deepEqual(await store.list(), [])
})

test('readonly browsing never migrates or falls back to stale JSON on a damaged or missing database', async t => {
  const { cwd, dir, store, backup, file } = await fixture(t)
  const meta = { id: 'abc', updatedAt: createdAt, title: 'backup', messageCount: 1 }
  await writeFile(backup, JSON.stringify({ sessions: [meta] }))
  await writeFile(join(dir, 'abc.jsonl'), line('a'))
  assert.equal((await peekSessionIndex(cwd))[0]?.title, 'backup')
  assert.equal(fs.existsSync(file), false)
  await store.init()
  await store.rename('abc', 'fresh')
  assert.equal((await peekSessionIndex(cwd))[0]?.title, 'fresh')
  await writeFile(file, 'damaged')
  await assert.rejects(peekSessionIndex(cwd))
  await store.init()
  assert.equal((await store.load('abc'))?.title, 'backup')
  assert.match(store.takeMigrationFindings()[0].message, /手动标题/)
  const saved = (await readdir(dir)).find(name => name.startsWith('index.sqlite.damaged-'))
  assert.equal(await readFile(join(dir, saved!), 'utf8'), 'damaged')
  await rm(file)
  await assert.rejects(peekSessionIndex(cwd))
  await store.init()
  assert.match(store.takeMigrationFindings()[0].message, /丢失/)
})

test('a busy index yields to the event loop and readonly readers wait for committed metadata', async t => {
  const { store, file, backup, cwd } = await fixture(t)
  await store.init()
  const { id } = await store.create('previous')
  await writeFile(backup, JSON.stringify({ sessions: [{ id, title: 'stale', createdAt, updatedAt: createdAt }] }))
  const db = new DatabaseSync(file)
  try {
    db.exec("BEGIN EXCLUSIVE; UPDATE sessions SET title='committed'")
    const reading = peekSessionIndex(cwd)
    await new Promise(resolve => setTimeout(resolve, 30))
    db.exec('COMMIT')
    assert.equal((await reading)[0]?.title, 'committed')
  } finally {
    db.close()
  }
})

test('a torn line remains diagnosable and the next append starts a separate record', async t => {
  const { store, dir } = await fixture(t)
  await store.init()
  const { id } = await store.create()
  await writeFile(join(dir, id + '.jsonl'), line('first') + '{"type":')
  await store.appendRecord(id, message('next'))
  const result = await store.loadRecordsWithDiagnostics(id)
  assert.deepEqual(result.records.map(r => r.id), ['first', 'next'])
  assert.equal(result.diagnostics.filter(d => d.code === 'malformed_jsonl').length, 1)
  assert.equal((await store.load(id))?.messageCount, 2)
})

test('failure before publication leaves the old index readable and restarts the import', async t => {
  const { store, cwd, backup, dir, file } = await fixture(t)
  const meta = { id: 'abc', title: 'original', createdAt, updatedAt: createdAt, messageCount: 1 }
  await writeFile(backup, JSON.stringify({ sessions: [meta] }))
  await writeFile(join(dir, 'abc.jsonl'), line('first'))
  const publish = t.mock.method(fs.promises, 'rename', () => { throw new Error('interrupted') })
  syncBuiltinESMExports()
  try {
    await assert.rejects(store.init(), /interrupted/)
    assert.equal(fs.existsSync(file), false)
    assert.equal((await peekSessionIndex(cwd))[0]?.title, 'original')
  } finally {
    publish.mock.restore()
    syncBuiltinESMExports()
  }
  await store.init()
  assert.equal((await store.load('abc'))?.title, 'original')
  assert.equal((await store.load('abc'))?.messageCount, 1)
})

test('a stale failure in the backup cannot override a later retry during recovery', async t => {
  const { store, backup, dir, file } = await fixture(t)
  const meta = { id: 'abc', title: 'manual', createdAt, updatedAt: createdAt, messageCount: 1, lastTurnFailed: true }
  await writeFile(backup, JSON.stringify({ sessions: [meta] }))
  const failure = { type: 'turn_failure', id: 'f', userMessageId: 'first', error: 'failed', createdAt }
  await writeFile(join(dir, 'abc.jsonl'), line('first') + JSON.stringify(failure) + '\n')
  await store.init()
  await store.appendRecord('abc', { type: 'turn_retry', id: 'r', failureId: 'f', userMessageId: 'first', createdAt })
  await rm(file)
  await store.init()
  assert.equal((await store.load('abc'))?.lastTurnFailed, undefined)
  assert.equal((await store.load('abc'))?.title, 'manual')
  await writeFile(backup, '{')
  await rm(file)
  await store.init()
  assert.equal((await store.load('abc'))?.title, 'first')
  assert.ok(store.takeMigrationFindings().some(f => f.message.includes('备份也已损坏')))
})
