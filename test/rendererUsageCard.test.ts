import assert from 'node:assert/strict'
import test from 'node:test'

import { formatTokens, heatCellLabel, heatStep, usageCardView, type UsageHeatCellView } from '../src/desktop/renderer/model/usageCard.js'
import { computeUsageStats } from '../src/desktop/renderer/model/usageStats.js'
import type { WireUsageDay } from '../src/desktop/shellProtocol.js'

test('tokens format in 万 / 亿 with one decimal under 100 of the unit', () => {
  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(9_876), '9,876')
  assert.equal(formatTokens(12_000), '1.2 万')
  assert.equal(formatTokens(1_230_000), '123 万')
  assert.equal(formatTokens(340_000_000), '3.4 亿')
  assert.equal(formatTokens(100_000), '10 万')
})

test('an empty history is zeros and dashes, with an all-quiet heatmap', () => {
  const view = usageCardView([], 'overview', 'all', new Date(2026, 9, 11))
  assert.equal(view.loading, false)
  assert.deepEqual(view.cells.map((cell) => cell.value), ['0', '0', '0'])
  assert.ok(view.heatmap.flat().every((cell) => cell === null || cell.level === 0))
  assert.equal(view.footnote, '你用掉的 token 大约相当于 0 本《三体》')
})

test('no data yet is loading; shares appear only on the model tab', () => {
  const now = new Date(2026, 9, 11)
  assert.equal(usageCardView(undefined, 'overview', 'all', now).loading, true)
  const days = [{ day: '2026-10-11', sessions: 1, turns: 2, tokens: 100, hours: new Array<number>(24).fill(0), models: { a: 100 } }]
  assert.equal(usageCardView(days, 'overview', 'all', now).shares.length, 0)
  assert.deepEqual(usageCardView(days, 'overview', 'all', now).facts, [])
  assert.deepEqual(usageCardView(days, 'models', 'all', now).shares, [{ model: 'a', tokens: '100', percent: '100%', width: 100 }])
})

test('the overview is three figures; peak hour and top model live on the model tab', () => {
  const now = new Date(2026, 9, 11)
  const hours = new Array<number>(24).fill(0)
  hours[21] = 2
  const days = [{ day: '2026-10-11', sessions: 1, turns: 2, tokens: 25_000, hours, models: { a: 25_000 } }]
  const overview = usageCardView(days, 'overview', 'all', now)
  assert.deepEqual(overview.cells, [
    { label: '总 token', value: '2.5 万' },
    { label: '会话数', value: '1' },
    { label: '活跃天数', value: '1' },
  ])
  assert.deepEqual(usageCardView(days, 'models', 'all', now).facts, [
    { label: '高峰时段', value: '21 时' },
    { label: '常用模型', value: 'a' },
  ])
  const today = usageCardView(days, 'overview', 'all', now).heatmap.flat().find((cell) => cell?.day === '2026-10-11')
  assert.deepEqual(today, { level: 4, day: '2026-10-11', tokens: '2.5 万', messages: '2' })
})

test('the heatmap is 42 weeks whatever the range', () => {
  const now = new Date(2026, 9, 11)
  for (const range of ['all', '30d', '7d'] as const) {
    assert.equal(usageCardView([], 'overview', range, now).heatmap.length, 42)
  }
})

test('large values group their digits', () => {
  assert.equal(formatTokens(60_660_000), '6,066 万')
})

/**
 * The heatmap is one Tab stop walked by the arrows, not 364 Tab stops: a week
 * a step sideways, a day a step down, and days that have not happened skipped.
 */
test('the heatmap arrows step a week sideways and a day down, skipping the future', () => {
  const day = (name: string): UsageHeatCellView => ({ level: 1, day: name, tokens: '1', messages: '1' })
  const grid = [
    [day('a0'), day('a1'), day('a2')],
    [day('b0'), null, day('b2')],
    [day('c0'), null, null],
  ]
  assert.deepEqual(heatStep(grid, { col: 0, row: 1 }, 'ArrowRight'), undefined, 'the week beside has no such day yet')
  assert.deepEqual(heatStep(grid, { col: 0, row: 0 }, 'ArrowRight'), { col: 1, row: 0 })
  assert.deepEqual(heatStep(grid, { col: 1, row: 0 }, 'ArrowDown'), { col: 1, row: 2 }, 'the missing day is stepped over')
  assert.deepEqual(heatStep(grid, { col: 0, row: 0 }, 'ArrowUp'), undefined, 'the edge stops')
  assert.deepEqual(heatStep(grid, { col: 1, row: 2 }, 'End'), { col: 2, row: 0 })
  assert.deepEqual(heatStep(grid, { col: 2, row: 0 }, 'Home'), { col: 0, row: 0 })
  assert.equal(heatStep(grid, { col: 0, row: 0 }, 'a'), undefined)
  assert.equal(heatCellLabel(day('10月3日')), '10月3日：1 token，1 条消息')
})

const now = new Date(2026, 9, 11, 12) // Sunday

function day(date: string, over: Partial<WireUsageDay> & { hour?: number } = {}): WireUsageDay {
  const hours = new Array<number>(24).fill(0)
  const turns = over.turns ?? 2
  hours[over.hour ?? 10] = turns
  return { day: date, sessions: 1, turns, tokens: 1000, hours, models: { a: 1000 }, ...over }
}

test('empty data gives zeros, no peak, no model and an all-zero heatmap', () => {
  const stats = computeUsageStats([], 'all', now)
  assert.deepEqual(
    [stats.sessions, stats.messages, stats.tokens, stats.activeDays, stats.books],
    [0, 0, 0, 0, 0],
  )
  assert.equal(stats.peakHour, null)
  assert.equal(stats.topModel, null)
  assert.deepEqual(stats.modelShares, [])
  assert.equal(stats.heatmap.length, 42)
  assert.ok(stats.heatmap.flat().every((cell) => cell === null || cell.level === 0))
})

test('range cut-offs include today and the 6 or 29 days before it', () => {
  const days = [day('2026-09-11'), day('2026-09-12'), day('2026-10-04'), day('2026-10-05'), day('2026-10-11')]
  assert.equal(computeUsageStats(days, 'all', now).activeDays, 5)
  assert.equal(computeUsageStats(days, '30d', now).activeDays, 4)
  assert.equal(computeUsageStats(days, '7d', now).activeDays, 2)
  assert.equal(computeUsageStats(days, '7d', now).sessions, 2)
  assert.equal(computeUsageStats(days, '7d', now).messages, 4)
})

test('peak hour is the busiest hour and the earliest wins a tie', () => {
  const days = [day('2026-10-10', { hour: 15, turns: 3 }), day('2026-10-11', { hour: 9, turns: 3 })]
  assert.equal(computeUsageStats(days, 'all', now).peakHour, 9)
  days.push(day('2026-10-09', { hour: 20, turns: 4 }))
  assert.equal(computeUsageStats(days, 'all', now).peakHour, 20)
})

test('top model and shares follow tokens, ties broken by name', () => {
  const days = [day('2026-10-10', { tokens: 300, models: { b: 100, a: 100, c: 100 } })]
  const stats = computeUsageStats(days, 'all', now)
  assert.equal(stats.topModel, 'a')
  assert.deepEqual(stats.modelShares.map((entry) => entry.model), ['a', 'b', 'c'])
  assert.ok(Math.abs(stats.modelShares[0]!.share - 1 / 3) < 1e-9)
})

test('books convert tokens to one decimal', () => {
  assert.equal(computeUsageStats([day('2026-10-10', { tokens: 1_000_000 })], 'all', now).books, 2.5)
})

test('heatmap lays weeks out Sunday-first, nulls the future and scales levels to the busiest day', () => {
  const days = [day('2026-10-11', { turns: 8 }), day('2026-10-10', { turns: 1 })]
  const heatmap = computeUsageStats(days, '7d', now).heatmap
  assert.equal(heatmap.length, 42)
  const last = heatmap[41]!
  assert.equal(last[0]!.day, '2026-10-11')
  assert.equal(last[0]!.level, 4)
  assert.equal(last[1], null)
  assert.equal(heatmap[40]![6]!.day, '2026-10-10')
  assert.equal(heatmap[40]![6]!.level, 1)
})
