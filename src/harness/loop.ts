import { appendInWindow } from '../sessions/recordEdit.js'
import { buildSessionReferenceContextRecord } from './sessionReferences.js'
import { splitMessage } from '../media/selectionQuotes.js'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import { ContextBuilder, INSTRUCTIONS_MESSAGE_ID } from './contextBuilder.js'
import { selectRequestTools } from '../utils/toolSearch.js'
import type { ContextSources } from './contextBreakdown.js'
import type { EnvironmentInfo } from './contextBuilder.js'
import { ToolRunner } from './toolRunner.js'
import { planToolBatch } from './toolBatchPlan.js'
import {
  EMPTY_TOKEN_USAGE,
  addTokenUsage,
  cacheCreationTokens,
  cacheHitRate,
  costField,
  hasTokenSpend,
  promptTokens,
  reportsCacheCreation,
} from './usage.js'
import { autoCompactIfNeeded, selectEarlierInstructions, compactNow, summaryInputWindow, summarizeRecordsForContinuation, type CompactCheckInput, type CompactCheckResult } from './compact.js'
import {
  prepareRecordsForRequestWithDiagnostics,
  projectReasoningReplay,
  projectReplayForSource,
  requestTokenCountFromUsage,
} from './requestPrep.js'
import { applyProgressiveCompaction } from './progressiveCompact.js'
import { agentCacheSource, compactCacheSource, formatCacheHitRate, notifyCompaction, resetCacheBreakDetection, type CacheBreakSource } from './cacheBreakDetection.js'
import { logDiagnostics, type RuntimeDiagnostic } from './diagnostics.js'
import { toMetricUsage, toRequestMetricMeta, type RequestUsage, type RequestUsageSource, type SessionMetricInput } from './metrics.js'
import { requestModel } from './requestUsage.js'
import type { RecordStream } from './recordStream.js'
import { MemoryRecordStream } from './recordStream.js'
import type { ImageAttachmentRef, UserInput } from '../media/types.js'
import { mergeHooks, runLifecycleHooks, type Hooks, type LifecycleHookName } from './hooks.js'
import { FallbackTriggeredError } from '../config/retry.js'
import type { EffortLevel } from '../config/effort.js'
import {
  MAX_OUTPUT_TOKENS_FOR_SUMMARY,
  countContextItemTokens,
  countMessageTokens,
  countSessionRecordTokens,
  countSessionRecordsTokens,
  countTextTokens,
  getAvailableTokensForOverhead,
  getAutoCompactThreshold,
  getContextWindowForModel,
  getEffectiveContextWindowSize,
  type ContextManagementConfig,
} from '../prompts/budget.js'
import type { ContextSelectionPlan, RequestOverhead } from '../prompts/budget.js'
import { ESCALATED_MAX_TOKENS, MODEL_CONTEXT_WINDOW_DEFAULT } from '../prompts/budget.js'
import type { SkillDefinition } from '../services/skills/skillsService.js'
import { resolveCacheTtl1h, type CacheRuntime } from './cacheControl.js'
import type { PermissionMode } from './permissions.js'
import type { PlanModeManager } from './planModeManager.js'
import type { AgentRunResult, AttachmentBytesLoader, ChatMessage, CompactBoundaryRecord, MemoryIndexWatch, TurnFailureRecord, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, RequestImageBytes, SessionRecord, SteerSource, Tool, ToolCall, ToolContext, ToolResultRecord, TokenUsage, TurnOrigin } from './types.js'
import type { CompactPromptVariant } from '../prompts/compactPrompt.js'
import { formatTaskLine, remainingTasksFromState, sortedTasks } from '../tools/taskFormat.js'
import { describeShell } from '../tools/BashTool/BashTool.js'
import {
  TASK_CREATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
} from '../tools/toolNames.js'
import {
  buildAtMentionContextRecord,
  collectAtMentionImages,
  formatAtMentionImageErrors,
  type AtMentionImageImporter,
} from './atMentions.js'
import {
  appendPlaceholderBlocks,
  assertCurrentImagesAvailable,
  formatMissingHistoricalImagePlaceholder,
  recordIsCurrentTurn,
  TurnImageBlockError,
  type AttachmentFactsResolver,
} from './turnImages.js'
import {
  assertInputImagesWithinRequestBody,
  estimateRequestTextBytes,
  formatImageByteStripNotice,
  formatMediaStripNotice,
  formatTooManyImagesBlockedMessage,
  requestContextReserveBytes,
  resolveMaxMediaItems,
  stripExcessImageBytes,
  stripExcessMediaItems,
  type ImageByteStripResult,
  type MediaStripResult,
} from './mediaStrip.js'
import { resolveMaxRequestBodyBytes } from '../media/imageRequestLimits.js'
import {
  describeImageTokenStrategy,
  resolveImageTokenStrategy,
  type ImageTokenStrategy,
} from '../media/imageTokens.js'
import { SidechatSourceChanged, detachedSnapshot, requestPosition, sidechatCursor, sidechatWindow, stableRequest, type SidechatSnapshot, type SidechatSource } from './sidechatSnapshot.js'
import { ReadProjection } from './readProjection.js'
import { ToolResultTrimState } from './toolResultTrimState.js'
import { getToolResultSpillDir } from '../utils/paths.js'
import { isSystemReminderBlock, wrapInSystemReminder } from '../utils/systemReminder.js'

export interface ActiveModelRuntime {
  provider: ModelProvider
  model: string
  modelKey?: string
  contextWindow?: number
  providerName?: string
  promptCacheRetention?: 'in_memory' | '24h'
  /**
   * The effort levels this model accepts; absent means every level. Carried
   * per model so a subagent on an override model nudges an unsupported level
   * onto one that model really accepts instead of sending it and being
   * rejected by the endpoint.
   */
  supportedEfforts?: EffortLevel[]
}

/**
 * Options for {@link AgentLoop.runTool}. All fields are optional; by default
 * the call is isolated (records routed to a fresh in-memory stream, toolContext
 * forked from the main loop). Provide explicit overrides to opt into
 * participation with the main session.
 */
export interface RunToolOptions {
  /** Aborts the dispatched tool call. Does not abort a pending run() ahead of it in the queue. */
  signal?: AbortSignal
  /** Override the toolContext. Defaults to a forked copy of the loop's main toolContext. */
  toolContext?: ToolContext
  /** Override the record stream. Defaults to an isolated in-memory stream. */
  recordStream?: RecordStream
  /** Override the turnId stamped on emitted records. Defaults to a fresh UUID. */
  turnId?: string
}

export interface AgentRunOverrides {
  allowedTools?: string[]
  model?: ActiveModelRuntime
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  hooks?: Hooks
  skillName?: string
  skillArgs?: string
  displayInput?: string
  /**
   * Stamped onto the user record when this run came from the message queue, so
   * a replay can tell that the queued message was already sent. See
   * `ChatMessage.sourceQueuedMessageId`.
   */
  sourceQueuedMessageId?: string
  /** Who drives this turn. Defaults to 'user'. */
  origin?: TurnOrigin
  /** Force a compaction check on iteration 0, ignoring the threshold (idle compaction). */
  compactBeforeSend?: boolean
}

interface ActiveRunOverrides {
  compactBeforeSend?: boolean
  allowedTools?: ReadonlySet<string>
  model?: ActiveModelRuntime
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  hooks?: Hooks
  displayInput?: string
  sourceQueuedMessageId?: string
  origin?: TurnOrigin
  skillInvocation?: {
    skillName: string
    skillArgs: string
    prompt: string
  }
}

export interface AgentLoopOptions {
  provider: ModelProvider
  model: string
  modelKey?: string
  contextWindow?: number
  tools: Tool[]
  contextBuilder: ContextBuilder
  toolRunner: ToolRunner
  toolContext: ToolContext
  system?: string
  projectContext?: string
  /** The memory section; kept apart from `projectContext`, which subagents inherit. */
  memoryPrompt?: string
  /** `MEMORY.md`, labelled; it opens the conversation alongside `projectContext`. */
  memoryIndex?: string
  /** Delivers later changes to `MEMORY.md` without touching `memoryIndex`. */
  memoryIndexWatch?: MemoryIndexWatch
  criticalSystemReminder?: string
  skills?: SkillDefinition[]
  promptCacheRetention?: 'in_memory' | '24h'
  /**
   * The session's attachment store, used to import @-mentioned project images
   * at input-preparation time. Absent where no store exists (test loops;
   * subagents until their ownership rules land) — image mentions then stay
   * plain text, exactly as before this option existed.
   */
  imageAttachments?: AtMentionImageImporter
  attachmentFacts?: AttachmentFactsResolver
  /**
   * Loads send-version image bytes for the request path. Consulted only after
   * the final send decision (design §11.1 step 5) — compaction and the count
   * cap have already settled what the request carries, so no earlier phase
   * ever touches image bytes. Absent where no store exists (test loops;
   * subagents until their ownership rules land) — requests then carry image
   * refs without bytes, which a real payload builder refuses to send.
   */
  attachmentBytes?: AttachmentBytesLoader
  contextManagement?: Partial<ContextManagementConfig>
  isGitRepo?: boolean
  /**
   * Cap on tool iterations. Unset means unbounded — the main session relies on
   * the abort signal, the token budget and auto-compaction instead, so a long
   * task never loses its work to a turn counter (spec §3.2). Sub-agents pass a
   * value and get the old bounded behaviour.
   */
  maxTurns?: number
  maxTurnsExceededBehavior?: 'error' | 'partial'
  maxOutputTokens?: number
  tokenBudget?: number
  tokenWarningThreshold?: number
  thinking?: { type: 'adaptive' } | { type: 'enabled'; budgetTokens: number } | { type: 'disabled' }
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  fallbackModel?: ActiveModelRuntime
  compactModel?: ActiveModelRuntime
  sessionTitleModel?: (primary: ActiveModelRuntime) => ActiveModelRuntime | undefined
  planModel?: ActiveModelRuntime
  fallbackRetryDelayMs?: number
  hooks?: Hooks
  cacheRuntime?: CacheRuntime
  cacheSource?: CacheBreakSource
  permissionMode?(): PermissionMode
  planModeManager?: PlanModeManager
  getCompactFailureCount?(): Promise<number>
  setCompactFailureCount?(count: number): Promise<void>
  recordStream: RecordStream
  onRecord?(record: SessionRecord): void
  onStreamEvent?(event: ModelStreamEvent): void
  /**
   * One completed foreground request's usage, reported the moment the response
   * lands. Same value `statusUsage` carries at the end of the run — this only
   * makes every intermediate request visible too, so a status readout derived
   * from it moves per step instead of per turn. Subagent loops are built
   * without it (`AgentTool`), so their requests never retarget the parent's
   * readout.
   */
  onRequestUsage?(usage: TokenUsage, anchorRecordId?: string): void
  /**
   * Usage spent outside the foreground requests — a compaction summary, a
   * subagent's transcript, a side call — reported as soon as it is known, so
   * the session total counts it even when the turn aborts or the subagent
   * finishes while the session is idle. It is not a request: the context
   * readout's `onRequestUsage` figure must never move for it.
   */
  onAuxUsage?(usage: TokenUsage): void
  onUsage?(event: RequestUsage): void
  /** User-role messages appended verbatim at the start of each step; `midTurn` is false on a turn's first step. */
  consumePendingUserMessages?(midTurn: boolean): string[]
  /** The user's mid-turn messages, recorded into the running turn at each step. */
  steer?: SteerSource
  /** Fixed role segment for the static system prompt (coordinator lanes). */
  rolePrompt?: string
  compactPromptVariant?: CompactPromptVariant
  /**
   * A pending coordination update, taken at the start of each step. The loop
   * appends it as a durable record, then acks; a failed append leaves it pending.
   */
  consumeCoordinationUpdate?(): Promise<{ content: string; ack(): Promise<void> } | undefined>
  /** Leading block of the post-compact restore (the coordinator board). */
  coordinationRestore?(): Promise<string | undefined>
  /**
   * Leading block of the post-compact restore for a task-bearing session: what
   * it was asked to do, and the last real instruction the summary compacted.
   * Supplied by the layer that owns the task record.
   */
  taskRestore?(input: {
    lastInstruction?: { text: string; recordId: string }
    claimKickoff?(text: string): boolean
  }): Promise<string | undefined>
}

const MAX_RECOVERY_COUNT = 3
const DEFAULT_FALLBACK_RETRY_DELAY_MS = 5 * 60 * 1000

/**
 * The parts of the context that cannot be dropped do not fit on their own, even
 * after a compaction attempt. Sending anyway would answer with the wrong task
 * in mind, so the turn stops and says so.
 */
export class ContextOverflowError extends Error {
  readonly code = 'context_overflow'
  constructor(
    readonly selection: ContextSelectionPlan,
    readonly usableContextWindow: number,
    /** Set when the request's fixed parts alone left no room for any history. */
    readonly fixedOverheadTokens?: number,
  ) {
    super(fixedOverheadTokens === undefined
      ? [
          `This request cannot be sent: the compaction summary and the task it continues take ${selection.pinnedTokens} tokens,`,
          `and only ${Math.max(0, selection.availableTokens)} of the model's ${usableContextWindow}-token window are left for them.`,
          'Compaction could not shrink them further. Switch to a model with a larger context window, or start a new session.',
        ].join(' ')
      : [
          `This request cannot be sent: the system prompt, instruction files and tool schemas take ${fixedOverheadTokens} tokens,`,
          `leaving nothing of the model's ${usableContextWindow}-token window for the conversation.`,
          'Compaction cannot shrink them. Trim AGENTS.md/MEMORY.md, drop tools, or switch to a model with a larger context window.',
        ].join(' '))
    this.name = 'ContextOverflowError'
  }
}

type TurnRetryStart = { readonly retryOf: Pick<TurnFailureRecord, 'id' | 'userMessageId'> }

export class AgentLoop {
  private readonly modelState: {
    current: ActiveModelRuntime
    primary: ActiveModelRuntime
    fallback?: ActiveModelRuntime
    fallbackActivatedAt?: number
  }
  private unpersistedRestore?: Pick<CompactBoundaryRecord, 'id' | 'earlierInstructions' | 'restoredContinuity' | 'restoredFiles'>
  // Keep only the snapshot preceding the first delta of the pending group.
  // A fallback can add more deltas to the same group before it is submitted.
  private pendingMemory?: { inputId?: string; updateId: string; before?: string }
  private recordsCache: SessionRecord[] | undefined
  private recordsCacheHasCleanToolProtocol = false
  private readonly reads = new ReadProjection()
  private sidechatScope = new AbortController()
  private sidechatRuntimeId = randomUUID()
  private sidechatGeneration = 0
  private sidechatView?: SidechatSnapshot
  /** Frozen tool-result trim decisions; see `ToolResultTrimState`. */
  private trimState: ToolResultTrimState | undefined
  /**
   * The provider's count for the last foreground request and the record it
   * ended on. Kept across turns, so a turn's first compaction check adds the
   * new records to a real count instead of estimating the whole transcript.
   * `localEstimate` is what that same request was estimated to cost locally, so
   * a later build can move the real count by the estimate's change alone.
   */
  private responseBaseline: {
    tokens: number
    localEstimate: number
    fixedOverhead: number
    recordCount: number
    recordId: string | undefined
  } | undefined
  private pendingSubagentTranscriptUsage: TokenUsage = { ...EMPTY_TOKEN_USAGE }
  // Serializes run() and runTool() against each other. Both helpers funnel
  // through enqueue() so that a tool dispatched via runTool cannot race a
  // concurrent run() and clobber shared state in the toolContext,
  // recordsCache, or recordStream.
  private inFlight: Promise<unknown> | null = null
  private activeRunOverrides: ActiveRunOverrides | undefined
  private lastMediaStripSignature: string | undefined
  private lastImageByteStripSignature: string | undefined
  private imageRequestStateChanged = false
  private stepsSinceTaskTool = 0

  constructor(private readonly options: AgentLoopOptions) {
    const primary = {
      provider: options.provider,
      model: options.model,
      modelKey: options.modelKey,
      contextWindow: options.contextWindow ?? MODEL_CONTEXT_WINDOW_DEFAULT,
      providerName: options.provider.name,
      promptCacheRetention: options.promptCacheRetention,
    }
    this.modelState = {
      current: primary,
      primary,
      fallback: options.fallbackModel,
    }
    this.options.toolContext.appendMetric = (metric) => this.emitMetric(metric)
    this.options.toolRunner.addRecordListener((record) => {
      this.noteRecordAppended(record)
    })
  }

  getSessionTitleModel(): ActiveModelRuntime | undefined {
    if (this.options.sessionTitleModel) return this.options.sessionTitleModel(this.modelState.primary)
    return this.options.compactModel ?? this.modelState.primary
  }

  /**
   * The active model as a status display should name it, with one exception.
   *
   * Plan mode shows the *primary* model rather than the plan model: the switch
   * is transient and role-driven, and naming the plan model would read as the
   * session having changed models.
   */
  getActiveModel(): Omit<ActiveModelRuntime, 'provider'> {
    const visibleModel = this.isPlanModelActive() ? this.modelState.primary : this.activeModel
    return {
      model: visibleModel.model,
      modelKey: visibleModel.modelKey,
      contextWindow: visibleModel.contextWindow,
      providerName: visibleModel.providerName,
      promptCacheRetention: visibleModel.promptCacheRetention,
    }
  }

  /**
   * The two context-window numbers a status display needs, read off the *active*
   * model rather than the configured one.
   *
   * `usable` is the autocompact threshold — the window minus the summary's
   * reserved output and the safety buffer — which is the only honest denominator
   * for "how full is the context": the turn that crosses it is compacted, so the
   * raw window is a number the conversation never reaches. Both come from
   * `activeContextManagement`, so a fallback or plan-model switch is reflected
   * immediately; `modelConfig.contextWindow` read from outside would still name
   * the model the runtime was built with.
   */
  getContextBudget(): { contextWindow: number; usableContextWindow: number } {
    const contextManagement = this.activeContextManagement
    return {
      contextWindow: getContextWindowForModel(contextManagement),
      usableContextWindow: getAutoCompactThreshold(contextManagement),
    }
  }

  clearCachedSections(key?: string): void {
    this.options.contextBuilder.clearCachedSections(key)
  }

  invalidateSkillsSection(): void {
    this.options.contextBuilder.invalidateSkillsSection()
  }

  invalidateRecordsCache(): void {
    this.invalidateSidechatSource()
    this.options.contextBuilder.clearHistory()
    this.recordsCache = undefined
    this.recordsCacheHasCleanToolProtocol = false
    this.responseBaseline = undefined
  }

  get sidechatLifetime(): AbortSignal { return this.sidechatScope.signal }

  recordSidechatUsage(usage: TokenUsage, model: string, meta?: import('./types.js').RequestUsageMeta): void {
    this.recordRequestUsage('sidechat', usage, model, undefined, meta)
  }

  invalidateSidechatSource(): void {
    const previous = this.sidechatScope
    this.sidechatScope = new AbortController()
    this.sidechatRuntimeId = randomUUID()
    this.sidechatView = undefined
    previous.abort()
  }

  private sidechatSource(): SidechatSource {
    const { model, modelKey, provider } = this.activeModel
    return { runtimeId: this.sidechatRuntimeId, providerName: provider.name, model, modelKey }
  }

  /** Runtime-only lookup. Do not store the provider on a branch or in a renderer DTO. */
  async resolveSidechatModel(source: SidechatSource, signal?: AbortSignal): Promise<ActiveModelRuntime> {
    const runtime = this.activeModel
    if (source.runtimeId !== this.sidechatRuntimeId) throw new SidechatSourceChanged()
    const replay = await runtime.provider.replaySources?.(runtime.model, signal)
    signal?.throwIfAborted()
    if (source.runtimeId !== this.sidechatRuntimeId || source.model !== runtime.model
        || source.providerName !== runtime.provider.name || source.modelKey !== runtime.modelKey
        || source.responseSource !== replay?.responseSource || source.thinkingSource !== replay?.thinkingSource) {
      throw new SidechatSourceChanged()
    }
    return runtime
  }

  /** Only load a send-version attachment after a branch has selected its history. */
  async readSidechatImage(ref: ImageAttachmentRef) {
    return this.options.attachmentBytes?.readSendBytes(ref)
  }

  /** Read without enqueuing behind the main turn, appending repairs, or confirming a Read projection. */
  async sidechatSnapshot(signal?: AbortSignal): Promise<SidechatSnapshot> {
    signal?.throwIfAborted()
    const source = this.sidechatSource()
    const { provider, model } = this.activeModel
    // A cold load must not install a stale cache over a foreground append.
    const loaded = this.recordsCache ?? await this.options.recordStream.load()
    const replay = await provider.replaySources?.(model, signal)
    signal?.throwIfAborted()
    // Sample view and record window together, after any asynchronous credential lookup.
    const log = [...(this.recordsCache ?? loaded)]
    const view = this.sidechatView
    const generation = this.sidechatGeneration
    const responses = this.usesResponsesContext
    if (source.runtimeId !== this.sidechatRuntimeId || (view?.source.responseSource !== undefined
        && view.source.responseSource !== replay?.responseSource)) {
      throw new SidechatSourceChanged()
    }
    const window = sidechatWindow(log, responses)
    const { records, boundaryId } = window
    const position = {
      sessionId: this.options.toolContext.sessionId, generation, boundaryId,
      source: { ...source, responseSource: replay?.responseSource, thinkingSource: replay?.thinkingSource },
      lastRecordId: records.at(-1)?.id,
      // Copy the effective boolean only; the fork must not see or latch runtime settings.
      cacheTtl1h: provider.name === 'anthropic' ? resolveCacheTtl1h(this.options.cacheRuntime) : undefined,
    }
    const cursor = sidechatCursor(window, view)
    const builder = this.options.contextBuilder.forSidechat()
    const imageTokenStrategy = resolveImageTokenStrategy(source.providerName)
    const prepared = prepareRecordsForRequestWithDiagnostics(
      cursor >= 0 ? records.slice(cursor + 1) : records, this.activeContextManagement, new Date(),
      { responsesContext: responses, imageTokenStrategy, trimState: ToolResultTrimState.fromRecords(log) },
    )
    const projected = projectReplayForSource(prepared.records, model, replay)
    if (view && cursor >= 0) {
      const tail = builder.sidechatTail(projected, responses)
      return detachedSnapshot({ ...view, ...position, contextItems: [...view.contextItems, ...tail] })
    }

    const stripped = stripExcessMediaItems(projected, { maxMediaItems: resolveMaxMediaItems(provider.maxImagesPerRequest?.()) })
    const history = this.stripExcessImageBytesForRequest(stripped.records, '', undefined).records
    const selection = this.toolsForRequest(history)
    const fixed = this.fixedContextInput(selection)
    const built = await builder.build({ ...fixed, records: history, includeUserContext: false })
    signal?.throwIfAborted()
    if (source.runtimeId !== this.sidechatRuntimeId) throw new SidechatSourceChanged()
    const stable = stableRequest({
      ...built, tools: selection.declared, hasDeferredTools: selection.enabled,
      allDeferredToolNames: selection.allDeferredToolNames, deferredAnnouncement: fixed.deferredAnnouncement,
      thinking: this.options.thinking, effort: this.currentEffort, promptCacheRetention: this.activeModel.promptCacheRetention,
    })
    return detachedSnapshot({
      ...stable, ...position, state: 'rebuilt', stableInputCount: 0, trimmed: built.selection.trimmed.count > 0,
    })
  }

  /** Update effort level at runtime; takes effect on the next turn. */
  setEffort(effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined): void {
    this.options.effort = effort
  }

  getEffort(): 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined {
    return this.options.effort
  }

  noteRecordAppended(record: SessionRecord): void {
    if (this.recordsCache) appendInWindow(this.recordsCache, record)
    if (record.type === 'compact_boundary') {
      this.sidechatView = undefined
      // The last foreground count described the window this boundary replaced.
      // Estimate the new window locally until it has a foreground count of its own.
      this.responseBaseline = undefined
    }
    if (record.type === 'subagent_transcript') {
      this.pendingSubagentTranscriptUsage = addTokenUsage(this.pendingSubagentTranscriptUsage, record.usage)
      // Counted the moment the transcript lands: a background agent finishes
      // between turns, where the run's own accounting will never see it.
      if (!record.usageReported) {
        this.reportAuxUsage(record.usage)
        void this.emitMetric({ event: 'subagent_usage', model: record.model ?? '', usage: toMetricUsage(record.usage) })
      }
    }
    if (record.type === 'tool_use' || record.type === 'tool_result') {
      this.recordsCacheHasCleanToolProtocol = false
    }
  }

  async run(userInput: UserInput, signal?: AbortSignal, messageId?: string, overrides?: AgentRunOverrides): Promise<AgentRunResult> {
    return this.enqueue(() => this.runWithOverrides(userInput, signal, messageId, overrides))
  }

  /**
   * Runs a failed turn again on its own user message: no new message, no
   * prompt hooks. What the turn finished before failing stays, so it carries
   * on from the request that failed.
   */
  async retry(failure: TurnRetryStart['retryOf'], signal?: AbortSignal): Promise<AgentRunResult> {
    return this.enqueue(() => this.runInternal({ retryOf: failure }, signal))
  }

  /** Check the explicit attachments against request limits before recording the turn. */
  assertImagesAllowedForSubmission(input: UserInput, overrides?: AgentRunOverrides): void {
    const model = overrides?.model ?? this.nextRoleModel()
    const maxImages = resolveMaxMediaItems(model.provider.maxImagesPerRequest?.())
    if (input.images && input.images.length > maxImages) {
      throw new TurnImageBlockError(
        'too-many-images',
        [...input.images],
        formatTooManyImagesBlockedMessage(input.images.length, maxImages),
      )
    }
    // The request-size budget also gates submission (design
    // §11.1): an input whose images alone would serialize over the body limit
    // fails before anything is recorded. History and text only the request
    // build can know refine this at send time.
    assertInputImagesWithinRequestBody(
      input.images,
      resolveMaxRequestBodyBytes(model.provider.maxRequestBodyBytes?.()),
    )
  }

  async summarizeRecordsForRewind(records: SessionRecord[], signal?: AbortSignal): Promise<{ summary: string; usage?: TokenUsage; preTokens: number }> {
    return this.enqueue(async () => {
      const result = await summarizeRecordsForContinuation({
        onUsage: (usage, model, meta) => this.recordRequestUsage('rewind_summary', usage, model, undefined, meta),
        records,
        signal,
        provider: this.activeModel.provider,
        model: this.activeModel.model,
        compactRuntime: this.options.compactModel,
        promptCacheRetention: this.activeModel.promptCacheRetention,
        // Rewind summaries share the compaction image projection (design
        // §11.3): images in the summarized range become text placeholders.
        ...(this.options.attachmentFacts ? { attachmentFacts: this.options.attachmentFacts } : {}),
        cwd: this.dataRoot(),
        ...(this.options.compactPromptVariant ? { compactPromptVariant: this.options.compactPromptVariant } : {}),
      })
      return {
        summary: result.content,
        usage: result.usage,
        preTokens: result.preTokens,
      }
    })
  }

  /** `/compact`: summarizes the conversation now, between turns; throws when the summary fails. */
  async compact(instructions?: string, signal?: AbortSignal): Promise<CompactCheckResult> {
    return this.enqueue(async () => {
      const turnId = randomUUID()
      const records = await this.loadPreparedRecords(turnId, undefined, signal)
      const userMessageId = [...records].reverse().find((record) => record.type === 'message' && record.role === 'user')?.id ?? ''
      const cacheSource = this.options.cacheSource ?? agentCacheSource(this.options.toolContext.sessionId, this.dataRoot())
      return this.runCompaction(compactNow, records, turnId, userMessageId, cacheSource, {
        ...(instructions ? { compactInstructions: instructions } : {}),
      }, signal)
    })
  }

  private async runWithOverrides(
    userInput: UserInput,
    signal?: AbortSignal,
    messageId?: string,
    overrides?: AgentRunOverrides,
  ): Promise<AgentRunResult> {
    const previous = this.activeRunOverrides
    const previousSkillInvocation = this.options.toolContext.skillInvocation
    this.activeRunOverrides = this.normalizeRunOverrides(userInput, overrides)
    if (this.activeRunOverrides?.model) this.invalidateSidechatSource()
    this.options.toolContext.skillInvocation = this.activeRunOverrides?.skillInvocation
    try {
      return await this.runInternal(userInput, signal, messageId)
    } finally {
      if (this.activeRunOverrides?.model) this.invalidateSidechatSource()
      this.activeRunOverrides = previous
      this.options.toolContext.skillInvocation = previousSkillInvocation
    }
  }

  private normalizeRunOverrides(userInput: UserInput, overrides: AgentRunOverrides | undefined): ActiveRunOverrides | undefined {
    if (!overrides) return undefined
    const normalized: ActiveRunOverrides = {}
    if (overrides.allowedTools) {
      const allowed = new Set(overrides.allowedTools.map((tool) => tool.trim()).filter(Boolean))
      const known = new Set(this.options.tools.map((tool) => tool.name))
      const unknown = [...allowed].filter((tool) => !known.has(tool))
      if (unknown.length > 0) {
        throw new Error(`Unknown allowed tool${unknown.length === 1 ? '' : 's'} for skill command: ${unknown.join(', ')}`)
      }
      normalized.allowedTools = allowed
    }
    if (overrides.model) normalized.model = overrides.model
    if (overrides.effort) normalized.effort = overrides.effort
    if (overrides.hooks) normalized.hooks = overrides.hooks
    if (overrides.displayInput !== undefined && overrides.displayInput !== userInput.text) {
      normalized.displayInput = overrides.displayInput
    }
    if (overrides.origin) normalized.origin = overrides.origin
    if (overrides.compactBeforeSend) normalized.compactBeforeSend = true
    if (overrides.sourceQueuedMessageId) normalized.sourceQueuedMessageId = overrides.sourceQueuedMessageId
    if (overrides.skillName) {
      normalized.skillInvocation = {
        skillName: overrides.skillName,
        skillArgs: overrides.skillArgs ?? '',
        prompt: userInput.text,
      }
    }
    return Object.keys(normalized).length > 0 ? normalized : undefined
  }

  /**
   * Records one user input: its @-mentioned images, the new-image gates, the
   * user record, and its at-mention context. A refused input throws before
   * anything is recorded.
   */
  private async recordUserInput(
    userInput: UserInput,
    turnId: string,
    fields: Pick<ChatMessage, 'id' | 'displayContent' | 'sourceQueuedMessageId'>,
  ): Promise<ChatMessage & { type: 'message' }> {
    // The full envelope is the record/model input, but only the user's own
    // question can authorize reading mentioned files or importing images.
    // Both cold queue delivery and in-turn steering pass through this gate.
    const { text: question } = splitMessage(userInput.text)
    // Input preparation for @-mentioned images (design §7.1): import and bind
    // them to the user message *before* it is recorded. A failed explicit
    // image reference throws here — no user record, no at-mention record, the
    // draft survives in the shell — instead of degrading to plain text.
    const mentionImages = this.options.imageAttachments
      ? await collectAtMentionImages({
          userInput: question,
          toolContext: this.options.toolContext,
          importer: this.options.imageAttachments,
          existingImageCount: userInput.images?.length ?? 0,
        })
      : undefined
    if (mentionImages && mentionImages.errors.length > 0) {
      throw new Error(formatAtMentionImageErrors(mentionImages.errors))
    }
    const turnImages = mentionImages && mentionImages.images.length > 0
      ? [...(userInput.images ?? []), ...mentionImages.images]
      : userInput.images
    const submissionModel = this.requestModel
    await assertCurrentImagesAvailable(turnImages, this.options.attachmentFacts)
    // Request-size gate, same position (design §11.1): an input whose images
    // alone exceed the body limit never becomes a record.
    assertInputImagesWithinRequestBody(
      turnImages,
      resolveMaxRequestBodyBytes(submissionModel.provider.maxRequestBodyBytes?.()),
    )
    const userMessage: ChatMessage & { type: 'message' } = {
      type: 'message',
      ...fields,
      role: 'user',
      content: userInput.text,
      ...(this.activeRunOverrides?.origin === 'wake' && !fields.sourceQueuedMessageId ? { inputOrigin: 'wake' } : {}),
      ...(turnImages && turnImages.length > 0 ? { images: turnImages } : {}),
      turnId,
      createdAt: new Date().toISOString(),
    }
    await this.appendRecord(userMessage)
    const atMentionRecord = await buildAtMentionContextRecord({
      userInput: question,
      userMessageId: userMessage.id,
      turnId,
      toolContext: this.options.toolContext,
      createdAt: new Date().toISOString(),
    })
    if (atMentionRecord) {
      await this.appendRecord(atMentionRecord)
    }
    const sessionReferenceRecord = buildSessionReferenceContextRecord({
      userInput: question,
      userMessageId: userMessage.id,
      turnId,
      createdAt: userMessage.createdAt,
    })
    if (sessionReferenceRecord) await this.appendRecord(sessionReferenceRecord)
    return userMessage
  }

  private async recordTurnRetry(failure: TurnRetryStart['retryOf']): Promise<{ turnId: string; userMessage: ChatMessage & { type: 'message' } }> {
    const { records } = await this.loadRecordsOnce()
    const userMessage = records.find((record): record is ChatMessage & { type: 'message' } =>
      record.type === 'message' && record.role === 'user' && record.id === failure.userMessageId)
    if (!userMessage) throw new Error('The failed turn\'s message is no longer in this session.')
    const turnId = userMessage.turnId ?? randomUUID()
    await this.appendRecord({
      type: 'turn_retry',
      id: randomUUID(),
      failureId: failure.id,
      userMessageId: userMessage.id,
      turnId,
      createdAt: new Date().toISOString(),
    })
    return { turnId, userMessage }
  }

  /**
   * Steering: messages the user sent mid-turn join the turn at the next step,
   * in order. A message the gates refuse, and everything behind it,
   * stay queued for the queue pump once the turn is over.
   */
  private async takeSteerMessages(turnId: string, signal?: AbortSignal): Promise<string[]> {
    const inputIds: string[] = []
    const steer = this.options.steer
    if (!steer) return inputIds
    for (const message of steer.pending()) {
      // The message this turn started from; its removal may still be in flight.
      if (message.id === this.activeRunOverrides?.sourceQueuedMessageId) continue
      // A coordinator message never joins a turn someone else is driving; it
      // stays queued (and keeps the order) for the pump.
      if (message.origin === 'coordinator' && this.activeRunOverrides?.origin !== 'coordinator') return inputIds
      if (steer.claim?.(message.id) === false) continue
      try {
        let userMessage: ChatMessage & { type: 'message' }
        try {
          userMessage = await this.recordUserInput(
            { text: message.content, ...(message.images && message.images.length > 0 ? { images: message.images } : {}) },
            turnId,
            { id: randomUUID(), sourceQueuedMessageId: message.id },
          )
        } catch {
          return inputIds
        }
        inputIds.push(userMessage.id)
        await steer.consume(message.id)
        await this.runUserPromptSubmitHooks(userMessageInput(userMessage), turnId, signal)
      } finally {
        steer.release?.(message.id)
      }
    }
    return inputIds
  }

  /**
   * A pending coordination update joins the turn as a durable record at a step
   * boundary — after the previous step's tool results, never between a
   * tool_use and its result. Appended first, then acked: a failed ack only
   * means the same update may arrive again. Fail-open throughout.
   */
  private async takeCoordinationUpdate(turnId: string): Promise<void> {
    const consume = this.options.consumeCoordinationUpdate
    if (!consume) return
    let taken: { content: string; ack(): Promise<void> } | undefined
    try {
      taken = await consume()
    } catch {
      return
    }
    if (!taken?.content) return
    try {
      await this.appendRecord({
        type: 'coordination_update',
        id: randomUUID(),
        content: taken.content,
        turnId,
        createdAt: new Date().toISOString(),
      })
    } catch {
      return
    }
    try {
      await taken.ack()
    } catch {
      // The record is in place; the update stays pending and may repeat.
    }
  }

  /** Another session's change to the memory index, appended at a step boundary like a coordination update. */
  private async takeMemoryUpdate(turnId: string, inputId?: string): Promise<void> {
    try {
      const update = this.options.memoryIndexWatch?.peek()
      if (!update) return
      const id = randomUUID()
      await this.appendRecord({
        type: 'memory_update',
        id,
        content: update.content,
        turnId,
        createdAt: new Date().toISOString(),
      })
      if (!this.pendingMemory || this.pendingMemory.inputId !== inputId) {
        this.pendingMemory = { inputId, updateId: id, before: this.memoryRestore() }
      }
      update.ack()
    } catch {
      // The next step retries against the last delivered snapshot.
    }
  }

  private memoryRestore(): string | undefined {
    try {
      return this.options.memoryIndexWatch?.sinceOpening()
    } catch {
      return undefined
    }
  }

  private async coordinationRestore(): Promise<string | undefined> {
    try {
      return await this.options.coordinationRestore?.()
    } catch {
      return undefined
    }
  }

  private async taskRestore(boundary: CompactBoundaryRecord): Promise<{ content?: string; earlier?: CompactBoundaryRecord['earlierInstructions'] }> {
    const earlier = boundary.earlierInstructions
    const lastInstruction = boundary.continuation?.lastInstruction
    const first = this.recordsCache?.find(record => record.type === 'message' && record.role === 'user')
    let claimedId: string | undefined
    try {
      const content = await this.options.taskRestore?.(earlier ? {
        // A protected latest kickoff already supplies the task. Otherwise the
        // board owns it, so the optional history budget cannot drop it.
        claimKickoff(text) {
          if (first?.type !== 'message' || first.content !== text) return false
          claimedId = first.id
          return first.id === lastInstruction?.recordId
        },
      } : { lastInstruction })
      return { content, earlier: content && claimedId ? earlier?.filter(item => item.recordId !== claimedId) : earlier }
    } catch {
      // A missing task record must not take the session's own summary with it.
      return { earlier }
    }
  }

  private async runInternal(start: UserInput | TurnRetryStart, signal?: AbortSignal, messageId?: string): Promise<AgentRunResult> {
    let usage = { ...EMPTY_TOKEN_USAGE }
    let lastForegroundResponseUsage: TokenUsage | undefined
    let pendingAssistantStreamContent = ''
    let pendingAssistantId: string | undefined
    this.pendingSubagentTranscriptUsage = { ...EMPTY_TOKEN_USAGE }
    const retrying = 'retryOf' in start
    let turnId: string
    let userMessage: ChatMessage & { type: 'message' }
    if (retrying) {
      ({ turnId, userMessage } = await this.recordTurnRetry(start.retryOf))
    } else {
      turnId = randomUUID()
      userMessage = await this.recordUserInput(start, turnId, {
        id: messageId ?? randomUUID(),
        ...(this.activeRunOverrides?.displayInput ? { displayContent: this.activeRunOverrides.displayInput } : {}),
        ...(this.activeRunOverrides?.sourceQueuedMessageId
          ? { sourceQueuedMessageId: this.activeRunOverrides.sourceQueuedMessageId }
          : {}),
      })
    }
    // A turn woken by notifications alone carries on the request before it;
    // messages steered in mid-turn amend this one.
    if (!isSystemReminderBlock(userMessage.content)) this.options.toolContext.requestTurnId = turnId
    try {
      // A retry's prompt was already submitted; its hooks ran then.
      if (!retrying) await this.runUserPromptSubmitHooks(userMessageInput(userMessage), turnId, signal)
      const maxTurns = this.options.maxTurns
      const tokenBudget = this.options.tokenBudget
      const tokenWarnThreshold = this.options.tokenWarningThreshold ?? 0.8
      const cacheSource = this.options.cacheSource
        ?? agentCacheSource(this.options.toolContext.sessionId, this.dataRoot())

      let lastRequestId: string | undefined
      let maxOutputTokensOverride: number | undefined = this.options.maxOutputTokens
      let maxOutputTokensRecoveryCount = 0
      const responseSegments: string[] = []
      let lastAssistantContent = ''
      const resetModelRequestState = (modelChanged = true) => {
        lastRequestId = undefined
        // A model switch also invalidates the usage baseline: the previous
        // response's cost described a request shaped for the previous model
        // — its image-token strategy included (design §11.2) — so the next
        // estimate must be recomputed from the records. An image-state move on
        // the same model keeps it: omitting images only shrinks the request,
        // and new images sit in the pending records the estimate adds on.
        if (modelChanged) this.responseBaseline = undefined
        maxOutputTokensOverride = this.options.maxOutputTokens
        maxOutputTokensRecoveryCount = 0
      }

      // A provider fallback retries the same submission, including any steering.
      const pendingUserInputIds = [userMessage.id]
      for (let iteration = 0; maxTurns === undefined || iteration < maxTurns; iteration++) {
        // Check abort signal at the start of each iteration
        if (signal?.aborted) {
          throw new DOMException('The operation was aborted.', 'AbortError')
        }
        const pendingUserMessages = this.options.consumePendingUserMessages?.(iteration > 0) ?? []
        for (const message of pendingUserMessages) {
          await this.appendRecord({
            type: 'message',
            id: randomUUID(),
            role: 'user',
            content: message,
            turnId,
            createdAt: new Date().toISOString(),
          })
        }
        await this.takeCoordinationUpdate(turnId)
        await this.takeMemoryUpdate(turnId, pendingUserInputIds[0])
        pendingUserInputIds.push(...await this.takeSteerMessages(turnId, signal))
        const pendingInputId = pendingUserInputIds[0]
        await this.options.planModeManager?.beforeTurn()
        if (this.syncRoleModel(cacheSource)) {
          resetModelRequestState()
        }
        const preparedRecords = await this.loadPreparedRecords(turnId, userMessage.id, signal)
        if (this.consumeImageRequestStateChanged()) resetModelRequestState(false)
        const imageTokenStrategy = resolveImageTokenStrategy(this.activeModel.providerName)
        const interruptionContext = await this.consumeTurnInterruptionContext(preparedRecords, userMessage.content)
        const progressive = applyProgressiveCompaction({
          records: preparedRecords,
          system: this.options.system,
          contextManagement: this.activeContextManagement,
          lastResponseTokenCount: this.responseBaseline?.tokens,
          lastResponseRecordCount: this.responseBaseline?.recordCount,
          lastResponseRecordId: this.responseBaseline?.recordId,
          imageTokenStrategy,
          now: new Date(),
          trimState: this.trimState,
          turnId,
        })
        await this.appendPendingTrimRecords()
        let recordsBeforeCompact = progressive.records
        const compactResult = await this.runCompaction(autoCompactIfNeeded, recordsBeforeCompact, turnId, userMessage.id, cacheSource, {
          pendingInputId,
          lastResponseTokenCount: progressive.lastResponseTokenCount,
          lastResponseRecordCount: this.responseBaseline?.recordCount,
          lastResponseRecordId: this.responseBaseline?.recordId,
          ...(iteration === 0 && this.activeRunOverrides?.compactBeforeSend === true ? { force: true } : {}),
        }, signal)
        usage = addTokenUsage(usage, compactResult.usage)
        logDiagnostics([{
          code: 'context_compacted',
          severity: 'info',
          // postTokens counts summary text, not the whole rebuilt window.
          message: compactResult.compacted
            ? `compacted model=${this.activeModel.model} pre=${compactResult.metrics?.preTokens ?? '?'} summary=${compactResult.metrics?.postTokens ?? '?'}`
            : `skipped model=${this.activeModel.model}`,
        }])
        if (compactResult.compacted) {
          recordsBeforeCompact = await this.loadPreparedRecords(turnId, userMessage.id, signal)
        }

      if (this.retryPrimaryIfReady(cacheSource)) {
        resetModelRequestState()
        if (this.syncRoleModel(cacheSource)) {
          resetModelRequestState()
        }
        recordsBeforeCompact = await this.loadPreparedRecords(turnId, userMessage.id, signal)
        if (this.consumeImageRequestStateChanged()) resetModelRequestState(false)
      }

      let records = await this.materializePostCompactRestore(recordsBeforeCompact)
      // Built once here and reused if a compaction has to run before this send:
      // the tail is where the one-shot plan attachment and the turn's
      // interruption note live, and a request that never went out must not
      // spend them twice.
      let tailContext: string[] | undefined
      const transientUserContext = () => tailContext ??=
        [this.options.planModeManager?.getActivePlanAttachment(), interruptionContext]
          .filter((item): item is string => Boolean(item))
      const firstSubmission = !retrying && pendingInputId === userMessage.id
        && !records.some(record => record.type === 'responses_context' && record.userMessageId === userMessage.id)
      let built = await this.buildModelRequest(records, turnId, userMessage.id, cacheSource, {
        firstSubmission,
        pendingUserInputIds,
        includeUserContext: true,
        permissionMode: this.options.permissionMode?.(),
        transientUserContext,
      })
      const needsFullRequestCompact = built.selection.overflowTokens > 0
        || built.selection.trimmed.count > 0
        || (this.responseBaseline === undefined && built.inputTokens >= getAutoCompactThreshold(this.activeContextManagement))
      if (needsFullRequestCompact && !compactResult.compacted && !compactResult.attempted) {
        const overflowCompact = await this.runCompaction(autoCompactIfNeeded, recordsBeforeCompact, turnId, userMessage.id, cacheSource, {
          pendingInputId,
          fixedOverheadTokens: built.overhead.total,
          lastResponseTokenCount: progressive.lastResponseTokenCount,
          lastResponseRecordCount: this.responseBaseline?.recordCount,
          lastResponseRecordId: this.responseBaseline?.recordId,
          force: true,
        }, signal)
        usage = addTokenUsage(usage, overflowCompact.usage)
        if (overflowCompact.compacted) {
          records = await this.materializePostCompactRestore(await this.loadPreparedRecords(turnId, userMessage.id, signal))
          built = await this.buildModelRequest(records, turnId, userMessage.id, cacheSource, {
            firstSubmission,
            pendingUserInputIds,
            includeUserContext: true,
            permissionMode: this.options.permissionMode?.(),
            transientUserContext,
          })
        }
      }
      const effectiveContextWindow = getEffectiveContextWindowSize(this.activeContextManagement)
      if (built.overhead.total >= effectiveContextWindow) {
        // The system prompt, instruction files and tool schemas alone exhaust
        // the window: compaction only shrinks history, so say so instead of
        // sending a request stripped of the work it was asked to do.
        throw new ContextOverflowError(built.selection, effectiveContextWindow, built.overhead.total)
      }
      if (built.selection.overflowTokens > 0) {
        throw new ContextOverflowError(built.selection, this.getContextBudget().usableContextWindow)
      }
      if (built.selection.trimmed.count > 0) {
        this.options.onStreamEvent?.({
          type: 'context_trim_notice',
          message: `完整上下文超过当前模型的容量，压缩未能保留全部内容；本次请求省略了 ${built.selection.trimmed.count} 条历史或附加内容。`,
          trimmedCount: built.selection.trimmed.count,
        })
      }
      if (built.contextUpdate) {
        await this.appendRecord(built.contextUpdate)
        records = [...records, built.contextUpdate]
      }
      const baseRequest = built.request
      const requestRecordCount = records.length
      // Compaction invalidates the previous count, not the answer to the
      // rebuilt request. A trimmed request did not send the full local plan.
      const canReuseResponseTokenEstimate = built.selection.trimmed.count === 0
      if (records[0]?.type === 'compact_boundary' && process.env.HANEKAWA_DEBUG_PROVIDER === '1') {
        this.logRebuiltWindow(records[0], built.selection, built.overhead, built.reads.savings)
      }
      pendingAssistantStreamContent = ''
      pendingAssistantId = undefined

      const modelRequest: ModelRequest = {
        ...baseRequest,
        maxOutputTokens: maxOutputTokensOverride,
        previousRequestId: lastRequestId,
        retry: { signal },
        onTextDelta: (delta: string) => {
          pendingAssistantStreamContent += delta
        },
        onStreamEvent: (event: ModelStreamEvent) => {
          // A retry replaces the earlier attempt. Quotes from a discarded
          // stream must never resolve to the replacement answer.
          if (event.type === 'request_start') {
            pendingAssistantStreamContent = ''
            pendingAssistantId = undefined
          }
          if (event.type === 'text_delta' && !pendingAssistantId) {
            pendingAssistantId = randomUUID()
            event = { ...event, messageId: pendingAssistantId }
          }
          this.options.onStreamEvent?.(event)
        },
      }

      let response
      const modelStartedAt = Date.now()
      const generation = ++this.sidechatGeneration
      const stable = stableRequest(modelRequest)
      const position = requestPosition(records, this.recordsCache ?? [], this.usesResponsesContext)
      this.sidechatView = {
        ...stable, ...position, sessionId: this.options.toolContext.sessionId,
        source: this.sidechatSource(), state: 'pending', generation, lastRecordId: position.requestRecordId,
        stableInputCount: stable.contextItems.length, trimmed: built.selection.trimmed.count > 0,
      }
      modelRequest.onResponseSource = responseSource => {
        const view = this.sidechatView
        if (view?.generation === generation && view.state === 'pending') {
          this.sidechatView = { ...view, source: { ...view.source, responseSource } }
        }
      }
      try {
        response = (await requestModel(this.activeModel.provider, modelRequest, (spend, model, meta) => {
          usage = addTokenUsage(usage, spend)
          this.recordRequestUsage('foreground', spend, model, records.at(-1)?.id, meta)
        })).response
        if (new Set(response.toolCalls.map(call => call.id)).size !== response.toolCalls.length) {
          throw new Error('Duplicate tool call ID in model response.')
        }
        if (this.sidechatView?.generation === generation) {
          this.sidechatView = response.stopReason === 'max_tokens' && maxOutputTokensOverride === undefined
            ? undefined : { ...this.sidechatView, state: 'confirmed' }
        }
        built.reads.confirm()
        pendingAssistantStreamContent = ''
      } catch (error) {
        if (this.sidechatView?.generation === generation) this.sidechatView = undefined
        if (error instanceof FallbackTriggeredError && this.activateFallback(cacheSource)) {
          pendingAssistantStreamContent = ''
          resetModelRequestState()
          continue
        }
        throw error
      }

      lastForegroundResponseUsage = response.usage
      await this.emitTurnMetric(modelStartedAt, response.usage ?? EMPTY_TOKEN_USAGE, response.toolCalls.length)
      pendingUserInputIds.length = 0
      this.pendingMemory = undefined
      const assistantMessage: ChatMessage & { type: 'message' } = {
        type: 'message',
        id: pendingAssistantId ?? randomUUID(),
        role: 'assistant',
        content: response.content,
        completesStepWithoutTools: response.toolCalls.length === 0,
        ...(response.toolCalls.length ? { toolCallIds: response.toolCalls.map(call => call.id) } : {}),
        turnId,
        createdAt: new Date().toISOString(),
        model: this.activeModel.model,
        ...(response.reasoningContent ? { reasoningContent: response.reasoningContent } : {}),
        ...(response.thinkingBlocks && response.thinkingBlocks.length > 0
          ? { thinkingBlocks: response.thinkingBlocks, ...(response.thinkingSource ? { thinkingSource: response.thinkingSource } : {}) }
          : {}),
        ...(response.reasoningDetails?.length ? { reasoningDetails: response.reasoningDetails } : {}),
        ...(response.responseSource ? { responseSource: response.responseSource } : {}),
        ...(response.responseItems?.length ? { responseItems: response.responseItems } : {}),
      }
      const responseTokens = canReuseResponseTokenEstimate ? requestTokenCountFromUsage(response.usage) : undefined
      this.responseBaseline = responseTokens === undefined
        ? undefined
        : {
            // Plan against full Read results in case a later cut removes an anchor.
            tokens: responseTokens + built.reads.savings,
            // The provider counts this request plus the answer it produced; the
            // local estimate of the same pair has to sit beside it, or the next
            // plan cannot tell how much of its estimate is drift.
            localEstimate: built.inputTokens + countMessageTokens(assistantMessage, imageTokenStrategy),
            fixedOverhead: built.overhead.total,
            recordCount: requestRecordCount,
            recordId: records.at(-1)?.id,
          }
      lastRequestId = response.requestId
      if (response.cacheStall) {
        await this.emitMetric({ event: 'cache_stall', model: this.activeModel.model, ...response.cacheStall })
      }
      if (response.cacheBreak) {
        await this.emitMetric({
          event: 'cache_break',
          source: response.cacheBreak.source,
          reasons: response.cacheBreak.reasons,
          drop_tokens: response.cacheBreak.tokenDrop,
        })
      }

      if (response.usage) {
        // Cache-break detection itself is owned by anthropicProvider via
        // checkResponseForCacheBreak (cause-aware). Loop only emits the
        // hit-rate summary for debug visibility on every provider.
        if (process.env.HANEKAWA_DEBUG_PROVIDER === '1') {
          console.error(`[hanekawa][cache] ${formatCacheHitRate(response.usage)}`)
        }
      }

      // max_output_tokens escalation: retry with higher limit
      if (response.stopReason === 'max_tokens') {
        if (maxOutputTokensOverride === undefined) {
          // This response never joins the records, so the count that includes
          // it describes a request shape the next build will not have.
          this.responseBaseline = undefined
          maxOutputTokensOverride = ESCALATED_MAX_TOKENS
          continue
        }

        await this.appendRecord(assistantMessage)
        const maxTokensContent = appendResponseSegment(responseSegments, response.content)
        if (maxOutputTokensRecoveryCount < MAX_RECOVERY_COUNT) {
          await this.appendRecord({
            type: 'message',
            id: randomUUID(),
            role: 'user',
            content: buildMaxTokensContinuationReminder(this.options.toolContext.taskState),
            turnId,
            createdAt: new Date().toISOString(),
          })
          maxOutputTokensRecoveryCount++
          continue
        }

        const finished = await this.finishTurn({
          content: maxTokensContent,
          usage,
          turnId,
          signal,
          stopReason: 'max_tokens',
          truncated: true,
          segments: [...responseSegments],
          statusUsage: lastForegroundResponseUsage,
        })
        if (finished.continueLoop) continue
        return finished.result
      }

      const responseContent = combineResponseSegments(responseSegments, response.content)
      lastAssistantContent = responseContent

      // Token budget check
      const cumulativeTokens = requestTokenCountFromUsage(usage) ?? 0
      if (tokenBudget && cumulativeTokens > tokenBudget) {
        const finished = await this.finishTurn({
          content: `${responseContent}\n\n[Token budget exceeded: ${cumulativeTokens} > ${tokenBudget}]`,
          usage,
          turnId,
          signal,
          segments: segmentsWithFinalResponse(responseSegments, response.content),
          statusUsage: lastForegroundResponseUsage,
        })
        if (finished.continueLoop) continue
        return finished.result
      }

      // Token warning
      if (
        tokenBudget &&
        cumulativeTokens > tokenBudget * tokenWarnThreshold &&
        response.toolCalls.length > 0
      ) {
        const pct = Math.round((cumulativeTokens / tokenBudget) * 100)
        await this.appendRecord({
          type: 'message',
          id: randomUUID(),
          role: 'user',
          content: wrapInSystemReminder(`Token budget at ${pct}%. Finish the current task and stop using tools.`),
          turnId,
          createdAt: new Date().toISOString(),
        })
      }

      if (response.toolCalls.length === 0) {
        await this.appendRecord(assistantMessage)
        const finished = await this.finishTurn({
          content: responseContent,
          usage,
          turnId,
          signal,
          segments: segmentsWithFinalResponse(responseSegments, response.content),
          statusUsage: lastForegroundResponseUsage,
        })
        if (finished.continueLoop) continue
        return finished.result
      }

      await this.appendRecord(assistantMessage)

      // Check abort signal before executing tools
      if (signal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError')
      }

      const toolResults = await this.runToolCallsInOrder(response.toolCalls, assistantMessage.id, signal, turnId)
      this.options.planModeManager?.noteToolUseTurn()
      usage = addTokenUsage(usage, this.drainSubagentTranscriptUsage())

      if (toolResults.length > 0 && toolResults.every((r) => !r.ok)) {
        await this.appendRecord({
          type: 'message',
          id: randomUUID(),
          role: 'user',
          content: wrapInSystemReminder('All tool calls in the previous turn failed. Review the errors above and decide how to proceed — try a different approach, ask the user for help, or report the failures.'),
          turnId,
          createdAt: new Date().toISOString(),
        })
      }

      const taskReminder = this.noteTaskToolStep(response.toolCalls)
      if (taskReminder) {
        await this.appendRecord({
          type: 'message',
          id: randomUUID(),
          role: 'user',
          content: taskReminder,
          turnId,
          createdAt: new Date().toISOString(),
        })
      }
      }

      // Only reachable with an explicit maxTurns; without one the loop above
      // never falls through.
      if (maxTurns !== undefined && this.options.maxTurnsExceededBehavior === 'partial') {
        const content = buildMaxTurnsExceededContent(lastAssistantContent, maxTurns)
        const finished = await this.finishTurn({
          content,
          usage,
          turnId,
          signal,
          stopReason: 'max_turns',
          truncated: true,
          segments: content ? [content] : undefined,
          statusUsage: lastForegroundResponseUsage,
        })
        if (!finished.continueLoop) return finished.result
        return finishResult({
          content,
          usage,
          stopReason: 'max_turns',
          truncated: true,
          segments: content ? [content] : undefined,
          statusUsage: lastForegroundResponseUsage,
        })
      }

      throw new Error('Agent loop exceeded maximum tool iterations')
    } catch (error) {
      if (isAbortError(error) && isUserCancelAbort(signal)) {
        await this.appendPartialAssistantMessage(pendingAssistantStreamContent, turnId, pendingAssistantId)
        pendingAssistantStreamContent = ''
        await this.appendTurnInterruption(userMessage, turnId)
      }
      throw error
    }
  }

  /** Counts tool-calling responses since the last task tool call; due every `TASK_REMINDER_STEPS` while tasks remain open. */
  private noteTaskToolStep(toolCalls: readonly ToolCall[]): string | undefined {
    if (toolCalls.some((call) => TASK_TOOL_NAMES.has(call.name))) {
      this.stepsSinceTaskTool = 0
      return undefined
    }
    if (++this.stepsSinceTaskTool < TASK_REMINDER_STEPS) return undefined
    this.stepsSinceTaskTool = 0
    return buildTaskReminder(this.options.toolContext.taskState)
  }

  private async consumeTurnInterruptionContext(records: readonly SessionRecord[], userInput: string): Promise<string | undefined> {
    const interruption = [...records]
      .reverse()
      .find((record) => record.type === 'turn_interruption' && record.recoverable && !record.consumedAt)
    if (!interruption || interruption.type !== 'turn_interruption') return undefined

    const intent = classifyInterruptionIntent(userInput)
    await this.consumeTurnInterruption(interruption.id)

    const remaining = interruption.remainingTasks.length > 0
      ? interruption.remainingTasks.map((task) => `- #${task.id} [${task.status}] ${task.subject}`).join('\n')
      : '- No tracked remaining tasks.'

    if (intent === 'continue') {
      return wrapInSystemReminder([
        'The previous turn was interrupted by the user and is now being resumed. Continue from where you left off, but do not blindly repeat tool calls that already completed.',
        `Interrupted prompt:\n${interruption.prompt}`,
        `Remaining tracked tasks:\n${remaining}`,
        'Before doing more work, inspect or update TaskList so task status reflects the resumed state.',
      ].join('\n'))
    }

    if (intent === 'abandon') {
      return wrapInSystemReminder([
        'The previous interrupted turn has been abandoned by the user. Do not resume or replay it unless the user asks again.',
        `Previously remaining tracked tasks:\n${remaining}`,
      ].join('\n'))
    }

    return wrapInSystemReminder([
      'There is an interrupted prior turn, but the user has provided a new request. Do not automatically replay the interrupted prompt.',
      `Interrupted prompt:\n${interruption.prompt}`,
      `Previously remaining tracked tasks:\n${remaining}`,
      'Treat those tasks as context only; follow the latest user request.',
    ].join('\n'))
  }

  private async consumeTurnInterruption(recordId: string): Promise<void> {
    try {
      await this.options.recordStream.update?.(recordId, (record) => {
        if (record.type !== 'turn_interruption') return record
        return {
          ...record,
          recoverable: false,
          consumedAt: new Date().toISOString(),
        }
      })
      this.recordsCache = this.recordsCache?.map((record) => {
        if (record.type !== 'turn_interruption' || record.id !== recordId) return record
        return {
          ...record,
          recoverable: false,
          consumedAt: new Date().toISOString(),
        }
      })
    } catch (error) {
      if (process.env.HANEKAWA_DEBUG_PROVIDER === '1') {
        console.error(`[hanekawa][interrupt] failed to consume interruption ${recordId}:`, error)
      }
    }
  }

  private async appendTurnInterruption(userMessage: ChatMessage & { type: 'message' }, turnId: string): Promise<void> {
    if (this.recordsCache?.some((record) => record.type === 'turn_interruption' && record.turnId === turnId)) return
    await this.appendRecord({
      id: randomUUID(),
      type: 'turn_interruption',
      turnId,
      userMessageId: userMessage.id,
      prompt: userMessage.content,
      ...(userMessage.images && userMessage.images.length > 0 ? { images: userMessage.images } : {}),
      remainingTasks: remainingTasksFromState(this.options.toolContext.taskState),
      recoverable: true,
      createdAt: new Date().toISOString(),
    })
  }

  private async appendPartialAssistantMessage(content: string, turnId: string, messageId?: string): Promise<void> {
    if (content.trim().length === 0) return
    await this.appendRecord({
      type: 'message',
      id: messageId ?? randomUUID(),
      role: 'assistant',
      interruptedStream: true,
      content,
      turnId,
      createdAt: new Date().toISOString(),
      model: this.activeModel.model,
    })
  }

  /**
   * Run a single tool call out-of-band. By default the call is fully isolated
   * from the main loop: it gets its own in-memory record stream (so tool_use,
   * tool_approval, and tool_result records do not pollute the main session's
   * persisted JSONL or the records cache), and a forked toolContext (so
   * mutable state — readFiles, readFileState, invokedSkills, taskState — is
   * not shared with the main loop's pending or future run()).
   *
   * Calls are serialized against run() and other runTool() invocations via
   * the loop's in-flight gate. If a concurrent run() is in progress, this
   * call waits for it to finish before executing.
   *
   * Use this for diagnostic dispatch that should leave no trace in the main
   * conversation. Pass `recordStream` and/or `toolContext`
   * explicitly only if you actually want the call to participate in the main
   * session — e.g. tests asserting record persistence.
   */
  async runTool(call: ToolCall, options?: RunToolOptions): Promise<ToolResultRecord> {
    if (options?.signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError')
    }
    return this.enqueue(() => this.runToolInternal(call, options))
  }

  private async runToolInternal(call: ToolCall, options?: RunToolOptions): Promise<ToolResultRecord> {
    if (options?.signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError')
    }

    const recordStream: RecordStream = options?.recordStream ?? new MemoryRecordStream()
    const toolContext = options?.toolContext ?? this.forkToolContext()
    const turnId = options?.turnId ?? randomUUID()

    const isolatedRunner = this.options.toolRunner.fork({
      onRecord: async (record) => {
        await recordStream.append(record)
      },
    })

    return isolatedRunner.run(call, toolContext, options?.signal, turnId)
  }

  /**
   * Produce a shallow-but-collection-cloned copy of the configured
   * toolContext. Sets and Maps are duplicated so mutations performed by an
   * out-of-band tool call do not leak back into the main loop's view of
   * which files have been read, what skills have been invoked, or the
   * current task list. The returned context omits transient fields
   * (abortSignal, appendRecord) which the ToolRunner installs per-call.
   */
  /** Key for project data dirs (spill, diagnostics): the project, not a worktree. */
  private dataRoot(): string {
    return this.options.toolContext.projectDir ?? this.options.toolContext.cwd
  }

  private forkToolContext(): ToolContext {
    const source = this.options.toolContext
    const fork: ToolContext = {
      cwd: source.cwd,
      ...(source.projectDir ? { projectDir: source.projectDir } : {}),
      sessionId: source.sessionId,
      readFiles: new Set(source.readFiles),
    }
    if (source.readFileState) {
      // Read refreshes the entry timestamp in place on a page-cache hit.
      fork.readFileState = new Map(Array.from(source.readFileState, ([file, state]) => [file, { ...state }]))
    }
    if (source.invokedSkills) fork.invokedSkills = new Map(source.invokedSkills)
    if (source.taskState) fork.taskState = new Map(source.taskState)
    if (source.planModeBridge) fork.planModeBridge = source.planModeBridge
    if (source.askUserQuestionBridge) fork.askUserQuestionBridge = source.askUserQuestionBridge
    if (source.imageAttachments) fork.imageAttachments = source.imageAttachments
    // Configuration is account-level, not session state: a forked call reaches
    // the same owning config the original context did.
    if (source.modelConfig) fork.modelConfig = source.modelConfig
    return fork
  }

  /**
   * Funnel run() and runTool() through a single in-flight slot. New work
   * waits for any prior work to settle (success or failure) before starting,
   * which guarantees neither helper races on shared state. The slot is
   * cleared in finally regardless of outcome.
   */
  private async enqueue<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.inFlight
    const current = (previous ?? Promise.resolve()).catch(() => {}).then(work)
    this.inFlight = current
    try {
      return await current
    } finally {
      if (this.inFlight === current) {
        this.inFlight = null
      }
    }
  }

  /**
   * Load bytes after compaction and request limits. Missing current files
   * block the request, while missing history gets a file-missing placeholder. That substitution is a pure projection over
   * this request's record copies; JSONL and the records cache keep their refs.
   */
  private async prepareRequestImages(
    records: SessionRecord[],
    currentTurnId: string,
    currentUserMessageId: string,
  ): Promise<{
    records: SessionRecord[]
    imageBytes?: Map<string, RequestImageBytes>
  }> {
    const unchanged = { records }
    const bearing: Array<SessionRecord & { images: ImageAttachmentRef[] }> = []
    const refs = new Map<string, { ref: ImageAttachmentRef; currentTurn: boolean }>()
    for (const record of records) {
      if (record.type !== 'message' && record.type !== 'tool_result') continue
      if (!record.images || record.images.length === 0) continue
      const currentTurn = recordIsCurrentTurn(record, currentTurnId, currentUserMessageId)
      bearing.push(record as SessionRecord & { images: ImageAttachmentRef[] })
      for (const ref of record.images) {
        const prior = refs.get(ref.id)
        refs.set(ref.id, { ref, currentTurn: (prior?.currentTurn ?? false) || currentTurn })
      }
    }
    if (refs.size === 0) return unchanged
    const loader = this.options.attachmentBytes
    if (!loader) return unchanged

    const loaded = await Promise.all([...refs.values()].map(async ({ ref }) => {
      const result = await loader.readSendBytes(ref)
      return { ref, result }
    }))
    const imageBytes = new Map<string, RequestImageBytes>()
    const missingIds = new Set<string>()
    for (const { ref, result } of loaded) {
      if (result.ok) imageBytes.set(ref.id, result.value)
      else missingIds.add(ref.id)
    }
    if (missingIds.size === 0) return { ...unchanged, imageBytes }

    const missingCurrent = [...refs.values()]
      .filter((entry) => entry.currentTurn && missingIds.has(entry.ref.id))
      .map((entry) => entry.ref)
    if (missingCurrent.length > 0) {
      const plural = missingCurrent.length === 1 ? '' : 's'
      throw new TurnImageBlockError(
        'file-missing',
        missingCurrent,
        `${missingCurrent.length} image${plural} referenced by this turn ${missingCurrent.length === 1 ? 'is' : 'are'} no longer available `
          + `in the session's attachment store (${missingCurrent.map((ref) => ref.name).join(', ')}). `
          + `The turn was stopped before this request was sent; re-attach the image${plural} and resend.`,
      )
    }

    if (process.env.HANEKAWA_DEBUG_PROVIDER === '1') {
      console.error(
        `[hanekawa][image-send] ${missingIds.size} historical image${missingIds.size === 1 ? '' : 's'} `
          + `could not be loaded and will be sent as file-missing placeholders`,
      )
    }

    // Pure projection, the same shape mediaStrip's omissions take: every
    // occurrence of an unloadable historical ref keeps its slot as text.
    const projectionsByRecordId = new Map<
      string,
      { rest: SessionRecord; keptImages: ImageAttachmentRef[]; blocks: string[] }
    >()
    for (const record of bearing) {
      const missingRefs = record.images.filter((ref) => missingIds.has(ref.id))
      if (missingRefs.length === 0) continue
      const keptImages = record.images.filter((ref) => !missingIds.has(ref.id))
      const { images: _images, ...rest } = record
      projectionsByRecordId.set(record.id, {
        rest,
        keptImages,
        blocks: missingRefs.map((ref) => formatMissingHistoricalImagePlaceholder(ref)),
      })
    }
    const applyProjection = (source: SessionRecord[]): SessionRecord[] => source.map((record) => {
      const projection = projectionsByRecordId.get(record.id)
      if (!projection) return record
      // Only message/tool_result records reach this map entry; the cast keeps
      // the destructure honest for the union TS cannot narrow here.
      const rest = projection.rest as SessionRecord & { content: string }
      return {
        ...rest,
        ...(projection.keptImages.length > 0 ? { images: projection.keptImages } : {}),
        content: appendPlaceholderBlocks(rest.content, projection.blocks),
      } as SessionRecord
    })
    return {
      records: applyProjection(records),
      imageBytes,
    }
  }

  /**
   * Straight to the stream: a trim record is request-prep bookkeeping, not
   * transcript content, so it stays out of the records cache and the UI.
   */
  private async appendPendingTrimRecords(): Promise<void> {
    for (const record of this.trimState?.takePendingRecords() ?? []) {
      await this.options.recordStream.append(record)
    }
  }

  private async loadPreparedRecords(turnId: string, userMessageId: string | undefined, signal?: AbortSignal): Promise<SessionRecord[]> {
    const loaded = await this.loadRecordsOnce()
    const imageTokenStrategy = resolveImageTokenStrategy(this.activeModel.providerName)
    // Built from the log the first time through, before this turn's results
    // exist: everything already there was already sent, so it freezes as-is.
    this.trimState ??= ToolResultTrimState.fromRecords(loaded.records)
    const prepared = prepareRecordsForRequestWithDiagnostics(
      loaded.records,
      this.activeContextManagement,
      new Date(),
      {
        responsesContext: this.usesResponsesContext,
        repairToolPairing: !this.recordsCacheHasCleanToolProtocol,
        imageTokenStrategy,
        trimState: this.trimState,
        spillDir: getToolResultSpillDir(this.dataRoot(), this.options.toolContext.sessionId),
        ...(turnId ? { turnId } : {}),
      },
    )
    await this.appendPendingTrimRecords()
    if (!prepared.diagnostics.some((diagnostic) => diagnostic.code === 'tool_protocol_repaired')) {
      this.recordsCacheHasCleanToolProtocol = true
    }
    logDiagnostics([...loaded.diagnostics, ...prepared.diagnostics])
    // A standalone manual summary needs no authorization from the foreground account.
    if (userMessageId !== undefined || this.compactSharesPrefix()) {
      const { provider, model } = this.activeModel
      prepared.records = await projectReasoningReplay(prepared.records, provider, model, signal)
    }
    const stripped = stripExcessMediaItems(prepared.records, {
      currentTurnId: turnId,
      ...(userMessageId ? { currentUserMessageId: userMessageId } : {}),
      maxMediaItems: resolveMaxMediaItems(this.activeModel.provider.maxImagesPerRequest?.()),
    })
    // The request-size budget (design §11.1 step 3, the volume half the count
    // cap above does not see): the body limit minus the estimated text bytes
    // is what the images may serialize into, and the oldest history leaves the
    // request first when they would not fit. Metadata-only estimate — the
    // bytes of whatever survives load in step 5, and the provider's final
    // check measures the real serialized body.
    const byteStripped = this.stripExcessImageBytesForRequest(stripped.records, turnId, userMessageId)
    if (
      process.env.HANEKAWA_DEBUG_PROVIDER === '1'
      && (stripped.keptImageCount + stripped.omittedImages.length > 0
        || byteStripped.omittedImages.length > 0)
    ) {
      console.error(
        `[hanekawa][image-tokens] strategy=${describeImageTokenStrategy(imageTokenStrategy)}, `
        + `kept=${stripped.keptImageCount}, omitted=${stripped.omittedImages.length}, cap=${stripped.maxMediaItems}`
        + (byteStripped.omittedImages.length > 0
          ? `, bytesOmitted=${byteStripped.omittedImages.length}, byteBudget=${byteStripped.maxImageRequestBytes}`
          : ''),
      )
    }
    this.noteMediaStrip(stripped)
    this.noteImageByteStrip(byteStripped)
    return byteStripped.records
  }

  /**
   * The byte-budget pass for one request build. Image-free records return
   * untouched without paying for the text estimate — the common case pays
   * nothing.
   */
  private stripExcessImageBytesForRequest(
    records: SessionRecord[],
    turnId?: string,
    userMessageId?: string,
  ): ImageByteStripResult {
    const carriesImages = records.some(
      (record) => (record.type === 'message' || record.type === 'tool_result')
        && record.images !== undefined && record.images.length > 0,
    )
    if (!carriesImages) {
      return { records, omittedImages: [], keptImageBytes: 0, maxImageRequestBytes: 0, signature: 'no-images' }
    }
    const maxRequestBodyBytes = resolveMaxRequestBodyBytes(this.activeModel.provider.maxRequestBodyBytes?.())
    const selection = this.toolsForRequest(records)
    const textBytes = estimateRequestTextBytes(records, {
      system: this.options.system,
      tools: selection.declared,
    }) + Buffer.byteLength(selection.announcement ?? '')
    return stripExcessImageBytes(records, {
      ...(turnId ? { currentTurnId: turnId } : {}),
      ...(userMessageId ? { currentUserMessageId: userMessageId } : {}),
      maxImageRequestBytes: Math.max(
        0,
        maxRequestBodyBytes - textBytes - requestContextReserveBytes(maxRequestBodyBytes),
      ),
    })
  }

  // A changed image set invalidates the previous token estimate even without a notice.
  private noteMediaStrip(strip: MediaStripResult): void {
    if (strip.signature === this.lastMediaStripSignature) return
    if (this.lastMediaStripSignature !== undefined) this.imageRequestStateChanged = true
    this.lastMediaStripSignature = strip.signature
    if (strip.omittedImages.length === 0) return
    this.options.onStreamEvent?.({
      type: 'media_limit_notice',
      message: formatMediaStripNotice(strip.omittedImages.length, strip.maxMediaItems),
      omittedImageCount: strip.omittedImages.length,
      maxImages: strip.maxMediaItems,
    })
  }

  private noteImageByteStrip(strip: ImageByteStripResult): void {
    if (strip.signature === this.lastImageByteStripSignature) return
    if (this.lastImageByteStripSignature !== undefined) this.imageRequestStateChanged = true
    this.lastImageByteStripSignature = strip.signature
    if (strip.omittedImages.length === 0) return
    this.options.onStreamEvent?.({
      type: 'request_size_notice',
      message: formatImageByteStripNotice(strip.omittedImages.length, strip.maxImageRequestBytes),
      omittedImageCount: strip.omittedImages.length,
      maxImageRequestBytes: strip.maxImageRequestBytes,
    })
  }

  private consumeImageRequestStateChanged(): boolean {
    if (!this.imageRequestStateChanged) return false
    this.imageRequestStateChanged = false
    return true
  }

  private async loadRecordsOnce(): Promise<{ records: SessionRecord[]; diagnostics: RuntimeDiagnostic[] }> {
    if (this.recordsCache) {
      return { records: this.recordsCache, diagnostics: [] }
    }

    const loaded = this.options.recordStream.loadWithDiagnostics
      ? await this.options.recordStream.loadWithDiagnostics()
      : { records: await this.options.recordStream.load(), diagnostics: [] }
    this.recordsCache = [...loaded.records]
    this.recordsCacheHasCleanToolProtocol = false
    return { records: this.recordsCache, diagnostics: loaded.diagnostics }
  }

  private async appendRecord(record: SessionRecord): Promise<void> {
    await this.options.recordStream.append(record)
    this.noteRecordAppended(record)
    this.options.onRecord?.(record)
  }

  /** The tools a request would declare now, and whether deferred ones are searched for. */
  private toolsForRequest(records: readonly SessionRecord[]) {
    return selectRequestTools({
      tools: this.currentTools,
      contextWindowSize: getContextWindowForModel(this.activeContextManagement),
      providerSupportsToolSearch: this.activeModel.provider.supportsClientToolSearch
        || this.activeModel.provider.supportsDynamicToolSearch?.() === true,
    }, records)
  }

  private get usesResponsesContext(): boolean {
    return this.activeModel.provider.name === 'openai-responses'
  }

  private fixedContextInput(selection: ReturnType<typeof selectRequestTools>) {
    const responsesContext = this.usesResponsesContext
    const env: EnvironmentInfo = {
      cwd: this.options.toolContext.cwd,
      platform: process.platform,
      // Asked of the Bash tool rather than guessed: on Windows it resolves Git
      // Bash before PowerShell, and this line is what the model writes syntax
      // for.
      shell: describeShell(),
      osVersion: osVersion(),
      isGitRepo: this.options.isGitRepo ?? false,
      model: this.activeModel.model,
    }
    return {
      tools: selection.declared,
      system: this.options.system,
      projectContext: this.options.projectContext,
      memoryIndex: this.options.memoryIndex,
      memoryPrompt: this.options.memoryPrompt,
      rolePrompt: this.options.rolePrompt,
      criticalSystemReminder: this.options.criticalSystemReminder,
      skills: this.options.skills,
      contextManagement: this.activeContextManagement,
      toolContext: this.options.toolContext,
      env,
      responsesContext,
      deferredAnnouncement: responsesContext ? undefined : selection.announcement,
      imageTokenStrategy: resolveImageTokenStrategy(this.activeModel.providerName),
    }
  }

  /**
   * What this iteration's request carries before its history — composed system,
   * instruction files and the tool schemas it declares — measured by the builder
   * that will send it, so compaction sizes history against the window the
   * request actually has left. Without a shared number the check counts the
   * bare system prompt and a long AGENTS.md or a wide toolset silently trims
   * history the compaction threshold never saw.
   */
  private async fixedRequestOverheadTokens(selection: ReturnType<typeof selectRequestTools>): Promise<number> {
    const built = await this.options.contextBuilder.build({
      records: [],
      ...this.fixedContextInput(selection),
      includeUserContext: false,
    })
    return built.overhead.total
  }

  /** The fixed parts of the request this loop would send after `records`, for the context breakdown. */
  async describeContextSources(records: readonly SessionRecord[]): Promise<ContextSources> {
    const selection = this.toolsForRequest(records)
    const context = this.fixedContextInput(selection)
    const built = await this.options.contextBuilder.build({
      records: [],
      ...context,
      includeUserContext: false,
    })
    return {
      system: [built.system, built.environmentContext].filter(Boolean).join('\n\n'),
      skillsSection: built.skillsSection,
      loadedTools: selection.declared,
      deferredTools: selection.deferred,
      deferredAnnouncement: context.deferredAnnouncement,
      responsesContext: context.responsesContext,
      instructions: built.messages.find((message) => message.id === INSTRUCTIONS_MESSAGE_ID)?.content,
    }
  }

  /**
   * The request this loop sends for `records` — system, tools and history built
   * exactly as the main path builds them, so a request that must share the
   * main conversation's cached prefix (a compaction) gets it byte for byte.
   * The caller adds the per-attempt fields: streaming, retry, output limit.
   */
  private async buildModelRequest(
    records: SessionRecord[],
    turnId: string,
    userMessageId: string,
    cacheSource: CacheBreakSource,
    tail: {
      includeUserContext: boolean
      firstSubmission?: boolean
      pendingUserInputIds?: readonly string[]
      permissionMode?: PermissionMode
      transientUserContext?: () => string[]
    },
  ): Promise<{
    request: ModelRequest
    contextUpdate?: Extract<SessionRecord, { type: 'responses_context' }>
    reads: ReturnType<ReadProjection['project']>
    selection: ContextSelectionPlan
    overhead: RequestOverhead
    inputTokens: number
  }> {
    // Final image-byte loading (design §11.1 step 5): after every projection,
    // cap, and compaction decision above, load the send-version bytes the
    // request will actually carry. Current-turn files that cannot be loaded
    // stop the request; unloadable history degrades to placeholders here.
    const imageSend = await this.prepareRequestImages(records, turnId, userMessageId)
    const selection = this.toolsForRequest(records)

    const context = {
      records: imageSend.records,
      ...this.fixedContextInput(selection),
      includeUserContext: tail.includeUserContext,
      permissionMode: tail.permissionMode,
      pendingUserInputIds: tail.pendingUserInputIds,
    }
    // Only the final selection is committed. An overflow rebuild may start a new window.
    const changes = context.responsesContext && tail.includeUserContext
      ? this.options.contextBuilder.responsesUpdate(context, selection.catalog)
      : undefined
    const contextUpdate = changes ? {
      type: 'responses_context' as const, id: randomUUID(), turnId, createdAt: new Date().toISOString(), ...changes,
      ...(tail.firstSubmission ? { userMessageId } : {}),
    } : undefined
    const built = await this.options.contextBuilder.build({
      ...context,
      records: contextUpdate ? [...context.records, contextUpdate] : context.records,
      transientUserContext: tail.transientUserContext?.() ?? [],
      ...(this.responseBaseline
        ? {
            usageBaseline: {
              tokens: this.responseBaseline.tokens,
              localEstimate: this.responseBaseline.localEstimate,
            },
          }
        : {}),
    })
    this.logContextBudget(built.selection)
    const reads = this.reads.project(built.contextItems, this.activeModel, this.options.toolContext.sessionId)

    const request: ModelRequest = {
      system: built.system,
      systemBlocks: built.systemBlocks,
      responsesDeveloperMessages: built.responsesDeveloperMessages,
      messages: built.messages,
      contextItems: reads.contextItems,
      tools: selection.declared,
      model: this.activeModel.model,
      promptCacheRetention: this.activeModel.promptCacheRetention,
      thinking: this.options.thinking,
      effort: this.currentEffort,
      cacheSource,
      cacheRuntime: this.options.cacheRuntime,
      promptCacheKey: this.options.toolContext.sessionId,
      turnId,
      hasDeferredTools: selection.enabled,
      allDeferredToolNames: selection.allDeferredToolNames,
      deferredAnnouncement: context.deferredAnnouncement,
      ...(imageSend.imageBytes ? { imageBytes: imageSend.imageBytes } : {}),
    }
    return {
      request,
      contextUpdate,
      reads,
      selection: built.selection,
      overhead: built.overhead,
      inputTokens: built.inputTokens,
    }
  }

  /**
   * What the budget kept, what it dropped, and what could not fit at all.
   *
   * The counts and the dropped records' ids — enough to explain a request the
   * model answered off-task — and nothing that would put session content, a
   * file body or a credential in the log.
   */
  private logContextBudget(selection: ContextSelectionPlan): void {
    const { count, ids } = selection.trimmed
    logDiagnostics([{
      code: 'context_budget',
      severity: 'info',
      message: [
        `model=${this.activeModel.model}`,
        `available=${selection.availableTokens}`,
        `pinned=${selection.pinnedTokens}`,
        `overflow=${selection.overflowTokens}`,
        `trimmed=${count}`,
        ...(ids.length > 0 ? [`dropped=${ids.join(',')}`] : []),
      ].join(' '),
    }])
  }

  /** Estimate the selected foreground window, not the pre-trim candidate or summary call. */
  private logRebuiltWindow(boundary: CompactBoundaryRecord, selection: ContextSelectionPlan, overhead: RequestOverhead, readSavings: number): void {
    const strategy = resolveImageTokenStrategy(this.activeModel.providerName)
    let total = overhead.total - readSavings
    let retained = 0
    let files = 0
    for (const item of selection.items) {
      const cost = countContextItemTokens(item, strategy)
      total += cost
      if (item.kind !== 'message') continue
      if (item.retainedInstruction || item.message.id === boundary.id + ':latest') retained += cost
      if (item.restoredFiles) files += cost
    }
    logDiagnostics([{
      code: 'compact_window',
      severity: 'info',
      message: `summary=${countTextTokens(boundary.summary)} retained=${retained} restored_files=${files} estimated_request=${total}`,
    }])
  }

  /**
   * One compaction attempt with everything both paths share.
   * The summary is a model call of its own,
   * often the longest wait in the turn; bracketed so a shell can say so while it runs.
   */
  private async runCompaction(
    compact: (input: CompactCheckInput) => Promise<CompactCheckResult>,
    records: SessionRecord[],
    turnId: string,
    userMessageId: string,
    cacheSource: CacheBreakSource,
    extra: Partial<CompactCheckInput>,
    signal?: AbortSignal,
  ): Promise<CompactCheckResult> {
    const { records: sourceRecords } = await this.loadRecordsOnce()
    let compacting = false
    const selection = this.toolsForRequest(records)
    const fixedOverheadTokens = extra.fixedOverheadTokens ?? await this.fixedRequestOverheadTokens(selection)
    // Provider counts already include the old schemas. Only charge the delta
    // after discovery, a Skill change, or an MCP registry refresh.
    const lastResponseTokenCount = extra.lastResponseTokenCount === undefined || !this.responseBaseline
      ? undefined
      : Math.max(0, extra.lastResponseTokenCount + fixedOverheadTokens - this.responseBaseline.fixedOverhead)
    const result = await compact({
      records,
      sourceRecords,
      provider: this.activeModel.provider,
      model: this.activeModel.model,
      compactRuntime: this.options.compactModel,
      onUsage: (usage, model, meta) => this.recordRequestUsage('compact', usage, model, undefined, meta),
      tools: selection.declared,
      system: this.options.system,
      contextManagement: this.activeContextManagement,
      imageTokenStrategy: resolveImageTokenStrategy(this.activeModel.providerName),
      discoveredToolNames: selection.discovered,
      promptCacheRetention: this.activeModel.promptCacheRetention,
      turnId,
      circuitKey: this.options.toolContext.sessionId,
      cwd: this.dataRoot(),
      ...(this.options.compactPromptVariant ? { compactPromptVariant: this.options.compactPromptVariant } : {}),
      ...(this.options.attachmentFacts ? { attachmentFacts: this.options.attachmentFacts } : {}),
      getCompactFailureCount: this.options.getCompactFailureCount,
      setCompactFailureCount: this.options.setCompactFailureCount,
      ...(this.compactSharesPrefix()
        ? {
            summarizeWithSharedPrefix: (prompt, onUsage, completed) =>
              this.summarizeWithSharedPrefix(completed, prompt, turnId, userMessageId, signal, onUsage),
          }
        : {}),
      ...(signal ? { signal } : {}),
      appendRecord: (record) => this.appendRecord(record),
      onBeforeCompact: (event) => {
        compacting = true
        this.options.onStreamEvent?.({ type: 'compact', phase: 'start' })
        return this.runCompactHooks('preCompact', event, turnId, signal)
      },
      onAfterCompact: (event) => this.runCompactHooks('postCompact', event, turnId, signal),
      ...extra,
      fixedOverheadTokens,
      lastResponseTokenCount,
    }).finally(() => {
      if (compacting) this.options.onStreamEvent?.({ type: 'compact', phase: 'end' })
    })
    if (result.compacted) {
      notifyCompaction(cacheSource)
      this.options.contextBuilder.clearHistory()
      this.options.contextBuilder.clearCachedSections()
      if (result.metrics) {
        await this.emitMetric({
          event: 'compact',
          model: this.activeModel.model,
          pre_tokens: result.metrics.preTokens,
          post_tokens: result.metrics.postTokens,
          compact_duration_ms: result.metrics.compactDurationMs,
        })
      }
    }
    return result
  }

  /** A compact model other than the active one cannot read the active model's cache. */
  private compactSharesPrefix(): boolean {
    const compact = this.options.compactModel
    // Model labels alone do not establish that the same endpoint/account
    // was selected. Unknown provider instances use the explicit text route.
    return !compact || (compact.provider === this.activeModel.provider && compact.model === this.activeModel.model
      && compact.modelKey === this.activeModel.modelKey)
  }

  /**
   * The compaction request as the conversation's own request with the compact
   * prompt as its last message: every byte ahead of that message is the prefix
   * the main loop already cached. The prompt is marked transient so the cache
   * write stops at the history, not at a message no one will send again.
   */
  private async summarizeWithSharedPrefix(
    records: SessionRecord[],
    prompt: string,
    turnId: string,
    userMessageId: string,
    signal: AbortSignal | undefined,
    onUsage: CompactCheckInput['onUsage'],
  ): Promise<ModelResponse> {
    const built = await this.buildModelRequest(
      records,
      turnId,
      userMessageId,
      compactCacheSource(this.dataRoot()),
      { includeUserContext: false },
    )
    const inputWindow = summaryInputWindow(this.activeModel.provider, this.activeContextManagement, built.request.thinking)
    if (built.selection.trimmed.count > 0 || built.selection.overflowTokens > 0
      || built.inputTokens + countTextTokens(prompt) > inputWindow) {
      throw new Error('The shared-prefix request would omit history; summarize the complete records as text instead.')
    }
    const base = built.request
    const message: ChatMessage = {
      id: 'compact-request',
      role: 'user',
      content: prompt,
      createdAt: new Date().toISOString(),
      transient: true,
    }
    signal?.throwIfAborted()
    const { response, usage } = await requestModel(this.activeModel.provider, {
      ...base,
      maxOutputTokens: (this.activeContextManagement.summaryOutputTokens ?? MAX_OUTPUT_TOKENS_FOR_SUMMARY) || undefined,
      messages: [...base.messages, message],
      contextItems: [...(base.contextItems ?? []), { kind: 'message', message }],
      retry: { callerKind: 'interactive', signal },
    }, onUsage)
    built.reads.confirm()
    return { ...response, usage }
  }

  /**
   * Build the post-compact restore once and store it on the pending boundary,
   * so it becomes part of the durable, cached prefix instead of a one-request
   * tail. Returns `records` with the stored form applied — even when the write
   * failed, this request still carries it and the next one retries the same write.
   */
  private async materializePostCompactRestore(records: SessionRecord[]): Promise<SessionRecord[]> {
    const boundary = [...records].reverse().find(record => record.type === 'compact_boundary')
    if (!boundary || boundary.postCompactRestore !== 'pending') return records

    const restore = this.unpersistedRestore?.id === boundary.id
      ? this.unpersistedRestore
      : await this.buildBoundaryRestore(boundary, records)
    const consume = (record: SessionRecord): SessionRecord => {
      if (record.id !== boundary.id || record.type !== 'compact_boundary' || record.postCompactRestore !== 'pending') return record
      return { ...record, ...restore, postCompactRestore: 'consumed' }
    }
    try {
      await this.options.recordStream.update?.(boundary.id, consume)
      this.recordsCache = this.recordsCache?.map(consume)
      this.unpersistedRestore = undefined
    } catch (error) {
      // A later memory delta must not also enter this already-sent prefix.
      this.unpersistedRestore = restore
      if (process.env.HANEKAWA_DEBUG_PROVIDER === '1') {
        console.error(`[hanekawa][compact] failed to persist consumed restore record ${boundary.id}:`, error)
      }
    }
    return records.map(consume)
  }

  private async buildBoundaryRestore(boundary: CompactBoundaryRecord, records: SessionRecord[]) {
    const suffix = records.slice(records.indexOf(boundary) + 1)
    // Every reader replays the original suffix. Only restore changes that
    // precede it, even when a fallback recorded several updates in that suffix.
    const snapshot = this.pendingMemory
    const memory = snapshot && suffix.some(record => record.id === snapshot.updateId)
      ? snapshot.before : this.memoryRestore()

    // Modern boundaries replay the latest instruction separately from the board.
    // Older ones still need the original thread restore to supply that text.
    const task = await this.taskRestore(boundary)
    const leading = [
      await this.coordinationRestore(),
      task.content,
      memory,
    ].filter(Boolean).join('\n\n')
    const selection = this.toolsForRequest(records)
    const overhead = await this.fixedRequestOverheadTokens(selection)
    const available = getAvailableTokensForOverhead(this.activeContextManagement, overhead)
      - countSessionRecordsTokens(suffix, undefined, resolveImageTokenStrategy(this.activeModel.providerName))
    const mandatory = { ...boundary, earlierInstructions: boundary.earlierInstructions ? [] : undefined }
    const continuity = await this.options.contextBuilder.buildPostCompactRestore(undefined, leading || undefined)
    const earlierInstructions = task.earlier && selectEarlierInstructions(
      task.earlier,
      available - countSessionRecordTokens({ ...mandatory, restoredContinuity: continuity.continuity }),
    )
    const restored = await this.options.contextBuilder.buildPostCompactRestore(
      { ...this.options.toolContext, discoveredToolNames: selection.discovered },
      leading || undefined,
      {
        availableTokens: Math.max(0, available - countSessionRecordTokens({ ...boundary, earlierInstructions })),
        mentionedFiles: new Set(suffix.flatMap(record => record.type === 'at_mention_context' ? record.files.map(file => file.path) : [])),
      },
    )
    return {
      id: boundary.id,
      ...(earlierInstructions ? { earlierInstructions } : {}),
      ...(restored.continuity ? { restoredContinuity: restored.continuity } : {}),
      ...(restored.files ? { restoredFiles: restored.files } : {}),
    }
  }

  private async runToolCallsInOrder(calls: ToolCall[], responseId: string, signal?: AbortSignal, turnId?: string): Promise<ToolResultRecord[]> {
    const results: ToolResultRecord[] = []
    const available = this.currentTools
    this.options.toolContext.nativeToolSearch = this.activeModel.provider.supportsDynamicToolSearch?.() === true
    this.options.toolContext.providerName = this.activeModel.providerName
    this.options.toolContext._allTools = available
    const { toolRunner: runner, toolContext: context } = this.options
    const pending = calls.map((call, index) => ({ ...runner.prepareModelCall(call, available), index }))
    const hooks = this.activeRunOverrides?.hooks
    const serial = runner.hasToolHooks(this.currentHooks)

    while (pending.length) {
      if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
      const guards = new Map<number, () => Promise<boolean>>()
      const positions = serial || pending.length === 1 ? [0] : await planToolBatch(pending, context, runner, guards)
      if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')

      // ToolRunner forks each execution context shallowly. Allocate shared maps
      // before dispatch, not lazily in two siblings which then overwrite each other.
      if (positions.length > 1) {
        context.readFileState ??= new Map()
        context.taskState ??= new Map()
        context.invokedSkills ??= new Map()
        this.options.onStreamEvent?.({ type: 'tool_batch', ids: positions.map(position => pending[position]!.call.id) })
      }
      // Progress and the append-only log are live. In particular, never buffer
      // approvals or result acknowledgements behind a slower sibling.
      const settled = await Promise.allSettled(positions.map(position => {
        const item = pending[position]!
        return item.run(context, signal, turnId, {
          hooks,
          ...(calls.length > 1 ? { modelOrder: { responseId, index: item.index } } : {}),
          checkBatchTarget: guards.get(position),
          onTextRead: (record, result) => this.reads.register(record, result),
        })
      }))
      // A rejected append is not a tool failure or a cancellation. Surface it
      // even if another sibling aborted, without retrying an ambiguous write.
      const failure = settled.find(outcome => outcome.status === 'rejected' && !isAbortError(outcome.reason))
      if (failure?.status === 'rejected') throw failure.reason
      for (const [i, outcome] of settled.entries()) {
        if (signal?.aborted || outcome.status === 'rejected' || outcome.value.errorCode === 'aborted') {
          throw new DOMException('The operation was aborted.', 'AbortError')
        }
        results[pending[positions[i]!]!.index] = outcome.value
      }
      for (const position of positions.reverse()) pending.splice(position, 1)
    }

    return results
  }

  private drainSubagentTranscriptUsage(): TokenUsage {
    const usage = this.pendingSubagentTranscriptUsage
    this.pendingSubagentTranscriptUsage = { ...EMPTY_TOKEN_USAGE }
    return usage
  }

  /** Reports spend that is not a foreground request; see `onAuxUsage`. */
  private reportAuxUsage(usage?: TokenUsage | null): void {
    if (!hasTokenSpend(usage)) return
    this.options.onAuxUsage?.(usage)
  }

  private recordRequestUsage(
    source: RequestUsageSource,
    usage: TokenUsage,
    model: string,
    anchorRecordId?: string,
    meta?: import('./types.js').RequestUsageMeta,
  ): void {
    if (!hasTokenSpend(usage)) return
    void this.emitMetric({
      event: 'request_usage',
      source,
      model,
      usage: toMetricUsage(usage),
      ...toRequestMetricMeta(meta),
    })
    this.options.onUsage?.({ source, usage, model, ...(meta ? { meta } : {}) })
    if (source === 'foreground' && promptTokens(usage) + usage.outputTokens > 0) {
      this.options.onRequestUsage?.(usage, anchorRecordId)
    } else {
      this.reportAuxUsage(usage)
    }
  }

  private async emitTurnMetric(startedAt: number, usage: TokenUsage, toolCalls: number): Promise<void> {
    await this.emitMetric({
      event: 'turn',
      usageRecorded: true,
      model: this.activeModel.model,
      input_tokens: usage.inputTokens,
      // Written only when the provider reported it, so the sidecar keeps the
      // same "absent means not reported" contract as `TokenUsage` itself.
      ...(reportsCacheCreation(usage) ? { cache_creation_tokens: cacheCreationTokens(usage) } : {}),
      response_tokens: usage.outputTokens,
      cache_read_tokens: usage.cacheReadInputTokens,
      cache_hit_rate: cacheHitRate(usage),
      tool_calls: toolCalls,
      duration_ms: Date.now() - startedAt,
      ...costField(usage.cost),
    })
  }

  /**
   * Text hooks keep receiving the user's text verbatim; the images ride along
   * as metadata only (design §13) — never bytes, never a placeholder written
   * back into the prompt. Covers the input's explicit images plus the @-mention
   * images already imported for this turn, so the hook sees the attachment set
   * the submission actually carries.
   */
  private async runUserPromptSubmitHooks(userInput: UserInput, turnId: string, signal?: AbortSignal): Promise<void> {
    const result = await runLifecycleHooks(
      this.currentHooks?.userPromptSubmit,
      'userPromptSubmit',
      {
        prompt: userInput.text,
        ...(userInput.images && userInput.images.length > 0
          ? {
              images: userInput.images.map(({ id, name, mimeType, width, height, byteLength }) => ({
                id, name, mimeType, width, height, byteLength,
              })),
            }
          : {}),
      },
      this.options.toolContext,
      signal,
    )
    await this.appendLifecycleHookMessages('userPromptSubmit', result.stdout, result.failures, turnId)
  }

  private async runCompactHooks(
    hookName: 'preCompact' | 'postCompact',
    input: object,
    turnId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const hookInput = { ...input } as Record<string, unknown>
    const result = await runLifecycleHooks(
      this.currentHooks?.[hookName],
      hookName,
      hookInput,
      this.options.toolContext,
      signal,
      typeof hookInput.trigger === 'string' ? hookInput.trigger : undefined,
    )
    await this.appendLifecycleHookMessages(hookName, result.stdout, result.failures, turnId)
    if (result.blockingErrors.length > 0) {
      await this.appendRecord({
        type: 'message',
        id: randomUUID(),
        role: 'user',
        content: wrapInSystemReminder(`${hookName} hook blocking error:\n${result.blockingErrors.join('\n')}`),
        turnId,
        createdAt: new Date().toISOString(),
      })
    }
  }

  private async finishTurn(input: {
    content: string
    usage: TokenUsage
    turnId: string
    signal?: AbortSignal
    stopReason?: string
    truncated?: boolean
    segments?: string[]
    statusUsage?: TokenUsage
  }): Promise<{ continueLoop: true } | { continueLoop: false; result: AgentRunResult }> {
    const result = await runLifecycleHooks(
      this.currentHooks?.stop,
      'stop',
      {
        response: input.content,
        model: this.activeModel.model,
        modelKey: this.activeModel.modelKey,
      },
      this.options.toolContext,
      input.signal,
    )
    await this.appendLifecycleHookMessages('stop', result.stdout, result.failures, input.turnId)
    if (result.preventContinuation) {
      return { continueLoop: false, result: finishResult(input) }
    }
    if (result.blockingErrors.length > 0) {
      await this.appendRecord({
        type: 'message',
        id: randomUUID(),
        role: 'user',
        content: wrapInSystemReminder(`stop hook blocking error:\n${result.blockingErrors.join('\n')}`),
        turnId: input.turnId,
        createdAt: new Date().toISOString(),
      })
      return { continueLoop: true }
    }
    return { continueLoop: false, result: finishResult(input) }
  }

  private async appendLifecycleHookMessages(
    hookName: LifecycleHookName,
    stdout: string,
    failures: string[],
    turnId: string,
  ): Promise<void> {
    const blocks: string[] = []
    if (stdout.trim()) {
      blocks.push(stdout.trim())
    }
    if (failures.length > 0) {
      blocks.push(`Hook failures:\n${failures.join('\n')}`)
    }
    if (blocks.length === 0) return

    await this.appendRecord({
      type: 'message',
      id: randomUUID(),
      role: 'user',
      content: wrapInSystemReminder(`${hookName} hook output:\n${blocks.join('\n\n')}`),
      turnId,
      createdAt: new Date().toISOString(),
    })
  }

  private async emitMetric(metric: SessionMetricInput): Promise<void> {
    try {
      await this.options.recordStream.appendMetric?.(metric)
    } catch {
      // Metrics are best-effort and must not affect the user turn.
    }
  }

  private get activeModel(): ActiveModelRuntime {
    return this.activeRunOverrides?.model ?? this.modelState.current
  }

  private get activeContextManagement(): Partial<ContextManagementConfig> {
    return {
      ...this.options.contextManagement,
      contextWindow: this.activeModel.contextWindow ?? MODEL_CONTEXT_WINDOW_DEFAULT,
    }
  }

  private get currentTools(): Tool[] {
    const allowed = this.activeRunOverrides?.allowedTools
    return allowed ? this.options.tools.filter(tool => allowed.has(tool.name)) : this.options.tools
  }

  private get currentEffort(): 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined {
    return this.activeRunOverrides?.effort ?? this.options.effort
  }

  private get currentHooks(): Hooks | undefined {
    return mergeHooks(this.options.hooks, this.activeRunOverrides?.hooks)
  }

  /** Submission limits and role routing use the same model, including an active fallback. */
  private nextRoleModel(): ActiveModelRuntime {
    if (this.modelState.fallback && this.isSameModel(this.modelState.current, this.modelState.fallback)) {
      return this.modelState.current
    }
    return this.options.permissionMode?.() === 'plan' && this.options.planModel
      ? this.options.planModel
      : this.modelState.primary
  }

  /** {@link nextRoleModel} with a temporary run override taking precedence. */
  private get requestModel(): ActiveModelRuntime {
    return this.activeRunOverrides?.model ?? this.nextRoleModel()
  }

  private syncRoleModel(cacheSource: ReturnType<typeof agentCacheSource>): boolean {
    if (this.activeRunOverrides?.model) return false
    if (this.modelState.fallback && this.isSameModel(this.activeModel, this.modelState.fallback)) {
      return false
    }

    const next = this.nextRoleModel()

    if (this.isSameModel(this.activeModel, next)) return false
    this.switchActiveModel(next, cacheSource)
    return true
  }

  private isPlanModelActive(): boolean {
    if (this.activeRunOverrides?.model) return false
    return Boolean(this.options.planModel && this.isSameModel(this.activeModel, this.options.planModel))
  }

  private activateFallback(cacheSource: ReturnType<typeof agentCacheSource>): boolean {
    if (this.activeRunOverrides?.model) return false
    const fallback = this.modelState.fallback
    if (!fallback) return false
    if (this.isSameModel(fallback, this.activeModel)) return false
    this.switchActiveModel(fallback, cacheSource)
    this.modelState.fallbackActivatedAt = Date.now()
    return true
  }

  private retryPrimaryIfReady(cacheSource: ReturnType<typeof agentCacheSource>): boolean {
    if (this.activeRunOverrides?.model) return false
    if (!this.modelState.fallback) return false
    if (!this.isSameModel(this.activeModel, this.modelState.fallback)) return false
    if (this.isSameModel(this.modelState.primary, this.modelState.fallback)) return false

    const fallbackActivatedAt = this.modelState.fallbackActivatedAt
    if (fallbackActivatedAt === undefined) return false

    const retryDelayMs = this.options.fallbackRetryDelayMs ?? DEFAULT_FALLBACK_RETRY_DELAY_MS
    if (Date.now() - fallbackActivatedAt < retryDelayMs) return false

    this.switchActiveModel(this.modelState.primary, cacheSource)
    this.modelState.fallbackActivatedAt = undefined
    return true
  }

  private switchActiveModel(next: ActiveModelRuntime, cacheSource: ReturnType<typeof agentCacheSource>): void {
    this.invalidateSidechatSource()
    this.modelState.current = next
    this.responseBaseline = undefined
    resetCacheBreakDetection(cacheSource)
    this.options.contextBuilder.clearCachedSections()
  }

  private isSameModel(a: ActiveModelRuntime, b: ActiveModelRuntime): boolean {
    if (a.modelKey || b.modelKey) return a.modelKey === b.modelKey
    return a.provider === b.provider && a.model === b.model
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function appendResponseSegment(segments: string[], content: string): string {
  if (content.length > 0) segments.push(content)
  return combineResponseSegments(segments)
}

function combineResponseSegments(segments: readonly string[], finalContent?: string): string {
  return segmentsWithFinalResponse(segments, finalContent)?.join('\n\n') ?? ''
}

function segmentsWithFinalResponse(
  segments: readonly string[],
  finalContent?: string,
): string[] | undefined {
  const parts = [...segments]
  if (finalContent !== undefined && finalContent.length > 0) parts.push(finalContent)
  return parts.length > 0 ? parts : undefined
}

function buildMaxTokensContinuationReminder(taskState: ToolContext['taskState']): string {
  const blocks = [
    'Your previous response was cut off by the token limit. Continue from the exact point where it stopped.',
    'Do not restart, summarize, or repeat completed text. Finish the remaining answer or remaining tool-driven task directly.',
  ]
  const remaining = remainingTasksFromState(taskState)
  if (remaining.length > 0) {
    blocks.push(
      'Still-open tracked tasks:',
      ...remaining.map((task) => `- #${task.id} [${task.status}] ${task.subject}`),
    )
  }
  return wrapInSystemReminder(blocks.join('\n'))
}

const TASK_TOOL_NAMES = new Set([TASK_CREATE_TOOL_NAME, TASK_GET_TOOL_NAME, TASK_LIST_TOOL_NAME, TASK_UPDATE_TOOL_NAME])
const TASK_REMINDER_STEPS = 10

function buildTaskReminder(taskState: ToolContext['taskState']): string | undefined {
  if (remainingTasksFromState(taskState).length === 0) return undefined
  const tasks = sortedTasks(taskState?.values() ?? [])
  const completedIds = new Set(tasks.filter((task) => task.status === 'completed').map((task) => task.id))
  return wrapInSystemReminder([
    `No task tool call in your last ${TASK_REMINDER_STEPS} responses. Task list:`,
    ...tasks.map((task) => formatTaskLine(task, completedIds)),
    '',
    'If it lags behind your work, update it now: mark fully done tasks completed and your current task in_progress; add, reword, or delete tasks that no longer match. If it is accurate, continue. Never mention this reminder.',
  ].join('\n'))
}

function buildMaxTurnsExceededContent(content: string, maxTurns: number): string {
  const base = content.trim().length > 0
    ? content
    : '(Sub-agent reached the max turns limit before producing a final response.)'
  return `${base}\n\n[Sub-agent output may be incomplete: reached max turns limit (${maxTurns}).]`
}

function finishResult(input: {
  content: string
  usage: TokenUsage
  stopReason?: string
  truncated?: boolean
  segments?: string[]
  statusUsage?: TokenUsage
}): AgentRunResult {
  return {
    content: input.content,
    usage: input.usage,
    ...(input.statusUsage ? { statusUsage: input.statusUsage } : {}),
    ...(input.stopReason ? { stopReason: input.stopReason } : {}),
    ...(input.truncated ? { truncated: true } : {}),
    ...(input.segments && input.segments.length > 0 ? { segments: input.segments } : {}),
  }
}

function classifyInterruptionIntent(input: string): 'continue' | 'abandon' | 'new_request' {
  const normalized = input.trim().toLowerCase()
  if (!normalized) return 'new_request'
  if (startsWithInterruptionCommand(normalized, [
    'continue',
    'resume',
    'carry on',
    'go on',
    'keep going',
    '继续',
    '接着',
    '恢复',
    '接着做',
    '继续做',
  ])) {
    return 'continue'
  }
  if (startsWithInterruptionCommand(normalized, [
    'cancel',
    'abort',
    'stop',
    'ignore',
    'never mind',
    'nevermind',
    '算了',
    '不用了',
    '停止',
    '放弃',
    '不要继续',
    '别继续',
  ])) {
    return 'abandon'
  }
  return 'new_request'
}

function startsWithInterruptionCommand(input: string, commands: readonly string[]): boolean {
  return commands.some((command) => {
    if (input === command) return true
    if (!input.startsWith(command)) return false
    const next = input[command.length]
    return next === undefined || /\s|[,.!?;:，。！？；：]/u.test(next)
  })
}

function isUserCancelAbort(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && signal.reason === 'user-cancel'
}

function userMessageInput(message: ChatMessage): UserInput {
  return {
    text: message.content,
    ...(message.images && message.images.length > 0 ? { images: message.images } : {}),
  }
}

let cachedOsVersion: string | undefined

/** The kernel string alone ("Darwin 25.1.0") does not name the macOS release. */
function osVersion(): string {
  if (cachedOsVersion !== undefined) return cachedOsVersion
  const kernel = `${os.type()} ${os.release()}`
  if (process.platform !== 'darwin') return cachedOsVersion = kernel
  try {
    const product = execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8', timeout: 2000 }).trim()
    return cachedOsVersion = `macOS ${product} (${kernel})`
  } catch {
    return cachedOsVersion = kernel
  }
}
