import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionStore } from '../src/sessions/service.js'
import type { SessionRecord } from '../src/harness/types.js'
import { getSessionsDir } from '../src/utils/paths.js'
import { parseJsonLines } from '../src/utils/json.js'

async function makeTempCwd(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'hanekawa-session-ext-'))
}

async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}

function makeMessageRecord(id: string, content: string, role: 'user' | 'assistant' = 'user'): SessionRecord {
  return {
    type: 'message',
    id,
    role,
    content,
    createdAt: new Date().toISOString(),
  }
}

test('truncateToMessage keeps the exact prefix on disk and counts only messages in the index', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()
    const createdAt = new Date().toISOString()
    const records = [
      makeMessageRecord('first', 'hello'),
      { type: 'tool_use', id: 'call', tool: 'Read', input: { path: 'a.txt' }, riskLevel: 'safe', createdAt },
      { type: 'tool_result', id: 'result', toolUseId: 'call', tool: 'Read', ok: true, content: 'a\nb', createdAt },
      makeMessageRecord('reply', 'done', 'assistant'),
      { type: 'compact_boundary', id: 'boundary', summary: 'summary', preTokens: 42, createdAt },
      makeMessageRecord('last', 'next'),
    ] satisfies SessionRecord[]

    for (const [index, target] of records.entries()) {
      const session = await store.create()
      for (const record of records) await store.appendRecord(session.id, record)
      const result = await store.truncateToMessage(session.id, target.id)
      assert.equal(result.success, true, result.error)
      const expected = records.slice(0, index + 1)
      assert.deepEqual(await store.loadRecords(session.id), expected, target.id)
      const jsonl = path.join(getSessionsDir(cwd), session.id + '.jsonl')
      assert.deepEqual(parseJsonLines<SessionRecord>(await readFile(jsonl, 'utf8')), expected, target.id)
      const meta = await store.load(session.id)
      assert.equal(meta?.messageCount, expected.filter(record => record.type === 'message').length, target.id)
    }
  } finally {
    await cleanup(cwd)
  }
})

test('truncateToMessage returns error when target message ID does not exist', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    const session = await store.create()
    await store.appendRecord(session.id, makeMessageRecord('msg-1', 'hello'))
    await store.appendRecord(session.id, makeMessageRecord('msg-2', 'world', 'assistant'))

    const result = await store.truncateToMessage(session.id, 'nonexistent-id')
    assert.equal(result.success, false)
    assert.ok(result.error, 'error message should be present')
    assert.match(result.error!, /not found|nonexistent-id/i)

    // The original file should be unchanged.
    const records = await store.loadRecords(session.id)
    assert.equal(records.length, 2)
  } finally {
    await cleanup(cwd)
  }
})

test('truncateToMessage returns error when session JSONL file is missing', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    // Use a session ID that has never had any records written.
    const result = await store.truncateToMessage(
      '00000000-0000-4000-8000-000000000000',
      'msg-1',
    )
    assert.equal(result.success, false)
    assert.ok(result.error)
    assert.match(result.error!, /not found/i)
  } finally {
    await cleanup(cwd)
  }
})

test('truncateToMessage tolerates malformed JSONL lines and skips them when scanning', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    const session = await store.create()
    const sessionsDir = getSessionsDir(cwd)
    const jsonlPath = path.join(sessionsDir, `${session.id}.jsonl`)

    // Write a JSONL file containing a corrupt line interleaved with valid records.
    const valid1 = JSON.stringify(makeMessageRecord('msg-1', 'one'))
    const corrupt = '{not valid json'
    const valid2 = JSON.stringify(makeMessageRecord('msg-2', 'two', 'assistant'))
    const valid3 = JSON.stringify(makeMessageRecord('msg-3', 'three'))
    await writeFile(jsonlPath, `${valid1}\n${corrupt}\n${valid2}\n${valid3}\n`, 'utf8')

    const result = await store.truncateToMessage(session.id, 'msg-2')
    assert.equal(result.success, true)

    // After truncation, file should contain valid1, corrupt, valid2 lines.
    const remaining = await readFile(jsonlPath, 'utf8')
    const remainingLines = remaining.split('\n').filter((l) => l.length > 0)
    assert.equal(remainingLines.length, 3)
    assert.equal(remainingLines[0], valid1)
    assert.equal(remainingLines[1], corrupt)
    assert.equal(remainingLines[2], valid2)
  } finally {
    await cleanup(cwd)
  }
})

test('getCheckpointMappings returns an empty array when no checkpoints exist', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    const session = await store.create('empty-checkpoints test')

    const mappings = await store.getCheckpointMappings(session.id)
    assert.deepEqual(mappings, [])
  } finally {
    await cleanup(cwd)
  }
})

test('getCheckpointMappings returns an empty array when session metadata file is missing', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    // Use a session ID that was never created.
    const mappings = await store.getCheckpointMappings('11111111-1111-4111-8111-111111111111')
    assert.deepEqual(mappings, [])
  } finally {
    await cleanup(cwd)
  }
})

test('checkpoint mappings persist in insertion order across store instances', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()
    const session = await store.create()
    const entries = [
      { messageId: 'msg-1', commitHash: 'a1b2c3d4e5f6' },
      { messageId: 'msg-2', commitHash: 'f6e5d4c3b2a1' },
    ]
    for (const entry of entries) await store.addCheckpointMapping(session.id, entry.messageId, entry.commitHash)
    const mappings = await store.getCheckpointMappings(session.id)
    assert.deepEqual(mappings.map(({ messageId, commitHash }) => ({ messageId, commitHash })), entries)
    for (const mapping of mappings) assert.ok(Number.isFinite(Date.parse(mapping.createdAt)))
    assert.deepEqual((await new SessionStore(cwd).load(session.id))?.checkpoints, mappings)
  } finally {
    await cleanup(cwd)
  }
})

test('concurrent session creates preserve every index entry', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    const created = await Promise.all(
      Array.from({ length: 20 }, (_, index) => store.create(`session ${index}`)),
    )

    const sessions = await store.list()
    const indexedIds = new Set(sessions.map((session) => session.id))
    for (const session of created) {
      assert.ok(indexedIds.has(session.id), `missing session ${session.id}`)
    }
  } finally {
    await cleanup(cwd)
  }
})

test('concurrent appendRecord calls preserve messageCount metadata', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()
    const session = await store.create()

    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.appendRecord(session.id, makeMessageRecord(`msg-${index}`, `message ${index}`)),
      ),
    )

    const records = await store.loadRecords(session.id)
    const meta = await store.load(session.id)
    assert.equal(records.length, 20)
    assert.equal(meta?.messageCount, 20)
  } finally {
    await cleanup(cwd)
  }
})

test('concurrent addCheckpointMapping calls preserve every checkpoint', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()
    const session = await store.create()

    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.addCheckpointMapping(session.id, `msg-${index}`, `hash-${index}`),
      ),
    )

    const mappings = await store.getCheckpointMappings(session.id)
    assert.equal(mappings.length, 20)
    const messageIds = new Set(mappings.map((mapping) => mapping.messageId))
    for (let index = 0; index < 20; index++) {
      assert.ok(messageIds.has(`msg-${index}`), `missing checkpoint msg-${index}`)
    }
  } finally {
    await cleanup(cwd)
  }
})

test('loadRecordsWithDiagnostics reports malformed JSONL lines while returning valid records', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    const session = await store.create()
    const sessionsDir = getSessionsDir(cwd)
    const jsonlPath = path.join(sessionsDir, `${session.id}.jsonl`)
    await writeFile(jsonlPath, `${JSON.stringify(makeMessageRecord('msg-1', 'hello'))}\n{bad json\n`, 'utf8')

    const result = await store.loadRecordsWithDiagnostics(session.id)
    assert.equal(result.records.length, 1)
    const malformed = result.diagnostics.find((diagnostic) => diagnostic.code === 'malformed_jsonl')
    assert.ok(malformed)
    assert.equal(malformed.line, 2)
  } finally {
    await cleanup(cwd)
  }
})

test('loadRecordsWithDiagnostics leaves orphan tool records to request preparation repair', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    const session = await store.create()
    const sessionsDir = getSessionsDir(cwd)
    const jsonlPath = path.join(sessionsDir, `${session.id}.jsonl`)
    const orphan = {
      type: 'tool_use',
      id: 'call-1',
      tool: 'Grep',
      input: {},
      riskLevel: 'safe',
      createdAt: '2026-05-10T00:00:00.000Z',
      turnId: 'turn-1',
    }
    await writeFile(jsonlPath, `${JSON.stringify(orphan)}\n`, 'utf8')

    const result = await store.loadRecordsWithDiagnostics(session.id)
    assert.equal(result.records.length, 1)
    assert.equal(result.diagnostics.length, 0)
  } finally {
    await cleanup(cwd)
  }
})

test('list rebuilds missing index metadata from JSONL', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    const session = await store.create()
    await store.appendRecord(session.id, makeMessageRecord('msg-1', 'rebuilt title'))
    await rm(path.join(getSessionsDir(cwd), 'index.sqlite'), { force: true })

    const sessions = await store.list()
    const rebuilt = sessions.find((item) => item.id === session.id)
    assert.ok(rebuilt)
    assert.equal(rebuilt!.messageCount, 1)
    assert.equal(rebuilt!.title, 'rebuilt title')
  } finally {
    await cleanup(cwd)
  }
})

test('legacy checkpoint sidecar is migrated into index lookup', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    const session = await store.create()
    const legacyPath = path.join(getSessionsDir(cwd), `${session.id}.json`)
    await writeFile(legacyPath, JSON.stringify({
      meta: {
        id: session.id,
        shortId: session.shortId,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        messageCount: 0,
        checkpoints: [{ messageId: 'msg-1', commitHash: 'hash-1', createdAt: '2026-05-19T00:00:00.000Z' }],
      },
      records: [],
    }), 'utf8')

    const mappings = await store.getCheckpointMappings(session.id)
    assert.equal(mappings.length, 1)
    assert.equal(mappings[0]?.commitHash, 'hash-1')

    const indexed = await new SessionStore(cwd).load(session.id)
    assert.equal(indexed?.checkpoints?.[0]?.commitHash, 'hash-1')
  } finally {
    await cleanup(cwd)
  }
})

test('truncateToMessage removes checkpoint mappings after the retained history', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    const session = await store.create()
    await store.appendRecord(session.id, makeMessageRecord('msg-1', 'one'))
    await store.addCheckpointMapping(session.id, 'msg-1', 'hash-1')
    await store.appendRecord(session.id, makeMessageRecord('msg-2', 'two'))
    await store.addCheckpointMapping(session.id, 'msg-2', 'hash-2')

    const result = await store.truncateToMessage(session.id, 'msg-1')
    assert.equal(result.success, true)

    const mappings = await store.getCheckpointMappings(session.id)
    assert.equal(mappings.length, 1)
    assert.equal(mappings[0]?.messageId, 'msg-1')
  } finally {
    await cleanup(cwd)
  }
})

test('truncateToMessage returns an error when the JSONL path is a directory', async () => {
  const cwd = await makeTempCwd()
  try {
    const store = new SessionStore(cwd)
    await store.init()

    const session = await store.create()
    await store.appendRecord(session.id, makeMessageRecord('msg-1', 'hello'))
    await store.appendRecord(session.id, makeMessageRecord('msg-2', 'world', 'assistant'))

    const jsonlPath = path.join(getSessionsDir(cwd), session.id + '.jsonl')
    await rm(jsonlPath)
    await mkdir(jsonlPath)

    const result = await store.truncateToMessage(session.id, 'msg-1')
    assert.equal(result.success, false)
    assert.ok(result.error, 'error message should be returned')
    assert.match(
      result.error!,
      /Failed to truncate session|EISDIR|illegal operation|directory/i,
      `unexpected error message: ${result.error}`,
    )
  } finally {
    await cleanup(cwd)
  }
})
