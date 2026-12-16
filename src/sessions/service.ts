import { mkdir, readFile, readdir, rm, stat, writeFile, rename } from 'node:fs/promises'
import { appendFileSync, readFileSync, existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getSessionsDir } from '../utils/paths.js'
import { migrateLegacyProjectData, type LegacyDataFinding } from './legacyProjectData.js'
import { parseJsonLines, parseJsonLinesWithDiagnostics } from '../utils/json.js'
import type { CoordinationRole, SessionRecord, TokenUsage } from '../harness/types.js'
import type { EffortLevel } from '../config/effort.js'
import { metricTokenUsage, inferTurnInputTokens, type SessionMetricInput, type SessionMetric } from '../harness/metrics.js'
export { inferTurnInputTokens } from '../harness/metrics.js'
import { EMPTY_TOKEN_USAGE, addTokenUsage, promptTokens } from '../harness/usage.js'
import { OtlpMetricExporter } from '../harness/otlp.js'
import { checkSessionInvariants, ensureToolResultPairing } from './invariants.js'
import { SqliteIndex, type IndexEntry, type TranscriptPosition } from './sqliteIndex.js'
import { editTranscript, type RecordEdit } from './recordEdit.js'
import { appendLine, positionOf, unchanged, readTail, transcriptBatches } from './transcript.js'
import { withFileLock } from './fileLock.js'
import { splitMessage, quoteLabel } from '../media/selectionQuotes.js'
import { attachedPathName } from '../media/attachedPaths.js'

/**
 * Atomic write: write to a temp file in the same directory, then rename.
 * Prevents data loss if the process crashes mid-write.
 */
async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.tmp.${randomUUID()}`
  await writeFile(tmpPath, content, 'utf-8')
  await rename(tmpPath, filePath)
}

class MessageNotFoundError extends Error {
  constructor(readonly messageId: string) {
    super(messageId)
    this.name = 'MessageNotFoundError'
  }
}

/**
 * **Legacy.** A `messageId` → shadow-git commit pair, written by the checkpoint
 * implementation `/rewind` used before file history replaced it.
 *
 * Nothing writes these any more: a restore is addressed by `messageId` through
 * `services/fileHistory/`, whose snapshots live in their own append-only log
 * under `~/.hanekawa/file-history/`. The field and its reader stay so an index
 * written by an older build still parses (and so truncation keeps pruning it),
 * and the commits they name are gone — the shadow repos are deleted on startup.
 */
export interface CheckpointMapping {
  messageId: string
  commitHash: string
  createdAt: string
}

export interface SessionMeta {
  id: string
  shortId: string
  createdAt: string
  updatedAt: string
  title?: string
  messageCount: number
  compactFailureCount?: number
  /** The last turn ended on a provider or network error; absent once a newer message is sent. */
  lastTurnFailed?: boolean
  checkpoints?: CheckpointMapping[]
  /** Set when the session belongs to a project's coordination (see `services/coordination/`). */
  coordination?: SessionCoordination
}

export interface SessionCoordination {
  role: CoordinationRole
  projectKey: string
  threadId?: string
  /** The thread's worktree path. Absent means the project's cwd. */
  workingDir?: string
  /**
   * A model this session was explicitly started or switched to. Absent means
   * "follow the global role", and a fallback the loop activates on its own is
   * never written here.
   */
  modelOverride?: string
  /** The same rule for effort: an explicit pick, not a clamped or inherited value. */
  effortOverride?: EffortLevel
}

interface SessionState {
  meta: SessionMeta
  records: SessionRecord[]
}

interface DraftSessionState {
  meta: SessionMeta
  records: SessionRecord[]
  fixedTitle: boolean
  metrics: SessionMetricInput[]
}

const EMPTY_SESSION_CLEANUP_GRACE_MS = 10 * 60 * 1000

/**
 * Rejects a session id that must not become a path component.
 *
 * The one rule, shared: `SessionStore`'s own file paths go through it, and so
 * does `removeFileHistory` (`services/fileHistory/fileHistoryService.ts`), whose
 * id arrives over the desktop shell's `delete-session` and lands in an `rm` with
 * `recursive: true`. Two validators with slightly different rules on the same
 * value is how one of them ends up being the lenient one.
 *
 * `''`, `'.'` and `'..'` are rejected as whole ids, not merely as substrings,
 * because the two callers use the id at *different shapes*: `sessionPath` makes
 * it `${id}.json`, where `'.'` is the harmless `..json`, while
 * `removeFileHistory` makes it a whole directory component, where `path.join`
 * collapses it and `rm -r` then lands on the directory holding every session's
 * snapshots. Calibrating this for the filename shape alone is exactly the bug
 * that reached a red test.
 */
export function assertSafeSessionId(id: string): void {
  if (id === '' || id === '.' || id === '..') {
    throw new Error(`Invalid session ID: ${JSON.stringify(id)}`)
  }
  // Path separators, traversal, drive letters and NUL — anything that could
  // escape the directory the caller means to write in.
  if (/[\\/:\x00]/.test(id) || id.includes('..')) {
    throw new Error(`Invalid session ID: ${JSON.stringify(id)}`)
  }
}

interface RunningCacheSummary {
  totalTurns: number
  totalInputTokens: number
  totalCacheCreationTokens: number
  totalCacheReadTokens: number
  totalOutputTokens: number
  firstBreakTurnCount: number | null
  cacheBreakCount: number
  causeDistribution: Record<string, number>
  compactCount: number
  firstCompactTurnIndex: number | null
  lastCompactTurnIndex: number | null
  compactIntervalTotal: number
}

export interface SessionMetricsSummary {
  totalCacheHitRate: number | null
  totalTurns: number
  firstBreakTurnCount: number | null
  cacheBreakCount: number
  causeDistribution: Record<string, number>
  averageCompactIntervalTurns: number | null
}

export interface SessionStoreOptions {
  otlpEndpoint?: string
}

export type SessionDiagnosticCode =
  | 'malformed_jsonl'
  | 'missing_session_file'
  | 'index_rebuilt'
  | 'legacy_session_migrated'
  | 'checkpoint_migrated'
  | 'tool_result_before_use'
  | 'checkpoint_missing_message'
  | 'legacy_missing_turn_id'
  | 'turn_mismatch'

export interface SessionDiagnostic {
  code: SessionDiagnosticCode
  severity: 'info' | 'warning'
  message: string
  sessionId?: string
  line?: number
  details?: unknown
}

export interface LoadRecordsResult {
  records: SessionRecord[]
  diagnostics: SessionDiagnostic[]
}

export interface RepairRecordsResult {
  repairedCount: number
  diagnostics: ReturnType<typeof ensureToolResultPairing>['diagnostics']
}

export class SessionStore {
  private readonly index: SqliteIndex
  private static jsonlLocks = new Map<string, Promise<void>>()
  private readonly cacheSummaries = new Map<string, RunningCacheSummary>()
  private readonly drafts = new Map<string, DraftSessionState>()
  private readonly otlpExporter?: OtlpMetricExporter
  private readonly sessionsDir: string
  private readonly cwd: string
  private migrationFindings: LegacyDataFinding[] = []

  constructor(cwd: string, options: SessionStoreOptions = {}) {
    this.cwd = cwd
    this.sessionsDir = getSessionsDir(cwd)
    this.index = new SqliteIndex(this.sessionsDir)
    this.otlpExporter = options.otlpEndpoint
      ? new OtlpMetricExporter({ endpoint: options.otlpEndpoint })
      : undefined
  }

  async init(): Promise<void> {
    await mkdir(this.sessionsDir, { recursive: true })
    await withFileLock(this.index.file + '.lock', async () => {
      this.migrationFindings.push(...await migrateLegacyProjectData(this.cwd))
      await this.initializeIndex()
    }, { requireLock: true, timeoutMs: 60_000 })
    await this.cleanupStaleEmptySessions()
  }

  async drainWrites(): Promise<void> {
    const pending = [...SessionStore.jsonlLocks].filter(([file]) => path.dirname(file) === this.sessionsDir)
    await Promise.all(pending.map(([, done]) => done))
    await this.index.drain()
  }

  private async ensureIndex(): Promise<void> {
    if (!existsSync(this.index.file)) await this.init()
  }

  async create(title?: string): Promise<SessionMeta> {
    const meta = this.createMeta(title)
    const { id } = meta
    await this.ensureIndex()
    await this.withJsonlLock(id, async () => {
      await writeFile(this.sessionJsonlPath(id), '', { flag: 'wx' })
      try {
        const position = await positionOf(this.sessionJsonlPath(id))
        await this.index.change(id, () => ({ meta, position, fixedTitle: title !== undefined }))
      } catch (error) {
        await rm(this.sessionJsonlPath(id), { force: true })
        throw error
      }
    })
    return meta
  }

  /** What `init()`'s legacy-data migration reported, handed over once for startup diagnostics. */
  takeMigrationFindings(): LegacyDataFinding[] {
    const findings = this.migrationFindings
    this.migrationFindings = []
    return findings
  }

  createDraft(title?: string): SessionMeta {
    const meta = this.createMeta(title)
    this.drafts.set(meta.id, { meta, records: [], metrics: [], fixedTitle: title !== undefined })
    return meta
  }

  discardDraft(sessionIdOrPrefix: string): void {
    const draft = this.resolveDraft(sessionIdOrPrefix)
    if (draft) this.drafts.delete(draft.meta.id)
  }

  async list(): Promise<SessionMeta[]> {
    await this.ensureIndex()
    return this.index.list()
  }

  async resolve(idOrPrefix: string): Promise<SessionMeta | undefined> {
    const draft = this.resolveDraft(idOrPrefix)
    if (draft) return draft.meta
    await this.ensureIndex()
    return this.index.resolve(idOrPrefix)
  }

  async load(sessionIdOrPrefix: string): Promise<SessionMeta | undefined> {
    return this.resolve(sessionIdOrPrefix)
  }

  async loadRecords(sessionIdOrPrefix: string): Promise<SessionRecord[]> {
    return (await this.loadRecordsWithDiagnostics(sessionIdOrPrefix)).records
  }

  /**
   * The session's records, unless its file still has the size and mtime
   * `since` names. A cheap poll for a reader that keeps its last result.
   */
  async loadRecordsIfChanged(
    sessionId: string,
    since: string | undefined,
  ): Promise<{ token: string; records: SessionRecord[] } | { token: string; records?: undefined }> {
    const stats = await stat(this.sessionJsonlPath(sessionId)).catch(() => undefined)
    const token = stats === undefined ? '' : `${stats.size}:${stats.mtimeMs}`
    if (since === token) return { token }
    return { token, records: await this.loadRecords(sessionId) }
  }

  async loadRecordsWithDiagnostics(sessionIdOrPrefix: string): Promise<LoadRecordsResult> {
    const diagnostics: SessionDiagnostic[] = []
    const draft = this.resolveDraft(sessionIdOrPrefix)
    if (draft) return { records: [...draft.records], diagnostics }
    const session = await this.resolve(sessionIdOrPrefix)
    if (!session) {
      return {
        records: [],
        diagnostics: [{
          code: 'missing_session_file',
          severity: 'warning',
          message: `Session not found: ${sessionIdOrPrefix}`,
          sessionId: sessionIdOrPrefix,
        }],
      }
    }

    const jsonlPath = this.sessionJsonlPath(session.id)
    const position = await positionOf(jsonlPath)
    if (position) {
      const entry = await this.index.get(session.id)
      if (entry && !unchanged(entry.position, position)) {
        await this.withJsonlLock(session.id, () => this.reconcile(session.id))
      }
      const content = readFileSync(jsonlPath, 'utf-8')
      const parsed = parseJsonLinesWithDiagnostics<SessionRecord>(content)
      diagnostics.push(...parsed.diagnostics.map((d) => ({
        code: 'malformed_jsonl' as const,
        severity: 'warning' as const,
        message: `Skipped malformed JSONL line ${d.line}: ${d.message}`,
        sessionId: session.id,
        line: d.line,
        details: { raw: d.raw },
      })))
      diagnostics.push(...checkSessionInvariants(parsed.records, session))
      return { records: parsed.records, diagnostics }
    }

    if (!existsSync(this.sessionPath(session.id))) return { records: [], diagnostics }
    const state = await this.withJsonlLock(session.id, () => this.convertLegacy(session.id))
    if (!state && existsSync(jsonlPath)) return this.loadRecordsWithDiagnostics(session.id)
    if (!state) return { records: [], diagnostics }
    if (state.records.length) {
      diagnostics.push({
        code: 'legacy_session_migrated', severity: 'info', sessionId: session.id,
        message: `Migrated legacy session JSON to JSONL: ${session.id}`,
      })
    }
    if (state.meta.checkpoints?.length) {
      diagnostics.push({
        code: 'checkpoint_migrated', severity: 'info', sessionId: session.id,
        message: `Migrated ${state.meta.checkpoints.length} checkpoint mappings from legacy session JSON.`,
      })
    }
    diagnostics.push(...checkSessionInvariants(state.records, state.meta))
    return { records: state.records, diagnostics }
  }

  private async convertLegacy(id: string): Promise<SessionState | undefined> {
    if (existsSync(this.sessionJsonlPath(id))) return
    const state = await this.readLegacySession(id)
    if (!state) return
    await this.rewrite(id, state.records)
    await rm(this.sessionPath(id), { force: true })
    return state
  }

  async appendRecord(sessionIdOrPrefix: string, record: SessionRecord): Promise<void> {
    const session = await this.resolve(sessionIdOrPrefix)
    if (!session) throw new Error(`Unknown session: ${sessionIdOrPrefix}`)

    if (this.drafts.has(session.id) && record.type === 'message') await this.ensureIndex()
    await this.withJsonlLock(session.id, async () => {
      const draft = this.drafts.get(session.id)
      if (draft) {
        draft.records.push(record)
        draft.meta = this.deriveMetaAfterAppend(draft.meta, record, new Date().toISOString())
        if (record.type === 'message') await this.materializeDraft(draft)
        return
      }
      const file = this.sessionJsonlPath(session.id)
      await this.convertLegacy(session.id)
      await this.reconcile(session.id)
      appendLine(file, record)
      const position = await positionOf(file)
      const now = new Date().toISOString()
      await this.index.change(session.id, current => current && ({
        ...current, position, meta: this.deriveMetaAfterAppend(current.meta, record, now),
      }))
    })
  }

  async repairRecords(sessionIdOrPrefix: string): Promise<RepairRecordsResult> {
    // A draft has no file and no index row. Repairing it on disk would write a
    // file the next `materializeDraft` overwrites with the unrepaired draft.
    const draft = this.resolveDraft(sessionIdOrPrefix)
    if (draft) {
      const repaired = ensureToolResultPairing(draft.records)
      if (repaired.diagnostics.length > 0) draft.records = repaired.records
      return { repairedCount: repaired.diagnostics.length, diagnostics: repaired.diagnostics }
    }

    const session = await this.resolve(sessionIdOrPrefix)
    if (!session) throw new Error(`Unknown session: ${sessionIdOrPrefix}`)

    // The whole read → repair → rewrite cycle is one lock period. Reading
    // before taking the lock let an append land in between, after which the
    // rewrite wrote back records that predated it and the new turn was gone.
    return this.withJsonlLock(session.id, async () => {
      await this.convertLegacy(session.id)
      await this.reconcile(session.id)
      const loaded = await this.loadRecordsWithDiagnostics(session.id)
      const repaired = ensureToolResultPairing(loaded.records)
      if (repaired.diagnostics.length === 0) {
        return { repairedCount: 0, diagnostics: [] }
      }

      await this.rewrite(session.id, repaired.records)

      return {
        repairedCount: repaired.diagnostics.length,
        diagnostics: repaired.diagnostics,
      }
    })
  }

  async updateRecord(
    sessionIdOrPrefix: string,
    recordId: string,
    update: (record: SessionRecord) => SessionRecord,
  ): Promise<void> {
    const session = await this.resolve(sessionIdOrPrefix)
    if (!session) throw new Error(`Unknown session: ${sessionIdOrPrefix}`)

    const draft = this.drafts.get(session.id)
    if (draft) {
      const index = draft.records.findIndex((record) => record.id === recordId)
      const current = draft.records[index]
      if (index >= 0 && current) draft.records[index] = update(current)
      return
    }

    await this.editRecord(session.id, { id: recordId, update })
  }

  async editRecord(sessionId: string, edit: RecordEdit): Promise<void> {
    await this.withJsonlLock(sessionId, async () => {
      await this.convertLegacy(sessionId)
      const file = this.sessionJsonlPath(sessionId)
      const edited = editTranscript(existsSync(file) ? readFileSync(file, 'utf-8') : '', edit)
      if (edited) await this.rewrite(sessionId, edited.records, edited.content)
    })
  }

  async replaceRecords(sessionIdOrPrefix: string, records: SessionRecord[]): Promise<void> {
    const session = await this.resolve(sessionIdOrPrefix)
    if (!session) throw new Error(`Unknown session: ${sessionIdOrPrefix}`)

    const draft = this.drafts.get(session.id)
    if (draft) {
      draft.records = [...records]
      const metaBase: Partial<SessionMeta> = { ...draft.meta }
      if (!draft.fixedTitle) delete metaBase.title
      draft.meta = this.deriveMetaFromRecords(session.id, draft.records, metaBase)
      if (draft.records.some((record) => record.type === 'message')) {
        await this.ensureIndex()
        await this.withJsonlLock(session.id, () => this.materializeDraft(draft))
      }
      return
    }

    await this.withJsonlLock(session.id, async () => {
      await this.rewrite(session.id, records)
    })
  }

  async appendMetric(sessionIdOrPrefix: string, metric: SessionMetricInput): Promise<void> {
    try {
      const session = await this.resolve(sessionIdOrPrefix)
      this.appendSessionMetric(session?.id ?? sessionIdOrPrefix, metric)
    } catch {
      // Metrics are best-effort and must never affect the agent loop.
    }
  }

  /** Commit a resolved session's metric before publishing its live usage. */
  appendSessionMetric(sessionId: string, metric: SessionMetricInput): void {
    try {
      const draft = this.drafts.get(sessionId)
      // Sidechat can be the only paid activity in a pane. Its usage belongs
      // on disk immediately, independent of materializing the main transcript.
      if (draft && !(metric.event === 'request_usage' && metric.source === 'sidechat')) {
        draft.metrics.push(metric)
        return
      }
      const record: SessionMetric = {
        created_at: new Date().toISOString(),
        session_id: sessionId,
        ...metric,
      } as SessionMetric
      const metricsPath = this.sessionMetricsPath(sessionId)
      const cacheSummary = metric.event === 'turn' || metric.event === 'cache_break' || metric.event === 'compact'
        ? this.runningCacheSummary(sessionId, metricsPath)
        : undefined
      appendFileSync(metricsPath, `${JSON.stringify(record)}\n`, { mode: 0o600 })
      this.exportMetric(record)
      if (cacheSummary) {
        this.updateRunningCacheSummary(cacheSummary, record)
        const summary = this.buildSessionCacheSummaryRecord(sessionId, cacheSummary)
        if (summary) {
          appendFileSync(metricsPath, `${JSON.stringify(summary)}\n`, { mode: 0o600 })
          this.exportMetric(summary)
        }
      }
    } catch {
      // Metrics are best-effort and must never affect the agent loop.
    }
  }

  /**
   * The usage of the last request this session ever sent, read back from the
   * metrics sidecar.
   *
   * A resumed session has no in-memory usage — nothing has been sent yet in
   * this process — and the context readout would otherwise have to estimate the
   * occupancy from the records alone, which counts neither the system prompt
   * nor the tool schemas. The `turn` metric is written per provider response
   * (`AgentLoop.emitTurnMetric`) and carries the provider's own numbers, so the
   * last one is the real size of the last request. It is one response stale —
   * the tool results that followed it are not in it — and the next request
   * replaces it with a live number anyway.
   *
   * Null when the session has never completed a request, or when the sidecar is
   * missing or unreadable; metrics are best-effort and a readout must never
   * depend on them being there.
   */
  async loadLastRequestUsage(sessionIdOrPrefix: string): Promise<TokenUsage | null> {
    try {
      if (this.resolveDraft(sessionIdOrPrefix)) return null
      const session = await this.resolve(sessionIdOrPrefix)
      const sessionId = session?.id ?? sessionIdOrPrefix
      const metricsPath = this.sessionMetricsPath(sessionId)
      if (!existsSync(metricsPath)) return null

      let last: Extract<SessionMetric, { event: 'turn' }> | undefined
      for (const metric of parseJsonLines<SessionMetric>(readFileSync(metricsPath, 'utf-8'))) {
        if (metric.event === 'turn') last = metric
      }
      if (!last) return null
      return {
        inputTokens: inferTurnInputTokens(last),
        ...(typeof last.cache_creation_tokens === 'number'
          ? { cacheCreationInputTokens: Math.max(0, last.cache_creation_tokens) }
          : {}),
        cacheReadInputTokens: Math.max(0, last.cache_read_tokens),
        outputTokens: Math.max(0, last.response_tokens),
      }
    } catch {
      return null
    }
  }

  /**
   * Everything this session ever spent, summed from the same sidecar: every
   * foreground request, plus the compactions, subagent runs and side calls
   * (tool summaries, generated titles, rewind summaries) that are not one.
   *
   * The running total is otherwise an in-process figure: reopening a session
   * restarted it at zero, so the cache hit rate beside it was computed over
   * whatever had been sent since the window was opened — and the first request
   * after a resume is mostly cache *writes*, which made a warm session read as
   * a cold one.
   *
   * Entries recorded before costs were carry no cost; their tokens still count
   * and the total's cost is marked `legacy` rather than repriced at today's rate.
   *
   * Null when the session never spent anything, which is the caller's cue to
   * keep counting from zero rather than to show a zeroed total.
   */
  async loadSessionTotals(sessionIdOrPrefix: string): Promise<TokenUsage | null> {
    try {
      const session = await this.resolve(sessionIdOrPrefix)
      return this.loadSessionUsage(session?.id ?? sessionIdOrPrefix)?.total ?? null
    } catch {
      return null
    }
  }

  /** One disk snapshot for an already resolved session id, before live deltas. */
  loadSessionUsage(sessionId: string): { lastRequest: TokenUsage | null; total: TokenUsage } | null {
    try {
      const metricsPath = this.sessionMetricsPath(sessionId)
      if (!existsSync(metricsPath)) return null
      let total: TokenUsage | null = null
      let lastRequest: TokenUsage | null = null
      for (const metric of parseJsonLines<SessionMetric>(readFileSync(metricsPath, 'utf-8'))) {
        const usage = metricTokenUsage(metric)
        if (usage) total = addTokenUsage(total ?? EMPTY_TOKEN_USAGE, usage)
        if (metric.event === 'turn') {
          const restored = metricTokenUsage({ ...metric, usageRecorded: undefined })
          if (restored) {
            const { cost: _cost, ...counts } = restored
            lastRequest = counts
          }
        }
      }
      return total ? { lastRequest, total } : null
    } catch {
      return null
    }
  }

  async loadMetricsSummary(sessionIdOrPrefix: string): Promise<SessionMetricsSummary | null> {
    if (this.resolveDraft(sessionIdOrPrefix)) return null
    const session = await this.resolve(sessionIdOrPrefix)
    const sessionId = session?.id ?? sessionIdOrPrefix
    const cached = this.cacheSummaries.get(sessionId)
    if (cached) return toMetricsSummary(cached)

    const metricsPath = this.sessionMetricsPath(sessionId)
    if (!existsSync(metricsPath)) return null

    const restored = this.runningCacheSummary(sessionId, metricsPath)
    return toMetricsSummary(restored)
  }

  async setCompactFailureCount(sessionIdOrPrefix: string, count: number): Promise<void> {
    const session = await this.resolve(sessionIdOrPrefix)
    if (!session) return
    const sessionId = session.id
    const normalizedCount = Math.max(0, Math.floor(count))
    await this.updateIndexSession(sessionId, (current) => {
      const next: SessionMeta = {
        ...current,
        updatedAt: new Date().toISOString(),
      }
      if (normalizedCount > 0) {
        next.compactFailureCount = normalizedCount
      } else {
        delete next.compactFailureCount
      }
      return next
    })
  }

  async setCoordination(sessionIdOrPrefix: string, value: SessionCoordination | undefined): Promise<void> {
    const session = await this.resolve(sessionIdOrPrefix)
    if (!session) return
    await this.updateIndexSession(session.id, (current) => {
      const next: SessionMeta = { ...current }
      if (value) next.coordination = { ...value }
      else delete next.coordination
      return next
    })
  }

  /**
   * Patches a coordination session's explicit model/effort picks.
   *
   * Merged inside the index lock rather than from the meta this call resolved:
   * a thread's title or `workingDir` may have been written since, and replacing
   * the group wholesale (`setCoordination`) would drop them. An `undefined`
   * override is removed — that is what "follow the global role" means.
   */
  async updateCoordination(
    sessionIdOrPrefix: string,
    patch: { modelOverride?: string; effortOverride?: EffortLevel },
  ): Promise<void> {
    const session = await this.resolve(sessionIdOrPrefix)
    if (!session?.coordination) return
    await this.updateIndexSession(
      session.id,
      (current) => {
        if (!current.coordination) return current
        const coordination: SessionCoordination = { ...current.coordination }
        if (patch.modelOverride === undefined) delete coordination.modelOverride
        else coordination.modelOverride = patch.modelOverride
        if (patch.effortOverride === undefined) delete coordination.effortOverride
        else coordination.effortOverride = patch.effortOverride
        return { ...current, coordination }
      },
    )
  }

  /**
   * Removes the transcript, metadata and index entry, retaining usage for global statistics.
   *
   * **Not** its file history — `~/.hanekawa/file-history/<id>` belongs to
   * `services/fileHistory/`, which sits above `sessions/` in the layering, so
   * "delete a session" is a composition the caller performs (see
   * `deleteSessionArtifacts`). Calling this one alone leaks the snapshots.
   */
  async delete(sessionIdOrPrefix: string): Promise<void> {
    const draft = this.resolveDraft(sessionIdOrPrefix)
    if (draft) {
      this.drafts.delete(draft.meta.id)
      return
    }
    const session = await this.resolve(sessionIdOrPrefix)
    if (!session) return
    await this.withJsonlLock(session.id, () => this.deleteLocked(session.id))
  }

  private async deleteLocked(id: string): Promise<void> {
    await this.index.beginDelete(id)
    await rm(this.sessionPath(id), { force: true })
    await rm(this.sessionJsonlPath(id), { force: true })
    this.retainUsageMetrics(id)
    this.cacheSummaries.delete(id)
    await this.index.finishDelete(id)
  }

  // The first dashboard scan may happen after deletion. Keep the same file id
  // so a partial cached scan is replaced. Like appendSessionMetric, do this in
  // one event-loop turn so a late auxiliary request cannot be overwritten.
  private retainUsageMetrics(id: string): void {
    const file = this.sessionMetricsPath(id)
    if (!existsSync(file)) return
    const metrics = parseJsonLines<SessionMetric>(readFileSync(file, 'utf8'))
    const usage = metrics.filter(metric => metric.event === 'turn' || metricTokenUsage(metric))
    if (!usage.length) {
      rmSync(file)
      return
    }
    if (usage.length === metrics.length) return
    const temporary = file + '.tmp.' + randomUUID()
    writeFileSync(temporary, usage.map(metric => JSON.stringify(metric)).join('\n') + '\n', { mode: 0o600 })
    renameSync(temporary, file)
  }

  async rename(sessionIdOrPrefix: string, title: string): Promise<void> {
    const session = await this.resolve(sessionIdOrPrefix)
    if (!session) return
    const updatedAt = new Date().toISOString()
    const draft = this.drafts.get(session.id)
    if (draft) {
      draft.fixedTitle = true
      draft.meta = { ...draft.meta, title, updatedAt }
      return
    }
    await this.index.change(session.id, current => current && ({
      ...current, fixedTitle: true, meta: { ...current.meta, title, updatedAt },
    }))
  }

  /** Compare and write in the same transaction as manual renames. */
  async replaceTitle(sessionId: string, expected: string, title: string): Promise<boolean> {
    return this.index.change(sessionId, current => {
      if (!current || current.fixedTitle || current.meta.title !== expected) return
      return { ...current, meta: { ...current.meta, title, updatedAt: new Date().toISOString() } }
    })
  }

  private async updateIndexSession(
    sessionId: string,
    update: (current: SessionMeta) => SessionMeta,
  ): Promise<void> {
    const draft = this.drafts.get(sessionId)
    if (draft) {
      draft.meta = update(draft.meta)
      return
    }
    await this.index.change(sessionId, current => current && ({ ...current, meta: update(current.meta) }))
  }

  /**
   * Truncate the JSONL session file to include only records up to and including
   * the record with the given messageId. Returns success/error result.
   */
  async truncateToMessage(sessionId: string, messageId: string): Promise<{ success: boolean; error?: string }> {
    return this.truncateSessionToMessage(sessionId, messageId, true)
  }

  /**
   * Truncate the JSONL session file to include only records before the record
   * with the given messageId. Returns success/error result.
   */
  async truncateBeforeMessage(sessionId: string, messageId: string): Promise<{ success: boolean; error?: string }> {
    return this.truncateSessionToMessage(sessionId, messageId, false)
  }

  private async truncateSessionToMessage(
    sessionId: string,
    messageId: string,
    includeTarget: boolean,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const jsonlPath = this.sessionJsonlPath(sessionId)

      if (!existsSync(jsonlPath)) {
        return { success: false, error: `Session file not found: ${sessionId}` }
      }

      await this.withJsonlLock(sessionId, async () => {
        const content = readFileSync(jsonlPath, 'utf-8')
        const lines = content.split('\n')

        // Find the line containing the target message ID
        let targetLineIndex = -1
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]
          if (!line.trim()) continue
          try {
            const record = JSON.parse(line) as SessionRecord
            if ('id' in record && record.id === messageId) {
              targetLineIndex = i
              break
            }
          } catch {
            // Skip malformed lines
          }
        }

        if (targetLineIndex === -1) {
          throw new MessageNotFoundError(messageId)
        }

        const retainedLines = lines.slice(0, includeTarget ? targetLineIndex + 1 : targetLineIndex)
        const truncatedContent = retainedLines.length > 0 ? `${retainedLines.join('\n')}\n` : ''

        await this.rewrite(sessionId, parseJsonLines<SessionRecord>(truncatedContent), truncatedContent)
      })

      return { success: true }
    } catch (error) {
      if (error instanceof MessageNotFoundError) {
        return { success: false, error: `Message not found: ${error.messageId}` }
      }
      const message = error instanceof Error ? error.message : String(error)
      return { success: false, error: `Failed to truncate session: ${message}` }
    }
  }

  /**
   * Reads the legacy checkpoint mappings out of session metadata.
   *
   * See {@link CheckpointMapping}: `/rewind` no longer consults these, so this
   * is a compatibility reader for indexes older builds wrote — kept because the
   * field is still carried through truncation and re-index.
   */
  async getCheckpointMappings(sessionId: string): Promise<CheckpointMapping[]> {
    const session = await this.resolve(sessionId)
    if (!session) return []
    if (session.checkpoints) return session.checkpoints
    const checkpoints = (await this.readLegacySession(session.id))?.meta.checkpoints ?? []
    if (checkpoints.length) {
      await this.updateIndexSession(session.id, current => ({ ...current, checkpoints: current.checkpoints ?? checkpoints }))
    }
    return checkpoints
  }

  /**
   * Appends a legacy checkpoint mapping. **Deprecated**: no runtime path calls
   * it since file history replaced shadow-git, and new sessions never gain a
   * `checkpoints` array. It survives as the counterpart of the reader, so the
   * cases covering how truncation and re-index carry that field can still write
   * one.
   */
  async addCheckpointMapping(sessionId: string, messageId: string, commitHash: string): Promise<void> {
    const session = await this.resolve(sessionId)
    if (!session) return

    const mapping: CheckpointMapping = {
      messageId,
      commitHash,
      createdAt: new Date().toISOString(),
    }

    await this.updateIndexSession(session.id, (current) => ({
      ...current,
      checkpoints: [...(current.checkpoints ?? []), mapping],
      updatedAt: new Date().toISOString(),
    }))
  }

  private createMeta(title?: string): SessionMeta {
    const now = new Date().toISOString()
    const id = randomUUID()
    return {
      id,
      shortId: id.slice(0, 12),
      createdAt: now,
      updatedAt: now,
      title,
      messageCount: 0,
    }
  }

  private resolveDraft(idOrPrefix: string): DraftSessionState | undefined {
    const exact = this.drafts.get(idOrPrefix)
      ?? [...this.drafts.values()].find((draft) => draft.meta.shortId === idOrPrefix)
    if (exact) return exact
    const partial = [...this.drafts.values()].filter((draft) =>
      draft.meta.id.startsWith(idOrPrefix) || draft.meta.shortId.startsWith(idOrPrefix),
    )
    return partial.length === 1 ? partial[0] : undefined
  }

  private async materializeDraft(draft: DraftSessionState): Promise<void> {
    if (!this.drafts.has(draft.meta.id)) return
    const content = draft.records.map((record) => JSON.stringify(record)).join('\n')
      + (draft.records.length > 0 ? '\n' : '')
    await writeFileAtomic(this.sessionJsonlPath(draft.meta.id), content)
    const position = await positionOf(this.sessionJsonlPath(draft.meta.id))
    await this.index.change(draft.meta.id, () => ({ meta: draft.meta, position, fixedTitle: draft.fixedTitle }))
    const metrics = [...draft.metrics]
    this.drafts.delete(draft.meta.id)
    for (const metric of metrics) await this.appendMetric(draft.meta.id, metric)
  }

  private async initializeIndex(): Promise<void> {
    const status = await this.index.inspect()
    if (status === 'recover') {
      this.migrationFindings.push({
        kind: 'failed',
        message: '会话索引丢失或损坏，已从备份和记录重建。手动标题、协调角色及模型设置可能缺失或过期。',
      })
    }
    if (status === 'ready') {
      for (const id of await this.index.pendingDeletes()) {
        await this.withJsonlLock(id, () => this.deleteLocked(id))
      }
    }

    const files = new Set(await readdir(this.sessionsDir))
    const ids = new Set<string>()
    for (const file of files) {
      if (file === 'index.json' || file.endsWith('.metrics.jsonl')) continue
      if (/\.jsonl?$/.test(file)) ids.add(file.slice(0, file.lastIndexOf('.')))
    }
    const known = status === 'ready' ? await this.index.positions() : new Map<string, TranscriptPosition | undefined>()
    const missing = [...ids].filter(id => !known.has(id))
    const backup = new Map<string, Partial<SessionMeta>>()
    if (files.has('index.json') && (status !== 'ready' || missing.length)) {
      const raw = await readFile(path.join(this.sessionsDir, 'index.json'), 'utf8')
      for (const meta of this.parseBackup(raw, status === 'recover')) {
        if (meta.id.endsWith('.metrics')) continue
        this.validateSessionId(meta.id)
        // After a rebuild the old index predates appends, retries and rewinds.
        // Keep only fields that cannot be inferred from the surviving transcript.
        if (status === 'recover') {
          const { lastTurnFailed, updatedAt, messageCount, ...saved } = meta
          backup.set(meta.id, saved)
        } else {
          backup.set(meta.id, meta)
        }
        if (status === 'new') ids.add(meta.id)
      }
    }

    if (status !== 'ready') {
      const entries: IndexEntry[] = []
      const all = [...ids]
      for (let i = 0; i < all.length; i += 16) {
        entries.push(...await Promise.all(all.slice(i, i + 16).map(id => this.importEntry(id, files, backup.get(id)))))
      }
      await this.index.publish(entries)
      return
    }

    // A late legacy move may introduce files. Recheck under the writer's lock:
    // a session created or deleted since readdir must win over the backup.
    for (const id of missing) {
      await this.withJsonlLock(id, async () => {
        if (await this.index.get(id)) return
        if (!existsSync(this.sessionJsonlPath(id)) && !existsSync(this.sessionPath(id))) return
        const entry = await this.importEntry(id, files, backup.get(id))
        await this.index.change(id, current => current ?? entry)
      })
    }
    for (const [id, previous] of known) {
      if (!files.has(id + '.jsonl')) continue
      const position = await positionOf(this.sessionJsonlPath(id))
      if (position && !unchanged(previous, position)) {
        await this.withJsonlLock(id, async () => {
          if (await this.index.get(id)) await this.reconcile(id)
        })
      }
    }
  }

  private parseBackup(raw: string, recovering: boolean): SessionMeta[] {
    try {
      const parsed = JSON.parse(raw) as { sessions?: SessionMeta[] }
      if (!Array.isArray(parsed?.sessions)) throw new SyntaxError('缺少会话列表')
      return parsed.sessions
    } catch (error) {
      if (!recovering || !(error instanceof SyntaxError)) throw error
      this.migrationFindings.push({ kind: 'failed', message: '旧索引备份也已损坏，已保留原文件，仅从会话文件恢复。' })
      return []
    }
  }

  private async importEntry(id: string, files: Set<string>, backup?: Partial<SessionMeta>): Promise<IndexEntry> {
    const file = this.sessionJsonlPath(id)
    const position = await positionOf(file)
    const legacy = id !== 'index' && files.has(id + '.json') ? await this.readLegacySession(id) : undefined
    const existing: Partial<SessionMeta> = { ...legacy?.meta, ...backup, id }
    let meta = this.deriveMetaFromRecords(id, position ? [] : legacy?.records ?? [], existing)
    if (position) {
      for await (const batch of transcriptBatches(file)) {
        for (const record of batch) {
          if (!existing.createdAt && record.createdAt) {
            existing.createdAt = record.createdAt
            meta.createdAt = record.createdAt
          }
          meta = this.deriveMetaAfterAppend(meta, record, record.createdAt ?? meta.updatedAt)
        }
      }
    } else if (!legacy && backup?.messageCount !== undefined) {
      meta.messageCount = backup.messageCount
    }
    if (existing.updatedAt) meta.updatedAt = existing.updatedAt
    if (existing.lastTurnFailed !== undefined) meta.lastTurnFailed = existing.lastTurnFailed
    return { meta, fixedTitle: existing.title !== undefined, position }
  }

  // The previous file identity stays committed until rename and re-index both
  // succeed. A changed identity replays the rewrite, even at identical length.
  private async rewrite(id: string, records: SessionRecord[], content?: string): Promise<void> {
    if (!await this.index.get(id)) throw new Error(`Unknown session: ${id}`)
    const file = this.sessionJsonlPath(id)
    await writeFileAtomic(file, content ?? records.map(record => JSON.stringify(record) + '\n').join(''))
    await this.commitRewrite(id, records, await positionOf(file))
  }

  private async commitRewrite(id: string, records: SessionRecord[], position?: TranscriptPosition): Promise<void> {
    const retained = new Set(records.filter(r => r.type === 'message').map(r => r.id))
    await this.index.change(id, current => {
      if (!current) return
      const base = { ...current.meta }
      if (!current.fixedTitle) delete base.title
      const meta = this.deriveMetaFromRecords(id, records, base)
      meta.updatedAt = new Date(position?.modified ?? Date.now()).toISOString()
      if (base.checkpoints) meta.checkpoints = base.checkpoints.filter(mapping => retained.has(mapping.messageId))
      return { ...current, meta, position }
    })
  }

  private async reconcile(id: string): Promise<void> {
    const entry = await this.index.get(id)
    if (!entry) throw new Error(`Unknown session: ${id}`)
    const file = this.sessionJsonlPath(id)
    const next = await positionOf(file)
    if (!next || unchanged(entry.position, next)) return
    const previous = entry.position
    if (!previous || previous.identity !== next.identity || previous.bytes >= next.bytes) {
      await this.commitRewrite(id, await readTail(file, 0), next)
      return
    }
    const records = await readTail(file, previous.bytes)
    await this.index.change(id, current => {
      if (!current) return
      let meta = current.meta
      for (const record of records) meta = this.deriveMetaAfterAppend(meta, record, record.createdAt ?? meta.updatedAt)
      return { ...current, meta, position: next }
    })
  }

  private async cleanupStaleEmptySessions(now = Date.now()): Promise<void> {
    const cutoff = now - EMPTY_SESSION_CLEANUP_GRACE_MS
    for (const session of await this.index.emptyBefore(new Date(cutoff).toISOString())) {
      const id = session.id
      await this.withJsonlLock(id, async () => {
        const current = await this.index.get(id)
        if (!current || current.meta.messageCount || !(Date.parse(current.meta.updatedAt) < cutoff)) return
        for (const file of [this.sessionPath(id), this.sessionJsonlPath(id), this.sessionMetricsPath(id)]) {
          const info = await stat(file, { throwIfNoEntry: false })
          if (info && info.mtimeMs >= cutoff) return
        }
        await this.deleteLocked(id)
      })
    }
  }

  private async withJsonlLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const key = this.sessionJsonlPath(sessionId)
    const previous = SessionStore.jsonlLocks.get(key) ?? Promise.resolve()
    const ready = previous.catch(() => {})
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const queued = ready.then(() => current)
    SessionStore.jsonlLocks.set(key, queued)

    await ready
    try {
      // Every writer of a session file comes through here, the whole-file
      // rewrites included: without the lock each would replace records the
      // other just added. Failing is the only safe answer when it is taken.
      return await withFileLock(`${key}.lock`, operation, { requireLock: true, timeoutMs: 40_000 })
    } finally {
      release()
      if (SessionStore.jsonlLocks.get(key) === queued) {
        SessionStore.jsonlLocks.delete(key)
      }
    }
  }

  private deriveMetaFromRecords(sessionId: string, records: SessionRecord[], existing?: Partial<SessionMeta>): SessionMeta {
    const messages = records.filter((record) => record.type === 'message')
    const firstUserMessage = messages.find((record) => record.role === 'user')
    const lastRecord = records[records.length - 1]
    const now = new Date().toISOString()
    return {
      id: existing?.id ?? sessionId,
      shortId: existing?.shortId ?? sessionId.slice(0, 12),
      createdAt: existing?.createdAt || records[0]?.createdAt || now,
      updatedAt: lastRecord?.createdAt ?? existing?.updatedAt ?? now,
      title: existing?.title ?? (firstUserMessage ? deriveSessionTitle(firstUserMessage) : undefined),
      messageCount: messages.length,
      ...(existing?.checkpoints ? { checkpoints: existing.checkpoints } : {}),
      ...(existing?.compactFailureCount !== undefined ? { compactFailureCount: existing.compactFailureCount } : {}),
      ...(failedAfterLastUserMessage(records) ? { lastTurnFailed: true } : {}),
      ...(existing?.coordination ? { coordination: existing.coordination } : {}),
    }
  }

  private deriveMetaAfterAppend(current: SessionMeta, record: SessionRecord, updatedAt: string): SessionMeta {
    const isMessage = record.type === 'message'
    const title = current.title ?? deriveSessionTitle(record)
    const { lastTurnFailed, ...rest } = current
    const failed = record.type === 'turn_failure'
      || (lastTurnFailed === true && !(record.type === 'message' && record.role === 'user') && record.type !== 'turn_retry')
    return {
      ...rest,
      updatedAt,
      title,
      messageCount: current.messageCount + (isMessage ? 1 : 0),
      ...(failed ? { lastTurnFailed: true } : {}),
    }
  }

  private async readLegacySession(sessionId: string): Promise<SessionState | undefined> {
    const file = this.sessionPath(sessionId)
    if (!existsSync(file)) return
    const state = JSON.parse(await readFile(file, 'utf8')) as SessionState
    if (!state.meta || !Array.isArray(state.records)) throw new Error(`无效的旧会话文件 ${file}`)
    return state
  }

  private validateSessionId(id: string): void {
    assertSafeSessionId(id)
  }

  private sessionPath(id: string): string {
    this.validateSessionId(id)
    return path.join(this.sessionsDir, `${id}.json`)
  }

  private sessionJsonlPath(id: string): string {
    this.validateSessionId(id)
    return path.join(this.sessionsDir, `${id}.jsonl`)
  }

  private sessionMetricsPath(id: string): string {
    this.validateSessionId(id)
    return path.join(this.sessionsDir, `${id}.metrics.jsonl`)
  }

  private runningCacheSummary(sessionId: string, metricsPath: string): RunningCacheSummary {
    const current = this.cacheSummaries.get(sessionId)
    if (current) return current

    const restored = this.restoreRunningCacheSummary(metricsPath)
    this.cacheSummaries.set(sessionId, restored)
    return restored
  }

  private restoreRunningCacheSummary(metricsPath: string): RunningCacheSummary {
    const empty = (): RunningCacheSummary => ({
      totalTurns: 0,
      totalInputTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheReadTokens: 0,
      totalOutputTokens: 0,
      firstBreakTurnCount: null,
      cacheBreakCount: 0,
      causeDistribution: {},
      compactCount: 0,
      firstCompactTurnIndex: null,
      lastCompactTurnIndex: null,
      compactIntervalTotal: 0,
    })

    if (!existsSync(metricsPath)) return empty()
    const summary = empty()
    for (const metric of parseJsonLines<SessionMetric>(readFileSync(metricsPath, 'utf-8'))) {
      if (metric.event === 'session_cache_summary') continue
      this.updateRunningCacheSummary(summary, metric)
    }
    return summary
  }

  private updateRunningCacheSummary(summary: RunningCacheSummary, metric: SessionMetric): void {
    if (metric.event === 'turn') {
      summary.totalTurns += 1
      summary.totalCacheReadTokens += metric.cache_read_tokens
      summary.totalCacheCreationTokens += Math.max(0, metric.cache_creation_tokens ?? 0)
      summary.totalOutputTokens += Math.max(0, metric.response_tokens)
      summary.totalInputTokens += inferTurnInputTokens(metric)
      return
    }

    if (metric.event === 'compact') {
      if (summary.compactCount === 0) {
        summary.firstCompactTurnIndex = summary.totalTurns
      } else if (summary.lastCompactTurnIndex !== null) {
        summary.compactIntervalTotal += summary.totalTurns - summary.lastCompactTurnIndex
      }
      summary.lastCompactTurnIndex = summary.totalTurns
      summary.compactCount += 1
      return
    }

    if (metric.event !== 'cache_break') return
    if (summary.cacheBreakCount === 0) {
      summary.firstBreakTurnCount = summary.totalTurns
    }
    summary.cacheBreakCount += 1
    for (const reason of metric.reasons) {
      const cause = normalizeCacheBreakCause(reason)
      summary.causeDistribution[cause] = (summary.causeDistribution[cause] ?? 0) + 1
    }
  }

  private buildSessionCacheSummaryRecord(sessionId: string, summary: RunningCacheSummary): SessionMetric | null {
    if (summary.totalTurns === 0 && summary.cacheBreakCount === 0) return null

    const denominator = summary.totalInputTokens
      + summary.totalCacheCreationTokens
      + summary.totalCacheReadTokens
    return {
      event: 'session_cache_summary',
      created_at: new Date().toISOString(),
      session_id: sessionId,
      total_cache_hit_rate: denominator > 0 ? summary.totalCacheReadTokens / denominator : null,
      total_turns: summary.totalTurns,
      first_break_turn_count: summary.firstBreakTurnCount,
      cache_break_count: summary.cacheBreakCount,
      cause_distribution: { ...summary.causeDistribution },
    }
  }

  private exportMetric(metric: SessionMetric): void {
    this.otlpExporter?.exportMetric(metric).catch(() => {
      // OTLP export is best-effort and should not surface as an unhandled rejection.
    })
  }
}

function getMessageDisplayContent(record: (SessionRecord & { type: 'message' }) | undefined): string | undefined {
  return record?.displayContent ?? record?.content
}

/**
 * A session's name, derived from the message that opened it.
 *
 * Exported because the index is no longer the only place that answers this:
 * `SessionController` names a session the moment the record is appended, so the
 * canvas header and the sidebar stop reading 「未命名会话」 while the first turn
 * runs. Both must produce the *same* string — a title that differed by a
 * character between the pane and the index would look like a rename nobody
 * asked for — so the rule lives here once. Answers `undefined` for anything
 * that is not a user message, which is what "leave the title alone" means.
 *
 * A pure-image user message has no text to name the session with, so the first
 * attachment's file name stands in (「图片：文件名」); `content` stays untouched —
 * the fallback is display-only and never written back into the message.
 */
export function deriveSessionTitle(record: SessionRecord): string | undefined {
  if (record.type !== 'message' || record.role !== 'user') return undefined
  const display = getMessageDisplayContent(record)
  const { text, paths, quotes } = display === undefined ? { text: undefined, paths: [], quotes: [] } : splitMessage(display)
  if (!text?.trim() && quotes[0]) return quoteLabel(quotes[0].source).slice(0, SESSION_TITLE_LENGTH)
  if (text !== undefined && (text.trim().length > 0 || ((record.images?.length ?? 0) === 0 && paths.length === 0))) {
    return text.slice(0, SESSION_TITLE_LENGTH)
  }
  const image = record.images?.find((candidate) => candidate.name.length > 0)
  if (image) return `图片：${image.name}`.slice(0, SESSION_TITLE_LENGTH)
  const first = paths[0]
  return first ? `${first.kind === 'folder' ? '文件夹' : '文件'}：${attachedPathName(first)}`.slice(0, SESSION_TITLE_LENGTH) : undefined
}

/** Whether the newest turn — everything after the last user message or retry — ended on a failure. */
function failedAfterLastUserMessage(records: readonly SessionRecord[]): boolean {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!
    if (record.type === 'turn_failure') return true
    if ((record.type === 'message' && record.role === 'user') || record.type === 'turn_retry') return false
  }
  return false
}

/** How much of the first message names the session. */
const SESSION_TITLE_LENGTH = 60

function normalizeCacheBreakCause(reason: string): string {
  const parenIndex = reason.indexOf('(')
  return parenIndex >= 0 ? reason.slice(0, parenIndex) : reason
}

function toMetricsSummary(summary: RunningCacheSummary): SessionMetricsSummary | null {
  // Cache writes belong in the denominator: they were sent uncached and paid
  // for, so a rate that left them out would read 100% on a cold session.
  const denominator = summary.totalInputTokens
    + summary.totalCacheCreationTokens
    + summary.totalCacheReadTokens
  const compactInterval = averageCompactIntervalTurns(summary)
  if (summary.totalTurns === 0 && summary.cacheBreakCount === 0 && compactInterval === null) return null
  return {
    totalCacheHitRate: denominator > 0 ? summary.totalCacheReadTokens / denominator : null,
    totalTurns: summary.totalTurns,
    firstBreakTurnCount: summary.firstBreakTurnCount,
    cacheBreakCount: summary.cacheBreakCount,
    causeDistribution: { ...summary.causeDistribution },
    averageCompactIntervalTurns: compactInterval,
  }
}

function averageCompactIntervalTurns(summary: RunningCacheSummary): number | null {
  if (summary.compactCount === 0) return null
  if (summary.compactCount === 1) return summary.firstCompactTurnIndex
  return summary.compactIntervalTotal / (summary.compactCount - 1)
}

