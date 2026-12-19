import type { ZodTypeAny } from 'zod/v3'
import type { CacheBreakResult, CacheBreakSource, CacheStall } from './cacheBreakDetection.js'
import type { CacheRuntime } from './cacheControl.js'
import type { JsonSchema, ToolValidationResult } from './toolValidation.js'
import type { PermissionMode } from './permissions.js'
import type { RiskContext, RiskTier } from './risk/types.js'
import type { SessionMetricInput } from './metrics.js'
import type { RetryErrorCategory } from '../config/retry.js'
import type { ModelReferenceField } from '../config/service.js'
import type { ComputerDiagnostics } from '../runtime/protocol/computerHost.js'
import type { ImageAttachmentMetadata, ImageAttachmentRef, ImageInputErrorReason, ImageMimeType } from '../media/types.js'

export type RiskLevel = 'safe' | 'confirm' | 'dangerous'

export type ChatRole = 'user' | 'assistant' | 'system' | 'tool'

export interface ThinkingBlock {
  type: 'thinking' | 'redacted_thinking'
  thinking?: string
  signature?: string
  data?: string
}

export type ModelStreamEvent =
  | { type: 'request_start' }
  | { type: 'tool_batch'; ids: string[] }
  | { type: 'message_start' }
  | { type: 'thinking_start'; index?: number; redacted?: boolean }
  | { type: 'thinking_delta'; index?: number; thinking: string }
  | { type: 'thinking_signature'; index?: number; signature: string }
  | { type: 'thinking_stop'; index?: number }
  | { type: 'redacted_thinking'; index?: number }
  /** The foreground loop stamps the first delta with the eventual transcript record id. */
  | { type: 'text_delta'; index?: number; text: string; messageId?: string }
  | { type: 'text_stop'; index?: number }
  | { type: 'tool_input_start'; index?: number; name: string }
  /** `name` is the tool whose arguments these are, when the provider announced it. */
  | { type: 'tool_input_delta'; index?: number; name?: string; partialJson: string }
  | { type: 'message_stop' }
  | { type: 'idle_warning'; idleMs: number }
  /** Attempt `attempt` failed for `reason`; the provider sleeps `delayMs` and sends again. */
  | { type: 'retry'; attempt: number; reason: RetryErrorCategory; delayMs: number }
  /** An automatic compaction began summarizing (`start`) or settled either way (`end`). */
  | { type: 'compact'; phase: 'start' | 'end' }
  | { type: 'context_trim_notice'; message: string; trimmedCount: number }
  /**
   * The loop omitted images to keep a request within its image-count cap
   * (design §11.1 step 3): oldest history first, the current turn's images
   * protected. Emitted once per distinct (cap, kept set) state.
   */
  | { type: 'media_limit_notice'; message: string; omittedImageCount: number; maxImages: number }
  /**
   * The loop omitted images to keep a request's image bytes within the
   * request-size budget (design §11.1 step 3): oldest history first, the
   * current turn's images protected. Same once-per-state rule and text-only
   * payload as the count-cap notice above.
   */
  | { type: 'request_size_notice'; message: string; omittedImageCount: number; maxImageRequestBytes: number }

export interface ChatMessage {
  id: string
  role: ChatRole
  content: string
  /** Whether this assistant response ended without a tool call (absent in older records). */
  completesStepWithoutTools?: boolean
  /** Stream text preserved for the main transcript on Stop; not a finished answer. */
  interruptedStream?: true
  /** Expected set, including calls in waves not yet dispatched when a fork is taken. */
  toolCallIds?: string[]
  /** Automatic wake text is state, not a human instruction to retain across windows. */
  inputOrigin?: TurnOrigin
  displayContent?: string
  createdAt: string
  turnId?: string
  model?: string
  reasoningContent?: string
  thinkingBlocks?: ThinkingBlock[]
  /** Opaque source identity for signed thinking; absent on older records. */
  thinkingSource?: string
  /** Provider-bound identity for opaque Responses output items. */
  responseSource?: string
  /**
   * OpenRouter's Chat Completions `reasoning_details`, kept verbatim: some
   * entries are encrypted, and the model that wrote them needs them back.
   */
  reasoningDetails?: unknown[]
  /**
   * A Responses reply's output items (reasoning, message, function calls),
   * kept for same-model replay: the encrypted reasoning only works handed
   * back to the same model, together with the items it was paired with.
   */
  responseItems?: unknown[]
  /**
   * Image refs submitted with this message. `content` stays the text of record
   * for display, search, and the existing commands; images ride beside it and
   * resolve through the owning session's attachment service, never inlined.
   */
  images?: ImageAttachmentRef[]
  /**
   * The queued message this user record was submitted from (design §12.2).
   *
   * The hand-off consumes a queued message only once its user record is on
   * disk, which leaves one window: a crash between the two writes. Replay
   * closes it — a queued message whose id appears here has already been sent,
   * so `replayMessageQueue` drops it instead of sending it twice. It follows
   * the ordinary rollback rules: a turn rolled back takes its user record with
   * it, and the queued message legitimately comes back.
   */
  sourceQueuedMessageId?: string
  /**
   * Built for this request only and never persisted — user context, the
   * transient attachments, the post-compact restore. They sit after the
   * history, so next turn the same position holds a real record instead;
   * a cache breakpoint on one writes a prefix no later turn can read back
   * (spec §2). The payload builder carries the flag down so
   * `addCacheBreakpoints` can anchor on the last durable message.
   */
  transient?: boolean
}

export interface ToolUseRecord {
  /** Dispatch order may differ from the assistant's order. Never sent as tool input. */
  modelOrder?: { responseId: string; index: number }
  id: string
  type: 'tool_use'
  tool: string
  input: unknown
  riskLevel: RiskLevel
  createdAt: string
  turnId?: string
}

export interface ToolResultRecord {
  /** Runner-confirmed direct call or search matches, independent of result text trimming. */
  discoveredTools?: string[]
  /** Already reduced before recording, including the path to recover the output. */
  outputPreview?: true
  id: string
  type: 'tool_result'
  toolUseId: string
  tool: string
  ok: boolean
  content: string
  display?: ToolResultDisplay
  _tokens?: number
  errorCode?: ToolErrorCode
  errorDetails?: unknown
  createdAt: string
  turnId?: string
  /**
   * Pre-mapped API result block. When a tool defines mapToolResultToToolResultBlockParam,
   * the ToolRunner calls it after execute() and caches the result here.
   * The Anthropic payload builder uses this instead of the plain-text content
   * when present, enabling tool_reference blocks for ToolSearch.
   */
  apiResultBlock?: ToolResultBlockParam
  /** Images the tool produced (e.g. a `Read` of an image file), persisted as refs. */
  images?: ImageAttachmentRef[]
}

export type ToolProgressPhase = 'started' | 'finished'

export interface ToolProgressEvent {
  call: ToolCall
  phase: ToolProgressPhase
  source?: {
    type: 'subagent'
    agentType: string
    agentId?: string
    /** The parent's `Agent` call this run answers, so a UI can draw progress on that step. */
    parentToolUseId?: string
  }
}

export interface ToolApprovalRecord {
  toolUseId?: string
  id: string
  type: 'tool_approval'
  tool: string
  input: unknown
  approved: boolean
  riskLevel: RiskLevel
  createdAt: string
  turnId?: string
}

export interface RetainedInstruction {
  recordId: string
  text: string
}

export interface CompactBoundaryRecord {
  id: string
  type: 'compact_boundary'
  summary: string
  preTokens: number
  postCompactRestore?: 'pending' | 'consumed'
  /**
   * The restore built when this boundary was consumed, stored verbatim so every
   * later request (and a resumed session) replays the same cached bytes.
   * Boundaries written before the restore was split keep it whole and trimmable.
   */
  restoredContext?: string
  /**
   * The protected half of the restore: task/board continuity and the notice.
   * A request never trims this while anything trimmable is left.
   */
  restoredContinuity?: string
  /** The trimmable half: file, skill and tool-list bodies restored for continuity. */
  restoredFiles?: string
  /**
   * What the summary continues, captured before the history was compacted — the
   * latest real user or coordinator instruction, which outranks the task a
   * thread was originally given.
   */
  continuation?: { lastInstruction?: RetainedInstruction }
  /** Present (even when empty) for windows replaying originals separately from task restore. */
  earlierInstructions?: RetainedInstruction[]
  /** Already recorded but not yet submitted: replay the original records after this boundary. */
  pendingInputIds?: string[]
  createdAt: string
  turnId?: string
  /** Deferred names discovered by search or direct call before compaction. */
  preCompactDiscoveredTools?: string[]
}

export interface CompactAttemptFailedRecord {
  id: string
  type: 'compact_attempt_failed'
  error: string
  failureCount: number
  circuitOpen: boolean
  preTokens: number
  createdAt: string
  turnId?: string
}

/**
 * Coordinator board snapshot / pending notes, appended by the loop at the start
 * of a step. Durable: replayed on every later request as a system reminder.
 */
export interface CoordinationUpdateRecord {
  id: string
  type: 'coordination_update'
  content: string
  createdAt: string
  turnId?: string
}

/**
 * The memory index's lines that changed under this session, appended by the
 * loop at the start of a step. Durable, like a coordination update.
 */
export interface MemoryUpdateRecord {
  id: string
  type: 'memory_update'
  content: string
  createdAt: string
  turnId?: string
}

export interface ResponsesContextRecord {
  type: 'responses_context'
  id: string
  createdAt: string
  turnId: string
  date?: string
  /** Only a runtime mode can generate developer text. Keep permission for older readers. */
  permissionMode?: PermissionMode
  /** First submission of a new input; the transcript itself remains append-only. */
  userMessageId?: string
  permission?: string
  skills?: string
  addedTools?: string[]
  removedTools?: string[]
}

/** What the model has seen of `MEMORY.md`, which other sessions may change. */
export interface MemoryIndexWatch {
  peek(): { content: string; ack(): void } | undefined
  sinceOpening(): string | undefined
  noteFile(path: string, op: 'read' | 'write' | 'delete'): void
}

/** Legacy transcript entry, retained for replay and compaction. */
export interface ToolUseSummaryRecord {
  id: string
  type: 'tool_use_summary'
  summary: string
  toolUseIds: string[]
  createdAt: string
  turnId?: string
  model?: string
}

/**
 * A tool result's trimmed form, stored verbatim so `/resume` rebuilds the exact
 * bytes the model already saw (spec §5.1). The string, not the rule that
 * produced it — a later change to the wording must not move the cached prefix.
 */
export interface ToolResultTrimRecord {
  /** The text alone was shortened. The original image refs still apply. */
  keepImages?: true
  id: string
  type: 'tool_result_trim'
  /** Older logs only recorded the provider's response-local toolUseId. */
  resultId?: string
  toolUseId: string
  content: string
  createdAt: string
  turnId?: string
}

export interface AtMentionFileContext {
  path: string
  displayPath: string
  lineStart: number
  lineEnd: number
  truncated: boolean
}

export interface AtMentionContextRecord {
  id: string
  type: 'at_mention_context'
  userMessageId: string
  files: AtMentionFileContext[]
  content: string
  createdAt: string
  turnId?: string
}

export interface SessionReferenceContextRecord {
  id: string
  type: 'session_reference_context'
  userMessageId: string
  references: Array<{ sessionId: string; uri: string; title: string }>
  content: string
  createdAt: string
  turnId?: string
}

export interface SubagentTranscriptRecord {
  id: string
  type: 'subagent_transcript'
  agentId: string
  subagentType: string
  model?: string
  /** The parent already received this run's requests individually. */
  usageReported?: true
  parentToolUseId?: string
  transcriptPath?: string
  status?: SubagentTaskStatus
  stopReason?: string
  truncated?: boolean
  summary?: string
  recordCount?: number
  messageCount?: number
  toolUseCount?: number
  toolResultCount?: number
  verdict?: 'PASS' | 'FAIL' | 'PARTIAL'
  criticalFiles?: string[]
  isolation?: 'worktree'
  worktreePath?: string
  worktreeBaseRef?: string
  worktreeChangeSummary?: string
  // Intentionally empty when persisted in the parent session; full transcript
  // records live in the sidechain transcript file when transcriptPath is set.
  records?: SessionRecord[]
  usage: TokenUsage
  durationMs?: number
  createdAt: string
  turnId?: string
}

export type SubagentTaskStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'

export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'killed' | 'orphaned'

export interface BackgroundTaskRecord {
  id: string
  type: 'background_task'
  taskId: string
  sessionId: string
  kind: 'shell' | 'agent'
  status: BackgroundTaskStatus
  command?: string
  pid?: number
  agentId?: string
  agentType?: string
  description?: string
  startedAt: number
  finishedAt?: number
  exitCode?: number | null
  signal?: string | null
  reason?: string
  createdAt: string
  turnId?: string
}

export interface SubagentTaskRecord {
  id: string
  type: 'subagent_task'
  agentId: string
  subagentType: string
  model?: string
  status: SubagentTaskStatus
  description: string
  task: string
  name?: string
  parentToolUseId?: string
  transcriptPath?: string
  summary?: string
  error?: string
  usage?: TokenUsage
  toolUseCount?: number
  durationMs?: number
  verdict?: 'PASS' | 'FAIL' | 'PARTIAL'
  criticalFiles?: string[]
  isolation?: 'worktree'
  worktreePath?: string
  worktreeBaseRef?: string
  worktreeChangeSummary?: string
  createdAt: string
  turnId?: string
}

export interface PlanModeRequestRecord {
  id: string
  type: 'plan_mode_request'
  kind: 'enter' | 'exit' | 'subagent_exit'
  submittedFromSessionId: string
  planContent?: string
  /** The `ExitPlanMode` call that raised it, so the outcome can be shown on that call. */
  toolUseId?: string
  createdAt: string
  turnId?: string
}

export interface PlanModeOutcomeRecord {
  id: string
  type: 'plan_mode_outcome'
  kind: 'enter_approved' | 'enter_rejected' | 'exit_approved' | 'exit_rejected'
  requestId: string
  detail?: string
  /** Exit outcomes: the call that raised the request, and the plan the decision was made on. */
  toolUseId?: string
  planContent?: string
  createdAt: string
  turnId?: string
}

export interface TurnInterruptionRecord {
  id: string
  type: 'turn_interruption'
  userMessageId: string
  prompt: string
  /** Image refs the interrupted input carried, restored with the text. */
  images?: ImageAttachmentRef[]
  remainingTasks: TaskItem[]
  recoverable: boolean
  consumedAt?: string
  createdAt: string
  turnId?: string
}

/**
 * A turn that ended on a provider or network error. Persisted so a reopened
 * session still says why its last turn stopped; the renderer classifies
 * `error`/`status`/`code` into words.
 */
export interface TurnFailureRecord {
  id: string
  type: 'turn_failure'
  userMessageId: string
  /** The thrown error's message, verbatim. */
  error: string
  /** HTTP status of a provider error. */
  status?: number
  /** The SDK's or Node's machine code, e.g. `insufficient_quota` or `ECONNREFUSED`. */
  code?: string
  model?: string
  providerName?: string
  baseUrl?: string
  createdAt: string
  turnId?: string
}

/**
 * 「重试」 on a failed turn: the turn runs again on its existing user message
 * instead of a new one, and the failure it retries is no longer shown.
 */
export interface TurnRetryRecord {
  id: string
  type: 'turn_retry'
  failureId: string
  userMessageId: string
  createdAt: string
  turnId?: string
}

/** Who drove a turn: the user, a coordinator session, or an automatic wake. */
export type TurnOrigin = 'user' | 'coordinator' | 'wake'

export type MessageQueuePriority = 'now' | 'next' | 'later'

export interface PersistedQueuedMessage {
  id: string
  content: string
  priority: MessageQueuePriority
  createdAt: string
  /** Image refs queued with the text; restored intact across a restart. */
  images?: ImageAttachmentRef[]
  /** Absent = the user. A coordinator message is only steered into a coordinator-driven turn. */
  origin?: 'coordinator'
}

/**
 * Messages the user sent while a turn is running, offered to that turn at each
 * step boundary (steering). The loop removes a message only once its user
 * record is on disk; whatever it leaves behind waits for the next turn.
 */
export interface SteerSource {
  pending(): readonly PersistedQueuedMessage[]
  /** Reserve a pending message before asynchronous validation/recording. */
  claim?(messageId: string): boolean
  release?(messageId: string): void
  consume(messageId: string): Promise<void>
}

export type MessageQueueRecord =
  | {
      id: string
      type: 'message_queue'
      operation: 'enqueue'
      message: PersistedQueuedMessage
      createdAt: string
      turnId?: string
    }
  | {
      id: string
      type: 'message_queue'
      operation: 'dequeue'
      messageId: string
      createdAt: string
      turnId?: string
    }
  | {
      id: string
      type: 'message_queue'
      operation: 'clear'
      createdAt: string
      turnId?: string
    }

export type SessionRecord =
  | ({ type: 'message'; modelOrder?: ToolUseRecord['modelOrder'] } & ChatMessage)
  | AtMentionContextRecord
  | SessionReferenceContextRecord
  | ToolUseRecord
  | ToolResultRecord
  | ToolResultTrimRecord
  | ToolApprovalRecord
  | CompactBoundaryRecord
  | CompactAttemptFailedRecord
  | ToolUseSummaryRecord
  | CoordinationUpdateRecord
  | MemoryUpdateRecord
  | ResponsesContextRecord
  | SubagentTranscriptRecord
  | SubagentTaskRecord
  | BackgroundTaskRecord
  | PlanModeRequestRecord
  | PlanModeOutcomeRecord
  | TurnInterruptionRecord
  | TurnFailureRecord
  | TurnRetryRecord
  | MessageQueueRecord

export interface TaskItem {
  id: string
  status: 'pending' | 'in_progress' | 'completed' | 'deleted'
  subject: string
  description: string
  activeForm?: string
  owner?: string
  blocks?: string[]
  blockedBy?: string[]
  metadata?: Record<string, unknown>
  /** The request (`ToolContext.requestTurnId`) whose list this task is on. */
  requestTurnId?: string
}

export interface PlanModeBridge {
  parentSessionId: string
  parentAppendRecord(record: SessionRecord): Promise<void>
  activePlanFilePath?: string
}

export interface AskUserQuestionBridge {
  /** Abort withdraws this question only; it is never an affirmative answer. */
  ask(input: AskUserQuestionRequest, signal?: AbortSignal): Promise<AskUserQuestionResult>
}

export interface AskUserQuestionOption {
  label: string
  description: string
  preview?: string
}

export interface AskUserQuestionItem {
  question: string
  header: string
  options: AskUserQuestionOption[]
  multiSelect: boolean
  allowOther?: boolean
}

export interface AskUserQuestionRequest {
  questions: AskUserQuestionItem[]
}

export type AskUserQuestionAnswers = Record<string, string>
export type AskUserQuestionAnnotations = Record<string, {
  preview?: string
  notes?: string
}>

export type AskUserQuestionResult =
  | { kind: 'answers'; answers: AskUserQuestionAnswers; annotations?: AskUserQuestionAnnotations }
  | { kind: 'rejected'; feedback?: string }

/**
 * What image-reading tools need from the session's attachment store: import
 * bytes, get back the ref records carry plus the original's facts for the
 * caption. Structurally satisfied by `ImageAttachmentService`; the narrower
 * `AtMentionImageImporter` (at-mentions) accepts it too.
 */
export interface ImageAttachmentImporter {
  importImage(
    ownerSessionId: string,
    bytes: Buffer,
    name: string,
  ): Promise<
    | {
      ok: true
      value: {
        ref: ImageAttachmentRef
        metadata: Pick<
          ImageAttachmentMetadata,
          'originalWidth' | 'originalHeight' | 'exifOrientation' | 'sentWidth' | 'sentHeight' | 'localPath'
        >
        animated: boolean
      }
    }
    | { ok: false; reason: ImageInputErrorReason | 'store-write-failed'; message: string }
  >
}

/** A loaded image's send-version bytes, in the form the request path needs. */
export interface RequestImageBytes {
  bytes: Uint8Array
  mimeType: ImageMimeType
}

/**
 * Loads a ref's send-version bytes — the only way pixels reach a request.
 * Structurally satisfied by `ImageAttachmentService.readSendBytes`; the loop
 * consults it only after the final send decision (design §11.1 step 5), so
 * preparation, projection, and budget work never touch image bytes.
 */
export interface AttachmentBytesLoader {
  readSendBytes(
    ref: ImageAttachmentRef,
  ): Promise<
    | { ok: true; value: RequestImageBytes }
    | { ok: false; reason: ImageInputErrorReason | 'store-write-failed'; message: string }
  >
}

/** A session's part in a project's coordination (see `services/coordination/`). */
export type CoordinationRole = 'coordinator' | 'thread'

export type { ModelReferenceField }

/**
 * The owning model configuration — `config.json` through `ConfigService` —
 * injected by the runtime that builds a loop's tool context.
 *
 * The Config tool writes model references through this port instead of through
 * `settings.json`: the config layer outranks the settings layers, so a value
 * written to settings could be reported as set and never take effect. The port
 * owns no rules of its own — validation, precedence, and persistence stay in
 * the one class that already has them.
 */
export interface ModelConfigPort {
  /** The stored reference for a field, exactly as written (an alias may appear). */
  getModelReference(field: ModelReferenceField): string | undefined
  /** The model key a user-supplied reference names, or undefined when it names none. */
  resolveModelKey(reference: string): string | undefined
  /** Every configured model key, in configuration order. */
  listModelKeys(): string[]
  /** Validate, store and persist one reference; report what is now effective. */
  setModelReference(field: ModelReferenceField, reference: string): Promise<ModelReferenceWrite>
}

export type ModelReferenceWrite =
  | { ok: true; effective: string }
  | { ok: false; message: string }

export interface ToolContext {
  cwd: string
  /** Hides configured API keys from tool output; inherited by subagents. */
  redactToolOutput?(text: string): string
  redactionRevision?(): number
  /** Key for per-project data dirs (plans, memory, spill, transcripts). Absent means `cwd`. */
  projectDir?: string
  sessionId: string
  readFiles: Set<string>
  /**
   * The file-write target the permission gate bound this call to — the resolved
   * path from the classification that authorized it. Absent when no gate ran
   * (direct `execute`); `null` means it could not be resolved and the tool must
   * refuse.
   */
  approvedWriteTarget?: string | null
  /** Recheck an explicit shell directory and its classified paths just before spawn. */
  approvedBashDirectory?: { cwd: string; unchanged: () => boolean }
  noteMemoryFile?: (path: string, op: 'read' | 'write' | 'delete') => void
  readFileState?: Map<string, ReadFileState>
  invokedSkills?: Map<string, { content: string; timestamp: number }>
  taskState?: Map<string, TaskItem>
  /**
   * The turn of the user's latest request — a turn started by the user's own
   * words, not by a system reminder; set by the loop. The task list belongs to
   * one request: the first `TaskCreate` of a later one replaces it.
   */
  requestTurnId?: string
  /**
   * The session's attachment store, used by the Read tool's image branch.
   * Absent where no store is wired (test loops) — image reads then fail with a
   * precondition instead of degrading to binary text. A subagent's context
   * holds its own handle over the project store, pinned to the parent session
   * so its images join the parent's artifact tree (design §12.3).
   */
  imageAttachments?: ImageAttachmentImporter
  abortSignal?: AbortSignal
  appendRecord?(record: SessionRecord): Promise<void>
  /** Per call, register a local acknowledgement for a successful, uncut result
   * after its record has been written. Never serialized or shared with forks. */
  afterResultRecorded?(acknowledge: () => void): void
  appendMetric?(metric: SessionMetricInput): Promise<void>
  /**
   * Called by write tools with an absolute path *before* they touch the file,
   * so file history can back up the pre-edit contents. Absent when no file
   * history service is wired; every write path must still work without it.
   */
  trackFileEdit?(filePath: string): Promise<void>
  currentToolUseId?: string
  currentTurnId?: string
  getPermissionMode?(): PermissionMode
  setPermissionMode?(mode: PermissionMode): void
  exitPlanMode?(): PermissionMode
  /**
   * Model references (`defaultModel`/`fallbackModel`/`compactModel`), which live
   * in `config.json` rather than in settings. Absent where no configuration is
   * wired (test loops): the Config tool then refuses to write one instead of
   * writing a value the config layer would override.
   */
  modelConfig?: ModelConfigPort
  planModeBridge?: PlanModeBridge
  askUserQuestionBridge?: AskUserQuestionBridge
  /** Native reference support, not inferred from a provider name or model alias. */
  nativeToolSearch?: boolean
  providerName?: string
  /** Live allowed catalog, including undeclared tools, for ToolSearch scoring. */
  _allTools?: Tool[]
  /** Available discoveries for the post-compaction restore. */
  discoveredToolNames?: Set<string>
  /** Current skill slash command invocation metadata, attached only for the active turn. */
  skillInvocation?: {
    skillName: string
    skillArgs: string
    prompt: string
  }
}

export type ToolErrorCode =
  | 'invalid_input'
  | 'permission_denied'
  | 'precondition_failed'
  | 'stale_file'
  | 'not_found'
  | 'timeout'
  | 'command_failed'
  | 'execution_failed'
  | 'aborted'

export interface ReadFileState {
  /** Always LF-normalized, so `oldString` matching never sees a `\r`. */
  content: string
  timestamp: number
  mtimeMs: number
  ctimeMs?: number
  size: number
  dev?: number
  ino?: number
  /** Original on-disk encoding, BOM and line endings, restored on write-back. */
  encoding?: BufferEncoding
  bom?: boolean
  lineEndings?: 'CRLF' | 'LF'
  /** Counted as read because the opening reminder shows it whole; compaction does not restore it. */
  shownInContext?: true
}

export interface ToolResult {
  ok: boolean
  content: string
  errorCode?: ToolErrorCode
  errorDetails?: unknown
  metadata?: ToolResultMetadata
  /** Images the tool produced; the ToolRunner persists them on the record. */
  images?: ImageAttachmentRef[]
}

/**
 * API-level tool_result block parameter.
 * Most tools use {type, tool_use_id, content: string}.
 * ToolSearch overrides to emit tool_reference content blocks.
 */
export interface ToolResultBlockParam {
  type: 'tool_result'
  tool_use_id: string
  content: string | Array<{ type: 'tool_reference'; tool_name: string } | { type: 'text'; text: string }>
  is_error?: boolean
}

export interface ToolResultMetadata extends Record<string, unknown> {
  outputTruncated?: boolean
  display?: ToolResultDisplay
}

export interface ToolResultDisplay {
  summary: string
  headerSuffix?: string
  detail?: string
  taskSnapshot?: TaskDisplaySnapshot
  /** Computer host timings and input route, kept out of the model's receipt. */
  computerDiagnostics?: ComputerDiagnostics
  /** `AskUserQuestion`: the user's answers, keyed by question text. */
  answers?: Record<string, string>
}

export interface TaskDisplaySnapshot {
  tasks: TaskDisplayItem[]
  counts: TaskDisplayCounts
  activeTaskId?: string
}

export interface TaskDisplayItem {
  id: string
  status: TaskItem['status']
  subject: string
  description: string
  activeForm?: string
  owner?: string
  blocks: string[]
  blockedBy: string[]
}

export interface TaskDisplayCounts {
  total: number
  remaining: number
  pending: number
  inProgress: number
  completed: number
}

export interface Tool {
  name: string
  /** When set, the tool is offered only to sessions with one of these roles. Absent means available to everyone. */
  sessionRoles?: readonly CoordinationRole[]
  mainSessionOnly?: boolean
  description: string
  inputSchema: ZodTypeAny
  apiInputSchema?: JsonSchema
  validateInput?(input: unknown): ToolValidationResult
  riskLevel: RiskLevel
  isReadOnly?: boolean
  /** Input-sensitive `isReadOnly`, for tools whose effect depends on the call. */
  isReadOnlyInput?(input: unknown): boolean
  /**
   * The call's risk tier (`harness/risk/`), for tools whose metadata cannot
   * say it: without it the tier follows `isReadOnly`/`riskLevel`.
   */
  classifyRisk?(input: unknown, context: RiskContext): RiskTier
  /** A normal call covered by an existing session-scoped tool approval. */
  hasDefaultApproval?(input: unknown, sessionId: string): boolean
  isDestructive?: boolean
  /**
   * Maximum persisted tool result content size. This is applied once when the
   * tool result is recorded so later request preparation sees stable bytes.
   */
  maxResultSizeChars?: number
  /**
   * True only for tools that can run alongside other safe tools without
   * mutating project files or shared write-tracking state.
   */
  isConcurrencySafe?: boolean
  /**
   * Optional input-sensitive concurrency check for tools whose safety depends
   * on the requested mode or subcommand.
   */
  isConcurrencySafeInput?(input: unknown): boolean
  /** Run alongside other safe tools when the risk classifier grades the call `readonly`. */
  concurrentWhenReadonly?: boolean
  /**
   * One-line capability phrase used by ToolSearch for keyword matching.
   * Should be 3-10 words describing what the tool does (e.g. "search file contents with regex").
   */
  searchHint?: string
  /**
   * When true, this tool is deferred and requires ToolSearch to load its schema
   * before it can be called. Deferred tools are announced by name only in the
   * system prompt; the model must use ToolSearch to discover their parameters.
   */
  shouldDefer?: boolean
  /**
   * When true, this tool is never deferred even if shouldDefer or isMcp is true.
   * Use for tools that must be available from the first turn.
   */
  alwaysLoad?: boolean
  /**
   * True for MCP-provided tools. MCP tools are deferred by default when
   * tool search is enabled, unless alwaysLoad is set.
   */
  isMcp?: boolean
  /**
   * User-facing name for TUI display. This mirrors Claude Code's tool-owned
   * display hooks without coupling core tools to React/Ink rendering.
   */
  userFacingName?(input: unknown): string
  /**
   * Short input summary shown in the TUI header, usually inside parentheses.
   */
  getToolUseSummary?(input: unknown): string | null | undefined
  /**
   * Present-tense activity description used by spinners/progress summaries.
   */
  getActivityDescription?(input: unknown): string | null | undefined
  /**
   * Whether the TUI should render the persisted result body under the tool use.
   */
  shouldDisplayResult?(input: unknown, result: string): boolean
  /**
   * Render-time customized one-line summary for the collapsed TUI view.
   * Runs in the React render path (not at tool execution), receives the full
   * persisted result string, and returns null to defer to display.summary.
   * Tools that already populate metadata.display.summary typically don't need
   * this hook — it's meant for tools whose result content needs parsing to
   * produce a human-readable line (e.g. Bash line counts, agent stats).
   */
  renderToolResultSummary?(input: unknown, result: string, ok: boolean): string | null
  /**
   * Convert the tool's execute() result into the API-level tool_result block.
   * Most tools return a string content; ToolSearch overrides this to emit
   * tool_reference content blocks for Anthropic's dynamic tool loading.
   * When not defined, the default behavior wraps result.content as plain text.
   * The context records whether native references can be emitted.
   */
  mapToolResultToToolResultBlockParam?(result: unknown, toolUseID: string, context?: ToolContext): ToolResultBlockParam
  execute(input: unknown, context: ToolContext): Promise<ToolResult>
}

export interface CommandContext {
  cwd: string
  writeLine(message: string): void
}

export interface Command {
  name: string
  description: string
  run(args: string[], context: CommandContext): Promise<void>
}

export interface ToolCall {
  /** Provider could not decode the arguments; input is a safe replay placeholder, never executable. */
  inputError?: 'invalid_json'
  id: string
  name: string
  input: unknown
}

/**
 * One request's token counts, split the way a caching provider bills them.
 *
 * The three input-side fields are disjoint: `inputTokens` is what was sent
 * uncached, `cacheCreationInputTokens` what was written into the cache, and
 * `cacheReadInputTokens` what was served from it. Their sum is the whole prompt
 * — see `promptTokens()`, which is the only thing that should ever add them up.
 *
 * `cacheCreationInputTokens` is optional because it is persisted (subagent
 * records carry a `TokenUsage`) and because no OpenAI-compatible endpoint
 * reports it: absent means "this provider does not distinguish cache writes",
 * never zero writes. Treat it as 0 through `cacheCreationTokens()` and never
 * read the field directly.
 */
export interface TokenUsage {
  inputTokens: number
  cacheCreationInputTokens?: number
  cacheReadInputTokens: number
  outputTokens: number
  /**
   * What these tokens cost, priced per request by the model that served it
   * (`priceUsage`). Absent when nothing priced them — usage straight from a
   * provider adapter, or a total restored from older metrics.
   */
  cost?: UsageCost
}

export interface UsageCost {
  /** Currency → amount. Kept apart per currency: a USD and a CNY model never sum. */
  amounts: Record<string, number>
  /** Some of the tokens came from a model without complete pricing. */
  unpriced?: true
  /** A restored total whose earlier requests were recorded before costs were. */
  legacy?: true
  /** A dispatched request did not report its complete usage. */
  incomplete?: true
}

export interface ModelPricing {
  cacheReadInputPerMillionTokens?: number
  /** Cache writes; Anthropic bills these above the input rate (1.25x for 5m). */
  cacheWriteInputPerMillionTokens?: number
  inputPerMillionTokens?: number
  outputPerMillionTokens?: number
  currency?: string
}

export interface AgentRunResult {
  content: string
  usage: TokenUsage
  statusUsage?: TokenUsage
  stopReason?: string
  truncated?: boolean
  segments?: string[]
}

export interface ContextChatMessage {
  kind: 'message'
  /** Request-only provenance; never inferred from the message text or ID. */
  responsesPolicy?: boolean
  message: ChatMessage
  /**
   * Load-bearing context — a compaction summary, the continuation restored with
   * it. The budget keeps it while any trimmable item is left, because dropping
   * it silently changes what the model is working on.
   */
  pinned?: boolean
  restoredFiles?: boolean
  retainedInstruction?: boolean
}

export interface ContextToolUse {
  kind: 'tool_use'
  id: string
  tool: string
  input: unknown
}

export interface ContextToolResult {
  /** Request-only dependency introduced by ReadProjection. */
  readAnchorId?: string
  recordId?: string
  kind: 'tool_result'
  toolUseId: string
  tool: string
  ok: boolean
  content: string
  discoveredTools?: string[]
  /** Pre-mapped API block (e.g. tool_reference for ToolSearch). */
  apiResultBlock?: ToolResultBlockParam
  /** Images carried from the persisted tool_result record. */
  images?: ImageAttachmentRef[]
}

export type ModelContextItem = ContextChatMessage | ContextToolUse | ContextToolResult

export interface StreamSpeed {
  tokens: number
  durationMs: number
  chunks: number
  source: 'api' | 'local'
}

export interface RequestUsageMeta {
  streamSpeed?: StreamSpeed
  /** Total request duration from send to stream completion, in milliseconds. */
  durationMs?: number
  /** Time from send to the first real output delta (TTFT), in milliseconds. */
  firstTokenMs?: number
  /** Configured endpoint (provider) name attached by `withPricing`. */
  endpoint?: string
  /** Configured model key attached by `withPricing`. */
  modelKey?: string
}

// A read-only fork carries wire declarations, never executable tools.
export type ToolDeclaration = Pick<Tool, 'name' | 'description' | 'isMcp' | 'shouldDefer' | 'alwaysLoad'>
  & Required<Pick<Tool, 'apiInputSchema'>>
export type ModelTool = Tool | ToolDeclaration

export interface ModelRequest {
  /** Ephemeral; never serialize into session records or provider payloads. */
  sidechat?: { transport: import('./sidechatTransport.js').SidechatTransport; previousInputCount?: number }
  thinkingSource?: string
  /** Provider-bound identity for opaque Responses output items. */
  responseSource?: string
  system?: string
  systemBlocks?: string[]
  /** Request-only, source-grouped alternative to the flattened system prompt. */
  responsesDeveloperMessages?: readonly string[]
  messages: ChatMessage[]
  contextItems?: ModelContextItem[]
  tools?: ModelTool[]
  model: string
  promptCacheRetention?: 'in_memory' | '24h'
  /**
   * `false` sends no `cache_control` at all. For one-shot requests (compaction,
   * summaries, extraction) whose prefix nothing reads back: a marker there only
   * buys a cache write, billed above the plain input rate.
   */
  promptCaching?: false
  /**
   * The conversation this request belongs to, for providers that route their
   * cache by conversation (Responses `prompt_cache_key` and Codex session
   * headers).
   */
  promptCacheKey?: string
  /** The loop turn: a Codex sticky-routing token holds only within one. */
  turnId?: string
  maxOutputTokens?: number
  previousRequestId?: string
  thinking?: { type: 'adaptive' } | { type: 'enabled'; budgetTokens: number } | { type: 'disabled' }
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  retry?: { maxRetries?: number; signal?: AbortSignal; callerKind?: 'interactive' | 'background'; persistent?: boolean }
  cacheSource: CacheBreakSource
  cacheRuntime?: CacheRuntime
  /** Discovery enabled for this request, independent of native extension support. */
  hasDeferredTools?: boolean
  /** Deferred names in the current allowed catalog, including previously discovered ones. */
  allDeferredToolNames?: Set<string>
  /** Same transient tail as counted in the context budget. */
  deferredAnnouncement?: string
  /**
   * Send-version bytes for the image refs this request still carries, keyed
   * by attachment id. Loaded once, after the final send decision (design
   * §11.1 step 5) — compaction and the count cap have already decided what
   * stays. Payload builders turn entries into provider image blocks; a ref
   * still riding `messages`/`contextItems` without an entry here is an
   * invariant violation and must fail the build, never silently drop the
   * image.
   */
  imageBytes?: Map<string, RequestImageBytes>
  /** Opaque scope actually selected for the outgoing Responses attempt (including OAuth workspace). */
  onResponseSource?: (source: string) => void
  onTextDelta?: (delta: string) => void
  onStreamEvent?: (event: ModelStreamEvent) => void
  /** One settlement per API attempt, including billed attempts that fail. */
  onUsage?: (usage: TokenUsage, meta?: RequestUsageMeta) => void
}

export interface ModelResponse {
  thinkingSource?: string
  /** Provider-bound identity for opaque Responses output items. */
  responseSource?: string
  content: string
  toolCalls: ToolCall[]
  usage?: TokenUsage
  requestId?: string
  stopReason?: string
  reasoningContent?: string
  thinkingBlocks?: ThinkingBlock[]
  reasoningDetails?: unknown[]
  responseItems?: unknown[]
  cacheBreak?: CacheBreakResult
  cacheStall?: CacheStall
}

export interface ModelProvider {
  name: string
  /** The adapter can serialize a client-side search result and transient catalog. */
  readonly supportsClientToolSearch?: boolean
  /** Native extension only, including endpoint and beta checks. */
  supportsDynamicToolSearch?(): boolean
  /** Scope used to project opaque history before estimating this request. */
  replaySources?(model: string, signal?: AbortSignal): Promise<Pick<ChatMessage, 'responseSource' | 'thinkingSource'>>
  /** Actual output reserve when the adapter overrides a requested limit. */
  resolveOutputTokens?(request: Pick<ModelRequest, 'maxOutputTokens' | 'thinking'>): number
  /**
   * This adapter's own per-request image-count limit, when it declares one
   * below the local default (design §8). `undefined` means "no adapter limit
   * known" — the local cap applies on its own.
   */
  maxImagesPerRequest?(): number | undefined
  /**
   * This adapter's own per-image send-byte limit, when it declares one below
   * the local default (design §8/§11.1). `undefined` means "no adapter limit
   * known". Effective limits always take the stricter of local and adapter.
   */
  maxImageBytes?(): number | undefined
  /**
   * This adapter's own limit for the whole serialized request body, when it
   * declares one below the local default (design §11.1). `undefined` means
   * "no adapter limit known".
   */
  maxRequestBodyBytes?(): number | undefined
  createMessage(request: ModelRequest): Promise<ModelResponse>
}
