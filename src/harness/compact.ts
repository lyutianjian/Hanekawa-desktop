import { randomUUID } from 'node:crypto'
import { historicalInstruction, retainedInstructions } from './compactWindow.js'
import type { ChatMessage, RetainedInstruction, CompactBoundaryRecord, ModelProvider, ModelRequest, ModelResponse, RequestUsageMeta, SessionRecord, Tool, TokenUsage } from './types.js'
import type { ActiveModelRuntime } from './loop.js'
import { EMPTY_TOKEN_USAGE, addTokenUsage } from './usage.js'
import { requestModel } from './requestUsage.js'
import {
  countTextTokens,
  getEffectiveContextWindowSize,
  MAX_OUTPUT_TOKENS_FOR_SUMMARY,
  countSessionRecordTokens,
  countSessionRecordsTokens,
  getAutoCompactThreshold,
  getAvailableTokensForOverhead,
  type ContextManagementConfig,
} from '../prompts/budget.js'
import { getRecordsAfterLastCompact } from './requestPrep.js'
import type { ImageTokenStrategy } from '../media/imageTokens.js'
import { compactCacheSource } from './cacheBreakDetection.js'
import { isSystemReminderBlock } from './systemReminder.js'
import { getCompactPrompt, getSharedPrefixCompactPrompt, formatCompactSummary, type CompactPromptVariant } from '../prompts/compactPrompt.js'
import {
  projectRecordsImagesToText,
  resolveAttachmentFactsForRecords,
  type AttachmentFactsResolver,
} from './turnImages.js'

export const COMPACT_FAILURE_LIMIT = 3
const compactFailuresByKey = new Map<string, number>()
const compactRunsByKey = new Map<string, Promise<CompactCheckResult>>()

export interface CompactCheckInput {
  onUsage?(usage: TokenUsage, model: string, meta?: RequestUsageMeta): void
  records: SessionRecord[]
  /** Unprojected transcript for verifying tool settlement and literal instructions. */
  sourceRecords?: readonly SessionRecord[]
  provider: ModelProvider
  model: string
  compactRuntime?: ActiveModelRuntime
  tools: Tool[]
  system?: string
  contextManagement?: Partial<ContextManagementConfig>
  /**
   * What the request carries before its history — composed system, instruction
   * files, tool schemas — measured by the context builder and shared with the
   * request it sizes. Without it the check counts the bare system prompt and
   * lets a request trim history before compaction ever sees the real cost.
   */
  fixedOverheadTokens?: number
  lastResponseTokenCount?: number
  lastResponseRecordId?: string
  lastResponseRecordCount?: number
  /** Image-token strategy of the model serving the request being sized. */
  imageTokenStrategy?: ImageTokenStrategy
  promptCacheRetention?: 'in_memory' | '24h'
  turnId?: string
  circuitKey?: string
  /** Project root, for the compaction request's cache source. Defaults to `process.cwd()`. */
  cwd?: string
  /** Available deferred names discovered by search or direct calls. */
  discoveredToolNames?: Set<string>
  /** Custom instructions to append to the compact prompt (from CLI args or hook output). */
  compactInstructions?: string
  /** Prompt variant for the summary request; defaults to the standard prompt. */
  compactPromptVariant?: CompactPromptVariant
  /** Skips only the threshold check; the circuit breaker and history checks still apply. */
  force?: boolean
  /** First unsubmitted message, with its following attachments and steering. */
  pendingInputId?: string
  /**
   * Resolves attachment facts so summarized images name their cache location
   * (design §11.3). Optional: without it the placeholder names the attachment
   * ID instead, and the summary request is text-only either way.
   */
  attachmentFacts?: AttachmentFactsResolver
  getCompactFailureCount?(): Promise<number>
  setCompactFailureCount?(count: number): Promise<void>
  /**
   * Sends `prompt` as the last message of the conversation's own request, so
   * the summary reads the main cached prefix. Absent when the compact model
   * differs from the active one — then the prefix cannot be shared and the
   * conversation goes out as text. A failure or an unusable answer falls back to
   * that text path.
   */
  summarizeWithSharedPrefix?(prompt: string, onUsage: NonNullable<CompactCheckInput['onUsage']>, records: SessionRecord[]): Promise<Pick<ModelResponse, 'content' | 'stopReason' | 'usage'>>
  /** Cancels the entire summary chain, including fallback and retry waits. */
  signal?: AbortSignal
  appendRecord(record: SessionRecord): Promise<void>
  onBeforeCompact?(event: CompactHookEvent): Promise<void>
  onAfterCompact?(event: CompactHookEvent & { summary: string; postTokens: number; compactDurationMs: number }): Promise<void>
}

export interface CompactHookEvent {
  trigger: 'auto' | 'manual'
  preTokens: number
  recordCount: number
}

export interface CompactCheckResult {
  compacted: boolean
  /** A failed attempt must not be repeated by the same step's final budget check. */
  attempted?: boolean
  usage: TokenUsage
  metrics?: {
    preTokens: number
    postTokens: number
    compactDurationMs: number
  }
}

export interface ContinuationSummaryInput {
  onUsage?(usage: TokenUsage, model: string, meta?: RequestUsageMeta): void
  signal?: AbortSignal
  records: SessionRecord[]
  provider: ModelProvider
  model: string
  compactRuntime?: ActiveModelRuntime
  promptCacheRetention?: 'in_memory' | '24h'
  preTokens?: number
  /** Present for compaction only; rewind keeps its existing contract. */
  contextManagement?: Partial<ContextManagementConfig>
  /** Custom instructions to append to the compact prompt. */
  compactInstructions?: string
  compactPromptVariant?: CompactPromptVariant
  /** See {@link CompactCheckInput.attachmentFacts}; also used by rewind summaries. */
  attachmentFacts?: AttachmentFactsResolver
  /**
   * Project root, so the `compact` cache source is bound to it. Two projects
   * compacting in one process would otherwise share a cache-read baseline.
   */
  cwd?: string
}

export interface ContinuationSummaryResult {
  content: string
  usage?: TokenUsage
  preTokens: number
}

export async function autoCompactIfNeeded(input: CompactCheckInput): Promise<CompactCheckResult> {
  const circuitKey = input.circuitKey ?? 'default'
  const existingRun = compactRunsByKey.get(circuitKey)
  if (existingRun) return existingRun

  const run = autoCompactIfNeededOnce(input, circuitKey)
  compactRunsByKey.set(circuitKey, run)
  try {
    return await run
  } finally {
    if (compactRunsByKey.get(circuitKey) === run) {
      compactRunsByKey.delete(circuitKey)
    }
  }
}

async function autoCompactIfNeededOnce(input: CompactCheckInput, circuitKey: string): Promise<CompactCheckResult> {
  const currentFailures = await getCompactFailureCount(input, circuitKey)
  if (currentFailures >= COMPACT_FAILURE_LIMIT) {
    return { compacted: false, usage: { ...EMPTY_TOKEN_USAGE } }
  }

  const compactableRecords = getRecordsAfterLastCompact(input.records)
  const tokenCount = countCurrentTokens(input, compactableRecords)
  const threshold = getAutoCompactThreshold(input.contextManagement)

  if (!input.force && tokenCount < threshold) {
    return { compacted: false, usage: { ...EMPTY_TOKEN_USAGE } }
  }

  if (!hasHistoryBeforeLatestUserMessage(compactableRecords)) {
    return { compacted: false, usage: { ...EMPTY_TOKEN_USAGE } }
  }
  let spent: TokenUsage = { ...EMPTY_TOKEN_USAGE }
  try {
    return await compactRecords({ ...input, onUsage: (usage, model, meta) => {
      spent = addTokenUsage(spent, usage)
      input.onUsage?.(usage, model, meta)
    } }, compactableRecords, tokenCount, 'auto', circuitKey)
  } catch (error) {
    if (isCancelled(input.signal, error)) throw error
    const failureCount = currentFailures + 1
    await setCompactFailureCount(input, circuitKey, failureCount)
    await appendCompactFailureRecord(input, error, failureCount, tokenCount)
    return { compacted: false, attempted: true, usage: spent }
  }
}

/**
 * `/compact`: summarizes everything since the last boundary now. The circuit
 * breaker does not apply and a success closes it; a failure throws without
 * counting toward it. `compacted: false` means there was nothing to summarize.
 */
export async function compactNow(input: CompactCheckInput): Promise<CompactCheckResult> {
  const records = getRecordsAfterLastCompact(input.records)
  if (!records.some((record) => record.type === 'message' && record.role === 'user')) {
    return { compacted: false, usage: { ...EMPTY_TOKEN_USAGE } }
  }
  return compactRecords(input, records, countCurrentTokens(input, records), 'manual', input.circuitKey ?? 'default')
}

async function compactRecords(
  input: CompactCheckInput,
  recordsToCompact: SessionRecord[],
  tokenCount: number,
  trigger: CompactHookEvent['trigger'],
  circuitKey: string,
): Promise<CompactCheckResult> {
  // Appending a boundary must not absorb an input the model has not seen.
  const split = input.pendingInputId === undefined ? recordsToCompact.length
    : recordsToCompact.findIndex(record => record.type === 'message' && record.id === input.pendingInputId)
  const pending = recordsToCompact.slice(split)
  const completed = recordsToCompact.slice(0, split)
  const outstanding = new Set<string>()
  for (const record of completed) {
    if (record.type === 'tool_use') outstanding.add(record.id)
    if (record.type === 'tool_result') outstanding.delete(record.toolUseId)
  }
  if (split <= 0 || outstanding.size || pending.some(r => r.type === 'tool_use' || r.type === 'tool_result')
    || !completed.some(r => r.type === 'message' || r.type === 'tool_result')) {
    return { compacted: false, usage: { ...EMPTY_TOKEN_USAGE } }
  }
  // Pairing repairs and omitted-image placeholders belong to a request
  // copy. Only persisted records can prove settlement or supply original text.
  let originalMessages: ReadonlyMap<string, ChatMessage> | undefined
  if (input.sourceRecords) {
    const source = getRecordsAfterLastCompact(input.sourceRecords)
    const settlements = new Set(source.flatMap(record => record.type === 'tool_result' ? [record.toolUseId] : []))
    if (source.some(record => record.type === 'tool_use' && !settlements.has(record.id))) {
      return { compacted: false, usage: { ...EMPTY_TOKEN_USAGE } }
    }
    originalMessages = new Map(source.flatMap(record =>
      record.type === 'message' && record.role === 'user' ? [[record.id, record] as const] : [],
    ))
  }
  recordsToCompact = completed
  const compactStartedAt = Date.now()
  throwIfCancelled(input.signal)
  await runBeforeCompactHook(input, { trigger, preTokens: tokenCount, recordCount: recordsToCompact.length })

  throwIfCancelled(input.signal)
  const summary = await summarizeForAutoCompact(input, recordsToCompact, tokenCount)
  throwIfCancelled(input.signal)
  const postTokens = countTextTokens(summary.content)
  const compactDurationMs = Date.now() - compactStartedAt
  // Captured before the records are summarized away: a thread's task outlives
  // the boundary, and the latest real instruction outranks the original brief.
  const candidates = instructionHistory(recordsToCompact, originalMessages)
  // A still-unsubmitted real instruction already occupies the protected live
  // slot. In that case every completed instruction belongs to the older budget.
  const lastInstruction = instructionHistory(pending, originalMessages).length ? undefined : candidates.pop()
  const boundary: CompactBoundaryRecord = {
    id: randomUUID(),
    type: 'compact_boundary',
    summary: summary.content,
    preTokens: tokenCount,
    postCompactRestore: 'pending',
    earlierInstructions: [],
    ...(pending.length ? { pendingInputIds: pending.map(r => r.id) } : {}),
    ...(lastInstruction ? { continuation: { lastInstruction } } : {}),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.discoveredToolNames && input.discoveredToolNames.size > 0
      ? { preCompactDiscoveredTools: [...input.discoveredToolNames] }
      : {}),
    createdAt: new Date().toISOString(),
  }
  const available = getAvailableTokensForOverhead(input.contextManagement, input.fixedOverheadTokens ?? countTextTokens(input.system ?? ''))
  const mandatory = countSessionRecordTokens(boundary) + countSessionRecordsTokens(pending, undefined, input.imageTokenStrategy)
  // Optional originals should not make the new window immediately compact again.
  const beforeTrigger = getAutoCompactThreshold(input.contextManagement) - (input.fixedOverheadTokens ?? 0)
  boundary.earlierInstructions = selectEarlierInstructions(candidates, Math.min(available, beforeTrigger) - mandatory)
  await input.appendRecord(boundary)
  compactFailuresByKey.delete(circuitKey)
  await setCompactFailureCount(input, circuitKey, 0)
  await runAfterCompactHook(input, {
    trigger,
    preTokens: tokenCount,
    recordCount: recordsToCompact.length,
    summary: summary.content,
    postTokens,
    compactDurationMs,
  })

  return {
    compacted: true,
    usage: addTokenUsage({ ...EMPTY_TOKEN_USAGE }, summary.usage),
    metrics: {
      preTokens: tokenCount,
      postTokens,
      compactDurationMs,
    },
  }
}

async function summarizeForAutoCompact(
  input: CompactCheckInput,
  recordsToCompact: SessionRecord[],
  tokenCount: number,
): Promise<ContinuationSummaryResult> {
  let sharedUsage: TokenUsage | undefined
  if (input.summarizeWithSharedPrefix) {
    try {
      let reported = false
      const response = await input.summarizeWithSharedPrefix(getSharedPrefixCompactPrompt(input.compactInstructions, input.compactPromptVariant), (usage, model, meta) => {
        reported = true
        sharedUsage = addTokenUsage(sharedUsage ?? EMPTY_TOKEN_USAGE, usage)
        input.onUsage?.(usage, model, meta)
      }, recordsToCompact)
      if (!reported && response.usage) {
        sharedUsage = response.usage
        input.onUsage?.(response.usage, input.model)
      }
      return { content: formatSummaryForCompaction(response), usage: sharedUsage, preTokens: tokenCount }
    } catch (error) {
      if (isCancelled(input.signal, error)) throw error
      if (process.env.HANEKAWA_DEBUG_PROVIDER === '1') {
        console.error('[compact] shared-prefix summary failed; falling back to text:', error)
      }
    }
  }

  throwIfCancelled(input.signal)
  const summary = await summarizeRecordsForContinuation({
    contextManagement: input.contextManagement ?? {},
    records: recordsToCompact,
    provider: input.provider,
    model: input.model,
    compactRuntime: input.compactRuntime,
    promptCacheRetention: input.promptCacheRetention,
    preTokens: tokenCount,
    compactInstructions: input.compactInstructions,
    compactPromptVariant: input.compactPromptVariant,
    ...(input.attachmentFacts ? { attachmentFacts: input.attachmentFacts } : {}),
    cwd: input.cwd,
    signal: input.signal,
    onUsage: input.onUsage,
  })
  return sharedUsage ? { ...summary, usage: addTokenUsage(sharedUsage, summary.usage) } : summary
}

const EMPTY_SUMMARY = '(No compact summary was produced.)'

function formatSummaryForCompaction(response: Pick<ModelResponse, 'content' | 'stopReason'>): string {
  if (response.stopReason === 'max_tokens') {
    throw new Error('The compact summary was truncated at the output limit.')
  }
  const content = formatCompactSummary(response.content.trim())
  const body = content.replace(/^Summary:\s*/, '').trim()
  if (!body || body === EMPTY_SUMMARY) throw new Error('No valid compact summary was produced.')
  return content
}

async function runBeforeCompactHook(input: CompactCheckInput, event: CompactHookEvent): Promise<void> {
  try {
    await input.onBeforeCompact?.(event)
  } catch (hookError) {
    if (isCancelled(input.signal, hookError)) throw hookError
    if (process.env.HANEKAWA_DEBUG_PROVIDER === '1') {
      console.error('[compact] preCompact hook failed:', hookError)
    }
  }
}

async function runAfterCompactHook(
  input: CompactCheckInput,
  event: CompactHookEvent & { summary: string; postTokens: number; compactDurationMs: number },
): Promise<void> {
  try {
    await input.onAfterCompact?.(event)
  } catch (hookError) {
    if (process.env.HANEKAWA_DEBUG_PROVIDER === '1') {
      console.error('[compact] postCompact hook failed:', hookError)
    }
  }
}

export function resetAutoCompactFailureState(circuitKey?: string): void {
  if (circuitKey) {
    compactFailuresByKey.delete(circuitKey)
    compactRunsByKey.delete(circuitKey)
    return
  }
  compactFailuresByKey.clear()
  compactRunsByKey.clear()
}

function countCurrentTokens(input: CompactCheckInput, compactableRecords: SessionRecord[]): number {
  // Provider counts already covered the fixed parts of the request they counted;
  // growth in instructions or tool schemas reaches this estimate as records or
  // as a reset baseline, so it is added to the estimate only.
  const fixedOverhead = input.fixedOverheadTokens !== undefined
    ? Math.max(0, input.fixedOverheadTokens)
    : countTextTokens(input.system ?? '')
  if (input.lastResponseTokenCount === undefined) {
    return countSessionRecordsTokens(compactableRecords, undefined, input.imageTokenStrategy) + fixedOverhead
  }

  const pendingTokens = countPendingRecordTokens(input)
  if (pendingTokens === undefined) {
    return countSessionRecordsTokens(compactableRecords, undefined, input.imageTokenStrategy) + fixedOverhead
  }
  return input.lastResponseTokenCount + pendingTokens
}

function countPendingRecordTokens(input: CompactCheckInput): number | undefined {
  if (input.lastResponseRecordId === undefined && input.lastResponseRecordCount === undefined) return 0

  const boundaryIndex = findLastResponseBoundaryIndex(input)
  if (boundaryIndex === undefined) return undefined

  const pendingRecords = input.records.slice(boundaryIndex + 1)
  // A compaction since that response made its count describe a context that is gone.
  if (pendingRecords.some((record) => record.type === 'compact_boundary')) return undefined
  let skippedResponseMessage = false

  return pendingRecords.reduce((sum, record) => {
    if (!skippedResponseMessage && record.type === 'message' && record.role === 'assistant') {
      skippedResponseMessage = true
      return sum
    }
    return sum + countSessionRecordTokens(record, input.imageTokenStrategy)
  }, 0)
}

function findLastResponseBoundaryIndex(input: CompactCheckInput): number | undefined {
  if (input.lastResponseRecordId) {
    const index = input.records.findIndex((record) => record.id === input.lastResponseRecordId)
    return index >= 0 ? index : undefined
  }

  if (input.lastResponseRecordCount === undefined) return undefined
  return input.lastResponseRecordCount - 1
}

async function getCompactFailureCount(input: CompactCheckInput, circuitKey: string): Promise<number> {
  if (!input.getCompactFailureCount) {
    return compactFailuresByKey.get(circuitKey) ?? 0
  }

  try {
    return await input.getCompactFailureCount()
  } catch {
    return compactFailuresByKey.get(circuitKey) ?? 0
  }
}

async function setCompactFailureCount(input: CompactCheckInput, circuitKey: string, count: number): Promise<void> {
  if (count <= 0) {
    compactFailuresByKey.delete(circuitKey)
  } else {
    compactFailuresByKey.set(circuitKey, count)
  }

  if (!input.setCompactFailureCount) return
  try {
    await input.setCompactFailureCount(count)
  } catch {
    // Persistent circuit state is best-effort; compaction must remain fail-open.
  }
}

async function appendCompactFailureRecord(
  input: CompactCheckInput,
  error: unknown,
  failureCount: number,
  tokenCount: number,
): Promise<void> {
  try {
    await input.appendRecord({
      id: randomUUID(),
      type: 'compact_attempt_failed',
      error: formatCompactError(error),
      failureCount,
      circuitOpen: failureCount >= COMPACT_FAILURE_LIMIT,
      preTokens: tokenCount,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      createdAt: new Date().toISOString(),
    })
  } catch {
    // Telemetry is best-effort; compact failure should not fail the user turn.
  }
}

function hasHistoryBeforeLatestUserMessage(records: SessionRecord[]): boolean {
  return findLastRecordIndex(records, (record) => record.type === 'message' && record.role === 'user') > 0
}

function findLastRecordIndex(records: SessionRecord[], predicate: (record: SessionRecord) => boolean): number {
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index]
    if (record && predicate(record)) return index
  }
  return -1
}

// Budget the exact output limit the adapter will send, without changing the
// requested limit or inheriting foreground thinking on the standalone route.
export function summaryInputWindow(
  provider: ModelProvider,
  config: Partial<ContextManagementConfig>,
  thinking?: ModelRequest['thinking'],
): number {
  const requested = config.summaryOutputTokens ?? MAX_OUTPUT_TOKENS_FOR_SUMMARY
  const reserve = provider.resolveOutputTokens?.({ maxOutputTokens: requested || undefined, thinking }) ?? requested
  return getEffectiveContextWindowSize({ ...config, summaryOutputTokens: reserve })
}

export async function summarizeRecordsForContinuation(input: ContinuationSummaryInput): Promise<ContinuationSummaryResult> {
  throwIfCancelled(input.signal)
  const tokenCount = input.preTokens ?? countSessionRecordsTokens(input.records)
  // The summary request is text only (design §11.3): images become placeholders
  // naming the attachment, its size and its cache location, so a compact model
  // that cannot see images is still a valid compact model.
  const facts = await resolveAttachmentFactsForRecords(input.records, input.attachmentFacts)
  throwIfCancelled(input.signal)
  const system = 'You summarize prior conversation context so an agent can continue after compaction.'
  const config = input.contextManagement && {
    summaryOutputTokens: MAX_OUTPUT_TOKENS_FOR_SUMMARY,
    ...input.contextManagement,
    ...(input.compactRuntime?.contextWindow ? { contextWindow: input.compactRuntime.contextWindow } : {}),
  }
  const prefix = [
    getCompactPrompt(input.compactInstructions, input.compactPromptVariant),
    '',
    `<pre_compact_tokens>${tokenCount}</pre_compact_tokens>`,
    '<conversation>',
  ].join('\n')
  const suffix = '</conversation>'
  const runtime = input.compactRuntime
  const provider = runtime?.provider ?? input.provider
  const model = runtime?.model ?? input.model
  const promptCacheRetention = runtime?.promptCacheRetention ?? input.promptCacheRetention

  const budget = config ? summaryInputWindow(provider, config) - countTextTokens(system + prefix + suffix + '\n\n') : Infinity
  const projected = projectRecordsImagesToText(input.records, facts)
  const content = [prefix, formatRecordsForSummary(projected, budget), suffix].join('\n')

  const message: ChatMessage = {
    id: 'compact-request',
    role: 'user',
    content,
    createdAt: new Date().toISOString(),
  }

  const { response, usage } = await requestModel(provider, {
    system,
    systemBlocks: [system],
    ...(config?.summaryOutputTokens ? { maxOutputTokens: config.summaryOutputTokens } : {}),
    messages: [message],
    contextItems: [{ kind: 'message', message }],
    tools: [],
    model,
    promptCacheRetention,
    promptCaching: false,
    cacheSource: compactCacheSource(input.cwd),
    retry: { callerKind: 'interactive', signal: input.signal },
  }, input.onUsage)

  throwIfCancelled(input.signal)
  return {
    content: config
      ? formatSummaryForCompaction(response)
      : formatCompactSummary(response.content.trim()) || EMPTY_SUMMARY,
    usage,
    preTokens: tokenCount,
  }
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
}

function isCancelled(signal: AbortSignal | undefined, error: unknown): boolean {
  return signal?.aborted === true || (error instanceof Error && (error.name === 'AbortError' || error.name === 'APIUserAbortError'))
}

/** Only the temporary text projection can shorten a tool result. The
 * original event, call, error status and any existing spill locator survive. */
function formatRecordsForSummary(records: SessionRecord[], budget: number): string {
  const parts = records.map(formatSummaryRecord)
  const join = () => parts.filter(Boolean).join('\n\n')
  const full = join()
  let excess = countTextTokens(full) - budget
  if (excess <= 0) return full

  for (let i = records.length - 1; i >= 0 && excess > 0; i--) {
    const record = records[i]!
    if (record.type !== 'tool_result' || record.outputPreview || record.content.length < 1024) continue
    const marker = '\n[Tool output shortened for summary; source record ' + record.id + ']\n'
    const head = record.content.slice(0, 320).replace(/[\uD800-\uDBFF]$/, '')
    const tail = record.content.slice(-320).replace(/^[\uDC00-\uDFFF]/, '')
    const content = head + marker + tail
    const replacement = formatSummaryRecord({ ...record, content })
    const saved = countTextTokens(parts[i]!) - countTextTokens(replacement)
    if (saved <= 0) continue
    parts[i] = replacement
    excess -= saved
  }
  const shortened = join()
  if (countTextTokens(shortened) > budget) throw new Error('Compact summary input exceeds the model context window.')
  return shortened
}

function formatSummaryRecord(record: SessionRecord): string {
  if (record.type === 'message') {
    return `<message role="${record.role}">\n${record.content}\n</message>`
  }

  if (record.type === 'at_mention_context' || record.type === 'session_reference_context') {
    return `<${record.type} user_message_id="${record.userMessageId}">\n${record.content}\n</${record.type}>`
  }

  if (record.type === 'tool_use') {
    return `<tool_use name="${record.tool}" id="${record.id}">\n${JSON.stringify(record.input ?? {})}\n</tool_use>`
  }

  if (record.type === 'tool_result') {
    return `<tool_result name="${record.tool}" tool_use_id="${record.toolUseId}" ok="${record.ok}">\n${record.content}\n</tool_result>`
  }

  if (record.type === 'compact_boundary') {
    return [
      ...retainedInstructions(record).map(item => historicalInstruction(item)),
      `<compact_summary>\n${record.summary}\n</compact_summary>`,
    ].join('\n\n')
  }

  if (record.type === 'tool_use_summary') {
    return `<tool_use_summary tool_use_ids="${record.toolUseIds.join(',')}">\n${record.summary}\n</tool_use_summary>`
  }

  if (record.type === 'coordination_update') {
    return `<coordination_update>\n${record.content}\n</coordination_update>`
  }

  if (record.type === 'memory_update') {
    return `<memory_update>\n${record.content}\n</memory_update>`
  }

  if (record.type === 'tool_approval') {
    return `<tool_approval name="${record.tool}" approved="${record.approved}">\n${JSON.stringify(record.input ?? {})}\n</tool_approval>`
  }

  return ''
}

/**
 * The latest words a human or the coordinator actually wrote to this session.
 *
 * Reminders, delivered updates and tool summaries ride user-role messages too,
 * and none of them is an instruction: taking one for the last instruction would
 * restate a date or a board row as the user's wish.
 */
export function findLastUserInstruction(
  records: readonly SessionRecord[],
): { text: string; recordId: string } | undefined {
  return instructionHistory(records).at(-1)
}

function instructionHistory(
  records: readonly SessionRecord[], originals?: ReadonlyMap<string, ChatMessage>,
): RetainedInstruction[] {
  const byId = new Map<string, RetainedInstruction>()
  for (const record of records) {
    if (record.type === 'compact_boundary') {
      byId.clear()
      for (const item of retainedInstructions(record)) byId.set(item.recordId, item)
    } else if (record.type === 'message' && record.role === 'user') {
      // Membership and order still come from the selected window; the
      // original only replaces the projected payload for that same ID.
      const original = originals ? originals.get(record.id) : record
      if (original && original.inputOrigin !== 'wake' && !original.transient
        && original.content.trim() && !isSystemReminderBlock(original.content)) {
        byId.set(record.id, { text: original.content, recordId: record.id })
      }
    }
  }
  return [...byId.values()]
}

/** Keep a contiguous suffix of whole instructions, in their original order. */
export function selectEarlierInstructions(items: RetainedInstruction[], remaining: number): RetainedInstruction[] {
  let budget = Math.min(20_000, Math.floor(Math.max(0, remaining) / 4))
  let start = items.length
  while (start > 0) {
    const cost = countTextTokens(historicalInstruction(items[start - 1]!))
    if (cost > budget) break
    budget -= cost
    start--
  }
  return items.slice(start)
}

function formatCompactError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}
