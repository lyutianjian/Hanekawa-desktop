import {
  countSessionRecordTokens,
  countTextTokens,
  getEffectiveContextWindowSize,
  type ContextManagementConfig,
} from '../prompts/budget.js'
import type { ImageTokenStrategy } from '../media/imageTokens.js'
import type { ModelProvider, ModelRequest, SessionRecord, ToolResultRecord, TokenUsage } from './types.js'
import { repairToolResultPairing } from '../sessions/invariants.js'
import { buildOversizeReplacement, replaceToolResultContent, ToolResultTrimState } from './toolResultTrimState.js'
import { promptTokens } from './usage.js'

const TOOL_RESULTS_CONTEXT_RATIO = 0.5
const TOOL_RESULTS_TOKEN_BUDGET_CAP = 200_000
/**
 * Per-result ceiling. ~25k tokens is ~75KB of ASCII — a full test run or a
 * 2000-line file fits, which the old 10k cap did not, and past it the result
 * is spilled to disk rather than thrown away (spec §5.2).
 */
const TOOL_RESULT_MAX_TOKENS = 25_000

export interface RequestPrepDiagnostic {
  code: 'tool_protocol_repaired'
  severity: 'info' | 'warning'
  message: string
  recordId?: string
  toolUseId?: string
  tool?: string
}

export interface PreparedRecordsResult {
  records: SessionRecord[]
  diagnostics: RequestPrepDiagnostic[]
}

export interface RequestPrepOptions {
  /** Keep Responses-only updates out of other providers' trim and compaction budgets. */
  responsesContext?: boolean
  repairToolPairing?: boolean
  /** Image-token strategy of the model serving this request (design §11.2). */
  imageTokenStrategy?: ImageTokenStrategy
  /**
   * The session's trim ledger. Without one each call decides afresh, which is
   * fine for a one-shot caller but never for a loop: see `ToolResultTrimState`.
   */
  trimState?: ToolResultTrimState
  /** Where oversized outputs are spilled; absent means preview-only. */
  spillDir?: string
  turnId?: string
}

// Project only the request copy. Switching back to the original source must
// still find the original items, and unchanged records retain fragment caches.
export async function projectReasoningReplay(
  records: SessionRecord[], provider: ModelProvider, model: string, signal?: AbortSignal,
): Promise<SessionRecord[]> {
  const hasReplay = records.some(record => record.type === 'message' && record.role === 'assistant'
    && (record.responseItems || record.thinkingBlocks || record.reasoningContent || record.reasoningDetails))
  if (!hasReplay) return records
  const sources = await provider.replaySources?.(model, signal)
  return projectReplayForSource(records, model, sources)
}

export function projectReplayForSource(
  records: SessionRecord[], model: string, sources: Pick<ModelRequest, 'responseSource' | 'thinkingSource'> | undefined,
): SessionRecord[] {
  return records.map(record => {
    if (record.type !== 'message' || record.role !== 'assistant') return record
    if (!sources) return record.responseItems ? { ...record, responseItems: undefined } : record
    const sameModel = record.model === model
    const responseItems = sameModel && sources.responseSource && record.responseSource === sources.responseSource
      ? record.responseItems : undefined
    const thinkingBlocks = sameModel && sources.thinkingSource && record.thinkingSource === sources.thinkingSource
      ? record.thinkingBlocks : undefined
    if (responseItems === record.responseItems && thinkingBlocks === record.thinkingBlocks
      && !record.reasoningDetails && (!record.reasoningContent || responseItems?.length)) return record
    return { ...record, responseItems, thinkingBlocks, reasoningContent: undefined, reasoningDetails: undefined }
  })
}

export function requestTokenCountFromUsage(usage?: TokenUsage): number | undefined {
  if (!usage) return undefined
  // The prompt *and* the response: this estimates what the next request will
  // carry, and the assistant message just generated is part of it.
  return promptTokens(usage) + usage.outputTokens
}

export function prepareRecordsForRequest(
  records: SessionRecord[],
  contextManagement: Partial<ContextManagementConfig> = {},
  now = new Date(),
): SessionRecord[] {
  return prepareRecordsForRequestWithDiagnostics(records, contextManagement, now).records
}

export function prepareRecordsForRequestWithDiagnostics(
  records: SessionRecord[],
  contextManagement: Partial<ContextManagementConfig> = {},
  now = new Date(),
  options: RequestPrepOptions = {},
): PreparedRecordsResult {
  void now
  const requestVisibleRecords = records.filter(
    (record) => record.type !== 'subagent_transcript' && record.type !== 'tool_result_trim'
      && (record.type !== 'responses_context' || options.responsesContext === true),
  )
  const recordsAfterCompact = getRecordsAfterLastCompact(requestVisibleRecords)
  orderModelCalls(recordsAfterCompact)
  // The media-count cap runs after the capability projection in the loop
  // (design §11.1: projection before budget), on the model actually serving
  // the request — see `loadPreparedRecords` and `mediaStrip.ts`.
  const prepared = applyToolResultTrims(
    recordsAfterCompact,
    options.trimState ?? new ToolResultTrimState(),
    getToolResultTokenLimit(contextManagement),
    options,
  )

  if (options.repairToolPairing === false) {
    return { records: prepared, diagnostics: [] }
  }

  return repairToolPairingForRequest(prepared)
}

/**
 * Work on the request's private array, never the session cache or JSONL.
 * ToolRunner commits each use before executing it, and each result as soon as
 * it settles. Reconstruct the assistant's call block and ordered replies only
 * for tagged calls. Tool-generated assistant notes follow the whole batch.
 * Real conversation messages, hooks and compaction boundaries end the group.
 */
function orderModelCalls(records: SessionRecord[]): void {
  for (let i = 0; i < records.length;) {
    const first = records[i]!
    if (first.type !== 'tool_use' || typeof first.modelOrder?.responseId !== 'string') {
      i++
      continue
    }
    const order = new Map<string, number>()
    const slots: number[] = []
    const calls: SessionRecord[] = []
    const results: ToolResultRecord[] = []
    const notes: Array<SessionRecord & { type: 'message' }> = []
    while (i < records.length) {
      const record = records[i]!
      if (record.type === 'tool_use' && record.modelOrder?.responseId === first.modelOrder.responseId) {
        order.set(record.id, record.modelOrder.index)
        calls.push(record)
      } else if (record.type === 'tool_result' && order.has(record.toolUseId)) {
        results.push(record)
      } else if (record.type === 'message' && record.modelOrder?.responseId === first.modelOrder.responseId) {
        notes.push(record)
      } else if (record.type !== 'tool_use' && record.type !== 'tool_result' &&
          record.type !== 'message' && record.type !== 'compact_boundary') {
        // Background task/queue updates can arrive between two completions.
        // Never move those records or consume any of their slots.
        i++
        continue
      } else break
      slots.push(i++)
    }
    calls.sort((a, b) => order.get(a.id)! - order.get(b.id)!)
    results.sort((a, b) => order.get(a.toolUseId)! - order.get(b.toolUseId)!)
    notes.sort((a, b) => a.modelOrder!.index - b.modelOrder!.index)
    let next = 0
    for (const record of [...calls, ...results, ...notes]) records[slots[next++]!] = record
  }
}

export function getRecordsAfterLastCompact(records: readonly SessionRecord[]): SessionRecord[] {
  for (let index = records.length - 1; index >= 0; index--) {
    // Keep the boundary so ContextBuilder can render its summary into the next request.
    const boundary = records[index]
    if (boundary?.type !== 'compact_boundary') continue
    if (!boundary.pendingInputIds?.length || index === 0 || records[index + 1]?.id === boundary.pendingInputIds[0]) {
      return records.slice(index)
    }
    // Earlier writers appended the boundary last. Project the unsent suffix
    // back into the active window without copying attachments or mutating history.
    const ids = new Set(boundary.pendingInputIds)
    const pending: SessionRecord[] = []
    for (let i = index - 1; i >= 0 && ids.size; i--) {
      const record = records[i]!
      if (record.type === 'compact_boundary') break
      if (ids.delete(record.id)) pending.push(record)
    }
    return [boundary, ...pending.reverse(), ...records.slice(index + 1)]
  }
  return [...records]
}

function getToolResultTokenLimit(
  contextManagement: Partial<ContextManagementConfig>,
): number {
  return Math.min(
    Math.floor(getEffectiveContextWindowSize(contextManagement) * TOOL_RESULTS_CONTEXT_RATIO),
    TOOL_RESULTS_TOKEN_BUDGET_CAP,
  )
}

/**
 * Decide what to trim among the results the model has not seen yet, then
 * replay every decision — old and new — onto the record list.
 *
 * The budget is the *new* results' aggregate, not the whole history's: results
 * already sent are frozen (spec §5.2), and shrinking them retroactively is
 * exactly the rewrite prompt caching punishes.
 */
function applyToolResultTrims(
  records: SessionRecord[],
  trimState: ToolResultTrimState,
  toolResultLimit: number,
  options: RequestPrepOptions,
): SessionRecord[] {
  const unseen: Array<{ record: ToolResultRecord; tokens: number }> = []
  for (const record of records) {
    if (record.type !== 'tool_result' || trimState.isSeen(record.id)) continue
    unseen.push({ record, tokens: getToolResultTokens(record, options.imageTokenStrategy) })
  }

  let total = 0
  for (const candidate of unseen) {
    // The cap is about the text that would go to disk, so it reads the text
    // rather than the record's total (which folds in image cost).
    if (countTextTokens(candidate.record.content) > TOOL_RESULT_MAX_TOKENS) {
      const replacement = buildOversizeReplacement(candidate.record, options.spillDir)
      trimState.recordTrim(candidate.record, replacement, options.turnId, !!candidate.record.images?.length)
      total += getToolResultTokens({ ...candidate.record, content: replacement, _tokens: undefined }, options.imageTokenStrategy)
      continue
    }
    total += candidate.tokens
  }

  // Oldest first: the newest results are the ones the model is reasoning about.
  for (const candidate of unseen) {
    if (total <= toolResultLimit) break
    const { record } = candidate
    if (record.outputPreview || trimState.replacementFor(record.id) !== undefined) continue
    const sessionPage = record.tool === 'ReadSession' && record.ok
    if (sessionPage && record.content.length <= 4000) continue
    const replacement = sessionPage || (options.spillDir && record.tool !== 'Read' && record.content.length > 4000)
      ? buildOversizeReplacement(record, options.spillDir, { pathOnly: true })
      : summarizedToolResultText(record, candidate.tokens)
    trimState.recordTrim(candidate.record, replacement, options.turnId)
    total += countTextTokens(replacement) - candidate.tokens
  }

  for (const candidate of unseen) trimState.markSeen(candidate.record.id)

  return records.map((record) => record.type === 'tool_result' ? trimState.replay(record) : record)
}

/**
 * One source for a tool result's cost: the budget counter, which folds the
 * text `_tokens` cache together with live image-token arithmetic so a stale
 * cache can never read as the whole count.
 */
function getToolResultTokens(record: ToolResultRecord, imageTokenStrategy?: ImageTokenStrategy): number {
  return countSessionRecordTokens(record, imageTokenStrategy)
}

function summarizedToolResultText(record: ToolResultRecord, tokens: number): string {
  return [
    `[summarized: ${record.tool} ${tokens} tokens]`,
    `status: ${record.ok ? 'ok' : 'error'}`,
    'The original output was removed from this request to stay within the context budget.',
  ].join('\n')
}

export function compactToolResult(record: ToolResultRecord, tokens: number): ToolResultRecord {
  return replaceToolResultContent(record, summarizedToolResultText(record, tokens))
}

function repairToolPairingForRequest(records: SessionRecord[]): PreparedRecordsResult {
  const repaired = repairToolResultPairing(records)
  return {
    records: repaired.records,
    diagnostics: repaired.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      severity: 'warning',
    })),
  }
}
