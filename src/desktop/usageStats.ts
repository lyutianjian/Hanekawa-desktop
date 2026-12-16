import { constants } from 'node:fs'
import { copyFile, readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { ModelPricing } from '../harness/types.js'
import { cacheCreationTokens, calculateTokenCost, hasCompletePricing, promptTokens, reportsCacheCreation } from '../harness/usage.js'
import { metricTokenUsage, type SessionMetric } from '../harness/metrics.js'
import { getGlobalHanekawaDir, getSessionsDir } from '../utils/paths.js'
import { parseJsonLines, readJsonFile, writeJsonFile } from '../utils/json.js'
import type {
  WireShellUsageDashboardResult,
  WireShellUsageStatsResult,
  WireUsageDay,
  WireUsageRequestLog,
  WireUsageSlice,
} from './shellProtocol.js'

const METRICS_SUFFIX = '.metrics.jsonl'
const READ_CONCURRENCY = 16

const HISTORY_VERSION = 3
const PARSED_VERSION = 5
const LOG_RETENTION_DAYS = 30
const MAX_RETURNED_LOGS = 5_000
const MAX_TTFT_SAMPLES_PER_FILE_SLICE = 64
const MAX_TTFT_SAMPLES_PER_MERGED_SLICE = 256

/** Minimum output tokens to count a request toward TPS (short tool calls skew speed). */
export const SPEED_MIN_OUTPUT_TOKENS = 100
/** Minimum generation duration (`duration - firstToken`) in ms to filter buffered bursts. */
export const SPEED_MIN_GENERATION_MS = 100
/** Upper bound on plausible tok/s; above this indicates proxy buffering / timing anomaly. */
export const SPEED_MAX_TPS = 10_000

type FileDay = Omit<WireUsageDay, 'sessions'>

interface ModelRate {
  key: string
  model: string
  endpoint?: string
  price?: ModelPricing
}

type CachedSlice = WireUsageSlice & { modelKey?: string }
type CachedLog = WireUsageRequestLog & { modelKey?: string }

function currentCost(row: CachedSlice | CachedLog, rates: ModelRate[]) {
  const matches = rates.filter(rate => rate.model === row.model && (!row.endpoint || rate.endpoint === row.endpoint))
  const match = matches.length === 1 ? matches[0] : matches.find(rate => rate.key === row.modelKey)
  const price = match?.price
  if (!hasCompletePricing(price)) return
  const amount = calculateTokenCost({
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadInputTokens: row.cacheReadTokens,
    cacheCreationInputTokens: row.cacheCreationTokens,
  }, price)
  return { [price.currency ?? 'USD']: amount }
}

interface CachedFile {
  mtimeMs: number
  size: number
  path?: string
  parsedVersion?: number
  /** Day of the session's first turn; absent when it has none. */
  firstDay?: string
  days: FileDay[]
  /** Per-(day, endpoint, model) aggregates for the Settings usage dashboard. */
  slices?: CachedSlice[]
  /** Request-level entries retained within the 30-day window. */
  logs?: CachedLog[]
}

interface History {
  version: number
  files: Record<string, CachedFile>
}

function dayKey(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function addCostAmounts(target: Record<string, number>, source?: Record<string, number>): void {
  if (!source) return
  for (const [currency, amount] of Object.entries(source)) {
    if (typeof amount === 'number' && Number.isFinite(amount) && amount !== 0) {
      target[currency] = (target[currency] ?? 0) + amount
    }
  }
}

function appendSample(samples: number[], value: number, seenCount: number, cap: number): void {
  if (samples.length < cap) {
    samples.push(value)
    return
  }
  // Deterministic stride replacement so repeated parses of the same file are reproducible.
  const slot = seenCount % cap
  samples[slot] = value
}

function isSpeedEligible(
  outputTokens: number,
  durationMs: number | undefined,
  firstTokenMs: number | undefined,
  incomplete: boolean | undefined,
): number | undefined {
  if (incomplete) return undefined
  if (outputTokens < SPEED_MIN_OUTPUT_TOKENS) return undefined
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) return undefined
  if (typeof firstTokenMs !== 'number' || !Number.isFinite(firstTokenMs) || firstTokenMs < 0) return undefined
  const generationMs = durationMs - firstTokenMs
  if (generationMs < SPEED_MIN_GENERATION_MS) return undefined
  if (outputTokens * 1000 > SPEED_MAX_TPS * generationMs) return undefined
  return generationMs
}

function metricSource(metric: SessionMetric): string {
  if (metric.event === 'request_usage' || metric.event === 'aux_usage') return metric.source
  return metric.event
}

function parseFile(content: string, mtimeMs: number, size: number, logCutoffMs: number): CachedFile {
  const days = new Map<string, FileDay>()
  const slices = new Map<string, { slice: CachedSlice; ttftSeen: number }>()
  const logs: CachedLog[] = []
  let firstDay: string | undefined

  for (const metric of parseJsonLines<SessionMetric>(content)) {
    const usage = metricTokenUsage(metric)
    if (!usage && metric.event !== 'turn') continue
    const at = new Date(metric.created_at)
    const timestampMs = at.getTime()
    if (Number.isNaN(timestampMs)) continue
    const day = dayKey(at)
    const tokens = usage ? promptTokens(usage) + usage.outputTokens : 0
    if (metric.event === 'turn') firstDay ??= day

    let entry = days.get(day)
    if (!entry) {
      entry = { day, turns: 0, tokens: 0, hours: new Array<number>(24).fill(0), models: {} }
      days.set(day, entry)
    }
    if (metric.event === 'turn') {
      entry.turns += 1
      entry.hours[at.getHours()]! += 1
    }
    entry.tokens += tokens
    if ('model' in metric && tokens > 0) entry.models[metric.model] = (entry.models[metric.model] ?? 0) + tokens

    if (!usage) continue
    const model = 'model' in metric ? metric.model : ''
    const endpoint = metric.event === 'request_usage' && typeof metric.endpoint === 'string' ? metric.endpoint : ''
    const durationMs = metric.event === 'request_usage' && typeof metric.duration_ms === 'number' && Number.isFinite(metric.duration_ms) && metric.duration_ms >= 0
      ? Math.round(metric.duration_ms)
      : undefined
    const firstTokenMs = metric.event === 'request_usage' && typeof metric.first_token_ms === 'number' && Number.isFinite(metric.first_token_ms) && metric.first_token_ms >= 0
      ? Math.round(metric.first_token_ms)
      : undefined
    const incomplete = usage.cost?.incomplete
    const unpriced = usage.cost?.unpriced
    const hasCacheWrite = reportsCacheCreation(usage)
    const cacheWrites = cacheCreationTokens(usage)

    const modelKey = metric.event === 'request_usage' ? metric.model_key : undefined
    const sliceKey = `${day}\0${endpoint}\0${model}\0${modelKey ?? ''}`
    let holder = slices.get(sliceKey)
    if (!holder) {
      holder = {
        slice: {
          day,
          modelKey,
          endpoint,
          model,
          requests: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          costAmounts: {},
          speedOutputTokens: 0,
          speedGenerationMs: 0,
          firstTokenSamples: [],
        },
        ttftSeen: 0,
      }
      slices.set(sliceKey, holder)
    }
    const slice = holder.slice
    slice.requests += 1
    slice.inputTokens += usage.inputTokens
    if (hasCacheWrite) slice.cacheCreationTokens = (slice.cacheCreationTokens ?? 0) + cacheWrites
    slice.cacheReadTokens += usage.cacheReadInputTokens
    slice.outputTokens += usage.outputTokens
    addCostAmounts(slice.costAmounts, usage.cost?.amounts)
    if (unpriced) slice.hasUnpriced = true

    const generationMs = isSpeedEligible(usage.outputTokens, durationMs, firstTokenMs, incomplete)
    if (generationMs !== undefined) {
      slice.speedOutputTokens += usage.outputTokens
      slice.speedGenerationMs += generationMs
    }
    if (!incomplete && firstTokenMs !== undefined) {
      appendSample(slice.firstTokenSamples, firstTokenMs, holder.ttftSeen, MAX_TTFT_SAMPLES_PER_FILE_SLICE)
      holder.ttftSeen += 1
    }

    if (timestampMs >= logCutoffMs) {
      const costAmounts: Record<string, number> = {}
      addCostAmounts(costAmounts, usage.cost?.amounts)
      logs.push({
        createdAt: timestampMs,
        source: metricSource(metric),
        modelKey,
        endpoint,
        model,
        inputTokens: usage.inputTokens,
        ...(hasCacheWrite ? { cacheCreationTokens: cacheWrites } : {}),
        cacheReadTokens: usage.cacheReadInputTokens,
        outputTokens: usage.outputTokens,
        costAmounts,
        ...(unpriced ? { unpriced: true as const } : {}),
        ...(incomplete ? { incomplete: true as const } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
      })
    }
  }

  return {
    mtimeMs,
    size,
    ...(firstDay ? { firstDay } : {}),
    days: [...days.values()],
    slices: [...slices.values()].map((holder) => holder.slice),
    logs,
  }
}

/**
 * Scans every project's metrics sidecars asynchronously. Parsed files are
 * cached by session id, mtime and size, so a rescan only re-reads sessions that
 * changed. The cache is persisted and a file that disappeared keeps its last
 * figures: deleting a session or removing a project never lowers the history.
 */
export class UsageScanner {
  private files = new Map<string, CachedFile>()
  private loaded: Promise<void> | undefined
  private migrated = false

  constructor(private readonly historyPath = path.join(getGlobalHanekawaDir(), 'usage-history.json')) {}

  private load(): Promise<void> {
    this.loaded ??= readJsonFile<History | null>(this.historyPath, null)
      .catch(() => null)
      .then(async (history) => {
        if (history?.version === HISTORY_VERSION) {
          this.files = new Map(Object.entries(history.files))
        } else if (history?.version === 2) {
          await copyFile(this.historyPath, `${this.historyPath}.v2.bak`, constants.COPYFILE_EXCL).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error
          })
          for (const [id, cached] of Object.entries(history.files)) {
            // Keep historical days for deleted sessions; surviving files re-parse below to populate v3 slices & logs.
            this.files.set(id, { ...cached, parsedVersion: undefined })
          }
          this.migrated = true
        } else if (history?.version === 1) {
          await copyFile(this.historyPath, `${this.historyPath}.v1.bak`, constants.COPYFILE_EXCL).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error
          })
          for (const [file, cached] of Object.entries(history.files)) {
            const id = path.basename(file, METRICS_SUFFIX)
            const existing = this.files.get(id)
            // Renamed copies describe the same session. Prefer the latest
            // snapshot; a surviving metrics file is always re-read below.
            if (!existing || cached.size > existing.size || (cached.size === existing.size && cached.mtimeMs > existing.mtimeMs)) {
              this.files.set(id, { ...cached, path: file, parsedVersion: undefined })
            }
          }
          this.migrated = true
        }
      })
    return this.loaded
  }

  private async refresh(roots: string[], nowMs: number): Promise<void> {
    await this.load()
    const paths = (
      await Promise.all(
        roots.map(async (root) => {
          const dir = getSessionsDir(root)
          const names = await readdir(dir).catch(() => [])
          return names.filter((name) => name.endsWith(METRICS_SUFFIX)).map((name) => path.join(dir, name))
        }),
      )
    ).flat()

    const logCutoffMs = nowMs - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000
    let changed = this.migrated
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < paths.length) {
        const file = paths[cursor++]!
        const info = await stat(file).catch(() => undefined)
        if (!info) continue
        const id = path.basename(file, METRICS_SUFFIX)
        const cached = this.files.get(id)
        if (cached?.parsedVersion === PARSED_VERSION && cached.path === file && cached.mtimeMs === info.mtimeMs && cached.size === info.size) continue
        const content = await readFile(file, 'utf-8').catch(() => undefined)
        if (content === undefined) continue
        this.files.set(id, { ...parseFile(content, info.mtimeMs, info.size, logCutoffMs), path: file, parsedVersion: PARSED_VERSION })
        changed = true
      }
    }
    await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, paths.length) }, worker))
    if (changed) {
      const history: History = { version: HISTORY_VERSION, files: Object.fromEntries(this.files) }
      await writeJsonFile(this.historyPath, history).catch(() => undefined)
      this.migrated = false
    }
  }

  async scan(roots: string[], now: Date = new Date()): Promise<WireShellUsageStatsResult> {
    await this.refresh(roots, now.getTime())

    const days = new Map<string, WireUsageDay>()
    const dayOf = (day: string): WireUsageDay => {
      let entry = days.get(day)
      if (!entry) {
        entry = { day, sessions: 0, turns: 0, tokens: 0, hours: new Array<number>(24).fill(0), models: {} }
        days.set(day, entry)
      }
      return entry
    }
    for (const file of this.files.values()) {
      if (file.firstDay) dayOf(file.firstDay).sessions += 1
      for (const fileDay of file.days) {
        const entry = dayOf(fileDay.day)
        entry.turns += fileDay.turns
        entry.tokens += fileDay.tokens
        fileDay.hours.forEach((count, hour) => { entry.hours[hour]! += count })
        for (const [model, tokens] of Object.entries(fileDay.models)) entry.models[model] = (entry.models[model] ?? 0) + tokens
      }
    }
    return { days: [...days.values()].sort((left, right) => left.day.localeCompare(right.day)) }
  }

  async scanDashboard(
    roots: string[],
    modelToEndpoint: ReadonlyMap<string, string> = new Map(),
    now: Date = new Date(),
    rates: ModelRate[] = [],
  ): Promise<WireShellUsageDashboardResult> {
    const nowMs = now.getTime()
    await this.refresh(roots, nowMs)

    const resolveEndpoint = (endpoint: string, model: string): string =>
      endpoint || modelToEndpoint.get(model) || ''

    const merged = new Map<string, { slice: WireUsageSlice; ttftSeen: number }>()
    const recent: CachedLog[] = []
    const logCutoffMs = nowMs - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000

    for (const file of this.files.values()) {
      for (const raw of file.slices ?? []) {
        const endpoint = resolveEndpoint(raw.endpoint, raw.model)
        const key = `${raw.day}\0${endpoint}\0${raw.model}`
        let holder = merged.get(key)
        if (!holder) {
          holder = {
            slice: {
              day: raw.day,
              endpoint,
              model: raw.model,
              requests: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              costAmounts: {},
              speedOutputTokens: 0,
              speedGenerationMs: 0,
              firstTokenSamples: [],
            },
            ttftSeen: 0,
          }
          merged.set(key, holder)
        }
        const slice = holder.slice
        slice.requests += raw.requests
        slice.inputTokens += raw.inputTokens
        if (raw.cacheCreationTokens !== undefined) {
          slice.cacheCreationTokens = (slice.cacheCreationTokens ?? 0) + raw.cacheCreationTokens
        }
        slice.cacheReadTokens += raw.cacheReadTokens
        slice.outputTokens += raw.outputTokens
        const cost = currentCost(raw, rates)
        addCostAmounts(slice.costAmounts, cost ?? raw.costAmounts)
        if (!cost && raw.hasUnpriced) slice.hasUnpriced = true
        slice.speedOutputTokens += raw.speedOutputTokens
        slice.speedGenerationMs += raw.speedGenerationMs
        for (const sample of raw.firstTokenSamples) {
          appendSample(slice.firstTokenSamples, sample, holder.ttftSeen, MAX_TTFT_SAMPLES_PER_MERGED_SLICE)
          holder.ttftSeen += 1
        }
      }
      for (const log of file.logs ?? []) {
        if (log.createdAt >= logCutoffMs) recent.push(log)
      }
    }

    const slices = [...merged.values()]
      .map((holder) => holder.slice)
      .sort((a, b) => a.day.localeCompare(b.day) || a.endpoint.localeCompare(b.endpoint) || a.model.localeCompare(b.model))
    recent.sort((a, b) => b.createdAt - a.createdAt)
    const logs = recent.slice(0, MAX_RETURNED_LOGS).map(log => {
      const endpoint = resolveEndpoint(log.endpoint, log.model)
      const cost = currentCost(log, rates)
      const { modelKey, unpriced, ...fields } = log
      return cost ? { ...fields, endpoint, costAmounts: cost } : { ...fields, endpoint, unpriced }
    })

    return { slices, logs, scannedAt: nowMs }
  }
}
