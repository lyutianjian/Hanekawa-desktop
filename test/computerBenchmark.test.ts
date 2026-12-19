import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const script = fileURLToPath(new URL('../scripts/computer-benchmark.mjs', import.meta.url))
function bench(...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
    timeout: 60_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
}

test('Computer matrix never accepts an arbitrary application, extra argument or implicit live flag', () => {
  for (const args of [['--live'], ['--live=/Applications/Safari.app'], ['--live=electron', '--other']]) {
    const result = bench(...args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Only --live=appkit/)
    assert.equal(result.stdout, '')
  }
})

interface CallMetrics {
  operation: string
  ms: number
  chars: number
  queueMs: number
  nativeRequests: number
  observations: number
  stages: Record<string, { count: number; elapsedMs: number }>
  nativeSampling: null
}

function checkSyntheticMetrics(call: CallMetrics) {
  assert.equal(call.nativeSampling, null)
  assert.ok(call.queueMs >= 0 && call.nativeRequests >= call.observations)
  assert.equal((call.stages.observe?.count ?? 0) + (call.stages.observe_with_screenshot?.count ?? 0), call.observations)
  if (call.stages.list_windows) assert.ok(call.stages.list_windows.elapsedMs >= 0)
}

interface Sample {
  scenario: string
  real: boolean
  status: string
  attempts: number
  verifiedByFixture: number
  calls: (CallMetrics & { visual?: string;
    readiness?: { reason: string }; effect?: string; rejected?: string; reasons: string[] })[]
  markers?: { initial: number; total: number; retained: number }
}

interface Task {
  condition: string
  strategy: string
  status: string
  decision: string
  firstUsableMs: number
  decisionMs?: number
  totalMs: number
  receiptChars: number
  toolCalls: number
  final: { fieldMatchesExpected: boolean; originUntouched: boolean; writes: number[]; clicks: number[]; expanded: boolean }
  calls: (CallMetrics & { wait?: string; mode: string; verified?: boolean; receiptChars: number })[]
}

function checkTasks(tasks: Task[]) {
  const conditions = ['immediate', 'delayed', 'never', 'noisy', 'slow', 'preexisting']
  assert.deepEqual(tasks.map(t => [t.condition, t.strategy]),
    conditions.flatMap(c => [[c, 'standalone'], [c, 'batch'], ...(['immediate', 'delayed'].includes(c) ? [[c, 'target']] : [])]))
  for (const task of tasks) {
    const { condition, calls, final } = task
    const batch = task.strategy === 'batch'
    assert.equal(task.status, 'passed')
    const targeted = task.strategy === 'target'
    assert.ok(task.firstUsableMs >= 0 && task.totalMs >= task.firstUsableMs)
    if (!targeted) assert.ok(task.decisionMs !== undefined && task.decisionMs >= 0 && task.totalMs >= task.decisionMs)
    assert.equal(task.toolCalls, calls.length)
    assert.equal(task.receiptChars, calls.reduce((sum, c) => sum + c.receiptChars, 0))
    for (const call of calls) {
      checkSyntheticMetrics(call)
      assert.ok(call.ms >= 0 && call.observations > 0)
      assert.ok(call.receiptChars > call.chars && call.receiptChars <= 40_000)
    }
    const operations = calls.map(c => c.operation)
    assert.deepEqual(operations.slice(0, 2), ['bind', batch || targeted ? 'batch' : 'set_value'])
    assert.deepEqual(final.writes, [0, 1])
    assert.equal(final.fieldMatchesExpected, true)
    assert.equal(final.originUntouched, true)
    if (batch) {
      assert.equal(calls[1].verified, false)
      assert.equal(calls[1].wait, condition === 'never' ? 'timed_out' : 'matched')
      if (['immediate', 'noisy', 'slow'].includes(condition)) assert.equal(calls[1].observations, 1)
    }
    if (condition === 'preexisting' || condition === 'never') {
      assert.equal(task.decision, condition === 'never' ? 'no_choices' : 'field_mismatch')
      assert.equal(operations.includes('click'), false)
      assert.deepEqual(final.clicks, [0, 0])
      assert.equal(final.expanded, condition === 'preexisting')
    } else {
      assert.equal(task.decision, 'choose')
      assert.deepEqual(final.clicks, [0, 1])
      if (targeted) {
        assert.deepEqual(operations, ['bind', 'batch'])
        assert.equal(calls[1].verified, false)
      } else assert.equal(operations.at(-1), 'click')
      assert.equal(calls.at(-1)?.mode, 'full')
      if (!targeted && (batch || condition === 'immediate')) assert.equal(task.toolCalls, 3)
    }
  }
}

test('Computer matrix exercises production host leases, control oracles and recovery offline',
  { skip: process.platform === 'win32' }, () => {
    const result = bench()
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.doesNotMatch(result.stdout, /needle|snapshotId|item-0|Destination|Lima|Lyon|Choose|FIXTURE_SECRET|\.app\//)
    const report = JSON.parse(result.stdout)
    assert.equal(report.evidence, 'synthetic stdio (no AX IPC)')
    assert.deepEqual(report.skippedLive, ['electron', 'chromium', 'appkit'])
    assert.equal(report.codex, null)
    assert.equal(report.modelTokens, null)
    assert.equal(report.modelTurns, null)
    assert.equal(report.taskErrorRate, 0)
    checkTasks(report.tasks)
    const samples: Sample[] = report.results
    assert.deepEqual(samples.map(s => s.scenario), ['web-cold', 'web-warm', 'appkit', 'settings', 'chat', 'article', 'canvas'])
    for (const sample of samples) {
      assert.equal(sample.real, false)
      assert.equal(sample.status, 'passed')
      assert.equal(sample.verifiedByFixture, sample.attempts)
      sample.calls.forEach(checkSyntheticMetrics)
      for (const call of sample.calls.filter(c => !c.rejected)) {
        assert.ok(call.ms >= 0 && call.chars > 0 && call.chars <= 28_000)
        assert.notEqual(call.operation, 'scroll')
      }
    }
    const [cold, warm, native, , chat, article, canvas] = samples
    assert.equal(cold.calls[0].readiness?.reason, 'ax_wake')
    assert.equal(cold.calls[0].observations, 2)
    assert.equal(warm.calls[0].observations, 1)
    assert.deepEqual(cold.calls.filter(c => !c.rejected).map(c => c.operation),
      ['bind', 'get_state', 'set_value', 'get_state', 'click', 'get_state'])
    assert.equal(warm.calls.filter(c => !c.rejected && c.operation === 'click').length, 1)
    for (const sample of [cold, warm, native]) {
      assert.equal(sample.attempts, sample === native ? 4 : 2)
      assert.equal(sample.calls.filter(c => c.rejected === 'STALE_SNAPSHOT').length, 1)
    }
    assert.equal(native.calls.find(c => c.operation === 'set_value')?.effect, 'matched')
    assert.ok(chat.calls.every(c => c.reasons.includes('virtualized')))
    assert.equal(article.markers?.retained, 180)
    assert.ok(article.markers!.initial < article.markers!.total)
    assert.ok(article.calls.slice(1).every(c => c.operation === 'read_page' && c.observations === 0))
    assert.equal(canvas.calls.at(-1)?.visual, 'empty')
  })
