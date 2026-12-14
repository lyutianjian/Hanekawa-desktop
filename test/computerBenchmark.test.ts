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

interface Sample {
  scenario: string
  real: boolean
  status: string
  attempts: number
  verifiedByFixture: number
  calls: { operation: string; ms: number; observations: number; chars: number; visual?: string;
    readiness?: { reason: string }; effect?: string; rejected?: string; reasons: string[] }[]
  markers?: { initial: number; total: number; retained: number }
}

test('Computer matrix exercises production host leases, control oracles and recovery offline',
  { skip: process.platform === 'win32' }, () => {
    const result = bench()
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.doesNotMatch(result.stdout, /needle|snapshotId|item-0|Destination|FIXTURE_SECRET|\.app\//)
    const report = JSON.parse(result.stdout)
    assert.equal(report.evidence, 'synthetic stdio (no AX IPC)')
    assert.deepEqual(report.skippedLive, ['electron', 'chromium', 'appkit'])
    assert.equal(report.codex, null)
    assert.equal(report.modelTokens, null)
    const samples: Sample[] = report.results
    assert.deepEqual(samples.map(s => s.scenario), ['web-cold', 'web-warm', 'appkit', 'settings', 'chat', 'article', 'canvas'])
    for (const sample of samples) {
      assert.equal(sample.real, false)
      assert.equal(sample.status, 'passed')
      assert.equal(sample.verifiedByFixture, sample.attempts)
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
