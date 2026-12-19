import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/computer-stale-snapshots.mjs', import.meta.url))
async function analyze(...sessions: unknown[][]) {
  const root = await mkdtemp(join(tmpdir(), 'computer-stale-'))
  try {
    const paths = await Promise.all(sessions.map(async (records, i) => {
      const path = join(root, i + '.jsonl')
      await writeFile(path, records.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'))
      return path
    }))
    const result = spawnSync(process.execPath, [script, ...paths], { encoding: 'utf8' })
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE|app-secret|turn-secret|click/)
    return result
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function call(id: string, failure?: string, operation = 'click', appId = 'app-secret', turnId = 'turn-secret', responseId?: string) {
  return [
    { type: 'tool_use', id, turnId, tool: 'Computer', input: { operation, appId, value: 'PRIVATE' }, modelOrder: responseId ? { responseId } : undefined },
    { type: 'tool_result', toolUseId: id, turnId, tool: 'Computer', ok: !failure, content: failure ?? 'PRIVATE',
      errorDetails: failure ? { code: 'STALE_SNAPSHOT' } : undefined },
  ]
}

test('stale episodes count tool-bearing replies, excluding same-response successes and unrelated bindings', async () => {
  const result = await analyze([
    ...call('1', 'Snapshot expired. Read the app again.', 'click', 'app-secret', 'turn-secret', 'parallel'),
    ...call('2', undefined, 'click', 'app-secret', 'turn-secret', 'parallel'),
    ...call('3', undefined, 'get_state'),
    ...call('4', undefined, 'click', 'other'),
    ...call('5', 'Use a published row or expand the first omitted ref with rootRef.'),
    { type: 'tool_use', tool: 'Read', id: '6', turnId: 'turn-secret' },
    ...call('7'),
  ])
  assert.equal(result.status, 0)
  assert.deepEqual(JSON.parse(result.stdout), {
    computerResults: 6, staleResults: 2, reasons: { expiredSnapshotOrWindow: 1, unpublishedRef: 1 },
    episodes: 1, unresolved: 0, untrackable: 0, roundsToSameOperationSuccess: { 5: 1 },
  })
})

test('stale counts isolate turns and files, omit benchmark probes and avoid guessing missing identities', async () => {
  const result = await analyze([
    { scenario: 'web', errorCode: 'STALE_SNAPSHOT', operation: 'click' },
    ...call('1', 'PRIVATE'),
    ...call('2', undefined, 'click', 'app-secret', 'other'),
    ...call('3', 'AX element content changed since observation.', 'click', ''),
    ...call('4', 'Read get_state or screenshot before acting.', 'click', 'app-secret', ''),
  ], call('1'))
  assert.equal(result.status, 0)
  assert.deepEqual(JSON.parse(result.stdout), {
    computerResults: 5, staleResults: 3, reasons: { other: 1, observedStateChanged: 1, missingSnapshot: 1 },
    episodes: 1, unresolved: 1, untrackable: 2, roundsToSameOperationSuccess: {},
  })
})

test('malformed transcripts expose neither partial counts nor JSON excerpts', async () => {
  const result = await analyze([...call('1', 'PRIVATE'), 'PRIVATE invalid JSON'])
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
})
