// Usage: node scripts/computer-stale-snapshots.mjs <session.jsonl> [...]
// Only paired ToolRunner records count. Benchmark probes call the host/tool directly.
// Error codes are structured, but older and current receipts only explain the
// reason in the first line. Never emit that line or infer a copying mistake.
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'

function reason(content) {
  if (/^(Read get_state|Read a published snapshot|Read fresh state|Read a window snapshot|rootRef requires|No AX snapshot)/.test(content)) return 'missingSnapshot'
  if (/^(Snapshot expired|Batch window or snapshot expired)/.test(content)) return 'expiredSnapshotOrWindow'
  if (/^(Element is not in the latest|Invalid AX index)/.test(content)) return 'invalidRefOrIndex'
  if (/^(Use a published row|A published scoped ref)/.test(content)) return 'unpublishedRef'
  if (/^(Cannot use rootRef|Specify a scope|Element has no verified AX scope)/.test(content)) return 'scopeOrWindowMismatch'
  if (/^(Use the latest nextCursor|Text continuation)/.test(content)) return 'continuationUnavailable'
  if (/^(AX snapshot changed|AX scope changed|AX element content changed|Subtree |Element left|The text ancestor targets changed)/.test(content)) return 'observedStateChanged'
  return 'other'
}

const totals = {
  computerResults: 0, staleResults: 0, reasons: {}, untrackable: 0,
  episodes: 0, unresolved: 0, roundsToSameOperationSuccess: {},
}

function increment(counts, key) {
  counts[key] = (counts[key] ?? 0) + 1
}

async function analyze(path) {
  const calls = new Map()
  const pending = new Map()
  const rounds = new Map()
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line.trim()) continue
    const record = JSON.parse(line)
    if (record?.type === 'tool_use' && typeof record.id === 'string') {
      // A single-call model response has no modelOrder. Parallel calls share one round.
      const { turnId, input, modelOrder } = record
      const round = rounds.get(turnId) ?? { number: 0 }
      if (!modelOrder?.responseId || modelOrder.responseId !== round.responseId) round.number++
      round.responseId = modelOrder?.responseId
      rounds.set(turnId, round)
      if (record.tool === 'Computer') {
        const { appId, operation } = input ?? {}
        const key = [turnId, appId, operation].every(value => typeof value === 'string' && value.length)
          ? JSON.stringify([turnId, appId, operation]) : undefined
        calls.set(record.id, { key, turnId, number: round.number })
      }
      continue
    }
    if (record?.type !== 'tool_result' || record.tool !== 'Computer') continue
    const call = calls.get(record.toolUseId)
    if (!call) continue
    calls.delete(record.toolUseId)
    totals.computerResults++
    const { number, key, turnId } = call
    const trackable = key && turnId === record.turnId
    const start = pending.get(key)
    if (record.ok === false && record.errorDetails?.code === 'STALE_SNAPSHOT') {
      totals.staleResults++
      increment(totals.reasons, reason(record.content))
      if (!trackable) totals.untrackable++
      else if (start === undefined) {
        // Repeated stale results extend the same episode until a later round succeeds.
        pending.set(key, number)
        totals.episodes++
      }
    } else if (record.ok === true && trackable && start !== undefined && number > start) {
      increment(totals.roundsToSameOperationSuccess, number - start)
      pending.delete(key)
    }
  }
  totals.unresolved += pending.size
}

const paths = process.argv.slice(2)
if (!paths.length || paths.some(path => !path.endsWith('.jsonl'))) {
  console.error('用法：node scripts/computer-stale-snapshots.mjs <会话.jsonl> [...]')
  process.exitCode = 1
} else {
  try {
    for (const path of paths) await analyze(path)
    console.log(JSON.stringify(totals, null, 2))
  } catch {
    // JSON parse errors can include transcript excerpts.
    console.error('无法读取会话或解析 JSONL，未输出部分统计。')
    process.exitCode = 1
  }
}
