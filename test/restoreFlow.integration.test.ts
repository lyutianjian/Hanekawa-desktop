import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { FileHistoryService } from '../src/services/fileHistory/fileHistoryService.js'
import { SessionStore } from '../src/sessions/service.js'
import type { SessionRecord } from '../src/harness/types.js'
import { buildRewindSummaryRewrite } from '../src/runtime/rewindSummary.js'

async function makeTempCwd(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'hanekawa-restore-flow-'))
}

async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}

/**
 * File history lands under the *global* `.hanekawa`, resolved through `homedir()`
 * on every call, so a fake home keeps this suite off the real one.
 */
let home = ''
const originalHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }

/** A service that has already taken the snapshot `messageId` names. */
async function startTurn(cwd: string, sessionId: string, messageId: string): Promise<FileHistoryService> {
  const service = new FileHistoryService(cwd, sessionId)
  await service.init()
  await service.makeSnapshot(messageId)
  return service
}

function makeUserRecord(id: string, content: string): SessionRecord {
  return {
    type: 'message',
    id,
    role: 'user',
    content,
    createdAt: new Date().toISOString(),
  }
}

function makeAssistantRecord(id: string, content: string): SessionRecord {
  return {
    type: 'message',
    id,
    role: 'assistant',
    content,
    createdAt: new Date().toISOString(),
  }
}

describe('Integration: full restore flow', () => {
  before(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-restore-flow-home-'))
    process.env.HOME = home
    process.env.USERPROFILE = home
  })

  after(async () => {
    process.env.HOME = originalHome.HOME
    process.env.USERPROFILE = originalHome.USERPROFILE
    await rm(home, { recursive: true, force: true })
  })

  it('select checkpoint → truncate JSONL → restore files → verify file state restored', async () => {
    const cwd = await makeTempCwd()
    try {
      // Setup: create session with records
      const store = new SessionStore(cwd)
      await store.init()
      const session = await store.create('restore test')

      // Create a file and open the first turn's snapshot
      const filePath = path.join(cwd, 'data.txt')
      await writeFile(filePath, 'version 1\n', 'utf8')

      // Append user message and snapshot the turn it starts
      const userMsg1 = makeUserRecord('msg-1', 'first question')
      await store.appendRecord(session.id, userMsg1)
      const history = await startTurn(cwd, session.id, 'msg-1')

      // Append assistant response
      await store.appendRecord(session.id, makeAssistantRecord('resp-1', 'first answer'))

      // The agent edits the file, which is what puts it under history
      await history.trackEdit(filePath)
      await writeFile(filePath, 'version 2\n', 'utf8')
      const userMsg2 = makeUserRecord('msg-2', 'second question')
      await store.appendRecord(session.id, userMsg2)
      await history.makeSnapshot('msg-2')

      await store.appendRecord(session.id, makeAssistantRecord('resp-2', 'second answer'))

      // Verify we have 4 records
      const beforeRecords = await store.loadRecords(session.id)
      assert.equal(beforeRecords.length, 4)

      // --- RESTORE FLOW ---
      // Step 1: Truncate to before msg-1
      const truncResult = await store.truncateBeforeMessage(session.id, 'msg-1')
      assert.equal(truncResult.success, true)

      // Step 2: Verify JSONL truncated
      const afterRecords = await store.loadRecords(session.id)
      assert.equal(afterRecords.length, 0)

      // Step 3: restore the tracked files to the first turn's snapshot
      const restoreResult = await history.rewindTo('msg-1')
      assert.equal(restoreResult.success, true)

      // Step 4: Verify file content reverted
      const restoredContent = await readFile(filePath, 'utf8')
      assert.equal(restoredContent, 'version 1\n')
    } finally {
      await cleanup(cwd)
    }
  })

  it('restore code only leaves session records unchanged', async () => {
    const cwd = await makeTempCwd()
    try {
      const store = new SessionStore(cwd)
      await store.init()
      const session = await store.create('code only restore test')

      const filePath = path.join(cwd, 'data.txt')
      await writeFile(filePath, 'version 1\n', 'utf8')

      await store.appendRecord(session.id, makeUserRecord('msg-1', 'first question'))
      const history = await startTurn(cwd, session.id, 'msg-1')
      await store.appendRecord(session.id, makeAssistantRecord('resp-1', 'first answer'))

      await history.trackEdit(filePath)
      await writeFile(filePath, 'version 2\n', 'utf8')
      const beforeRecords = await store.loadRecords(session.id)
      assert.equal(beforeRecords.length, 2)

      const restoreResult = await history.rewindTo('msg-1')
      assert.equal(restoreResult.success, true)

      const afterRecords = await store.loadRecords(session.id)
      assert.deepEqual(afterRecords.map((record) => 'id' in record ? record.id : null), ['msg-1', 'resp-1'])
      assert.equal(await readFile(filePath, 'utf8'), 'version 1\n')
    } finally {
      await cleanup(cwd)
    }
  })

  it('partial failure: truncation succeeds but the restore fails', async () => {
    const cwd = await makeTempCwd()
    try {
      const store = new SessionStore(cwd)
      await store.init()
      const session = await store.create('partial fail test')

      await writeFile(path.join(cwd, 'file.txt'), 'content\n', 'utf8')

      const userMsg = makeUserRecord('msg-1', 'hello')
      await store.appendRecord(session.id, userMsg)
      const history = await startTurn(cwd, session.id, 'msg-1')

      await store.appendRecord(session.id, makeAssistantRecord('resp-1', 'world'))

      // Truncation should succeed
      const truncResult = await store.truncateBeforeMessage(session.id, 'msg-1')
      assert.equal(truncResult.success, true)

      // A message with no snapshot should fail gracefully
      const restoreResult = await history.rewindTo('msg-does-not-exist')
      assert.equal(restoreResult.success, false)
      assert.ok(restoreResult.error)

      // The JSONL is already truncated (partial success state)
      const records = await store.loadRecords(session.id)
      assert.equal(records.length, 0)
    } finally {
      await cleanup(cwd)
    }
  })

  it('full failure: truncation fails, session remains unchanged', async () => {
    const cwd = await makeTempCwd()
    try {
      const store = new SessionStore(cwd)
      await store.init()
      const session = await store.create('full fail test')

      await store.appendRecord(session.id, makeUserRecord('msg-1', 'hello'))
      await store.appendRecord(session.id, makeAssistantRecord('resp-1', 'world'))

      // Try to truncate to a non-existent message ID
      const truncResult = await store.truncateBeforeMessage(session.id, 'nonexistent-id')
      assert.equal(truncResult.success, false)
      assert.ok(truncResult.error)
      assert.match(truncResult.error!, /not found/i)

      // Session should be unchanged
      const records = await store.loadRecords(session.id)
      assert.equal(records.length, 2)
    } finally {
      await cleanup(cwd)
    }
  })

  for (const [decision, expected] of [
    ['summarize-from-here', ['msg-1', 'resp-1', 'compact']],
    ['summarize-up-to-here', ['compact', 'msg-2', 'resp-2']],
  ] as const) {
    it(`${decision} persists the summary and leaves files unchanged`, async () => {
      const cwd = await makeTempCwd()
      try {
        const store = new SessionStore(cwd)
        await store.init()
        const session = await store.create(decision)
        const filePath = path.join(cwd, 'file.txt')
        await writeFile(filePath, 'current worktree\n', 'utf8')

        await store.appendRecord(session.id, makeUserRecord('msg-1', 'first'))
        await store.appendRecord(session.id, makeAssistantRecord('resp-1', 'first answer'))
        await store.appendRecord(session.id, makeUserRecord('msg-2', 'second'))
        await store.appendRecord(session.id, makeAssistantRecord('resp-2', 'second answer'))

        const rewrite = await buildRewindSummaryRewrite({
          records: await store.loadRecords(session.id),
          targetMessageId: 'msg-2',
          decision,
          summarize: async () => ({ summary: 'summary text', preTokens: 20 }),
          createId: () => 'compact',
        })
        await store.replaceRecords(session.id, rewrite.nextRecords)

        const records = await store.loadRecords(session.id)
        assert.deepEqual(records.map(record => record.id), expected)
        assert.equal(records.find(record => record.type === 'compact_boundary')?.summary, 'summary text')
        assert.equal(await readFile(filePath, 'utf8'), 'current worktree\n')
      } finally {
        await cleanup(cwd)
      }
    })
  }
})
