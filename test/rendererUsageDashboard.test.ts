import test from 'node:test'
import assert from 'node:assert/strict'
import type { WireShellUsageDashboardResult } from '../src/desktop/shellProtocol.js'
import {
  aggregateSpeedTps,
  computeUsageDashboard,
  convertCostAmounts,
  createDefaultDashboardQuery,
  formatFirstTokenMs,
  formatHitRate,
  formatMoney,
  formatTps,
  logSpeedTps,
  median,
  UNASSIGNED_ENDPOINT_FILTER,
  UNASSIGNED_ENDPOINT_LABEL,
} from '../src/desktop/renderer/model/usageDashboard.js'

test('currency conversion unifies USD and CNY cleanly in both directions', () => {
  const cny = { currency: 'CNY' as const, usdToCny: 7.2 }
  const usd = { currency: 'USD' as const, usdToCny: 7.2 }
  const mixed = { USD: 2, CNY: 7.2 }

  assert.ok(Math.abs(convertCostAmounts(mixed, cny) - 21.6) < 1e-9)
  assert.ok(Math.abs(convertCostAmounts(mixed, usd) - 3) < 1e-9)
  assert.equal(formatMoney(21.6, 'CNY', 'hero'), '¥21.60')
  assert.equal(formatMoney(0.0042, 'USD', 'table'), '$0.0042')
})

test('speed (TPS), TTFT median, and cache hit rate match cc-switch thresholds', () => {
  assert.equal(logSpeedTps({ outputTokens: 200, durationMs: 3200, firstTokenMs: 1200 }), 100)
  // Short output (< 100) excluded
  assert.equal(logSpeedTps({ outputTokens: 99, durationMs: 3200, firstTokenMs: 1200 }), null)
  // Short generation window (< 100ms) excluded
  assert.equal(logSpeedTps({ outputTokens: 200, durationMs: 1050, firstTokenMs: 1000 }), null)
  // > 10,000 tok/s burst excluded
  assert.equal(logSpeedTps({ outputTokens: 2000, durationMs: 1100, firstTokenMs: 1000 }), null)
  // Incomplete request excluded
  assert.equal(logSpeedTps({ outputTokens: 200, durationMs: 3200, firstTokenMs: 1200, incomplete: true }), null)

  assert.equal(aggregateSpeedTps(500, 10_000), 50)
  assert.equal(formatTps(50.4), '50 tok/s')
  assert.equal(formatTps(0.64), '0.6 tok/s')
  assert.equal(formatTps(null), '—')

  assert.equal(median([1500, 500, 900]), 900)
  assert.equal(median([1000, 2000]), 1500)
  assert.equal(median([]), null)
  assert.equal(formatFirstTokenMs(480), '480 ms')
  assert.equal(formatFirstTokenMs(1240), '1.2 秒')
  assert.equal(formatFirstTokenMs(null), '—')

  // Never rounds 99.96% up to 100%
  assert.equal(formatHitRate(0.9996), '99.9%')
  assert.equal(formatHitRate(1), '100%')
  assert.equal(formatHitRate(null), '—')
})

test('computeUsageDashboard filters by range/provider/model, computes hero/trend/heatmap, sorts, and paginates logs', () => {
  const now = new Date(2026, 9, 15, 16, 0)
  const data: WireShellUsageDashboardResult = {
    scannedAt: now.getTime(),
    slices: [
      {
        day: '2026-10-15',
        endpoint: 'Anthropic',
        model: 'claude-sonnet-4-6',
        requests: 2,
        inputTokens: 200,
        cacheCreationTokens: 100,
        cacheReadTokens: 1700,
        outputTokens: 500,
        costAmounts: { USD: 0.5 },
        speedOutputTokens: 400,
        speedGenerationMs: 8000, // 50 tok/s
        firstTokenSamples: [800, 1200],
      },
      {
        day: '2026-10-14',
        endpoint: 'DeepSeek',
        model: 'deepseek-chat',
        requests: 1,
        inputTokens: 1000,
        cacheReadTokens: 0,
        outputTokens: 300,
        costAmounts: { CNY: 3.6 },
        speedOutputTokens: 300,
        speedGenerationMs: 3000, // 100 tok/s
        firstTokenSamples: [600],
      },
      {
        day: '2026-09-01', // outside 7d, inside all
        endpoint: '',
        model: 'legacy-model',
        requests: 1,
        inputTokens: 50,
        cacheReadTokens: 0,
        outputTokens: 50,
        costAmounts: {},
        hasUnpriced: true,
        speedOutputTokens: 0,
        speedGenerationMs: 0,
        firstTokenSamples: [],
      },
    ],
    logs: [
      {
        createdAt: new Date(2026, 9, 15, 14, 10, 5).getTime(),
        source: 'foreground',
        endpoint: 'Anthropic',
        model: 'claude-sonnet-4-6',
        inputTokens: 100,
        cacheCreationTokens: 100,
        cacheReadTokens: 900,
        outputTokens: 400,
        costAmounts: { USD: 0.3 },
        durationMs: 9200,
        firstTokenMs: 1200,
      },
      {
        createdAt: new Date(2026, 9, 15, 11, 5, 0).getTime(),
        source: 'subagent',
        endpoint: 'Anthropic',
        model: 'claude-sonnet-4-6',
        inputTokens: 100,
        cacheReadTokens: 800,
        outputTokens: 100,
        costAmounts: { USD: 0.2 },
        durationMs: 900,
        firstTokenMs: 800,
      },
      {
        createdAt: new Date(2026, 9, 14, 9, 0, 0).getTime(),
        source: 'foreground',
        endpoint: 'DeepSeek',
        model: 'deepseek-chat',
        inputTokens: 1000,
        cacheReadTokens: 0,
        outputTokens: 300,
        costAmounts: { CNY: 3.6 },
        durationMs: 3600,
        firstTokenMs: 600,
      },
    ],
  }

  // 7d in CNY (rate 7.2): 0.5 USD = 3.6 CNY, plus 3.6 CNY = 7.2 CNY
  const baseQuery = createDefaultDashboardQuery({ currency: 'CNY', usdToCny: 7.2 })
  const vm7d = computeUsageDashboard(data, { ...baseQuery, range: '7d' }, now)
  assert.equal(vm7d.hero.requests, 3)
  assert.equal(vm7d.hero.costText, '¥7.20')
  assert.equal(vm7d.hero.totalTokens, 200 + 100 + 1700 + 500 + 1000 + 300)
  // Hit rate = 1700 / (200 + 100 + 1700 + 1000) = 1700 / 3000 = 56.66% -> 56.6%
  assert.equal(vm7d.hero.hitRateText, '56.6%')
  // Weighted TPS = (400 + 300) / ((8000 + 3000) / 1000) = 700 / 11 = 63.63 -> 64 tok/s
  assert.equal(vm7d.hero.tpsText, '64 tok/s')
  // Median TTFT of [800, 1200, 600] = 800 ms
  assert.equal(vm7d.hero.firstTokenText, '800 ms')
  assert.equal(vm7d.trend.granularity, 'day')
  assert.equal(vm7d.trend.points.length, 7)
  assert.equal(vm7d.logs.rows[1]!.costText, '¥1.44')
  assert.equal(vm7d.logs.total, 3)
  assert.equal(vm7d.logs.rows[0]!.provider, 'Anthropic')
  assert.equal(vm7d.logs.rows[0]!.costText, '¥2.16')
  assert.equal(vm7d.logs.rows[0]!.tpsText, '50 tok/s')
  assert.equal(vm7d.logs.rows[0]!.firstTokenText, '1.2 秒')

  // Today uses hourly granularity (24 points)
  const vmToday = computeUsageDashboard(data, baseQuery, now)
  assert.equal(vmToday.trend.granularity, 'hour')
  assert.equal(vmToday.trend.points.length, 24)
  assert.equal(vmToday.trend.points[14]!.requests, 1)
  assert.equal(vmToday.trend.points[11]!.requests, 1)

  // All range + unassigned endpoint filter finds legacy unpriced model
  const vmUnassigned = computeUsageDashboard(data, {
    ...baseQuery,
    range: 'all',
    endpoint: UNASSIGNED_ENDPOINT_FILTER,
  }, now)
  assert.equal(vmUnassigned.hero.requests, 1)
  assert.equal(vmUnassigned.hero.costText, '未定价')
  assert.equal(vmUnassigned.providerRows[0]!.label, UNASSIGNED_ENDPOINT_LABEL)

  // Sorting by firstToken ascending still sinks null TTFT rows to the bottom
  const vmAllSort = computeUsageDashboard(data, {
    ...baseQuery,
    range: 'all',
    sortKey: 'firstToken',
    sortDir: 'asc',
  }, now)
  assert.deepEqual(
    vmAllSort.modelRows.map((row) => row.rawName),
    ['deepseek-chat', 'claude-sonnet-4-6', 'legacy-model'],
  )

  // Heatmap click selects day detail
  const vmSelected = computeUsageDashboard(data, {
    ...baseQuery,
    selectedDay: '2026-10-15',
  }, now)
  assert.equal(vmSelected.heatmap.selectedDayDetail?.day, '2026-10-15')
  assert.equal(vmSelected.heatmap.selectedDayDetail?.costText, '¥3.60')
})
