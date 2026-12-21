import type { ModelStreamEvent, PersistedQueuedMessage, SessionRecord, TokenUsage, ToolErrorCode, ToolResultDisplay } from '../../../harness/types.js'
import type { SessionEvent, SubagentActivity } from '../../../runtime/sessionController.js'
import type { ImageAttachmentRef } from '../../../media/types.js'
import type { PermissionRequestDto, ToolDisplayDto } from '../../../runtime/protocol/wire.js'
import { BROWSER_TOOL, browserStepOf, type BrowserStep } from './browserSteps.js'
import { COMPUTER_TOOL, computerResultOf, computerRow, computerStepOf, type ComputerResult, type ComputerStep } from './computerSteps.js'
import { parseCoordinationUpdate, parseThreadNoteMessage, type ThreadNotesData } from './threadNotes.js'
import { turnFailureCard, type TurnFailureCard } from './turnFailure.js'

/**
 * The transcript as data: a list of items plus whatever is still in flight.
 *
 * This is the DOM counterpart of `src/tui/transcript.ts`, and it is much
 * smaller for one reason — Ink's `<Static>` output cannot be retracted once a
 * later sibling is emitted, so the terminal has to partition items into
 * static/live and promote them in a strict order. A DOM node can simply be
 * replaced, so a streaming draft is just an item flagged `pending` that a later
 * record overwrites.
 *
 * `applySessionEvent` is exhaustive over `SessionEvent` with an `assertNever`
 * tail, so a new variant on the controller is a compile error here rather than
 * an event the desktop silently drops (which is exactly what shipped before:
 * six of the ten were ignored).
 *
 * DOM-free on purpose — `test/` imports this, and that puts it in the base
 * tsconfig program, which has no DOM lib.
 *
 * ## Activity runs
 *
 * **`items` stays the single authoritative list, and the activity runs are a pure
 * derivation over it** (`groupTranscript`). It is not a second structure the fold
 * has to keep in step.
 *
 * That is what makes the live/replay symmetry cheap rather than a standing risk:
 * the two agree on the runs exactly when they agree on `items`, which is one
 * property to test instead of two code paths to keep aligned. Every fact a run
 * needs therefore rides on an item — `turnId`, `createdAt` (the span a replayed
 * turn is timed by), `durationMs` on the turn's `duration` item (the authoritative
 * elapsed time), `interrupt` (an aborted turn).
 *
 * ## Live and replay produce the *same* items (§4.2, T3)
 *
 * Two rules buy that equality, and both are load-bearing:
 *
 * 1. **A thinking segment is one model request.** `message_start` closes the open
 *    segment and the next `thinking_delta` opens a new one, which is the shape
 *    `thinkingBlocks` replays into. (Before T3 a whole turn appended into one
 *    block, so the segment count itself differed between the two paths.)
 * 2. **The assistant record supersedes what streamed, in place.** The draft text
 *    and the open thinking segment are the same reasoning the record persists, so
 *    the record's items overwrite them at their existing positions — same order,
 *    and the same *ids*, which is what lets an open/closed toggle survive the
 *    commit and what makes the two trees compare field-for-field.
 *
 * Live items are stamped with `turnId` from the records already seen this turn, so
 * a streaming segment belongs to its turn before the turn ends.
 *
 * ## A tool is one step, not two rows (§4.5, T4)
 *
 * `tool_use` and `tool_result` share one item, keyed by the call's id, and the
 * result *merges into* the call rather than replacing it — the caption, the
 * arguments and the start time all live on the call side and are still what the
 * collapsed head reads after the result lands. The elapsed time falls out of the
 * two `createdAt`s, so no record gained a field for it.
 *
 * The caption itself is not guessed here any more: `ToolDisplayDto` is projected
 * host-side from `src/tools/display.ts` (T1), which is the same source the TUI
 * reads, and a lookup is handed in by the caller. Without one — an older host —
 * the previous key-guessing (`toolCallSummary` / `toolResultSummary`) still runs,
 * so an old client degrades rather than showing raw JSON.
 */

export type TranscriptItemKind =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'tool'
  | 'notice'
  | 'error'
  | 'subagent'
  | 'duration'
  | 'thread-notes'
  | 'receipt'
  | 'turn-failure'
  | 'compaction'
  | 'model-switch'

/**
 * How the host captions a `tool_use` record, by record id.
 *
 * A function rather than the map itself: `SessionClient` accumulates captions as
 * payloads arrive and a `tool_result` ten seconds later is drawn under the same
 * header, so the fold has to ask at the moment it builds the item.
 */
export type ToolDisplayLookup = (recordId: string) => ToolDisplayDto | undefined

/**
 * §3's four states, plus `interrupted` for an `Agent` call the stop cut off. The
 * colour is never the only carrier; see `toolStatusLabel`.
 */
export type ToolStepStatus = 'awaiting-approval' | 'running' | 'done' | 'failed' | 'interrupted'

/**
 * The sub-agent run behind an `Agent` call (§6.2 Agent): the facts its own
 * `subagent_transcript` record carries. The record is appended to the parent
 * session beside the call's `tool_result`, so these land on the step rather
 * than painting a second row for the same run.
 */
export interface SubagentRun {
  readonly subagentType: string
  /** The run's own id, which names its transcript file. */
  readonly agentId?: string
  /** The model the run used — the same string the result's `headerSuffix` carries. */
  readonly model?: string
  /** How many tool calls the sub-agent made. */
  readonly toolUseCount?: number
  /** The run's persisted transcript: its final report. */
  readonly summary?: string
  readonly usage?: TokenUsage
  /** Elapsed through the run's completion, rather than its background start notice. */
  readonly durationMs?: number
}

/** A running sub-agent's latest tool, from `tool-progress`'s `subagents`. */
export interface SubagentLive {
  readonly tool: string
  readonly summary: string
  readonly toolCount: number
  readonly agentId?: string
}

/**
 * Everything a tool step's head and body need, gathered from both records.
 *
 * The call side (`displayName`, `useSummary`, `startedAt`) survives the result
 * merging in; the result side adds `headerSuffix`, the body, and the elapsed time.
 */
export interface ToolStepDetail {
  /** `Tool.userFacingName(input)` via the DTO, else the raw tool name. */
  readonly displayName: string
  /** `Tool.getToolUseSummary(input)` via the DTO, else the guessed argument. */
  readonly useSummary: string
  /** Unabridged Read argument, never the potentially clipped display caption. */
  readonly filePath?: string
  /** `ToolResultDisplay.headerSuffix` — the result's own trailing note. */
  readonly headerSuffix?: string
  /** `ToolResultDisplay.summary` — the expanded body's own header (§6.2 兜底). */
  readonly resultSummary?: string
  /** `ToolResultDisplay.detail`; the body prefers it over `content`. */
  readonly detail?: string
  /** The raw `tool_result.content`, the body's fallback. */
  readonly content?: string
  /**
   * `ToolResultRecord.errorCode`, carried only by a failed result. §6.2's
   * common body rule — the failure's code on a line of its own — is drawn by
   * each family from this.
   */
  readonly errorCode?: ToolErrorCode
  /** `tool_use.createdAt`, kept so a late result can still measure the span. */
  readonly startedAt?: string
  /** `tool_result.createdAt − tool_use.createdAt`; absent if either is unparseable. */
  readonly durationMs?: number
  /** A live permission request is actually waiting for the user. Never inferred from records. */
  readonly awaitingApproval?: boolean
  /** `Bash`, `Monitor`, and `Agent`: the model's short description (`input.description`). */
  readonly description?: string
  /** `Bash` and `Monitor` only: the full command (`input.command`), untruncated, for the body and its copy button. */
  readonly command?: string
  /** The Browser family: which operation ran and the arguments it was given (`model/browserSteps.ts`). */
  readonly browser?: BrowserStep
  readonly computer?: ComputerStep
  readonly computerResult?: ComputerResult
  /** Pictures the result carried, including screenshots. */
  readonly images?: readonly ImageAttachmentRef[]
  /** The Agent family: the task the parent handed the sub-agent (`input.task`). */
  readonly task?: string
  /** The Agent family: the sub-agent run's own facts (§6.2 Agent). */
  readonly subagent?: SubagentRun
  /** The Agent family: `input.subagent_type`, drawn as a quiet tag beside the name. */
  readonly agentType?: string
  /** The Agent family, while the run is going: the tool it started last and how many so far. */
  readonly live?: SubagentLive
  /** The Agent family: the call has returned but its run is still going (`withDetachedRuns`). */
  readonly detached?: boolean
  /** `TodoWrite` only: the `3/6` the head shows (§4.4). */
  readonly progress?: { readonly completed: number; readonly total: number }
  /** `AskUserQuestion`: the questions asked (`input.questions[].question`), in order. */
  readonly questions?: readonly string[]
  /** `AskUserQuestion`: what the user answered, by question text (`display.answers`). */
  readonly answers?: Readonly<Record<string, string>>
  /** `ExitPlanMode`: how the user settled the plan, from its `plan_mode_outcome` record. */
  readonly plan?: PlanOutcome
  /**
   * The caption came from the host DTO rather than from guessing at `input`.
   *
   * It decides whether the result may rewrite the collapsed line: a captioned
   * step keeps the call's head and puts the result in its body, while a DTO-less
   * one falls back to the old `Read → contents` single line.
   */
  readonly captioned?: boolean
  /** The call works on the project's memory (`ToolDisplayDto.memory`). */
  readonly memory?: true
  /** A memory `Write`: the `description` line of the frontmatter it wrote. */
  readonly memoryNote?: string
}

export type PlanDecision = 'approve_restore_keep' | 'approve_auto_keep' | 'approve_bypass_keep' | 'reject'

export interface PlanOutcome {
  readonly decision: PlanDecision
  /** A rejection's feedback; absent when the user declined without a word. */
  readonly feedback?: string
  readonly planContent?: string
}

/** What a settled AskUserQuestion or ExitPlanMode leaves in the conversation. */
export type Receipt =
  | { readonly kind: 'question'; readonly rows: readonly { readonly question: string; readonly answer?: string }[] }
  | { readonly kind: 'plan'; readonly accepted: boolean; readonly text: string; readonly planContent?: string }

/** One picture on a message that is being sent: a stored ref, or a file still being read. */
export type PendingSendImage =
  | { readonly kind: 'ready'; readonly ref: ImageAttachmentRef }
  | { readonly kind: 'loading'; readonly name: string; readonly previewUrl?: string }

/** A message the composer has taken but the host does not have yet — its images are still importing. */
export interface PendingSendEntry {
  readonly id: string
  readonly text: string
  readonly images: readonly PendingSendImage[]
  readonly createdAt: string
}

export interface TranscriptItem {
  /** Stable within a state: a record id, or a synthetic key for live items. */
  readonly id: string
  readonly kind: TranscriptItemKind
  /** The record identity behind a live or aliased assistant row. */
  readonly messageId?: string
  readonly text: string
  /**
   * The image refs a user message was submitted with (S12): line facts for the
   * row under the bubble — `[图片 1：name，W×H]`, the TUI's own wording. Absent
   * on every other kind, and on records from before images existed.
   */
  readonly images?: readonly ImageAttachmentRef[]
  /**
   * On a message staged in the composer and not yet the host's: the pictures it
   * will carry, in the order they were attached. A `loading` row is still being
   * read or imported and paints a local preview until its ref exists.
   */
  readonly pendingImages?: readonly PendingSendImage[]
  /** Still arriving: a streaming draft, or a tool with no result yet. */
  readonly pending?: boolean
  readonly failed?: boolean
  readonly toolName?: string
  /** The turn this item belongs to. Absent = outside every turn. */
  readonly turnId?: string
  /** On a user message: the latest retry starts a new timing span without changing the message time. */
  readonly retryStartedAt?: string
  /** The originating record's timestamp; the fallback source of a group's duration. */
  readonly createdAt?: string
  /**
   * On a `duration` item: the turn's measured elapsed time, in ms. On a thinking
   * block: how long the model reasoned, from its first delta to its last
   * `thinking_stop` — measured live only, so a replayed block has none.
   */
  readonly durationMs?: number
  /** On a thinking block still being measured: its first delta's wall clock. */
  readonly startedAt?: number
  /** On the notice minted by a `turn_interruption`: this turn was aborted. */
  readonly interrupt?: boolean
  /** On a `tool` item: both records' worth of head and body (§4.5). */
  readonly tool?: ToolStepDetail
  /**
   * The model that wrote this message — `ChatMessage.model`, assistant records
   * only. A streaming draft has none: the field arrives with the record that
   * supersedes it, which is also why the view may not treat its absence as a
   * fault.
   */
  readonly model?: string
  /**
   * On a user message sent through the host's queue: that queued message's id,
   * so {@link withQueuedMessages} stops drawing it once it is in the transcript.
   */
  readonly queuedMessageId?: string
  /** Absent once the message has entered the agent's conversation. */
  readonly delivery?: 'staged' | 'queued'
  /** On a `thread-notes` item: the wake message's / update's notes, drawn as cards. */
  readonly threadNotes?: ThreadNotesData
  /** On a `receipt` item, which `groupTranscript` derives from a settled tool step. */
  readonly receipt?: Receipt
  /** On a `turn-failure` item: the error card's words and whether it offers 重试. */
  readonly failure?: TurnFailureCard
  /** On a `model-switch` item: the previous and new API model ids once a request ran on the new one. */
  readonly modelSwitch?: { readonly from: string; readonly to: string }
}

/** One step inside an activity run. `text` is the body; heads are the view's job. */
export type ActivityStep =
  | { readonly kind: 'thinking'; readonly id: string; readonly text: string; readonly pending?: boolean; readonly durationMs?: number; readonly startedAt?: number }
  | {
      readonly kind: 'tool'
      readonly id: string
      readonly text: string
      readonly toolName?: string
      readonly pending?: boolean
      readonly failed?: boolean
      readonly status: ToolStepStatus
      readonly tool: ToolStepDetail
    }
  | { readonly kind: 'subagent'; readonly id: string; readonly text: string; readonly pending?: boolean }
  // `TodoWrite`: a single line that never expands — the list itself lives in the
  // task panel above the composer.
  | {
      readonly kind: 'task'
      readonly id: string
      readonly text: string
      readonly toolName?: string
      readonly pending?: boolean
      readonly failed?: boolean
      readonly status: ToolStepStatus
      readonly tool: ToolStepDetail
    }

/**
 * A stretch of work between two pieces of prose: consecutive thinking, tools,
 * to-do writes and sub-agent runs. It is drawn as one summary line that opens
 * into a card with a row per step.
 */
export interface ActivityRun {
  /** `run:` plus the first step's id: stable, and apart from the step's own disclosure id. */
  readonly id: string
  readonly turnId?: string
  readonly steps: readonly ActivityStep[]
  /** `aborted`: the turn was interrupted right after this run. */
  readonly status: 'running' | 'done' | 'aborted'
  readonly failedCount: number
}

/**
 * The transcript as the view reads it, in order: loose items (messages, notices,
 * the turn's elapsed line) interleaved with activity runs.
 */
export type TranscriptEntry =
  | { readonly kind: 'item'; readonly item: TranscriptItem }
  | { readonly kind: 'run'; readonly run: ActivityRun }

export interface TranscriptState {
  /** The completed turn owning the live output token count. */
  readonly lastTurnId?: string
  readonly items: readonly TranscriptItem[]
  /** Bumped by a `transcript-reset` that asked for one; a view may use it as a key. */
  readonly generation: number
  /** In-flight tool summary line, from `tool-progress`. */
  readonly toolProgress: string | undefined
  readonly isThinking: boolean
  /**
   * How many thinking blocks this state has ever minted, and the source of their
   * ids. **Not** `items.length`: `turn-end` drops the draft, so the list shrinks
   * and two blocks could be minted at the same length — one toggle would then
   * fold both.
   */
  readonly thinkingCount: number
  /** Per-session presentation identities survive a streamed item's commit.
   * Canonical record ids stay in items for replay and protocol comparisons. */
  readonly presentationIds?: ReadonlyMap<string, string>
  readonly draftCount?: number
  /**
   * The turn whose records are arriving — the stamp live items inherit so they
   * join their activity group before `turn-end` (§4.1). Learned from the records
   * themselves; cleared when the turn ends.
   */
  readonly turnId?: string
  /**
   * The thinking segment `thinking_delta` extends. `message_start` closes it and
   * the assistant record replaces it, so «which segment is open» is explicit
   * rather than inferred from `pending` — the last *sealed* block would otherwise
   * be reopened by the next request's first delta (§4.2).
   */
  readonly liveThinkingId?: string
  /** A wait the loop announced that no record shows: a compaction or a retry backoff (`model/waiting.ts`). */
  readonly phase?: TurnPhase
  readonly activity?: LiveActivity
}

export type LiveActivity =
  | { readonly kind: 'requesting' }
  | { readonly kind: 'thinking'; readonly index?: number; readonly startedAt?: number }
  | { readonly kind: 'responding'; readonly index?: number; readonly lastTextAt?: number }
  | { readonly kind: 'tool-input'; readonly call: DraftCall }
  | { readonly kind: 'batch'; readonly ids: readonly string[]; readonly lastResultAt?: number }

export interface DraftCall {
  readonly name: string
  readonly index?: number
  /** The arguments' JSON so far, kept only up to `DRAFT_CALL_PEEK` characters. */
  readonly input: string
}

/** Enough of the arguments to find a leading `filePath` or `description`. */
const DRAFT_CALL_PEEK = 1024

export type TurnPhase =
  | { readonly kind: 'compacting' }
  | { readonly kind: 'retrying'; readonly attempt: number; readonly reason: RetryReason }

export type RetryReason = Extract<ModelStreamEvent, { type: 'retry' }>['reason']

/** What the caller must act on outside the transcript itself. */
export interface TranscriptOutcome {
  readonly state: TranscriptState
  /**
   * An interrupted prompt the controller rolled back. The composer has to take
   * this back or the user's message is destroyed — the record is already gone
   * from disk by the time this arrives.
   */
  readonly restoreInput?: string
  /**
   * The images the same rollback returned: the drafts to rebuild beside the
   * restored text (S11). Same `applySessionEvent` edge, same once-only rule.
   */
  readonly restoreImages?: readonly ImageAttachmentRef[]
  /** A model switch the loop performed by itself (fallback activation). */
  readonly activeModel?: string
}

const DRAFT_ID = '__draft__'
/** The live 「正在压缩上下文」 line; the boundary record's own line takes its place. */
const COMPACTING_ID = '__compacting__'

export function createTranscriptState(
  records: readonly SessionRecord[] = [],
  toolDisplays?: ToolDisplayLookup,
): TranscriptState {
  const retries = records.filter(record => record.type === 'turn_retry')
  const visible = collapseById(records.flatMap(record => recordItems(record, toolDisplays)))
  let items = applyRetries(visible, retries)
  for (const record of records) {
    if (record.type === 'subagent_task') items = applySubagentTask(items, record)
  }
  return {
    items: mergeAdjacentThinking(items),
    generation: 0,
    toolProgress: undefined,
    isThinking: false,
    thinkingCount: 0,
  }
}

const presentedItems = new WeakMap<TranscriptItem, TranscriptItem>()

/** The DOM and disclosure state share these ids; records keep their own ids.
 * Aliases belong to this session and disappear with transcript-reset. */
export function presentationTranscript(state: TranscriptState): TranscriptState {
  if (!state.presentationIds?.size) return state
  return {
    ...state,
    items: state.items.map((item) => {
      const id = state.presentationIds?.get(item.id)
      if (id === undefined) return item
      const cached = presentedItems.get(item)
      if (cached?.id === id) return cached
      const presented = item.kind === 'assistant' && item.id !== DRAFT_ID
        ? { ...item, id, messageId: item.id }
        : { ...item, id }
      presentedItems.set(item, presented)
      return presented
    }),
  }
}

/** Only a real, unanswered UI request marks a call as waiting on the user. */
export function withPendingApprovals(
  state: TranscriptState,
  requests: readonly Pick<PermissionRequestDto, 'toolUseId' | 'agent'>[],
): TranscriptState {
  const calls = new Set(requests.flatMap((request) => !request.agent && request.toolUseId ? [request.toolUseId] : []))
  const agents = new Set(requests.flatMap((request) => request.agent ? [request.agent.id] : []))
  let changed = false
  const items = state.items.map((item) => {
    if (item.tool === undefined) return item
    const agentId = item.tool.live?.agentId ?? item.tool.subagent?.agentId
    const waiting = (item.pending === true || item.tool.detached === true)
      && (calls.has(item.id) || (agentId !== undefined && agents.has(agentId)))
    if (waiting === (item.tool.awaitingApproval === true)) return item
    changed = true
    const { awaitingApproval: _awaiting, ...tool } = item.tool
    return { ...item, tool: waiting ? { ...tool, awaitingApproval: true } : tool }
  })
  return changed ? { ...state, items } : state
}

/**
 * Marks the `Agent` calls whose run outlives the call — a background run settles
 * its call at once with a start notice — from the live background-task registry,
 * never from records: a run the app lost on exit is simply over.
 */
export function withDetachedRuns(state: TranscriptState, running: ReadonlySet<string>): TranscriptState {
  if (running.size === 0) return state
  return {
    ...state,
    items: state.items.map((item) => item.toolName === AGENT_TOOL && item.tool !== undefined && running.has(item.id)
      ? { ...item, tool: { ...item.tool, detached: true } }
      : item),
  }
}

/**
 * The transcript with the host's queued messages drawn as user bubbles at its
 * tail: a message sent mid-turn shows the moment it is sent, and joins the turn
 * at its next step. One the transcript already carries is not drawn twice.
 */
export function withQueuedMessages(
  state: TranscriptState,
  queued: readonly PersistedQueuedMessage[],
): TranscriptState {
  if (queued.length === 0) return state
  const shown = new Set(state.items.flatMap((item) => item.queuedMessageId ? [item.queuedMessageId] : []))
  const waiting = queued.filter((message) => !shown.has(message.id))
  if (waiting.length === 0) return state
  return {
    ...state,
    items: [...state.items, ...waiting.map((message): TranscriptItem => ({
      id: `queued:${message.id}`,
      kind: 'user',
      text: message.content,
      ...(message.images && message.images.length > 0 ? { images: message.images } : {}),
      queuedMessageId: message.id,
      delivery: 'queued',
      createdAt: message.createdAt,
    }))],
  }
}

/**
 * The transcript with the messages the composer has taken but not yet handed
 * over — a send whose images are still importing.
 *
 * Drawn at the tail like a queued message, and for the same reason: the message
 * appears at the moment the reader sends it, not when a picture finishes
 * decoding. The host's `turn-start` then carries the same words, so the reader
 * sees one message rather than a second one arriving behind it.
 */
export function withPendingSends(state: TranscriptState, pending: readonly PendingSendEntry[]): TranscriptState {
  if (pending.length === 0) return state
  return {
    ...state,
    items: [...state.items, ...pending.map((entry): TranscriptItem => ({
      id: `sending:${entry.id}`,
      kind: 'user',
      delivery: 'staged',
      text: entry.text,
      createdAt: entry.createdAt,
      ...(entry.images.length > 0 ? { pendingImages: entry.images } : {}),
    }))],
  }
}

/**
 * Marks the newest turn failure as retryable: nothing has been sent since, and
 * the message it failed on is still on screen to run again. A later user
 * message retires the buttons; a retry removes the card.
 */
export function withFailureActions(state: TranscriptState): TranscriptState {
  let index = -1
  for (let i = state.items.length - 1; i >= 0; i -= 1) {
    const kind = state.items[i]!.kind
    if (kind === 'user') return state
    if (kind === 'turn-failure') {
      index = i
      break
    }
  }
  const failure = state.items[index]?.failure
  if (failure === undefined || !state.items.some((item) => item.kind === 'user' && item.id === failure.userMessageId)) return state
  return {
    ...state,
    items: state.items.map((item, i) => (i === index ? { ...item, failure: { ...failure, retryable: true } } : item)),
  }
}

function applyRetries(
  items: readonly TranscriptItem[],
  retries: readonly { failureId: string; userMessageId: string; createdAt: string }[],
): readonly TranscriptItem[] {
  if (retries.length === 0) return items
  const failures = new Set(retries.map(retry => retry.failureId))
  const starts = new Map(retries.map(retry => [retry.userMessageId, retry.createdAt]))
  return items.filter(item => !failures.has(item.id)).map(item => {
    const retryStartedAt = starts.get(item.id)
    return retryStartedAt === undefined ? item : { ...item, retryStartedAt }
  })
}

export function applySessionEvent(
  state: TranscriptState,
  event: SessionEvent,
  toolDisplays?: ToolDisplayLookup,
  /** The wall clock at delivery. Absent = thinking goes unmeasured (tests, replays). */
  now?: number,
): TranscriptOutcome {
  switch (event.type) {
    case 'turn-start':
      // A retry runs on the message already on screen; the failure it retries goes.
      if (event.retryOf !== undefined) {
        const items = applyRetries(state.items, [{
          failureId: event.retryOf, userMessageId: event.messageId, createdAt: event.createdAt,
        }])
        return { state: { ...state, items, isThinking: false } }
      }
      // A wake turn's input is reminders for the model, hidden on replay too.
      if (isSystemReminderBlock(event.displayInput)) return { state: { ...state, isThinking: false } }
      // The user message arrives as a record too, but only after the turn has
      // done its first I/O; showing it now is what makes Enter feel immediate.
      return {
        state: {
          ...state,
          items: [...state.items, parseThreadNoteMessage(event.displayInput) ? {
            id: event.messageId,
            kind: 'thread-notes',
            text: event.displayInput,
            threadNotes: parseThreadNoteMessage(event.displayInput)!,
          } : {
            id: event.messageId,
            kind: 'user',
            text: event.displayInput,
            ...(event.images && event.images.length > 0 ? { images: event.images } : {}),
            ...(event.queuedMessageId ? { queuedMessageId: event.queuedMessageId } : {}),
          }],
          isThinking: false,
        },
      }

    case 'record': {
      const { record } = event
      let base = state
      if (record.type === 'message' && record.role !== 'user') {
        base = { ...state, activity: undefined, isThinking: false }
      } else if (record.type === 'compact_boundary' || record.type === 'compact_attempt_failed') {
        base = endCompaction(state)
      } else if (record.type === 'tool_use' && state.activity?.kind === 'batch' && !state.activity.ids.includes(record.id)) {
        base = { ...state, activity: undefined }
      } else if (record.type === 'tool_result' && state.activity?.kind === 'batch' && state.activity.ids.includes(record.toolUseId)) {
        base = { ...state, activity: { ...state.activity, lastResultAt: now } }
      }
      return { state: applyRecord(base, record, toolDisplays) }
    }

    case 'stream':
      return { state: applyStream(state, event.event, now) }

    case 'tool-progress':
      return { state: {
        ...state,
        toolProgress: event.listContent,
        items: withSubagentActivity(state.items, event.subagents ?? []),
      } }

    case 'notice':
      return {
        state: {
          ...state,
          items: [...state.items, {
            id: `notice-${state.items.length}`,
            kind: event.level === 'error' ? 'error' : 'notice',
            text: event.content,
          }],
        },
      }

    case 'transcript-reset': {
      const base = createTranscriptState(event.records, toolDisplays)
      return {
        state: {
          ...base,
          items: [
            ...base.items,
            ...event.systemMessages.map((text, index) => ({
              id: `reset-notice-${index}`,
              kind: 'notice' as const,
              text,
            })),
          ],
          generation: event.bumpGeneration ? state.generation + 1 : state.generation,
        },
      }
    }

    case 'session-meta':
      // The window's chrome names the session, not the transcript: the header
      // and the sidebar read it off `WireLaneInfo`, which the host rebroadcasts
      // for this event. Nothing to add to the conversation.
      return { state }

    case 'restore-input':
      return {
        state,
        restoreInput: event.text,
        ...(event.images && event.images.length > 0 ? { restoreImages: event.images } : {}),
      }

    case 'active-model':
      return { state, activeModel: event.model.model }

    case 'turn-end': {
      // Drop a draft that never became a record (an aborted or failed turn), or
      // it would sit there looking like it was still arriving. Thinking is *not*
      // dropped: it is this turn's reasoning, and it stays as steps.
      //
      // Only a completed attempt contributes to the reply footer. Retries reuse the turn id.
      const items = closeThinkingSegments(state.items.filter((item) => item.id !== DRAFT_ID))
      const summary = formatTurnSummary(event)
      return {
        state: {
          ...state,
          items: summary
            ? [...items, {
                id: `duration-${items.length}`,
                kind: 'duration',
                text: summary,
                durationMs: event.durationMs,
                ...(state.turnId === undefined ? {} : { turnId: state.turnId }),
              }]
            : items,
          toolProgress: undefined,
          isThinking: false,
          turnId: undefined,
          lastTurnId: state.turnId,
          liveThinkingId: undefined,
          phase: undefined,
          activity: undefined,
        },
      }
    }
  }

  // Not a `default` branch, and it must not become one: this is what makes a new
  // `SessionEvent` variant a compile error instead of a silently dropped event.
  return assertNever(event)
}

export function formatTurnSummary(event: Extract<SessionEvent, { type: 'turn-end' }>): string | undefined {
  if (event.aborted || event.failed) return undefined
  return `已处理 ${formatWorkedDuration(event.durationMs)}`
}

/**
 * `7 分 38 秒`: the units are written out in Chinese like the rest of the
 * window — `7m 38s` was the one English shape left in a Chinese sentence
 * (「已处理 7m 38s」).
 *
 * Sub-second turns keep a tenth, because `已处理 0 秒` reads as a broken clock.
 * Above a second the fraction is noise, so it floors.
 */
export function formatWorkedDuration(ms: number): string {
  const total = Math.max(0, ms) / 1000
  if (total < 1) return `${Math.round(total * 10) / 10} 秒`
  const seconds = Math.floor(total)
  const minutes = Math.floor(seconds / 60)
  return minutes > 0 ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`
}

/**
 * Closes every open thinking segment: clears `pending`, which is what the view
 * reads as "stop breathing, collapse me".
 *
 * Written as a sweep rather than a lookup of the open one, so a segment that
 * somehow missed its `message_start` is closed by the next `turn-end` instead of
 * breathing forever.
 */
function closeThinkingSegments(items: readonly TranscriptItem[]): TranscriptItem[] {
  return items.map((item) => (item.kind === 'thinking' && (item.pending === true || item.startedAt !== undefined) ? closeSegment(item) : item))
}

function closeSegment(item: TranscriptItem): TranscriptItem {
  const { pending: _pending, startedAt: _startedAt, ...closed } = item
  return closed
}

function applyStream(state: TranscriptState, event: Extract<SessionEvent, { type: 'stream' }>['event'], now?: number): TranscriptState {
  switch (event.type) {
    case 'tool_batch':
      return { ...state, activity: { kind: 'batch', ids: event.ids } }
    case 'request_start':
      return {
        ...state,
        isThinking: false,
        activity: { kind: 'requesting' },
        phase: state.phase?.kind === 'retrying' ? undefined : state.phase,
      }
    case 'text_delta': {
      const fresh = indexOfItem(state.items, DRAFT_ID) === -1
      let presentationIds = state.presentationIds
      if (fresh) {
        const next = new Map(presentationIds)
        next.set(DRAFT_ID, `__streamed-text-${state.draftCount ?? 0}`)
        presentationIds = next
      }
      const visible = event.text.trim().length > 0 || state.activity?.kind === 'responding'
      const items = visible && state.isThinking ? pauseThinking(state, stampThinkingDuration(state, now)) : state.items
      return {
        ...state,
        isThinking: !visible && state.isThinking,
        activity: visible ? { kind: 'responding', index: event.index, lastTextAt: now } : state.activity,
        items: appendToLive(items, DRAFT_ID, 'assistant', event.text, state.turnId, event.messageId),
        presentationIds,
        draftCount: (state.draftCount ?? 0) + (fresh ? 1 : 0),
      }
    }
    case 'text_stop':
      if (state.activity?.kind !== 'responding' || state.activity.index !== event.index) return state
      return { ...settleDraft(state), activity: undefined }
    case 'message_stop': {
      const settled = settleDraft(state)
      return { ...settled, activity: undefined, isThinking: false, items: pauseThinking(state, settled.items) }
    }
    case 'tool_input_start':
    case 'tool_input_delta': {
      const call = state.activity?.kind === 'tool-input' ? state.activity.call : undefined
      const prior = event.type === 'tool_input_delta' && call?.index === event.index ? call : undefined
      const name = event.name ?? prior?.name ?? ''
      if (prior && prior.input.length >= DRAFT_CALL_PEEK && prior.name === name) return state
      const input = event.type === 'tool_input_start' ? '' : ((prior?.input ?? '') + event.partialJson).slice(0, DRAFT_CALL_PEEK)
      const settled = call ? state : settleDraft(state)
      return {
        ...settled,
        items: state.isThinking ? pauseThinking(settled, stampThinkingDuration(settled, now)) : settled.items,
        isThinking: false,
        activity: { kind: 'tool-input', call: { name, index: event.index, input } },
      }
    }
    case 'retry':
      // A stream that failed partway leaves its draft pending; settled, so the
      // row can say the request is being sent again.
      return {
        ...state,
        items: settleDraft(state).items.filter((item) => item.id !== state.liveThinkingId),
        liveThinkingId: undefined,
        isThinking: false,
        activity: undefined,
        phase: { kind: 'retrying', attempt: event.attempt, reason: event.reason },
      }
    case 'compact':
      if (event.phase === 'end') return endCompaction(state)
      return {
        ...state,
        activity: undefined,
        phase: { kind: 'compacting' },
        items: [...state.items, { id: COMPACTING_ID, kind: 'compaction', text: '正在压缩上下文', pending: true }],
      }
    case 'thinking_start':
    case 'thinking_delta': {
      const current = state.activity
      const continuing = event.type === 'thinking_delta' && current?.kind === 'thinking' && current.index === event.index
      const thinking = continuing ? state : {
        ...settleDraft(state),
        isThinking: true,
        activity: { kind: 'thinking' as const, index: event.index, startedAt: now },
      }
      if (event.type === 'thinking_start') return thinking
      return appendThinking(thinking, event.thinking, continuing ? current.startedAt : now)
    }
    case 'context_trim_notice':
      return {
        ...state,
        items: [...state.items, { id: `context-trim-${state.items.length}`, kind: 'notice', text: event.message, turnId: state.turnId }],
      }
    case 'thinking_stop':
      if (state.activity?.kind !== 'thinking' || state.activity.index !== event.index) return state
      return { ...state, activity: undefined, isThinking: false, items: pauseThinking(state, stampThinkingDuration(state, now)) }
    case 'message_start': {
      // One model request is one thinking segment (§4.2): a second request within
      // the turn — a tool round trip — closes the open segment and the next delta
      // opens a fresh one, which is exactly what replaying `thinkingBlocks` per
      // record produces. The previous draft has already been replaced by its
      // record; the filter only catches a request that produced no message at all.
      // The response has begun, so a retry that was waiting for it is over.
      const { phase, ...rest } = state
      return {
        ...rest,
        ...(phase?.kind === 'compacting' ? { phase } : {}),
        items: closeThinkingSegments(state.items.filter((item) => item.id !== DRAFT_ID)),
        liveThinkingId: undefined,
        activity: { kind: 'requesting' },
        isThinking: false,
      }
    }
    default:
      return state
  }
}

function endCompaction(state: TranscriptState): TranscriptState {
  const { phase, ...rest } = state
  return {
    ...(phase?.kind === 'compacting' ? rest : state),
    items: state.items.filter((item) => item.id !== COMPACTING_ID),
  }
}

function settleDraft(state: TranscriptState): TranscriptState {
  const index = indexOfItem(state.items, DRAFT_ID)
  if (index === -1 || state.items[index]!.pending !== true) return state
  const items = [...state.items]
  const { pending: _pending, ...settled } = items[index]!
  items[index] = settled
  return { ...state, items }
}

/**
 * The item's slot, checking the tail first.
 *
 * Both callers are looking for the block a *delta* extends, which is the last
 * item in all but the rare case where a record landed after it — and a delta
 * arrives per streamed token, so a full scan here is a walk of the whole
 * conversation per token.
 */
function indexOfItem(items: readonly TranscriptItem[], id: string): number {
  const last = items.length - 1
  if (last >= 0 && items[last]!.id === id) return last
  return items.findIndex((item) => item.id === id)
}

/**
 * Appends to the live item of that id, creating it if absent.
 */
function appendToLive(
  items: readonly TranscriptItem[],
  id: string,
  kind: TranscriptItemKind,
  text: string,
  turnId: string | undefined,
  messageId: string | undefined,
): TranscriptItem[] {
  const index = indexOfItem(items, id)
  if (index === -1) {
    return [...items, { id, kind, text, pending: true, ...(turnId === undefined ? {} : { turnId }),
      ...(messageId ? { messageId } : {}) }]
  }
  const next = [...items]
  const existing = next[index]!
  next[index] = { ...existing, text: existing.text + text, pending: true }
  return next
}

/**
 * A delta extends the segment `liveThinkingId` names, and mints a new one when
 * there is none open — which is the state `message_start`, the committing record
 * and `turn-end` all leave behind. Keying on an explicit id rather than on "the
 * last pending block" is what makes a *closed* segment stay closed: a delta after
 * a tool round trip has to start a second segment, not reopen the first (§4.2).
 *
 * A `transcript-reset` rebuilds the state, so the id cannot outlive the items it
 * points at.
 */
function appendThinking(state: TranscriptState, text: string, now?: number): TranscriptState {
  const index = state.liveThinkingId === undefined
    ? -1
    : indexOfItem(state.items, state.liveThinkingId)
  if (index === -1) {
    const id = `thinking-${state.thinkingCount}`
    return {
      ...state,
      thinkingCount: state.thinkingCount + 1,
      liveThinkingId: id,
      items: [...state.items, {
        id,
        kind: 'thinking',
        text,
        pending: true,
        ...(now === undefined ? {} : { startedAt: now }),
        ...(state.turnId === undefined ? {} : { turnId: state.turnId }),
      }],
    }
  }
  const items = [...state.items]
  const existing = items[index]!
  items[index] = { ...existing, text: existing.text + text, pending: true }
  return { ...state, items }
}

/**
 * A stop pauses the open segment: it is no longer arriving, but it stays the one
 * the next delta of the same request extends — and resumes.
 */
function pauseThinking(state: TranscriptState, items: readonly TranscriptItem[]): readonly TranscriptItem[] {
  const index = state.liveThinkingId === undefined ? -1 : indexOfItem(items, state.liveThinkingId)
  if (index === -1 || items[index]!.pending !== true) return items
  const { pending: _pending, ...paused } = items[index]!
  const next = [...items]
  next[index] = paused
  return next
}

/**
 * The open segment's elapsed time so far, rewritten at every `thinking_stop`: a
 * request may reason in more than one block, and the segment spans them all.
 */
function stampThinkingDuration(state: TranscriptState, now: number | undefined): readonly TranscriptItem[] {
  if (now === undefined || state.liveThinkingId === undefined) return state.items
  const index = indexOfItem(state.items, state.liveThinkingId)
  const open = index === -1 ? undefined : state.items[index]!
  if (open?.startedAt === undefined) return state.items
  const items = [...state.items]
  items[index] = { ...open, durationMs: Math.max(0, now - open.startedAt) }
  return items
}

function applyRecord(
  state: TranscriptState,
  record: SessionRecord,
  toolDisplays: ToolDisplayLookup | undefined,
): TranscriptState {
  if (record.type === 'subagent_task') {
    const items = applySubagentTask(state.items, record)
    return items === state.items ? state : { ...state, items }
  }

  // Live items inherit the turn from the records already seen, so a streaming
  // segment is inside its group before `turn-end` names the turn (§4.1).
  const turnId = recordStamp(record).turnId ?? state.turnId

  if (record.type === 'turn_retry') {
    const items = applyRetries(state.items, [record])
    return { ...state, turnId, items }
  }

  const produced = recordItems(record, toolDisplays)
  if (produced.length === 0) return { ...state, turnId }

  // An assistant message *replaces* what streamed rather than following it.
  // Appending both is the duplicate-bubble bug the terminal avoids by never
  // committing a live message twice.
  const commits = record.type === 'message' && record.role !== 'user'
  const next = commits ? state.items.filter((item) => item.id !== DRAFT_ID) : [...state.items]
  const pending = [...produced]
  let liveThinkingId = state.liveThinkingId
  const presentationIds = commits ? new Map(state.presentationIds) : undefined

  if (commits) {
    const draftId = presentationIds?.get(DRAFT_ID)
    if (draftId !== undefined) presentationIds!.set(record.id, draftId)
    presentationIds?.delete(DRAFT_ID)
    // The open segment and this record's `thinkingBlocks` are the same reasoning.
    // Overwriting in place keeps the position *and* the id it replays under, which
    // is what makes the live tree and the replayed tree comparable field by field
    // — and what keeps a toggle the user set mid-stream pointing at the same step.
    const open = liveThinkingId === undefined ? -1 : next.findIndex((item) => item.id === liveThinkingId)
    if (open !== -1) {
      const replayed = pending.findIndex((item) => item.kind === 'thinking')
      // No persisted blocks (thinking off, or an older provider): keep what
      // streamed and merely close it, rather than deleting reasoning that is real.
      if (replayed === -1) next[open] = closeSegment(next[open]!)
      else {
        const committed = pending.splice(replayed, 1)[0]!
        presentationIds!.set(committed.id, state.presentationIds?.get(next[open]!.id) ?? next[open]!.id)
        // The record knows the reasoning, not how long it took; only the live
        // segment was there to time it.
        const { durationMs } = next[open]!
        next[open] = durationMs === undefined ? committed : { ...committed, durationMs }
      }
    }
    liveThinkingId = undefined
  }

  // A tool_result *merges into* the call row it answers — it does not replace it
  // (§4.5). The caption and the start time only exist on the call side. The
  // sub-agent run's transcript takes the same in-place merge, keyed by the
  // record's own pointer at its parent call (§6.2 Agent).
  const mergeKey = record.type === 'tool_result'
    ? record.toolUseId
    : record.type === 'subagent_transcript'
      ? record.parentToolUseId
      : record.type === 'plan_mode_outcome'
        ? record.toolUseId
        : undefined
  if (mergeKey !== undefined) {
    const answered = next.findIndex((item) => item.id === mergeKey)
    if (answered !== -1) {
      next[answered] = mergeToolItems(next[answered]!, pending[0]!)
      return { ...state, turnId, liveThinkingId, items: next }
    }
  }

  // Idempotent by id. The user's message is already on screen: `turn-start`
  // placed it there under `event.messageId`, and that id *is* the record id
  // (`SessionController.submit` mints it and `AgentLoop.runInternal` uses it
  // verbatim), so appending the record would draw the same bubble twice.
  // Replacing rather than dropping,
  // because the record carries `displayContent`, which is the authoritative
  // text (a skill command's `displayInput` arrives only this way).
  for (const item of pending) {
    const index = next.findIndex((existing) => existing.id === item.id)
    if (index === -1) next.push(item)
    else next[index] = item
  }
  // §4.3 again, on the live path: two requests in a row that called nothing are
  // one segment, and replay merges them, so this path has to as well.
  const items = mergeAdjacentThinking(next)
  if (presentationIds) {
    const ids = new Set(items.map((item) => item.id))
    for (const id of presentationIds.keys()) if (!ids.has(id)) presentationIds.delete(id)
  }
  return { ...state, turnId, liveThinkingId, items,
    ...(presentationIds ? { presentationIds } : {}) }
}

/** Mirror of `wrapInSystemReminder`'s output (`src/utils/systemReminder.ts`).
 * The renderer may not import `harness/`, so the format check is duplicated here. */
function isSystemReminderBlock(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.startsWith('<system-reminder>') && trimmed.endsWith('</system-reminder>')
}

/** Mirror of `formatSubagentSummary`'s output (`src/harness/toolRunner.ts`). */
function isSubagentSummaryBlock(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.startsWith('<subagent-summary ')
    && (trimmed.endsWith('/>') || trimmed.endsWith('</subagent-summary>'))
}

/** One record to zero or more items. Records with no visual meaning yield none. */
function recordItems(record: SessionRecord, toolDisplays?: ToolDisplayLookup): TranscriptItem[] {
  // The task panel reads snapshots directly from the records, including on replay.
  if ((record.type === 'tool_use' || record.type === 'tool_result') && TASK_TOOLS.has(record.tool)) return []

  const stamp = recordStamp(record)
  switch (record.type) {
    case 'message': {
      // A `<system-reminder>` user record is a model-facing nudge, not user input;
      // it must not surface as a bubble, so it yields no item.
      if (record.role === 'user' && isSystemReminderBlock(messageText(record))) return []
      // Likewise the `<subagent-summary>` the tool runner appends after an Agent
      // result: context for the model, whose facts the Agent step already shows.
      if (record.role === 'assistant' && isSubagentSummaryBlock(messageText(record))) return []
      // The automatic wake is a user record the app wrote: its notes are cards.
      if (record.role === 'user') {
        const threadNotes = parseThreadNoteMessage(messageText(record))
        if (threadNotes?.opening) return []
        if (threadNotes) return [{ id: record.id, kind: 'thread-notes', text: messageText(record), threadNotes, ...stamp }]
      }
      const model = record.role !== 'user' && typeof record.model === 'string' && record.model.length > 0
        ? record.model
        : undefined
      const text: TranscriptItem = {
        id: record.id,
        kind: record.role === 'user' ? 'user' : 'assistant',
        text: messageText(record),
        // The images a user message was submitted with (S12): line facts for
        // the row under the bubble. `displayContent ?? content`-shaped text is
        // kept for copy/search; the refs ride beside it.
        ...(record.role === 'user' && record.images && record.images.length > 0
          ? { images: record.images }
          : {}),
        // Who wrote it. Only the assistant side: the user's own message has no
        // model, and an old record that predates the field simply has none.
        ...(model ? { model } : {}),
        ...(record.role === 'user' && record.sourceQueuedMessageId ? { queuedMessageId: record.sourceQueuedMessageId } : {}),
        ...stamp,
      }
      // One model request = one thinking segment ahead of its text (§4.2). Old
      // sessions have no `thinkingBlocks`, and that degrades silently (§10).
      const thinking = replayedThinking(record)
      return thinking ? [{ ...thinking, ...(model ? { model } : {}), ...stamp }, text] : [text]
    }

    case 'tool_use': {
      const dto = toolDisplays?.(record.id)
      const search = searchCaption(record.tool, record.input)
      const computer = record.tool === COMPUTER_TOOL ? computerStepOf(record.input).computer : undefined
      const computerSummary = computer === undefined ? undefined : computerRowText(computer)
      const filePath = record.tool === 'Read' ? (record.input as { filePath?: unknown } | null)?.filePath : undefined
      const tool: ToolStepDetail = {
        ...(typeof filePath === 'string' ? { filePath } : {}),
        // The Agent family names the run in words; its type rides as a tag.
        displayName: record.tool === AGENT_TOOL ? AGENT_LABEL : search?.displayName ?? dto?.displayName ?? record.tool,
        useSummary: computerSummary ?? search?.useSummary ?? dto?.useSummary ?? toolCallDetail(record.input),
        ...(record.createdAt === undefined ? {} : { startedAt: record.createdAt }),
        ...(dto ? { captioned: true } : {}),
        ...(dto?.memory ? { memory: true, ...memoryNote(record.tool, record.input) } : {}),
        ...(record.tool === AGENT_TOOL ? agentTask(record.input) : {}),
        ...(record.tool === 'Bash' || record.tool === 'Monitor' ? bashInput(record.input) : {}),
        ...(record.tool === BROWSER_TOOL ? browserStepOf(record.input) : {}),
        ...(computer === undefined ? {} : { computer }),
        ...(record.tool === ASK_TOOL ? askedQuestions(record.input) : {}),
      }
      return [{
        id: record.id,
        kind: 'tool',
        // The DTO-less fallback keeps the shape older clients drew, `Read(a.txt)`.
        text: computerSummary ?? (dto ? toolHeaderText(tool) : toolCallSummary(record.tool, record.input)),
        toolName: record.tool,
        pending: true,
        tool,
        ...stamp,
      }]
    }

    case 'tool_result': {
      // Keyed by the call it answers, so it merges into that row in place.
      const detail = resultDetail(
        record.tool,
        record.display,
        record.content,
        // A code the result *succeeded* with is not a failure's code; the field
        // means 「why this call went wrong」, and the body only draws it then.
        record.ok ? undefined : record.errorCode,
        record.images,
      )
      const computerResult = record.tool === COMPUTER_TOOL
        ? computerResultOf(record.content, !record.ok, record.errorDetails, record.display?.computerDiagnostics?.delivery)
        : undefined
      const tool = computerResult === undefined ? detail : { ...detail, computerResult }
      return [{
        id: record.toolUseId,
        kind: 'tool',
        text: record.tool === COMPUTER_TOOL ? '操作电脑' : toolResultSummary(record.tool, record.ok, record.content),
        toolName: record.tool,
        ...(record.ok ? {} : { failed: true }),
        tool,
        ...stamp,
      }]
    }

    case 'subagent_transcript': {
      // The run's own transcript belongs to the call that started it (§6.2
      // Agent): keyed by `parentToolUseId` it merges into that step exactly as
      // a `tool_result` merges by `toolUseId`, so the head gains the run's
      // model and tool count, the body its report, and the duplicate row the
      // record used to paint never exists. A record with no parent to merge
      // into (a truncated log) keeps a row of its own.
      const run: SubagentRun = {
        subagentType: record.subagentType,
        agentId: record.agentId,
        ...(record.model === undefined ? {} : { model: record.model }),
        ...(record.toolUseCount === undefined ? {} : { toolUseCount: record.toolUseCount }),
        ...(record.summary === undefined ? {} : { summary: record.summary }),
        usage: record.usage,
        ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      }
      if (record.parentToolUseId !== undefined) {
        return [{
          id: record.parentToolUseId,
          kind: 'tool',
          text: record.subagentType,
          toolName: AGENT_TOOL,
          tool: { displayName: record.subagentType, useSummary: '', subagent: run },
          ...stamp,
        }]
      }
      return [{
        id: record.id,
        kind: 'subagent',
        text: `${AGENT_LABEL} · ${record.subagentType} 已完成${record.summary ? `：${record.summary}` : ''}`,
        ...stamp,
      }]
    }

    case 'plan_mode_outcome': {
      // Only an exit the host could name a call for: the outcome belongs to that
      // call's step and merges into it, as a sub-agent's transcript does.
      if (record.toolUseId === undefined || (record.kind !== 'exit_approved' && record.kind !== 'exit_rejected')) return []
      const decision = record.kind === 'exit_rejected' ? 'reject' : record.detail as PlanDecision
      const feedback = record.kind === 'exit_rejected' ? record.detail?.trim() : undefined
      return [{
        id: record.toolUseId,
        kind: 'tool',
        text: '',
        toolName: EXIT_PLAN_TOOL,
        tool: {
          displayName: EXIT_PLAN_TOOL,
          useSummary: '',
          plan: {
            decision,
            ...(feedback ? { feedback } : {}),
            ...(record.planContent === undefined ? {} : { planContent: record.planContent }),
          },
        },
        ...stamp,
      }]
    }

    case 'coordination_update': {
      const threadNotes = parseCoordinationUpdate(record.content)
      return threadNotes ? [{ id: record.id, kind: 'thread-notes', text: record.content, threadNotes, ...stamp }] : []
    }

    case 'turn_interruption':
      return [{ id: record.id, kind: 'notice', text: 'Interrupted.', interrupt: true, ...stamp }]

    case 'turn_failure': {
      const failure = turnFailureCard(record)
      return [{ id: record.id, kind: 'turn-failure', text: failure.reason, failure, ...stamp }]
    }

    case 'compact_boundary':
      return [{ id: record.id, kind: 'compaction', text: '上下文已压缩', ...stamp }]

    case 'compact_attempt_failed':
      return [{ id: record.id, kind: 'error', text: `压缩上下文失败：${record.error}`, ...stamp }]

    default:
      // tool_approval, at_mention_context, memory_update, tool_use_summary, tool_result_trim,
      // background_task, subagent_task, plan_mode_* and message_queue are bookkeeping, not
      // standalone transcript rows (terminal subagent_task failures patch their parent call).
      return []
  }
}

/** The head as one line: `Read src/a.ts`. Either half may be empty. */
function toolHeaderText(tool: ToolStepDetail): string {
  return [tool.displayName, tool.useSummary].filter((part) => part.length > 0).join(' ')
}

/**
 * The result half of a step. Deliberately carries no `displayName` /
 * `useSummary`: those belong to the call and `mergeToolItems` must not lose them
 * to a spread. A result with no call to merge into (a truncated log) still needs
 * *some* name, so it falls back to the raw tool name there.
 */
function resultDetail(
  toolName: string,
  display: ToolResultDisplay | undefined,
  content: string,
  errorCode: ToolErrorCode | undefined,
  images: readonly ImageAttachmentRef[] | undefined,
): ToolStepDetail {
  // Older Bash records stored the numeric exit status as a display summary.
  const summary = toolName === 'Bash' && /^退出码 -?\d+$/.test(display?.summary ?? '') ? undefined : display?.summary
  return {
    displayName: toolName,
    useSummary: '',
    content,
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(images === undefined || images.length === 0 ? {} : { images }),
    ...(display?.headerSuffix === undefined ? {} : { headerSuffix: display.headerSuffix }),
    ...(summary === undefined ? {} : { resultSummary: summary }),
    ...(display?.detail === undefined ? {} : { detail: display.detail }),
    ...(display?.taskSnapshot === undefined ? {} : {
      progress: {
        completed: display.taskSnapshot.counts.completed,
        total: display.taskSnapshot.counts.total,
      },
    }),
    ...(display?.answers === undefined ? {} : { answers: display.answers }),
  }
}

/**
 * Call + result as one item (§4.5).
 *
 * The result's fields win *except* the caption and the start time, which only
 * the call has, and `awaitingApproval`, which a result settles by existing. The
 * head line survives only for a captioned step; without a DTO the old
 * `Read → contents` line is still the best single row available.
 */
function mergeToolItems(call: TranscriptItem, result: TranscriptItem): TranscriptItem {
  const callTool = call.tool
  const resultTool = result.tool
  if (callTool === undefined || resultTool === undefined) return result
  // The sub-agent run's record is the third partner a step can take (§6.2
  // Agent): it settles nothing about the *call*, so it must not displace the
  // caption, the span or the outcome the way a result does — it only hands
  // over the run's own facts.
  if (resultTool.subagent !== undefined) {
    const subagent = {
      ...resultTool.subagent,
      ...(resultTool.subagent.durationMs === undefined ? spanBetween(callTool.startedAt, result.createdAt) : {}),
    }
    return { ...call, tool: { ...callTool, subagent } }
  }
  if (resultTool.plan !== undefined) {
    return { ...call, tool: { ...callTool, plan: resultTool.plan } }
  }
  const { awaitingApproval: _awaiting, ...settled } = callTool
  const tool: ToolStepDetail = {
    ...settled,
    ...resultTool,
    displayName: callTool.displayName,
    useSummary: callTool.useSummary,
    ...spanBetween(callTool.startedAt, result.createdAt),
  }
  return {
    ...result,
    ...(call.failed === true ? { failed: true } : {}),
    tool,
    ...(tool.computer ? { text: computerRowText(tool.computer, tool.computerResult) }
      : callTool.captioned === true ? { text: call.text } : {}),
  }
}

/**
 * A background sub-agent's lifecycle record (`subagent_task`) never paints its
 * own row: the parent `Agent` call already carries live state (`withDetachedRuns`)
 * and completion facts (`subagent_transcript`). Only a failure, cancellation or
 * interruption patches that parent call in place so the original row and task
 * panel reflect that the run did not finish.
 */
function applySubagentTask(
  items: readonly TranscriptItem[],
  record: Extract<SessionRecord, { type: 'subagent_task' }>,
): readonly TranscriptItem[] {
  if (record.status === 'running' || record.status === 'completed') return items
  if (record.parentToolUseId === undefined) return items
  const index = items.findIndex((item) => item.id === record.parentToolUseId && item.kind === 'tool' && item.tool !== undefined)
  if (index === -1) return items
  const call = items[index]!
  const { pending: _pending, ...rest } = call
  const { errorCode: _errorCode, ...baseTool } = call.tool!
  const tool: ToolStepDetail = record.status === 'failed' ? baseTool : { ...baseTool, errorCode: 'aborted' }
  const next = [...items]
  next[index] = { ...rest, failed: true, tool }
  return next
}

function computerRowText(step: ComputerStep, result?: ComputerResult): string {
  const { verb, target } = computerRow(step, result)
  return target ? `${verb} ${target}` : verb
}

/** The tool's own elapsed time. Unparseable stamps (an old log, a test) yield none. */
function spanBetween(startedAt: string | undefined, finishedAt: string | undefined): { durationMs?: number } {
  const start = startedAt === undefined ? NaN : Date.parse(startedAt)
  const end = finishedAt === undefined ? NaN : Date.parse(finishedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return {}
  return { durationMs: Math.max(0, end - start) }
}

/** Not every record variant declares `turnId`, and a few carry no clock either. */
function recordStamp(record: SessionRecord): { turnId?: string; createdAt?: string } {
  const fields = record as { turnId?: unknown; createdAt?: unknown }
  return {
    ...(typeof fields.turnId === 'string' ? { turnId: fields.turnId } : {}),
    ...(typeof fields.createdAt === 'string' ? { createdAt: fields.createdAt } : {}),
  }
}

/**
 * The persisted reasoning of one model request, as one thinking item.
 *
 * All of a request's blocks become a single segment: they are adjacent with no
 * tool between them, and §4.3 says that is one segment, not several.
 * `redacted_thinking` carries no readable text and drops out. OpenAI-format
 * responses keep their reasoning as plain `reasoningContent` instead.
 */
function replayedThinking(record: Extract<SessionRecord, { type: 'message' }>): TranscriptItem | undefined {
  const text = (record.thinkingBlocks ?? [])
    .map((block) => (typeof block.thinking === 'string' ? block.thinking : ''))
    .filter((value) => value.trim().length > 0)
    .join('\n\n') || (record.reasoningContent?.trim() ? record.reasoningContent : '')
  if (text.length === 0) return undefined
  return { id: `${record.id}-thinking`, kind: 'thinking', text }
}

/**
 * A `tool_result` keys itself by the call it answers, so replaying both records
 * yields two items under one id. The live fold merges the two in place
 * (`applyRecord`); replay has to do the same, or the same call draws twice — and
 * with the same *merge*, or replay would drop the caption the call carries.
 */
function collapseById(items: readonly TranscriptItem[]): TranscriptItem[] {
  const collapsed: TranscriptItem[] = []
  const seen = new Map<string, number>()
  for (const item of items) {
    const index = seen.get(item.id)
    if (index === undefined) {
      seen.set(item.id, collapsed.length)
      collapsed.push(item)
    } else {
      const previous = collapsed[index]!
      collapsed[index] = previous.kind === 'tool' && item.kind === 'tool'
        ? mergeToolItems(previous, item)
        : item
    }
  }
  return collapsed
}

/**
 * §4.3: adjacent thinking with no tool between it is one segment. Within a
 * request that is already true; this closes the case of two requests in a row
 * that called nothing (a retry, a continuation).
 *
 * An empty assistant text is the shape of a tool-only request and is not a
 * separator — nothing is drawn for it (§4.6), so thinking on either side of one
 * is still adjacent.
 *
 * A segment still streaming is left out of it: `liveThinkingId` names that one
 * item, and absorbing it into a neighbour would strand the id mid-stream. Replay
 * has nothing pending, so the rule costs it nothing.
 */
function mergeAdjacentThinking(items: readonly TranscriptItem[]): TranscriptItem[] {
  const merged: TranscriptItem[] = []
  for (const item of items) {
    const previous = item.kind === 'thinking' && item.pending !== true ? lastVisible(merged) : -1
    const target = previous === -1 ? undefined : merged[previous]!
    if (target && target.kind === 'thinking' && target.pending !== true && target.turnId === item.turnId && target.model === item.model) {
      // A sum only when both were timed: half a measurement would understate it.
      const { durationMs: _durationMs, ...rest } = target
      merged[previous] = target.durationMs !== undefined && item.durationMs !== undefined
        ? { ...rest, text: `${target.text}\n\n${item.text}`, durationMs: target.durationMs + item.durationMs }
        : { ...rest, text: `${target.text}\n\n${item.text}` }
    } else {
      merged.push(item)
    }
  }
  return merged
}

function lastVisible(items: readonly TranscriptItem[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.kind === 'assistant' && item.text.trim().length === 0) continue
    return index
  }
  return -1
}

/** Text blocks only; an image block has no textual form to show here. */
export function messageText(record: Extract<SessionRecord, { type: 'message' }>): string {
  const content: unknown = record.displayContent ?? record.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block: unknown) => {
        if (typeof block !== 'object' || block === null) return ''
        const typed = block as { type?: string; text?: string }
        return typed.type === 'text' && typeof typed.text === 'string' ? typed.text : ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return content === undefined ? '' : JSON.stringify(content)
}

/** `Tool(the most identifying argument)`, the way a transcript line reads best. */
export function toolCallSummary(tool: string, input: unknown): string {
  const detail = toolCallDetail(input)
  return detail ? `${tool}(${detail})` : tool
}

/**
 * Grep and Glob share the TUI's `Search` name and its `pattern: "…"` caption.
 * The desktop head names the tool itself and shows the bare values — the pattern,
 * then the glob and path it was narrowed to — leaving the shared display alone.
 */
function searchCaption(tool: string, input: unknown): { displayName: string; useSummary: string } | undefined {
  if (tool !== 'Grep' && tool !== 'Glob') return undefined
  if (typeof input !== 'object' || input === null) return undefined
  const record = input as Record<string, unknown>
  if (typeof record.pattern !== 'string') return undefined
  const parts = [truncate(record.pattern, 100)]
  for (const key of ['glob', 'path']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0 && value.trim() !== '.') parts.push(truncate(value.trim(), 60))
  }
  return { displayName: tool, useSummary: parts.join(' · ') }
}

const TASK_TOOLS: ReadonlySet<string> = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'])

/** A memory `Write`'s frontmatter `description`, the line that says what the memory is. */
function memoryNote(tool: string, input: unknown): { memoryNote?: string } {
  const content = tool === 'Write' && typeof input === 'object' && input !== null ? (input as { content?: unknown }).content : undefined
  if (typeof content !== 'string') return {}
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1]
  const note = frontmatter === undefined ? undefined : /^description:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim()
  return note ? { memoryNote: note } : {}
}

function bashInput(input: unknown): { description?: string; command?: string } {
  const { description, command } = typeof input === 'object' && input !== null
    ? input as { description?: unknown; command?: unknown }
    : {}
  return {
    ...(typeof description === 'string' && description.trim().length > 0 ? { description: description.trim() } : {}),
    ...(typeof command === 'string' && command.trim().length > 0 ? { command: command.trim() } : {}),
  }
}

function toolCallDetail(input: unknown): string {
  if (typeof input !== 'object' || input === null) return ''
  const record = input as Record<string, unknown>
  for (const key of ['command', 'filePath', 'pattern', 'path', 'url', 'description', 'prompt']) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return truncate(value, 120)
  }
  return ''
}

function toolResultSummary(tool: string, ok: boolean, content: string): string {
  const firstLine = content.split('\n').find((line) => line.trim().length > 0) ?? ''
  const detail = truncate(firstLine.trim(), 160)
  if (!ok) return `${tool} 失败${detail ? `：${detail}` : ''}`
  return detail ? `${tool} → ${detail}` : `${tool} → 完成`
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value
}

const grouped = new WeakMap<readonly TranscriptItem[], readonly TranscriptEntry[]>()

/**
 * Items to «loose item | activity run», in order.
 *
 * Browser and Computer each form their own runs, including intervening thoughts.
 * Other tools group until a thought or loose item. Loose items — a user message, prose, a notice, a thread card, the
 * turn's elapsed line — end the run. A notice therefore cuts a
 * run in two, and an interruption marks the run it cut off as `aborted`.
 *
 * A turn that was replayed has no measured `duration` item, so one is made from the
 * span of its records. The view hides it while that turn is still streaming.
 */
export function groupTranscript(input: readonly TranscriptItem[]): readonly TranscriptEntry[] {
  const cached = grouped.get(input)
  if (cached) return cached
  const entries = buildTranscriptEntries(input)
  grouped.set(input, entries)
  return entries
}

export interface TranscriptTurn {
  readonly id: string
  readonly items: readonly TranscriptItem[]
  readonly entries: readonly TranscriptEntry[]
  readonly initialModel?: string
  readonly lastModel?: string
}

/**
 * A question and the wake turns that continue its answer share a footer. Keep
 * them together. A late duration or interruption also joins the spans it
 * crosses so grouping sees the same records as a full replay.
 */
export class TranscriptTurns {
  private previous: readonly TranscriptItem[] = []
  private turns: TranscriptTurn[] = []
  revision = 0

  update(items: readonly TranscriptItem[]): readonly TranscriptTurn[] {
    if (items === this.previous) return this.turns
    const previous = this.previous
    this.previous = items
    const tail = this.turns.at(-1)
    const last = items.at(-1)
    const prior = previous.at(-1)
    if (tail && last && prior && items.length === previous.length &&
      last.id === prior.id && last.turnId === prior.turnId && last.kind === prior.kind &&
      (last.kind === 'assistant' || last.kind === 'thinking')) {
      let i = 0
      while (i < items.length - 1 && items[i] === previous[i]) i++
      if (i === items.length - 1) {
        if (last !== prior) {
          this.turns = this.turns.slice()
          this.turns[this.turns.length - 1] = transcriptTurn(items.slice(-tail.items.length), tail.initialModel)
        }
        return this.turns
      }
    }

    this.revision++
    const ends = new Map<string, number>()
    items.forEach((item, i) => {
      if (item.turnId !== undefined) ends.set(item.turnId, i)
    })
    const old = new Map(this.turns.map(turn => [turn.id, turn]))
    const turns: TranscriptTurn[] = []
    let start = 0
    let through = -1
    let previousModel: string | undefined
    const flush = (end: number) => {
      const cached = old.get(items[start]!.id)
      const turn = cached
        && cached.initialModel === previousModel
        && cached.items.length === end - start
        && cached.items.every((item, i) => item === items[start + i])
        ? cached
        : transcriptTurn(items.slice(start, end), previousModel)
      turns.push(turn)
      previousModel = turn.lastModel ?? previousModel
      start = end
    }
    items.forEach((item, i) => {
      if (i > start && i > through && (item.kind === 'user' || item.kind === 'thread-notes') && !item.delivery) flush(i)
      if (item.turnId !== undefined) through = Math.max(through, ends.get(item.turnId)!)
    })
    if (start < items.length) flush(items.length)
    this.turns = turns
    return turns
  }
}

function transcriptTurn(items: readonly TranscriptItem[], initialModel?: string): TranscriptTurn {
  const { entries, lastModel } = buildTranscriptEntriesWithModel(items, initialModel)
  return {
    id: items[0]!.id,
    items,
    entries,
    ...(initialModel === undefined ? {} : { initialModel }),
    ...(lastModel === undefined ? {} : { lastModel }),
  }
}

function operationFamily(item: TranscriptItem | undefined): string | undefined {
  if (item?.kind !== 'tool') return undefined
  return item.toolName === BROWSER_TOOL || item.toolName === COMPUTER_TOOL ? item.toolName : undefined
}

function buildTranscriptEntries(input: readonly TranscriptItem[], initialModel?: string): TranscriptEntry[] {
  return buildTranscriptEntriesWithModel(input, initialModel).entries
}

function buildTranscriptEntriesWithModel(
  input: readonly TranscriptItem[],
  initialModel?: string,
): { readonly entries: TranscriptEntry[]; readonly lastModel?: string } {
  const items = hoistDurations(input)
  const entries: TranscriptEntry[] = []
  const interruptedTurns = new Set(items.filter((item) => item.interrupt === true).map((item) => item.turnId))
  let segment: TranscriptItem[] = []
  let turn: { id: string; first: number; last: number; settled: boolean; retryStart?: number } | undefined
  let activeModel: string | undefined = initialModel

  // Keep a trailing thought independent until another call confirms it belongs in the group.
  const thoughts: TranscriptItem[] = []
  const flush = (aborted: boolean): void => {
    if (segment.length > 0) entries.push({ kind: 'run', run: makeRun(segment, aborted && !thoughts.length, interruptedTurns) })
    for (const thought of thoughts) entries.push({ kind: 'run', run: makeRun([thought], false, interruptedTurns) })
    thoughts.length = 0
    segment = []
  }
  const closeTurn = (): void => {
    if (!turn) return
    const durationMs = turn.last - (turn.retryStart ?? turn.first)
    if (!turn.settled && durationMs > 0) {
      entries.push({
        kind: 'item',
        item: { id: `duration-span-${turn.id}`, kind: 'duration', text: `已处理 ${formatWorkedDuration(durationMs)}`, durationMs, turnId: turn.id },
      })
    }
    turn = undefined
  }

  for (const item of items) {
    if (item.turnId !== undefined && item.turnId !== turn?.id) {
      flush(false)
      closeTurn()
      turn = { id: item.turnId, first: Infinity, last: -Infinity, settled: false }
    }
    if (turn && item.turnId !== undefined) {
      if (item.retryStartedAt !== undefined) turn.retryStart = Date.parse(item.retryStartedAt)
      const stamp = item.createdAt === undefined ? NaN : Date.parse(item.createdAt)
      if (Number.isFinite(stamp)) {
        turn.first = Math.min(turn.first, stamp)
        turn.last = Math.max(turn.last, stamp)
      }
    }
    if (turn && (item.kind === 'duration' || item.kind === 'turn-failure' || item.interrupt === true)) turn.settled = true
    if (item.model !== undefined) {
      if (activeModel !== undefined && activeModel !== item.model) {
        flush(false)
        entries.push({
          kind: 'item',
          item: {
            id: `model-switch:${item.id}`,
            kind: 'model-switch',
            text: '',
            modelSwitch: { from: activeModel, to: item.model },
            ...(item.turnId === undefined ? {} : { turnId: item.turnId }),
            ...(item.createdAt === undefined ? {} : { createdAt: item.createdAt }),
          },
        })
      }
      activeModel = item.model
    }
    // An empty assistant record is the shape of a tool-only request: no bubble,
    // and no reason to end the run around it.
    if (item.kind === 'assistant' && item.text.trim().length === 0) continue
    // A settled question is its own card, not a row: it cuts the segment like prose.
    const asked = item.toolName === ASK_TOOL ? receiptOf(item) : undefined
    if (asked) {
      flush(false)
      entries.push({ kind: 'item', item: receiptItem(item.id, item, asked) })
      continue
    }
    const family = operationFamily(segment[0])
    if (item.kind === 'thinking') {
      if (!family) flush(false)
      thoughts.push(item)
      continue
    }
    if (item.kind === 'tool' || item.kind === 'subagent') {
      if (family !== operationFamily(item) || (!family && thoughts.length)) flush(false)
      else if (thoughts.length) {
        for (const thought of thoughts) segment.push(thought)
        thoughts.length = 0
      }
      segment.push(item)
      // The plan's row stays in the segment; its decision follows as a card.
      const decided = item.toolName === EXIT_PLAN_TOOL ? receiptOf(item) : undefined
      if (decided) {
        flush(false)
        entries.push({ kind: 'item', item: receiptItem(`receipt:${item.id}`, item, decided) })
      }
      continue
    }
    flush(item.interrupt === true)
    entries.push({ kind: 'item', item })
  }
  flush(false)
  closeTurn()
  return { entries, ...(activeModel === undefined ? {} : { lastModel: activeModel }) }
}

function makeRun(items: readonly TranscriptItem[], cutByInterrupt: boolean, interruptedTurns: ReadonlySet<string | undefined>): ActivityRun {
  const steps = items.map(toStep)
  const turnId = items[0]!.turnId
  const pending = steps.some((step) => 'pending' in step && step.pending === true)
  // A notice can stand between the run and the interruption, so a run that is
  // still waiting on a call is aborted by an interruption anywhere in its turn.
  const aborted = cutByInterrupt || (pending
    ? interruptedTurns.has(turnId)
    : steps.some(step => 'status' in step && step.status === 'interrupted'))
  return {
    id: `run:${items[0]!.id}`,
    ...(turnId === undefined ? {} : { turnId }),
    steps,
    // An interruption outranks a step still marked pending: the tool call the abort
    // cut off never gets a result, so "running" would be permanent.
    status: aborted ? 'aborted' : pending ? 'running' : 'done',
    failedCount: steps.filter(step => 'status' in step && step.status === 'failed').length,
  }
}

/**
 * Moves each `duration` item back beside the turn it measures.
 *
 * A notice minted between a turn's last record and its `turn-end` — an
 * interruption, a turn-level error — carries no `turnId`, so it separates the
 * turn's items and the duration would land after it, away from the answer. Order-preserving otherwise — the item only ever moves *earlier*, to just after
 * the last item of its own turn.
 */
function hoistDurations(items: readonly TranscriptItem[]): readonly TranscriptItem[] {
  // The *input* is handed back when nothing moved, which is the common case.
  let moved = false
  const list = [...items]
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index]!
    if (item.kind !== 'duration' || item.turnId === undefined) continue
    let home = -1
    for (let back = index - 1; back >= 0; back -= 1) {
      if (list[back]!.turnId === item.turnId) { home = back; break }
    }
    // Already contiguous (or a turn with nothing else left to attach to).
    if (home === -1 || home === index - 1) continue
    list.splice(index, 1)
    list.splice(home + 1, 0, item)
    moved = true
  }
  return moved ? list : items
}

const TASK_TOOL = 'TodoWrite'
const ASK_TOOL = 'AskUserQuestion'
const EXIT_PLAN_TOOL = 'ExitPlanMode'
const AGENT_TOOL = 'Agent'
const AGENT_LABEL = '子代理'

/**
 * `input.task` — the prompt the parent handed the sub-agent (§6.2 Agent).
 * Agent calls only: another tool whose input happens to carry a `task` key
 * must not pose as one.
 */
function askedQuestions(input: unknown): { questions?: readonly string[] } {
  const asked = typeof input === 'object' && input !== null ? (input as { questions?: unknown }).questions : undefined
  if (!Array.isArray(asked)) return {}
  const questions = asked
    .map((one) => (typeof one === 'object' && one !== null ? (one as { question?: unknown }).question : undefined))
    .filter((question): question is string => typeof question === 'string')
  return questions.length > 0 ? { questions } : {}
}

const PLAN_MODE_LABELS: Readonly<Record<Exclude<PlanDecision, 'reject'>, string>> = {
  approve_restore_keep: '逐条确认修改',
  approve_auto_keep: '自动执行',
  approve_bypass_keep: '完全访问权限',
}

/**
 * The receipt a settled step leaves behind, or nothing when it has none yet (a
 * question still open, a plan not decided, a question answered before the host
 * recorded the answers).
 */
function receiptOf(item: TranscriptItem): Receipt | undefined {
  const tool = item.tool
  if (tool === undefined || item.pending === true) return undefined
  if (item.toolName === ASK_TOOL) {
    if (tool.answers === undefined && item.failed !== true) return undefined
    const questions = tool.questions ?? Object.keys(tool.answers ?? {})
    return { kind: 'question', rows: questions.map((question) => {
      const answer = tool.answers?.[question]
      return answer === undefined || answer.trim().length === 0 ? { question } : { question, answer }
    }) }
  }
  const plan = tool.plan
  if (item.toolName !== EXIT_PLAN_TOOL || plan === undefined) return undefined
  const text = plan.decision === 'reject'
    ? plan.feedback ? `已拒绝 · 你的反馈：${plan.feedback}` : '已拒绝'
    : `已接受计划 · ${PLAN_MODE_LABELS[plan.decision]}`
  return { kind: 'plan', accepted: plan.decision !== 'reject', text, ...(plan.planContent === undefined ? {} : { planContent: plan.planContent }) }
}

function receiptItem(id: string, item: TranscriptItem, receipt: Receipt): TranscriptItem {
  return {
    id,
    kind: 'receipt',
    text: receipt.kind === 'plan' ? receipt.text : receipt.rows.map((row) => `${row.question} ${row.answer ?? '未回答'}`).join('\n'),
    receipt,
    ...(item.turnId === undefined ? {} : { turnId: item.turnId }),
    ...(item.createdAt === undefined ? {} : { createdAt: item.createdAt }),
  }
}

function agentTask(input: unknown): { task?: string; agentType?: string; description?: string } {
  if (typeof input !== 'object' || input === null) return {}
  const { task, subagent_type: agentType, description } = input as { task?: unknown; subagent_type?: unknown; description?: unknown }
  return {
    ...(typeof task === 'string' && task.length > 0 ? { task } : {}),
    ...(typeof agentType === 'string' && agentType.length > 0 ? { agentType } : {}),
    ...(typeof description === 'string' && description.trim().length > 0 ? { description: description.trim() } : {}),
  }
}

/**
 * Lays each running `Agent` step's latest sub-agent tool onto it. The list is
 * the controller's whole current set, so a step missing from it loses its line.
 * Unchanged steps keep their identity, and so does the array when nothing moved:
 * progress fires on every tool start and stop.
 */
function withSubagentActivity(
  items: readonly TranscriptItem[],
  activity: readonly SubagentActivity[],
): readonly TranscriptItem[] {
  const byCall = new Map(activity.map((entry) => [entry.toolUseId, entry]))
  let changed = false
  const next = items.map((item) => {
    if (item.kind !== 'tool' || item.toolName !== AGENT_TOOL || item.tool === undefined) return item
    const entry = item.pending === true ? byCall.get(item.id) : undefined
    const current = item.tool.live
    if (entry === undefined) {
      if (current === undefined) return item
      changed = true
      const { live: _dropped, ...tool } = item.tool
      return { ...item, tool }
    }
    if (current?.tool === entry.tool && current.summary === entry.summary && current.toolCount === entry.toolCount
      && current.agentId === entry.agentId) {
      return item
    }
    changed = true
    const live = { tool: entry.tool, summary: entry.summary, toolCount: entry.toolCount, ...(entry.agentId ? { agentId: entry.agentId } : {}) }
    return { ...item, tool: { ...item.tool, live } }
  })
  return changed ? next : items
}

/**
 * §3's four states, in precedence order: a settled call is what it settled as,
 * and only an unsettled one distinguishes waiting for the user from running.
 */
export function toolStepStatus(item: TranscriptItem): ToolStepStatus {
  if (item.failed === true) return item.tool?.errorCode === 'aborted' ? 'interrupted' : 'failed'
  if (item.pending !== true && item.tool?.detached !== true) return 'done'
  return item.tool?.awaitingApproval === true ? 'awaiting-approval' : 'running'
}

/**
 * The state in words.
 *
 * §3 makes the bead the tool's only *visual* status vocabulary, which is exactly
 * why the state also has to exist as text: the bead is `aria-hidden`, so this is
 * what reaches a screen reader (T17), and it is not a colour anyone has to decode.
 */
export function toolStatusLabel(status: ToolStepStatus): string {
  switch (status) {
    case 'awaiting-approval': return '等待你确认'
    case 'running': return '执行中'
    case 'done': return '完成'
    case 'failed': return '失败'
    case 'interrupted': return '已中断'
  }
}

export function toStep(item: TranscriptItem): ActivityStep {
  switch (item.kind) {
    case 'thinking':
      return {
        kind: 'thinking',
        id: item.id,
        text: item.text,
        ...(item.pending === true ? { pending: true } : {}),
        ...(item.durationMs === undefined ? {} : { durationMs: item.durationMs }),
        ...(item.startedAt === undefined ? {} : { startedAt: item.startedAt }),
      }
    case 'tool': {
      const tool = item.tool ?? { displayName: item.toolName ?? '', useSummary: '' }
      return {
        // `TodoWrite` is the one tool whose body lives elsewhere: the task panel
        // above the composer owns the list, so the step is a single line (§4.4).
        kind: item.toolName === TASK_TOOL ? 'task' : 'tool',
        id: item.id,
        text: item.text,
        status: toolStepStatus(item),
        tool,
        ...(item.toolName === undefined ? {} : { toolName: item.toolName }),
        ...(item.pending === true ? { pending: true } : {}),
        ...(item.failed === true ? { failed: true } : {}),
      }
    }
    case 'subagent':
      return {
        kind: 'subagent',
        id: item.id,
        text: item.text,
        ...(item.pending === true ? { pending: true } : {}),
      }
    default:
      throw new Error(`Not a run item: ${item.kind}`)
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled session event: ${JSON.stringify(value)}`)
}

export interface TranscriptMatch {
  readonly turn: string
  readonly id: string
}

export function findTranscript(turns: readonly TranscriptTurn[], query: string): TranscriptMatch[] {
  const needle = query.toLowerCase()
  if (!needle) return []
  const matches: TranscriptMatch[] = []
  for (const turn of turns) {
    for (const entry of turn.entries) {
      if (entry.kind === 'item') {
        if (entry.item.kind !== 'duration' && entry.item.text.toLowerCase().includes(needle)) {
          matches.push({ turn: turn.id, id: entry.item.id })
        }
      } else if (entry.run.steps.some(step => step.text.toLowerCase().includes(needle))) {
        matches.push({ turn: turn.id, id: entry.run.id })
      }
    }
  }
  return matches
}
