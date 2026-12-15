import type {
  WireShellUsageDashboardResult,
  WireUsageRequestLog,
  WireUsageSlice,
} from '../../shellProtocol.js'
import { modelName } from './modelNames.js'

export type DisplayCurrency = 'CNY' | 'USD'
export type DashboardRange = 'today' | '7d' | '14d' | '30d' | 'all'
export type DashboardMetric = 'cost' | 'tokens' | 'hitRate'
export type DashboardTab = 'logs' | 'models' | 'providers'
export type StatsSortKey = 'name' | 'requests' | 'cost' | 'tokens' | 'hitRate' | 'tps' | 'firstToken'
export type SortDirection = 'asc' | 'desc'

export interface CurrencyConfig {
  readonly currency: DisplayCurrency
  /** How many CNY equal 1 USD. Must be positive and finite. */
  readonly usdToCny: number
}

export const DEFAULT_DISPLAY_CURRENCY: DisplayCurrency = 'CNY'
export const DEFAULT_USD_TO_CNY_RATE = 7.2
export const USAGE_CURRENCY_STORAGE_KEY = 'hanekawa:usage-currency'
export const USAGE_RATE_STORAGE_KEY = 'hanekawa:usage-usd-cny-rate'
export const UNASSIGNED_ENDPOINT_LABEL = '未分组'

/** Thresholds aligned with `UsageScanner` and cc-switch speed filtering. */
export const SPEED_MIN_OUTPUT_TOKENS = 100
export const SPEED_MIN_GENERATION_MS = 100
export const SPEED_MAX_TPS = 10_000

export const DASHBOARD_RANGES: readonly { readonly id: DashboardRange; readonly label: string }[] = [
  { id: 'today', label: '今天' },
  { id: '7d', label: '近 7 天' },
  { id: '14d', label: '近 14 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'all', label: '全部' },
]

export const DASHBOARD_TABS: readonly { readonly id: DashboardTab; readonly label: string }[] = [
  { id: 'logs', label: '请求日志' },
  { id: 'models', label: '模型' },
  { id: 'providers', label: '供应商' },
]

export const LOG_PAGE_SIZES = [20, 50, 100] as const

export interface DashboardQuery {
  readonly range: DashboardRange
  /** Exact endpoint name, `UNASSIGNED_ENDPOINT_SENTINEL` for unassigned, or `''` for all. */
  readonly endpoint: string
  /** Recorded model id, or `''` for all. */
  readonly model: string
  readonly metric: DashboardMetric
  readonly tab: DashboardTab
  readonly sortKey: StatsSortKey
  readonly sortDir: SortDirection
  readonly page: number
  readonly pageSize: number
  readonly currency: CurrencyConfig
  /** Clicked heatmap date (`YYYY-MM-DD`) to inspect inline; `null` when none. */
  readonly selectedDay: string | null
}

/** Filter token distinguishing "unassigned endpoint" from "all endpoints" (`''`). */
export const UNASSIGNED_ENDPOINT_FILTER = '__unassigned__'

export function createDefaultDashboardQuery(currency?: Partial<CurrencyConfig>): DashboardQuery {
  const rate = currency?.usdToCny
  return {
    range: 'today',
    endpoint: '',
    model: '',
    metric: 'cost',
    tab: 'logs',
    sortKey: 'cost',
    sortDir: 'desc',
    page: 0,
    pageSize: 20,
    currency: {
      currency: currency?.currency === 'USD' ? 'USD' : DEFAULT_DISPLAY_CURRENCY,
      usdToCny: typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_USD_TO_CNY_RATE,
    },
    selectedDay: null,
  }
}

export function normalizeRate(raw: string | number | null | undefined, fallback = DEFAULT_USD_TO_CNY_RATE): number {
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseFloat(raw.trim()) : Number.NaN
  return Number.isFinite(value) && value > 0 && value < 1000 ? value : fallback
}

// --- currency & formatting ---------------------------------------------------

const CURRENCY_SYMBOLS: Record<DisplayCurrency, string> = {
  CNY: '¥',
  USD: '$',
}

/** Converts a per-currency spend map into a single unified display currency. */
export function convertCostAmounts(
  amounts: Readonly<Record<string, number>> | undefined,
  config: CurrencyConfig,
): number {
  if (!amounts) return 0
  const rate = normalizeRate(config.usdToCny)
  let total = 0
  for (const [rawCurrency, amount] of Object.entries(amounts)) {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount === 0) continue
    const code = rawCurrency.toUpperCase()
    if (code === config.currency) {
      total += amount
    } else if (code === 'USD' && config.currency === 'CNY') {
      total += amount * rate
    } else if (code === 'CNY' && config.currency === 'USD') {
      total += amount / rate
    } else {
      // Unknown currency: treat 1:1 with USD as a safe fallback.
      total += config.currency === 'CNY' ? amount * rate : amount
    }
  }
  return total
}

function groupThousands(fixed: string): string {
  const [whole = '0', frac] = fixed.split('.')
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return frac === undefined ? grouped : `${grouped}.${frac}`
}

export function formatMoney(
  amount: number,
  currency: DisplayCurrency,
  mode: 'hero' | 'table' | 'exact' = 'table',
): string {
  const symbol = CURRENCY_SYMBOLS[currency]
  if (!Number.isFinite(amount) || amount === 0) {
    return `${symbol}0.00`
  }
  if (mode === 'exact') {
    const fixed = amount.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
    return `${symbol}${groupThousands(fixed)}`
  }
  const abs = Math.abs(amount)
  if (abs < 0.01) {
    const fixed = amount.toFixed(4)
    if (Number(fixed) === 0) return `${symbol}${Number(amount.toPrecision(2))}`
    return `${symbol}${fixed}`
  }
  return `${symbol}${groupThousands(amount.toFixed(2))}`
}

export function formatTokensCompact(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '0'
  const abs = Math.abs(value)
  if (abs < 10_000) return Math.round(value).toLocaleString('en-US')
  const units: ReadonlyArray<readonly [number, string]> = [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ]
  for (let i = 0; i < units.length; i += 1) {
    const [size, suffix] = units[i]!
    if (abs >= size) {
      const scaled = Number((value / size).toPrecision(3))
      if (Math.abs(scaled) >= 1000 && i > 0) {
        const [biggerSize, biggerSuffix] = units[i - 1]!
        return `${Number((value / biggerSize).toPrecision(3))}${biggerSuffix}`
      }
      return `${scaled}${suffix}`
    }
  }
  return Math.round(value).toLocaleString('en-US')
}

export function formatExactInt(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

/** `94.2%`, or `100%` only when literally 100% (99.96% floors to `99.9%`). */
export function formatHitRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '—'
  const percent = Math.max(0, Math.min(100, rate * 100))
  if (percent >= 100) return '100%'
  return `${(Math.floor(percent * 10) / 10).toFixed(1)}%`
}

export function formatTps(tps: number | null): string {
  if (tps === null || !Number.isFinite(tps) || tps <= 0) return '—'
  return tps >= 1 ? `${Math.round(tps)} tok/s` : `${tps.toFixed(1)} tok/s`
}

export function formatFirstTokenMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(1)} 秒`
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`
  const mins = Math.floor(seconds / 60)
  const rem = Math.round(seconds % 60)
  return rem > 0 ? `${mins} 分 ${rem} 秒` : `${mins} 分`
}

// --- speed & median math -----------------------------------------------------

export function logSpeedTps(log: Pick<WireUsageRequestLog, 'outputTokens' | 'durationMs' | 'firstTokenMs' | 'incomplete'>): number | null {
  if (log.incomplete) return null
  if (log.outputTokens < SPEED_MIN_OUTPUT_TOKENS) return null
  if (log.durationMs === undefined || log.firstTokenMs === undefined || log.firstTokenMs < 0) return null
  const generationMs = log.durationMs - log.firstTokenMs
  if (generationMs < SPEED_MIN_GENERATION_MS) return null
  if (log.outputTokens * 1000 > SPEED_MAX_TPS * generationMs) return null
  const tps = log.outputTokens / (generationMs / 1000)
  return Number.isFinite(tps) && tps > 0 ? tps : null
}

export function aggregateSpeedTps(outputTokens: number, generationMs: number): number | null {
  if (outputTokens <= 0 || generationMs <= 0) return null
  const tps = outputTokens / (generationMs / 1000)
  return Number.isFinite(tps) && tps > 0 ? tps : null
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

// --- date helpers ------------------------------------------------------------

const pad2 = (value: number): string => String(value).padStart(2, '0')

export function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function addDays(date: Date, delta: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta)
}

function parseDayKey(day: string): Date {
  const [y = 1970, m = 1, d = 1] = day.split('-').map(Number)
  return new Date(y, m - 1, d)
}

/** Monday = 0 .. Sunday = 6 (matches cc-switch heatmap rows). */
function mondayIndex(date: Date): number {
  return (date.getDay() + 6) % 7
}

function rangeSpanDays(range: DashboardRange): number | null {
  switch (range) {
    case 'today': return 1
    case '7d': return 7
    case '14d': return 14
    case '30d': return 30
    case 'all': return null
  }
}

export function formatLogTime(createdAt: number, now: Date): { short: string; full: string } {
  const date = new Date(createdAt)
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  const full = `${localDayKey(date)} ${hhmm}:${pad2(date.getSeconds())}`
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  return {
    short: sameDay ? `${hhmm}:${pad2(date.getSeconds())}` : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hhmm}`,
    full,
  }
}

// --- view model types --------------------------------------------------------

export interface FilterOption {
  readonly value: string
  readonly label: string
  readonly count: number
}

export interface UsageHeroView {
  readonly requests: number
  readonly totalCost: number
  readonly costText: string
  readonly costExact: string
  readonly hasUnpriced: boolean
  readonly totalTokens: number
  readonly tokensText: string
  readonly tokensExact: string
  readonly inputTokens: number
  readonly cacheCreationTokens: number | undefined
  readonly cacheReadTokens: number
  readonly outputTokens: number
  readonly hitRate: number | null
  readonly hitRateText: string
  readonly tps: number | null
  readonly tpsText: string
  readonly firstTokenMedianMs: number | null
  readonly firstTokenText: string
}

export interface UsageTrendPoint {
  readonly key: string
  readonly label: string
  readonly tooltipLabel: string
  readonly requests: number
  readonly cost: number
  readonly tokens: number
  readonly hitRate: number | null
  readonly value: number | null
  /** `0..1` bar height ratio. */
  readonly ratio: number
}

export interface UsageTrendView {
  readonly granularity: 'hour' | 'day' | 'week'
  readonly points: readonly UsageTrendPoint[]
  readonly yAxisMin: number
  readonly yAxisMax: number
  readonly yAxisTopLabel: string
  readonly yAxisBottomLabel: string
}

export interface DashboardHeatCell {
  readonly day: string
  readonly requests: number
  readonly tokens: number
  readonly cost: number
  readonly hitRate: number | null
  readonly level: 0 | 1 | 2 | 3 | 4
  readonly selected: boolean
}

export interface DashboardHeatmapView {
  /** 53 columns (weeks, Monday to Sunday); `null` is a future day. */
  readonly weeks: readonly (readonly (DashboardHeatCell | null)[])[]
  readonly monthLabels: readonly (string | null)[]
  readonly selectedDayDetail: {
    readonly day: string
    readonly requests: number
    readonly tokensText: string
    readonly costText: string
    readonly hitRateText: string
  } | null
}

export interface UsageGroupRow {
  readonly key: string
  readonly label: string
  readonly rawName: string
  readonly requests: number
  readonly cost: number
  readonly costText: string
  readonly avgCostText: string
  readonly hasUnpriced: boolean
  readonly tokens: number
  readonly tokensText: string
  readonly tokensExact: string
  readonly hitRate: number | null
  readonly hitRateText: string
  readonly hitRateTitle: string
  readonly tps: number | null
  readonly tpsText: string
  readonly firstTokenMedianMs: number | null
  readonly firstTokenText: string
}

export interface UsageLogRow {
  readonly createdAt: number
  readonly timeShort: string
  readonly timeFull: string
  readonly source: string
  readonly provider: string
  readonly modelLabel: string
  readonly modelRaw: string
  readonly cost: number
  readonly costText: string
  readonly costTitle: string
  readonly unpriced: boolean
  readonly inputTokens: number
  readonly inputText: string
  readonly outputTokens: number
  readonly outputText: string
  readonly cacheReadTokens: number
  readonly cacheReadText: string
  readonly cacheTitle: string
  readonly tps: number | null
  readonly tpsText: string
  readonly speedTitle: string
  readonly firstTokenMs: number | undefined
  readonly firstTokenText: string
}

export interface UsageDashboardViewModel {
  readonly endpointOptions: readonly FilterOption[]
  readonly modelOptions: readonly FilterOption[]
  readonly hero: UsageHeroView
  readonly trend: UsageTrendView
  readonly heatmap: DashboardHeatmapView
  readonly modelRows: readonly UsageGroupRow[]
  readonly providerRows: readonly UsageGroupRow[]
  readonly logs: {
    readonly rows: readonly UsageLogRow[]
    readonly total: number
    readonly page: number
    readonly totalPages: number
    readonly pageSize: number
  }
}

// --- aggregation engine ------------------------------------------------------

interface Accumulator {
  requests: number
  inputTokens: number
  cacheCreationTokens: number | undefined
  cacheReadTokens: number
  outputTokens: number
  cost: number
  hasUnpriced: boolean
  speedOutputTokens: number
  speedGenerationMs: number
  firstTokenSamples: number[]
}

function emptyAccumulator(): Accumulator {
  return {
    requests: 0,
    inputTokens: 0,
    cacheCreationTokens: undefined,
    cacheReadTokens: 0,
    outputTokens: 0,
    cost: 0,
    hasUnpriced: false,
    speedOutputTokens: 0,
    speedGenerationMs: 0,
    firstTokenSamples: [],
  }
}

function addSliceToAccumulator(acc: Accumulator, slice: WireUsageSlice, currency: CurrencyConfig): void {
  acc.requests += slice.requests
  acc.inputTokens += slice.inputTokens
  if (slice.cacheCreationTokens !== undefined) {
    acc.cacheCreationTokens = (acc.cacheCreationTokens ?? 0) + slice.cacheCreationTokens
  }
  acc.cacheReadTokens += slice.cacheReadTokens
  acc.outputTokens += slice.outputTokens
  acc.cost += convertCostAmounts(slice.costAmounts, currency)
  if (slice.hasUnpriced) acc.hasUnpriced = true
  acc.speedOutputTokens += slice.speedOutputTokens
  acc.speedGenerationMs += slice.speedGenerationMs
  for (const sample of slice.firstTokenSamples) acc.firstTokenSamples.push(sample)
}

function matchesEndpoint(endpoint: string, filter: string): boolean {
  if (!filter) return true
  if (filter === UNASSIGNED_ENDPOINT_FILTER) return endpoint === ''
  return endpoint === filter
}

function matchesModel(model: string, filter: string): boolean {
  return !filter || model === filter
}

function endpointLabel(endpoint: string): string {
  return endpoint || UNASSIGNED_ENDPOINT_LABEL
}

function endpointFilterValue(endpoint: string): string {
  return endpoint || UNASSIGNED_ENDPOINT_FILTER
}

function accTotalTokens(acc: Accumulator): number {
  return acc.inputTokens + (acc.cacheCreationTokens ?? 0) + acc.cacheReadTokens + acc.outputTokens
}

function accCacheableInput(acc: Accumulator): number {
  return acc.inputTokens + (acc.cacheCreationTokens ?? 0) + acc.cacheReadTokens
}

function accHitRate(acc: Accumulator): number | null {
  const denom = accCacheableInput(acc)
  return denom > 0 ? acc.cacheReadTokens / denom : null
}

/** Smart Y-axis floor for cache hit rate (mirrors cc-switch `hitRateAxisFloor`). */
export function hitRateAxisFloor(rates: readonly (number | null)[]): number {
  const known = rates.filter((rate): rate is number => rate !== null)
  if (known.length === 0) return 0
  const min = Math.min(...known)
  const padded = min - Math.max((1 - min) / 2, 0.02)
  const floor = Math.floor(padded * 20 + 1e-9) / 20
  return floor < 0.5 ? 0 : floor
}

function buildTrend(
  rangeSlices: readonly WireUsageSlice[],
  rangeLogs: readonly WireUsageRequestLog[],
  query: DashboardQuery,
  today: Date,
): UsageTrendView {
  const todayKey = localDayKey(today)

  if (query.range === 'today') {
    const hourly = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      requests: 0,
      cost: 0,
      tokens: 0,
      cacheRead: 0,
      cacheable: 0,
    }))
    for (const log of rangeLogs) {
      const date = new Date(log.createdAt)
      if (localDayKey(date) !== todayKey) continue
      const bucket = hourly[date.getHours()]!
      const cacheWrite = log.cacheCreationTokens ?? 0
      bucket.requests += 1
      bucket.cost += convertCostAmounts(log.costAmounts, query.currency)
      bucket.tokens += log.inputTokens + cacheWrite + log.cacheReadTokens + log.outputTokens
      bucket.cacheRead += log.cacheReadTokens
      bucket.cacheable += log.inputTokens + cacheWrite + log.cacheReadTokens
    }
    const raw = hourly.map((b) => {
      const hitRate = b.cacheable > 0 ? b.cacheRead / b.cacheable : null
      return {
        key: `${todayKey}T${pad2(b.hour)}`,
        label: `${pad2(b.hour)}:00`,
        tooltipLabel: `${todayKey} ${pad2(b.hour)}:00–${pad2(b.hour)}:59`,
        requests: b.requests,
        cost: b.cost,
        tokens: b.tokens,
        hitRate,
      }
    })
    return finalizeTrend('hour', raw, query.metric, query.currency.currency)
  }

  // Group slices by day.
  const byDay = new Map<string, { requests: number; cost: number; tokens: number; cacheRead: number; cacheable: number }>()
  for (const slice of rangeSlices) {
    let bucket = byDay.get(slice.day)
    if (!bucket) {
      bucket = { requests: 0, cost: 0, tokens: 0, cacheRead: 0, cacheable: 0 }
      byDay.set(slice.day, bucket)
    }
    const cacheWrite = slice.cacheCreationTokens ?? 0
    bucket.requests += slice.requests
    bucket.cost += convertCostAmounts(slice.costAmounts, query.currency)
    bucket.tokens += slice.inputTokens + cacheWrite + slice.cacheReadTokens + slice.outputTokens
    bucket.cacheRead += slice.cacheReadTokens
    bucket.cacheable += slice.inputTokens + cacheWrite + slice.cacheReadTokens
  }

  const span = rangeSpanDays(query.range)
  let startDate: Date
  if (span !== null) {
    startDate = addDays(today, 1 - span)
  } else {
    const firstDay = rangeSlices.reduce<string | null>((min, s) => (min === null || s.day < min ? s.day : min), null)
    startDate = firstDay ? parseDayKey(firstDay) : addDays(today, -29)
  }

  const totalDays = Math.max(1, Math.round((today.getTime() - startDate.getTime()) / (24 * 60 * 60 * 1000)) + 1)

  if (totalDays > 90) {
    // Roll up into Monday-aligned weekly bars for long `all` spans so SVG stays crisp.
    const weekStart = addDays(startDate, -mondayIndex(startDate))
    const weeks: Array<{ key: string; label: string; tooltipLabel: string; requests: number; cost: number; tokens: number; hitRate: number | null }> = []
    for (let cursor = weekStart; cursor <= today; cursor = addDays(cursor, 7)) {
      const end = addDays(cursor, 6) > today ? today : addDays(cursor, 6)
      let requests = 0
      let cost = 0
      let tokens = 0
      let cacheRead = 0
      let cacheable = 0
      for (let d = cursor; d <= end; d = addDays(d, 1)) {
        const b = byDay.get(localDayKey(d))
        if (!b) continue
        requests += b.requests
        cost += b.cost
        tokens += b.tokens
        cacheRead += b.cacheRead
        cacheable += b.cacheable
      }
      const startKey = localDayKey(cursor)
      const endKey = localDayKey(end)
      weeks.push({
        key: startKey,
        label: `${pad2(cursor.getMonth() + 1)}/${pad2(cursor.getDate())}`,
        tooltipLabel: `${startKey} ~ ${endKey}`,
        requests,
        cost,
        tokens,
        hitRate: cacheable > 0 ? cacheRead / cacheable : null,
      })
    }
    return finalizeTrend('week', weeks, query.metric, query.currency.currency)
  }

  const daily: Array<{ key: string; label: string; tooltipLabel: string; requests: number; cost: number; tokens: number; hitRate: number | null }> = []
  for (let i = 0; i < totalDays; i += 1) {
    const date = addDays(startDate, i)
    const key = localDayKey(date)
    const b = byDay.get(key)
    daily.push({
      key,
      label: `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
      tooltipLabel: key,
      requests: b?.requests ?? 0,
      cost: b?.cost ?? 0,
      tokens: b?.tokens ?? 0,
      hitRate: b && b.cacheable > 0 ? b.cacheRead / b.cacheable : null,
    })
  }
  return finalizeTrend('day', daily, query.metric, query.currency.currency)
}

function finalizeTrend(
  granularity: 'hour' | 'day' | 'week',
  raw: readonly {
    key: string
    label: string
    tooltipLabel: string
    requests: number
    cost: number
    tokens: number
    hitRate: number | null
  }[],
  metric: DashboardMetric,
  currency: DisplayCurrency,
): UsageTrendView {
  if (metric === 'hitRate') {
    const floor = hitRateAxisFloor(raw.map((p) => p.hitRate))
    const span = Math.max(0.01, 1 - floor)
    const points: UsageTrendPoint[] = raw.map((p) => ({
      ...p,
      value: p.hitRate,
      ratio: p.hitRate === null ? 0 : Math.max(0.02, Math.min(1, (p.hitRate - floor) / span)),
    }))
    return {
      granularity,
      points,
      yAxisMin: floor,
      yAxisMax: 1,
      yAxisTopLabel: '100%',
      yAxisBottomLabel: `${Math.round(floor * 100)}%`,
    }
  }

  const values = raw.map((p) => (metric === 'cost' ? p.cost : p.tokens))
  const max = Math.max(0, ...values)
  const points: UsageTrendPoint[] = raw.map((p, index) => {
    const val = values[index]!
    return {
      ...p,
      value: val,
      ratio: max > 0 && val > 0 ? Math.max(0.02, val / max) : 0,
    }
  })
  return {
    granularity,
    points,
    yAxisMin: 0,
    yAxisMax: max,
    yAxisTopLabel: max === 0 ? '0' : metric === 'cost' ? formatMoney(max, currency, 'table') : formatTokensCompact(max),
    yAxisBottomLabel: '0',
  }
}

const HEATMAP_WEEKS = 53

function buildHeatmap(
  allScopedSlices: readonly WireUsageSlice[],
  query: DashboardQuery,
  today: Date,
): DashboardHeatmapView {
  const byDay = new Map<string, { requests: number; cost: number; tokens: number; cacheRead: number; cacheable: number }>()
  for (const slice of allScopedSlices) {
    let b = byDay.get(slice.day)
    if (!b) {
      b = { requests: 0, cost: 0, tokens: 0, cacheRead: 0, cacheable: 0 }
      byDay.set(slice.day, b)
    }
    const cacheWrite = slice.cacheCreationTokens ?? 0
    b.requests += slice.requests
    b.cost += convertCostAmounts(slice.costAmounts, query.currency)
    b.tokens += slice.inputTokens + cacheWrite + slice.cacheReadTokens + slice.outputTokens
    b.cacheRead += slice.cacheReadTokens
    b.cacheable += slice.inputTokens + cacheWrite + slice.cacheReadTokens
  }

  const thisMonday = addDays(today, -mondayIndex(today))
  const start = addDays(thisMonday, -(HEATMAP_WEEKS - 1) * 7)
  const weeks: (DashboardHeatCell | null)[][] = []
  const monthLabels: (string | null)[] = []
  let prevMonth = -1
  let maxVal = 0

  const rawValues: (number | null)[][] = []
  for (let week = 0; week < HEATMAP_WEEKS; week += 1) {
    const col: (DashboardHeatCell | null)[] = []
    const valCol: (number | null)[] = []
    const weekStart = addDays(start, week * 7)
    const month = weekStart.getMonth()
    monthLabels.push(month !== prevMonth ? `${month + 1}月` : null)
    prevMonth = month

    for (let row = 0; row < 7; row += 1) {
      const date = addDays(start, week * 7 + row)
      if (date > today) {
        col.push(null)
        valCol.push(null)
        continue
      }
      const key = localDayKey(date)
      const b = byDay.get(key)
      const hitRate = b && b.cacheable > 0 ? b.cacheRead / b.cacheable : null
      const val = query.metric === 'hitRate'
        ? hitRate
        : query.metric === 'cost'
          ? (b?.cost ?? 0)
          : (b?.tokens ?? 0)
      if (val !== null && val > maxVal) maxVal = val
      valCol.push(val)
      col.push({
        day: key,
        requests: b?.requests ?? 0,
        tokens: b?.tokens ?? 0,
        cost: b?.cost ?? 0,
        hitRate,
        level: 0,
        selected: query.selectedDay === key,
      })
    }
    weeks.push(col)
    rawValues.push(valCol)
  }

  for (let week = 0; week < weeks.length; week += 1) {
    const col = weeks[week]!
    const valCol = rawValues[week]!
    for (let row = 0; row < col.length; row += 1) {
      const cell = col[row]
      const val = valCol[row]
      if (!cell || val === null || val <= 0) continue
      let level: 0 | 1 | 2 | 3 | 4
      if (query.metric === 'hitRate') {
        level = val >= 0.9 ? 4 : val >= 0.75 ? 3 : val >= 0.5 ? 2 : 1
      } else {
        level = maxVal > 0 ? Math.min(4, Math.max(1, Math.ceil((val / maxVal) * 4))) as 1 | 2 | 3 | 4 : 0
      }
      col[row] = { ...cell, level }
    }
  }

  let selectedDayDetail: DashboardHeatmapView['selectedDayDetail'] = null
  if (query.selectedDay) {
    const b = byDay.get(query.selectedDay)
    const hitRate = b && b.cacheable > 0 ? b.cacheRead / b.cacheable : null
    selectedDayDetail = {
      day: query.selectedDay,
      requests: b?.requests ?? 0,
      tokensText: formatTokensCompact(b?.tokens ?? 0),
      costText: formatMoney(b?.cost ?? 0, query.currency.currency, 'table'),
      hitRateText: formatHitRate(hitRate),
    }
  }

  return { weeks, monthLabels, selectedDayDetail }
}

function buildGroupRows(
  groups: Map<string, { label: string; rawName: string; acc: Accumulator }>,
  currency: DisplayCurrency,
  sortKey: StatsSortKey,
  sortDir: SortDirection,
): UsageGroupRow[] {
  const rows: UsageGroupRow[] = [...groups.entries()].map(([key, { label, rawName, acc }]) => {
    const tokens = accTotalTokens(acc)
    const hitRate = accHitRate(acc)
    const cacheable = accCacheableInput(acc)
    const tps = aggregateSpeedTps(acc.speedOutputTokens, acc.speedGenerationMs)
    const firstTokenMedianMs = median(acc.firstTokenSamples)
    const avgCost = acc.requests > 0 ? acc.cost / acc.requests : 0
    return {
      key,
      label,
      rawName,
      requests: acc.requests,
      cost: acc.cost,
      costText: acc.hasUnpriced && acc.cost === 0 ? '未定价' : formatMoney(acc.cost, currency, 'table'),
      avgCostText: formatMoney(avgCost, currency, 'exact'),
      hasUnpriced: acc.hasUnpriced,
      tokens,
      tokensText: formatTokensCompact(tokens),
      tokensExact: formatExactInt(tokens),
      hitRate,
      hitRateText: formatHitRate(hitRate),
      hitRateTitle: cacheable > 0
        ? `缓存命中 ${formatExactInt(acc.cacheReadTokens)} / 可缓存输入 ${formatExactInt(cacheable)}`
        : '无缓存输入',
      tps,
      tpsText: formatTps(tps),
      firstTokenMedianMs,
      firstTokenText: formatFirstTokenMs(firstTokenMedianMs),
    }
  })

  const dir = sortDir === 'asc' ? 1 : -1
  const compareNullable = (a: number | null, b: number | null): number => {
    if (a === null && b === null) return 0
    if (a === null) return 1 // Always sink nulls to bottom regardless of asc/desc.
    if (b === null) return -1
    return (a - b) * dir
  }

  rows.sort((a, b) => {
    switch (sortKey) {
      case 'name': return a.label.localeCompare(b.label) * dir
      case 'requests': return (a.requests - b.requests) * dir || a.label.localeCompare(b.label)
      case 'cost': return (a.cost - b.cost) * dir || (b.requests - a.requests)
      case 'tokens': return (a.tokens - b.tokens) * dir || (b.requests - a.requests)
      case 'hitRate': return compareNullable(a.hitRate, b.hitRate) || (b.requests - a.requests)
      case 'tps': return compareNullable(a.tps, b.tps) || (b.requests - a.requests)
      case 'firstToken': return compareNullable(a.firstTokenMedianMs, b.firstTokenMedianMs) || (b.requests - a.requests)
    }
  })
  return rows
}

export function computeUsageDashboard(
  data: WireShellUsageDashboardResult,
  query: DashboardQuery,
  now: Date = new Date(),
): UsageDashboardViewModel {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const span = rangeSpanDays(query.range)
  const cutoffDay = span === null ? null : localDayKey(addDays(today, 1 - span))
  const cutoffMs = span === null ? null : addDays(today, 1 - span).getTime()

  // Slices within the chosen date range (used to populate endpoint/model dropdowns).
  const dateSlices = data.slices.filter((slice) => cutoffDay === null || slice.day >= cutoffDay)

  const endpointCounts = new Map<string, { label: string; count: number }>()
  for (const slice of dateSlices) {
    const val = endpointFilterValue(slice.endpoint)
    const existing = endpointCounts.get(val)
    if (existing) existing.count += slice.requests
    else endpointCounts.set(val, { label: endpointLabel(slice.endpoint), count: slice.requests })
  }
  if (query.endpoint && !endpointCounts.has(query.endpoint)) {
    endpointCounts.set(query.endpoint, {
      label: query.endpoint === UNASSIGNED_ENDPOINT_FILTER ? UNASSIGNED_ENDPOINT_LABEL : query.endpoint,
      count: 0,
    })
  }
  const endpointOptions: FilterOption[] = [...endpointCounts.entries()]
    .map(([value, { label, count }]) => ({ value, label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))

  const modelCounts = new Map<string, number>()
  for (const slice of dateSlices) {
    if (!matchesEndpoint(slice.endpoint, query.endpoint)) continue
    modelCounts.set(slice.model, (modelCounts.get(slice.model) ?? 0) + slice.requests)
  }
  if (query.model && !modelCounts.has(query.model)) modelCounts.set(query.model, 0)
  const modelOptions: FilterOption[] = [...modelCounts.entries()]
    .map(([value, count]) => ({ value, label: modelName(value), count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))

  // Scoped slices: all dates (for 53-week heatmap) & range-bounded (for hero, trend, tables).
  const allScopedSlices = data.slices.filter(
    (slice) => matchesEndpoint(slice.endpoint, query.endpoint) && matchesModel(slice.model, query.model),
  )
  const scopedSlices = dateSlices.filter(
    (slice) => matchesEndpoint(slice.endpoint, query.endpoint) && matchesModel(slice.model, query.model),
  )

  const scopedLogs = data.logs.filter(
    (log) =>
      (cutoffMs === null || log.createdAt >= cutoffMs)
      && matchesEndpoint(log.endpoint, query.endpoint)
      && matchesModel(log.model, query.model),
  )

  // Hero totals + model & provider groups.
  const heroAcc = emptyAccumulator()
  const modelGroups = new Map<string, { label: string; rawName: string; acc: Accumulator }>()
  const providerGroups = new Map<string, { label: string; rawName: string; acc: Accumulator }>()

  for (const slice of scopedSlices) {
    addSliceToAccumulator(heroAcc, slice, query.currency)

    let modelGroup = modelGroups.get(slice.model)
    if (!modelGroup) {
      modelGroup = { label: modelName(slice.model), rawName: slice.model, acc: emptyAccumulator() }
      modelGroups.set(slice.model, modelGroup)
    }
    addSliceToAccumulator(modelGroup.acc, slice, query.currency)

    const pKey = endpointFilterValue(slice.endpoint)
    let providerGroup = providerGroups.get(pKey)
    if (!providerGroup) {
      const label = endpointLabel(slice.endpoint)
      providerGroup = { label, rawName: label, acc: emptyAccumulator() }
      providerGroups.set(pKey, providerGroup)
    }
    addSliceToAccumulator(providerGroup.acc, slice, query.currency)
  }

  const totalTokens = accTotalTokens(heroAcc)
  const hitRate = accHitRate(heroAcc)
  const tps = aggregateSpeedTps(heroAcc.speedOutputTokens, heroAcc.speedGenerationMs)
  const firstTokenMedianMs = median(heroAcc.firstTokenSamples)
  const hasData = heroAcc.requests > 0

  const hero: UsageHeroView = {
    requests: heroAcc.requests,
    totalCost: heroAcc.cost,
    costText: !hasData
      ? '—'
      : heroAcc.hasUnpriced && heroAcc.cost === 0
        ? '未定价'
        : formatMoney(heroAcc.cost, query.currency.currency, 'hero'),
    costExact: hasData ? formatMoney(heroAcc.cost, query.currency.currency, 'exact') : '',
    hasUnpriced: heroAcc.hasUnpriced,
    totalTokens,
    tokensText: hasData ? formatTokensCompact(totalTokens) : '—',
    tokensExact: hasData ? formatExactInt(totalTokens) : '',
    inputTokens: heroAcc.inputTokens,
    cacheCreationTokens: heroAcc.cacheCreationTokens,
    cacheReadTokens: heroAcc.cacheReadTokens,
    outputTokens: heroAcc.outputTokens,
    hitRate,
    hitRateText: hasData ? formatHitRate(hitRate) : '—',
    tps,
    tpsText: formatTps(tps),
    firstTokenMedianMs,
    firstTokenText: formatFirstTokenMs(firstTokenMedianMs),
  }

  // Request logs pagination.
  const pageSize = Math.max(1, query.pageSize)
  const totalPages = Math.max(1, Math.ceil(scopedLogs.length / pageSize))
  const page = Math.max(0, Math.min(query.page, totalPages - 1))
  const pageSlice = scopedLogs.slice(page * pageSize, (page + 1) * pageSize)

  const logRows: UsageLogRow[] = pageSlice.map((log) => {
    const time = formatLogTime(log.createdAt, now)
    const cost = convertCostAmounts(log.costAmounts, query.currency)
    const unpriced = log.unpriced === true && cost === 0
    const cacheWrite = log.cacheCreationTokens ?? 0
    const cacheable = log.inputTokens + cacheWrite + log.cacheReadTokens
    const logRate = cacheable > 0 ? log.cacheReadTokens / cacheable : null
    const speed = logSpeedTps(log)
    const cacheParts = [
      `命中率 ${formatHitRate(logRate)}`,
      ...(log.cacheCreationTokens !== undefined ? [`缓存写入 ${formatExactInt(log.cacheCreationTokens)}`] : []),
    ]
    const speedParts = [
      ...(log.durationMs !== undefined ? [`总耗时 ${formatDurationMs(log.durationMs)}`] : []),
      ...(log.firstTokenMs !== undefined ? [`首字 ${formatFirstTokenMs(log.firstTokenMs)}`] : []),
    ]
    return {
      createdAt: log.createdAt,
      timeShort: time.short,
      timeFull: time.full,
      source: log.source,
      provider: endpointLabel(log.endpoint),
      modelLabel: modelName(log.model),
      modelRaw: log.model,
      cost,
      costText: unpriced ? '未定价' : formatMoney(cost, query.currency.currency, 'table'),
      costTitle: unpriced ? '模型未配置单价' : formatMoney(cost, query.currency.currency, 'exact'),
      unpriced,
      inputTokens: log.inputTokens,
      inputText: formatTokensCompact(log.inputTokens),
      outputTokens: log.outputTokens,
      outputText: formatTokensCompact(log.outputTokens),
      cacheReadTokens: log.cacheReadTokens,
      cacheReadText: formatTokensCompact(log.cacheReadTokens),
      cacheTitle: cacheParts.join(' · '),
      tps: speed,
      tpsText: formatTps(speed),
      speedTitle: speedParts.join(' · '),
      firstTokenMs: log.firstTokenMs,
      firstTokenText: formatFirstTokenMs(log.firstTokenMs),
    }
  })

  return {
    endpointOptions,
    modelOptions,
    hero,
    trend: buildTrend(scopedSlices, scopedLogs, query, today),
    heatmap: buildHeatmap(allScopedSlices, query, today),
    modelRows: buildGroupRows(modelGroups, query.currency.currency, query.sortKey, query.sortDir),
    providerRows: buildGroupRows(providerGroups, query.currency.currency, query.sortKey, query.sortDir),
    logs: {
      rows: logRows,
      total: scopedLogs.length,
      page,
      totalPages,
      pageSize,
    },
  }
}
