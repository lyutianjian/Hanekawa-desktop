import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { UsageScanner } from '../src/desktop/usageStats.js'
import { getSessionsDir } from '../src/utils/paths.js'

function turn(at: Date, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: 'turn',
    created_at: at.toISOString(),
    session_id: 's',
    model: 'm1',
    input_tokens: 10,
    cache_creation_tokens: 5,
    cache_read_tokens: 100,
    response_tokens: 20,
    cache_hit_rate: null,
    tool_calls: 0,
    duration_ms: 1,
    ...over,
  })
}

async function scratchRoot(): Promise<{ root: string; dir: string; history: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-usage-'))
  const dir = getSessionsDir(root)
  await mkdir(dir, { recursive: true })
  return { root, dir, history: path.join(root, 'usage-history.json'), cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('scan buckets turns by local day, hour and model across projects', async () => {
  const a = await scratchRoot()
  const b = await scratchRoot()
  try {
    const first = new Date(2026, 9, 5, 14, 30)
    await writeFile(
      path.join(a.dir, 's1.metrics.jsonl'),
      [turn(first), turn(new Date(2026, 9, 5, 15), { model: 'm2' }), turn(new Date(2026, 9, 6, 9)), 'not json', JSON.stringify({ event: 'compact' })].join('\n') + '\n',
    )
    await writeFile(path.join(b.dir, 's2.metrics.jsonl'), turn(new Date(2026, 9, 6, 9)) + '\n')

    const { days } = await new UsageScanner(a.history).scan([a.root, b.root])

    assert.deepEqual(days.map((day) => day.day), ['2026-10-05', '2026-10-06'])
    assert.deepEqual(
      days.map((day) => [day.sessions, day.turns, day.tokens]),
      [[1, 2, 270], [1, 2, 270]],
    )
    assert.equal(days[0]!.hours[14], 1)
    assert.equal(days[0]!.hours[15], 1)
    assert.deepEqual(days[0]!.models, { m1: 135, m2: 135 })
  } finally {
    await a.cleanup()
    await b.cleanup()
  }
})

test('scan with no projects or no metrics returns no days', async () => {
  const a = await scratchRoot()
  try {
    assert.deepEqual(await new UsageScanner(a.history).scan([]), { days: [] })
    assert.deepEqual(await new UsageScanner(a.history).scan([a.root]), { days: [] })
  } finally {
    await a.cleanup()
  }
})

test('scan reuses unchanged files, re-reads changed ones and keeps removed ones', async () => {
  const a = await scratchRoot()
  try {
    const file = path.join(a.dir, 's1.metrics.jsonl')
    await writeFile(file, turn(new Date(2026, 9, 5, 14)) + '\n')
    const scanner = new UsageScanner(a.history)
    assert.equal((await scanner.scan([a.root])).days[0]!.turns, 1)

    // Same size and mtime, different content: only the cache can still say 1 turn at 14h.
    const stamp = new Date(2026, 9, 5)
    await utimes(file, stamp, stamp)
    await scanner.scan([a.root])
    await writeFile(file, turn(new Date(2026, 9, 5, 15)) + '\n')
    await utimes(file, stamp, stamp)
    const cached = (await scanner.scan([a.root])).days[0]!
    assert.equal(cached.hours[14], 1)

    await appendFile(file, turn(new Date(2026, 9, 5, 16)) + '\n')
    assert.equal((await scanner.scan([a.root])).days[0]!.turns, 2)

    await rm(file)
    assert.equal((await scanner.scan([a.root])).days[0]!.turns, 2)
    assert.equal((await new UsageScanner(a.history).scan([])).days[0]!.turns, 2)
  } finally {
    await a.cleanup()
  }
})

test('scan includes auxiliary and per-request spend without recounting response metadata', async () => {
  const a = await scratchRoot()
  try {
    const created_at = new Date(2026, 9, 5, 14).toISOString()
    const usage = { input_tokens: 50, cache_read_tokens: 20, response_tokens: 5 }
    const metrics = ['compact', 'aux_usage', 'subagent_usage', 'request_usage'].map((event) => JSON.stringify({ event, created_at, model: 'helper', usage }))
    await writeFile(path.join(a.dir, 's.metrics.jsonl'), [turn(new Date(created_at)), turn(new Date(created_at), { usageRecorded: true }), ...metrics].join('\n'))
    const [day] = (await new UsageScanner(a.history).scan([a.root])).days
    assert.equal(day!.tokens, 135 + 4 * 75)
    assert.equal(day!.turns, 2)
    assert.deepEqual(day!.models, { m1: 135, helper: 300 })
  } finally { await a.cleanup() }
})

test('v1 migration backs up and deduplicates renamed paths while preserving deleted sessions', async () => {
  const a = await scratchRoot()
  try {
    const file = path.join(a.dir, 's.metrics.jsonl')
    await writeFile(file, turn(new Date(2026, 9, 5, 14)))
    await new UsageScanner(a.history).scan([a.root])
    const current = JSON.parse(await readFile(a.history, 'utf8'))
    const cached = current.files.s
    const oldPath = file.replace('/.hanekawa/', '/.myagent/')
    const deletedPath = path.join(a.dir, 'deleted.metrics.jsonl')
    const legacy = { version: 1, files: { [file]: cached, [oldPath]: cached, [deletedPath]: cached } }
    await writeFile(a.history, JSON.stringify(legacy))
    const result = await new UsageScanner(a.history).scan([a.root])
    assert.equal(result.days[0]!.tokens, 270)
    assert.equal(result.days[0]!.sessions, 2)
    assert.deepEqual(JSON.parse(await readFile(`${a.history}.v1.bak`, 'utf8')), legacy)
    const migrated = JSON.parse(await readFile(a.history, 'utf8'))
    assert.equal(migrated.version, 3)
    assert.deepEqual(Object.keys(migrated.files).sort(), ['deleted', 's'])
    assert.deepEqual(await new UsageScanner(a.history).scan([a.root]), result)
    await rm(file)
    assert.deepEqual(await new UsageScanner(a.history).scan([]), result)
  } finally { await a.cleanup() }
})

test('a migrated cache still reparses old files first discovered on a later scan', async () => {
  const a = await scratchRoot()
  try {
    const file = path.join(a.dir, 's.metrics.jsonl')
    const at = new Date(2026, 9, 5, 14)
    await writeFile(file, turn(at))
    await new UsageScanner(a.history).scan([a.root])
    const cached = JSON.parse(await readFile(a.history, 'utf8')).files.s
    // A v1 cache had no auxiliary spend, even if mtime and size match.
    await writeFile(file, [turn(at), JSON.stringify({ event: 'aux_usage', created_at: at.toISOString(), model: 'helper', usage: { input_tokens: 50, cache_read_tokens: 0, response_tokens: 5 } })].join('\n'))
    const info = await stat(file)
    await writeFile(a.history, JSON.stringify({ version: 1, files: { [file]: { ...cached, size: info.size, mtimeMs: info.mtimeMs } } }))
    await new UsageScanner(a.history).scan([])
    assert.equal((await new UsageScanner(a.history).scan([a.root])).days[0]!.tokens, 190)
  } finally { await a.cleanup() }
})

test('scanDashboard aggregates slices, filters TPS outliers, retains 30d logs, and resolves fallback endpoints', async () => {
  const a = await scratchRoot()
  try {
    const now = new Date(2026, 9, 15, 12, 0)
    const recent = new Date(2026, 9, 15, 10, 30)
    const old = new Date(2026, 7, 1, 10, 0) // > 30 days before `now`
    const req = (at: Date, over: Record<string, unknown> = {}) => JSON.stringify({
      event: 'request_usage',
      created_at: at.toISOString(),
      session_id: 's1',
      model: 'claude-sonnet-4-6',
      source: 'foreground',
      endpoint: 'Anthropic',
      duration_ms: 3200,
      first_token_ms: 1200,
      usage: {
        input_tokens: 100,
        cache_creation_tokens: 50,
        cache_read_tokens: 850,
        response_tokens: 200,
        cost: { amounts: { USD: 0.01 } },
      },
      ...over,
    })

    await writeFile(
      path.join(a.dir, 's1.metrics.jsonl'),
      [
        req(recent, { stream_speed: { tokens: 90, durationMs: 1500, chunks: 12, source: 'api' } }),
        req(new Date(2026, 9, 15, 10, 35), {
          duration_ms: 900,
          first_token_ms: 800,
          usage: { input_tokens: 50, cache_read_tokens: 50, response_tokens: 20, cost: { amounts: { USD: 0.002 } } },
        }),
        // Legacy timing alone must not produce a speed.
        req(new Date(2026, 9, 15, 10, 40), {
          duration_ms: 8666,
          first_token_ms: 8400,
          usage: { input_tokens: 10, cache_read_tokens: 0, response_tokens: 300, cost: { amounts: { USD: 0.005 } } },
        }),
        // Historical record without endpoint (> 30d old): stays in slices, omitted from recent logs, falls back to endpoint map
        req(old, {
          model: 'deepseek-chat',
          endpoint: undefined,
          duration_ms: undefined,
          first_token_ms: undefined,
          usage: { input_tokens: 400, cache_read_tokens: 100, response_tokens: 150, cost: { amounts: { CNY: 0.5 } } },
        }),
      ].join('\n') + '\n',
    )

    const fallbackEndpoints = new Map([['deepseek-chat', 'DeepSeek']])
    const dashboard = await new UsageScanner(a.history).scanDashboard([a.root], fallbackEndpoints, now)

    assert.equal(dashboard.logs.length, 3)
    assert.equal(dashboard.logs[0]!.firstTokenMs, 8400)
    assert.equal(dashboard.logs[0]!.streamSpeed, undefined)
    assert.equal(dashboard.logs[2]!.streamSpeed?.tokens, 90)
    assert.equal(dashboard.slices.length, 2)

    const oldSlice = dashboard.slices.find((s) => s.model === 'deepseek-chat')!
    assert.equal(oldSlice.endpoint, 'DeepSeek')
    assert.equal(oldSlice.costAmounts.CNY, 0.5)
    assert.equal(oldSlice.speedOutputTokens, 0)

    const todaySlice = dashboard.slices.find((s) => s.model === 'claude-sonnet-4-6')!
    assert.equal(todaySlice.endpoint, 'Anthropic')
    assert.equal(todaySlice.requests, 3)
    assert.equal(todaySlice.outputTokens, 520)
    assert.equal(todaySlice.speedOutputTokens, 90)
    assert.equal(todaySlice.speedDurationMs, 1500)
    assert.deepEqual(todaySlice.firstTokenSamples, [1200, 800, 8400])
  } finally {
    await a.cleanup()
  }
})

test('v2 migration backs up .v2.bak, preserves deleted sessions, and reparses surviving files for dashboard', async () => {
  const a = await scratchRoot()
  try {
    const file = path.join(a.dir, 'live.metrics.jsonl')
    const at = new Date(2026, 9, 10, 14, 0)
    await writeFile(
      file,
      JSON.stringify({
        event: 'request_usage',
        created_at: at.toISOString(),
        session_id: 'live',
        model: 'm1',
        source: 'foreground',
        endpoint: 'OpenAI',
        usage: { input_tokens: 100, cache_read_tokens: 200, response_tokens: 120, cost: { amounts: { USD: 0.02 } } },
      }) + '\n',
    )
    const info = await stat(file)
    const v2 = {
      version: 2,
      files: {
        live: { path: file, mtimeMs: info.mtimeMs, size: info.size, parsedVersion: 2, firstDay: '2026-10-10', days: [{ day: '2026-10-10', turns: 1, tokens: 420, hours: new Array(24).fill(0), models: { m1: 420 } }] },
        gone: { path: path.join(a.dir, 'gone.metrics.jsonl'), mtimeMs: 1, size: 1, parsedVersion: 2, firstDay: '2026-10-09', days: [{ day: '2026-10-09', turns: 2, tokens: 100, hours: new Array(24).fill(0), models: { m1: 100 } }] },
      },
    }
    await writeFile(a.history, JSON.stringify(v2))

    const scanner = new UsageScanner(a.history)
    const dashboard = await scanner.scanDashboard([a.root], new Map(), new Date(2026, 9, 15))
    assert.equal(dashboard.slices.length, 1)
    assert.equal(dashboard.slices[0]!.endpoint, 'OpenAI')
    assert.equal(dashboard.logs.length, 1)
    assert.deepEqual(JSON.parse(await readFile(`${a.history}.v2.bak`, 'utf8')), v2)

    const stats = await scanner.scan([a.root])
    assert.deepEqual(stats.days.map((d) => d.day), ['2026-10-09', '2026-10-10'])
  } finally {
    await a.cleanup()
  }
})

test('deleting before the first scan retains usage without diagnostics or a session', async () => {
  const { SessionStore } = await import('../src/sessions/service.js')
  const { root, dir, history, cleanup } = await scratchRoot()
  try {
    const store = new SessionStore(root)
    await store.init()
    const session = await store.create('deleted')
    await store.appendMetric(session.id, {
      event: 'request_usage', source: 'foreground', model: 'm',
      usage: { input_tokens: 5, cache_read_tokens: 2, response_tokens: 3, cost: { amounts: { USD: 1 } } },
    })
    await store.appendMetric(session.id, { event: 'mcp_connect_failed', server: 's', error: 'diagnostic' })
    await store.delete(session.id)
    assert.deepEqual(await store.list(), [])
    assert.doesNotMatch(await readFile(path.join(dir, session.id + '.metrics.jsonl'), 'utf8'), /diagnostic/)
    for (let i = 0; i < 2; i++) {
      const data = await new UsageScanner(history).scanDashboard([root])
      assert.equal(data.logs.length, 1)
      assert.equal(data.slices[0]?.costAmounts.USD, 1)
    }
  } finally {
    await cleanup()
  }
})

test('dashboard applies current rates to all matching usage without rewriting history', async t => {
  const { root, dir, history, cleanup } = await scratchRoot()
  t.after(cleanup)
  const file = path.join(dir, 's.metrics.jsonl')
  const request = (over = {}, cost: object = { amounts: {}, unpriced: true }) => JSON.stringify({
    event: 'request_usage', model: 'm', source: 'foreground', created_at: new Date().toISOString(),
    usage: { input_tokens: 100, cache_creation_tokens: 50, cache_read_tokens: 100, response_tokens: 10, cost },
    ...over,
  }) + '\n'
  const original = request() + request({ created_at: '2020-01-01T00:00:00Z' })
    + request({}, { amounts: { CNY: 2 } }) + request({ endpoint: 'other' })
  await writeFile(file, original)
  const scanner = new UsageScanner(history)
  await scanner.scan([root])
  const rate = { key: 'one', model: 'm', endpoint: 'main', price: {
    inputPerMillionTokens: 2, outputPerMillionTokens: 10, cacheReadInputPerMillionTokens: 1,
  } }
  const now = new Date()
  const ambiguous = await scanner.scanDashboard([root], new Map(), now, [rate, { ...rate, key: 'two' }])
  assert.equal(ambiguous.logs.filter(log => log.unpriced).length, 2)
  const initial = await scanner.scanDashboard([root], new Map(), now, [rate])
  assert.equal(initial.slices[0]?.costAmounts.USD!.toFixed(4), '0.0005')
  const amounts = initial.logs.filter(log => !log.endpoint).map(log => log.costAmounts.USD!.toFixed(4))
  assert.deepEqual(amounts, ['0.0005', '0.0005'])
  const updated = { ...rate, price: { ...rate.price, inputPerMillionTokens: 4 } }
  const cache = await readFile(history, 'utf8')
  const next = new UsageScanner(history)
  const after = await next.scanDashboard([root], new Map(), now, [updated])
  assert.equal(after.logs.filter(log => log.unpriced).length, 1)
  const slice = after.slices.find(item => item.requests === 2)!
  assert.equal(slice.costAmounts.CNY, undefined)
  assert.equal(slice.costAmounts.USD!.toFixed(4), '0.0016')
  assert.equal(after.logs.reduce((sum, log) => sum + (log.costAmounts.USD ?? 0), 0), slice.costAmounts.USD)
  assert.equal(slice.hasUnpriced, undefined)
  const withoutRates = await next.scanDashboard([root])
  assert.equal(withoutRates.logs.filter(log => log.unpriced).length, 2)
  assert.ok(withoutRates.logs.some(log => log.costAmounts.CNY === 2))
  assert.equal(await readFile(file, 'utf8'), original)
  assert.equal(await readFile(history, 'utf8'), cache)
})
