import assert from 'node:assert/strict'
import { parseComputerDescription, snapshotIdPattern } from './computer-finder-name-wait.mjs'

// Large escaped trees arrive as a JSON header followed by the AX lines.
// Image captions, if present, are outside that line count.
export function parseComputerReceipt(content) {
  const [header, ...lines] = content.split('\n')
  const envelope = JSON.parse(header)
  const count = envelope.data?.axTextLines
  if (count !== undefined) {
    assert.ok(lines.length >= count, 'Incomplete AX receipt')
    envelope.data.text = lines.slice(0, count).join('\n')
  }
  return envelope
}

// Focus and call counters are asynchronous telemetry, not fixture business state.
// Retain every other field so a stale ref still must leave both windows unchanged.
export function fixtureBusinessWindows(windows) {
  return Object.fromEntries(Object.entries(windows).map(([name, window]) => {
    const { focus, selectAllCalls, ...business } = window
    return [name, business]
  }))
}

function assertComplete(observation) {
  assert.equal(observation.complete, true, 'Native acceptance requires a complete observation')
  assert.equal(observation.truncated, false)
  assert.ok(observation.text.length <= 28_000, 'Native observation exceeds the product output budget')
  assert.ok(Number.isInteger(observation.revision) && observation.revision > 0)
  assert.ok(observation.text.startsWith('snapshotId=' + observation.snapshotId + ';'), 'Rows must publish fresh snapshot refs')
  assert.match(observation.snapshotId, snapshotIdPattern)
}

function axIndex(token) {
  const index = Number(token)
  assert.ok(Number.isInteger(index) && index >= 0 && index <= 2099 && String(index) === token, 'Invalid AX index')
  return index
}

function rows(observation) {
  const result = new Map()
  for (const line of observation.text.split('\n').slice(1)) {
    if (observation.mode === 'diff' && (line === 'No AX tree changes.' || line.startsWith('- ') || line.startsWith('shift '))) continue
    const row = line.match(/^([+~] )?(\t*)e(\d+)(?: \(from (s[a-f0-9-]+):e(\d+)\))? (.+)$/s)
    assert.ok(row, `Unrecognized native AX row: ${line}`)
    assert.ok(parseComputerDescription(row[6]), 'Missing native AX role')
    assert.equal(Boolean(row[1]), observation.mode === 'diff')
    if (row[4]) assert.equal(row[1], '~ ', 'Only a move can specify a source')
    const index = axIndex(row[3])
    assert.equal(result.has(index), false, 'Duplicate native AX index')
    result.set(index, row[2] + row[6])
  }
  return result
}

export function assertCompleteFull(observation) {
  assertComplete(observation)
  assert.equal(observation.mode, 'full')
  assert.equal(observation.baseRevision, null)
  const result = rows(observation)
  assert.ok(result.size > 0, 'Complete full observation must contain AX rows')
  return result
}

export function restoreCompleteDiff(before, diff) {
  const restored = assertCompleteFull(before)
  assertComplete(diff)
  assert.equal(diff.mode, 'diff')
  assert.equal(diff.baseRevision, before.revision, 'Diff must name the published full baseline')
  assert.ok(diff.revision > before.revision)
  assert.notEqual(diff.snapshotId, before.snapshotId)
  // Remove every old source before writing any new index: moves can form cycles,
  // and same-index replacements can publish an addition before its removal.
  const shifted = new Map()
  const lines = diff.text.split('\n').slice(1)
  assert.ok(lines.length && (lines.length === 1 || !lines.includes('No AX tree changes.')), 'Missing or contradictory AX diff')
  for (const line of lines) {
    if (line.startsWith('shift ')) {
      const match = line.match(/^shift (s[a-f0-9-]+):e(\d{1,4})\.\.e(\d{1,4}) -> e(\d{1,4})\.\.e(\d{1,4})$/)
      assert.ok(match, 'Malformed AX shift')
      assert.equal(match[1], before.snapshotId, 'Shift must reference the old snapshot')
      const [from, end, to, last] = match.slice(2).map(axIndex)
      assert.ok(from !== to && end - from >= 2 && end - from === last - to, 'Invalid AX shift')
      for (let i = from; i <= end; i++) {
        const target = to + i - from
        assert.ok(restored.has(i), 'Missing or reused AX shift source')
        assert.ok(!shifted.has(target), 'Duplicate AX shift destination')
        shifted.set(target, restored.get(i))
        restored.delete(i)
      }
      continue
    }
    const old = line.match(/^- (s[a-f0-9-]+):e(\d+)$/) ?? line.match(/^~ \s*e\d+ \(from (s[a-f0-9-]+):e(\d+)\)/)
    if (!old) {
      assert.equal(line.startsWith('- '), false, 'Malformed baseline removal')
      continue
    }
    assert.equal(old[1], before.snapshotId, 'Removal/move must reference the old snapshot')
    assert.ok(restored.delete(axIndex(old[2])), 'Removal/move must reference an existing baseline row')
  }
  const explicit = rows(diff)
  for (const [index, row] of shifted) {
    assert.ok(!restored.has(index) && !explicit.has(index), 'AX shift would overwrite a surviving or explicit row')
    restored.set(index, row)
  }
  for (const [index, row] of explicit) restored.set(index, row)
  return restored
}

export function assertRestoredDiff(before, diff, full) {
  assert.ok(full.revision > diff.revision)
  assert.notEqual(full.snapshotId, diff.snapshotId)
  assert.deepEqual(restoreCompleteDiff(before, diff), assertCompleteFull(full),
    'Applying native diff must reconstruct the independently refreshed full tree')
}

export function refFromCompleteDiff(before, diff, label, role) {
  const matches = [...restoreCompleteDiff(before, diff)]
    .filter(([, row]) => row.includes(label) && (!role || parseComputerDescription(row.trimStart())?.role === role))
  assert.equal(matches.length, 1, `Expected one restored AX ref for ${label}`)
  return `${diff.snapshotId}:e${matches[0][0]}`
}

export function assertTruncatedFull(observation) {
  assert.equal(observation.mode, 'full')
  assert.equal(observation.baseRevision, null)
  assert.equal(observation.truncated, true, 'Long-list fixture must exercise output truncation')
  assert.equal(observation.complete, false)
  assert.ok(observation.text.length <= 28_000)
  assert.match(observation.text, /Output truncated/)
}
