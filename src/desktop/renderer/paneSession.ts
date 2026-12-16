import type { FileReference } from './model/fileReference.js'
import { sessionReferenceMarkdown } from '../../runtime/sessionReferenceText.js'
import type { FileSuggestion } from '../../runtime/suggestions/atToken.js'
import type { SessionSearchResult } from '../../runtime/protocol/sessionReferences.js'
import { mergeMentionSuggestions } from './model/completion.js'
/**
 * One lane's worth of renderer state.
 *
 * The single-window shell keeps N panes alive at once, and everything that
 * belongs to exactly one conversation lives here: the session client, the
 * transcript state *and its own DOM subtree* (visibility-toggled, so a switch
 * repaints nothing and scroll positions survive), the four blocking-request
 * dialogs, completions, the queue strip's mirror, the surface picker state,
 * the rewind panel, and the composer draft while the pane is in the
 * background.
 *
 * Everything else — the status bar, the composer, the tab bar, the overlay
 * panels — is a singleton the *active* pane drives. A background pane still
 * folds every event into its state (a permission request parks; a turn keeps
 * streaming), it just does not paint. `activate()` replays the whole surface
 * once, which is the entire cost of switching.
 *
 * Same rules as the old `app.ts`: decisions live in `model/`, this file only
 * wires them; a blocking request must always be answered; the draft is only
 * authoritative in the composer while active and is banked on `deactivate()`.
 */

import type { WireUsageDay } from '../shellProtocol.js'
import { SessionClient } from '../../runtime/protocol/client.js'
import type { RuntimeChannel } from '../../runtime/protocol/channel.js'
import type {
  AskUserQuestionRequest,
  AskUserQuestionResult,
  PersistedQueuedMessage,
} from '../../harness/types.js'
import type { ExitDialogInput, ExitPlanDecision } from '../../harness/planModeManager.js'
import type { PermissionMode } from '../../harness/permissions.js'
import type {
  PermissionRequestDto,
  UiRequest,
  WireCommandInfo,
  WireModelsResult,
  WirePaneInfo,
} from '../../runtime/protocol/wire.js'
import type { ComposerView, RuntimeMenuRequest } from './dom/composerView.js'
import type { StatusView } from './dom/statusView.js'
import type { SuggestionsView } from './dom/suggestionsView.js'
import type { PermissionRequestView } from './dom/permissionRequestView.js'
import type { PlanCardView } from './dom/planCardView.js'
import type { QuestionCardView } from './dom/questionCardView.js'
import type { RewindPanel } from './dom/rewindView.js'
import type { SurfacePanel } from './dom/surfaceView.js'
import { append, el, show } from './dom/dom.js'
import { copyText } from './dom/clipboard.js'
import { finishPresenceWithin } from './dom/presence.js'
import { createRepaint } from './frame.js'
import { createTranscriptView, type TranscriptView } from './dom/transcriptView.js'
import { createCoordinatorWelcome, createWelcomeView } from './dom/welcomeView.js'
import { threadChip } from './dom/processStripView.js'
import type { ThreadStripView } from './model/sidePanel.js'
import { sessionEdits, type TurnEdits } from './model/turnEdits.js'
import { coordinatorSurvey, isTranscriptEmpty, welcomeView } from './model/welcome.js'
import {
  branchPickerKeyToIntent,
  branchPickerView,
  createBranchPickerState,
  moveBranchSelection,
  type BranchPickerIntent,
  type BranchPickerState,
} from './model/branchPicker.js'
import {
  createProjectPickerState,
  moveProjectSelection,
  projectPickerKeyToIntent,
  projectPickerView,
  type ProjectPickerEntry,
  type ProjectPickerIntent,
  type ProjectPickerState,
} from './model/projectPicker.js'
import {
  classifyInput,
  type InputClass,
  commandEffectToIntent,
  type CommandViewRow,
} from './model/commandRouting.js'
import {
  acceptCompletion as applyCompletion,
  applyFileResponse,
  beginFileRequest,
  closeCompletions as clearCompletions,
  commandCompletions,
  fileCompletionQuery,
  moveCompletion as moveCompletionState,
  NO_COMPLETIONS,
  selectCompletion,
  type CompletionState,
} from './model/completion.js'
import { completionAcceptMode, type ShellState } from './model/keymap.js'
import { isExpanded, NO_DISCLOSURE, pruneDisclosure, toggleDisclosure, type DisclosureState } from './model/thinking.js'
import { subagentEntries, type SubagentEntry } from './model/subagentPanel.js'
import { COMPUTER_TOOL } from './model/computerSteps.js'
import {
  applySessionEvent,
  createTranscriptState,
  type TranscriptTurn,
  presentationTranscript,
  withDetachedRuns,
  withPendingSends,
  withPendingApprovals,
  withQueuedMessages,
  withFailureActions,
  type PendingSendEntry,
  type PendingSendImage,
  type ToolDisplayLookup,
  type TranscriptState,
} from './model/transcript.js'
import {
  activeIndex,
  activeRequest,
  addUiRequest,
  createUiQueue,
  cycleActive,
  permissionRequests,
  removeUiRequest,
  type UiQueueState,
} from './model/uiQueue.js'
import type { OverlayAction } from './model/dialogActions.js'
import {
  initialPermissionIndex,
  permissionIndexToIntent,
  permissionKeyToIntent,
  permissionResponseFor,
  permissionViewModel,
  type PermissionIntent,
} from './model/permissionDialog.js'
import {
  applyAskIntent,
  askKeyToIntent,
  askViewModel,
  createAskState,
  type AskIntent,
  type AskState,
} from './model/askUserQuestion.js'
import {
  applyExitPlanIntent,
  createExitPlanState,
  enterPlanKeyToIntent,
  enterPlanViewModel,
  exitPlanKeyToIntent,
  exitPlanViewModel,
  type EnterPlanIntent,
  type ExitPlanIntent,
  type ExitPlanState,
} from './model/planDialogs.js'
import {
  activateSurfaceRow as chooseSurfaceRow,
  effortPickerView,
  initialSurfaceSelection,
  isSupportedSurface,
  SURFACE_LABEL,
  modelPickerView,
  moveSurfaceSelection as stepSurfaceSelection,
  resumePickerView,
  runningAgentCalls,
  runningTaskCount,
  type SupportedSurface,
  type SurfaceAction,
  type SurfaceView,
} from './model/surfaces.js'
import { runtimeMenuView } from './model/runtimeMenu.js'
import { contextGaugeView } from './model/usage.js'
import {
  applyRewindIntent,
  beginRewindRun,
  createRewindState,
  failRewindRun,
  rewindViewModel,
  runRewind,
  type RewindIntent,
  type RewindState,
} from './model/rewindPanel.js'
import {
  MAX_DRAFT_IMAGES,
  attachmentSendGate,
  attachmentStripView,
  beginAttachmentImport,
  draftImageSources,
  imageDimensions,
  readyAttachmentRefs,
  readyDraftRef,
  removeAttachmentDraft,
  restoredAttachmentDrafts,
  retryAttachmentImport,
  settleAttachmentImport,
  type AttachmentDraft,
  type AttachmentDrafts,
  type AttachmentImportSource,
} from './model/composerAttachments.js'
import { formatImageFailure, imageBlockReasonOf } from '../../media/imageErrors.js'
import {
  beginPreviewLoad,
  failPreviewLoad,
  previewDataUrl,
  settlePreviewLoad,
  type AttachmentPreviewCache,
} from './model/attachmentPreviews.js'
import {
  failImageViewer,
  fitZoom,
  openImageViewer,
  settleImageViewer,
  withZoom,
  type ImageViewerState,
} from './model/imageViewer.js'
import type { ImageViewerView } from './dom/imageViewerView.js'
import type { ImageAttachmentRef } from '../../media/types.js'
import type { DesktopPlatform } from '../types.js'
import { composeMessage, quoteLimit, snapshotQuote, splitMessage, type SelectionQuote } from '../../media/selectionQuotes.js'
import type { AttachedPath } from '../../media/attachedPaths.js'
import { localizeCommands } from './model/builtinLabels.js'
import {
  advanceTaskList,
  taskCard,
  taskListAtTurnStart,
  taskListState,
  type TaskListState,
} from './model/tasks.js'

export interface PaneSessionDeps {
  /** Whether this lane is a project coordinator (its permission pill is hidden). */
  isCoordinator?: () => boolean
  /** The coordinator welcome's 「线程」 link: raises the thread page. */
  onOpenOverview?: () => void
  /** This coordinator's project thread table; `undefined` until it is pulled. */
  coordinationTable?: () => { readonly openingThreadId?: string; readonly threads: readonly unknown[] } | undefined
  /** The welcome's 「读取项目」; resolves `false` when the survey could not start (already reported). */
  onStartSurvey?: () => Promise<boolean>
  /** The thread chip drawn under the messages of a coordination session; `undefined` draws none. */
  threadStrip?: () => ThreadStripView | undefined
  onOpenThreads?: (target: ThreadStripView['target']) => void
  /** The lane key. Stable across `/clear` and `/resume`; identifies this pane. */
  lane: string
  /** The host OS, for the key hints drawn on the docked cards. */
  platform: DesktopPlatform
  channel: RuntimeChannel
  /** `#transcript-area`; this pane's subtree is appended here. */
  mount: HTMLElement
  switcherMount: HTMLElement
  /**
   * The permission request's home: the composer, not the modal layer. Held
   * separately from `overlay` because the two are painted on different nodes and
   * a request must never leave one of them behind — see `renderOverlay`.
   */
  permissionRequest: PermissionRequestView
  /** The AskUserQuestion card; shares the composer dock with `permissionRequest`. */
  questionCard: QuestionCardView
  /** The enter/exit plan card; shares the composer dock too. */
  planCard: PlanCardView
  /** A proposed plan has just been put in front of the user on the pane on screen. */
  onPlanProposed?: () => void
  /** A plan receipt in the transcript was clicked, and the pane's plan is what to show. */
  onOpenPlan?: () => void
  rewindPanel: RewindPanel
  surface: SurfacePanel
  suggestions: SuggestionsView
  status: StatusView
  composer: ComposerView
  /**
   * The window's fullscreen image viewer. A singleton like the composer, and
   * driven only by the active pane — a viewer left open over the *next* pane's
   * conversation would be showing a picture from a different one.
   */
  imageViewer: ImageViewerView
  /** Shell chrome (the tab bar) re-renders from the active session. */
  onShellChanged?: () => void
  /** An interface action in this pane failed; the shell decides where that is said. */
  onActionError?: (text: string) => void
  /**
   * A blocking request just arrived: the user has to answer before the agent
   * goes on. The shell turns this into a taskbar flash or a Dock bounce, and
   * only while the window is unfocused — this pane does not know about focus.
   */
  onAttentionNeeded?: () => void
  /**
   * This pane's transcript just went from nothing to something — its first
   * input or output. The sidebar's row for a lane-only session appears on this
   * edge, and the history pull it triggers is what replaces the「未命名会话」
   * fallback with the session's real title.
   */
  onFirstContent?: () => void
  /** The pane owns the click, the window owns file navigation. */
  onOpenFile?: (sessionId: string, reference: FileReference, menu?: boolean) => void
  onOpenSessionReference?: (ref: string) => void
  onResolveSessionReference?: (ref: string) => Promise<{ title: string; projectName: string } | undefined>
  sessionSuggestions?: (query: string, projectRoot?: string, sessionId?: string) => Promise<SessionSearchResult>
  /** The home page's usage statistics; the host caches the scan. */
  loadUsage: () => Promise<readonly WireUsageDay[]>
  /** `/exit` was accepted by the host — close whatever this shell calls "this pane". */
  onExit: () => void
  /** The lane died from the host side (pane closed, window closing). */
  onClosed?: () => void
  /**
   * 「选择图片」: puts up the OS picker and returns its paths. The Electron
   * boundary owns the native dialog; this pane only turns each answer into an
   * import. `undefined` is a cancelled dialog, not an error.
   */
  onPickImages?: () => Promise<readonly string[] | undefined>
  /**
   * The added projects, for the empty state's project switcher.
   *
   * A getter rather than a value: the list is `app.ts`'s, it moves whenever a
   * project is added or removed, and a pane that captured it once would offer a
   * project the sidebar had already forgotten. Read at every paint — the same
   * discipline `onOpenFile` follows for the lane's own root.
   */
  listProjects?: () => readonly ProjectPickerEntry[]
  /**
   * A project was chosen from the empty state: put the window in a session
   * there. Window-level, like「新会话」— this pane owns only the click.
   */
  onSwitchProject?: (projectRoot: string | undefined) => void
  onOpenProject?: () => void
  /**
   * `/provider`. The endpoints/models/routing editor is the settings screen's
   * `provider` page, and that screen is window-level — one per window, pointable
   * at a project no open lane belongs to — so the pane only forwards the request.
   */
  onOpenProviderSettings?: () => void
  /**
   * A prompt went to the host — not a slash command, which is not a message to
   * the agent. The browser panel hangs a hand-back off this: asking the agent
   * for something is asking it to drive again.
   */
  onUserMessage?: () => void
  /** An `Agent` row was clicked: show that run in the window's side panel. */
  onOpenSubagent?: (id: string) => void
  /** An edited-files card was clicked: show the turn's changes in the side panel. */
  onViewEdits?: (edits: TurnEdits, path: string | undefined) => void
  /** `/tasks`, the process tag and the status line's task count: the side panel's task page. */
  onOpenTasks?: () => void
  /** A thread note card's 查看: open that thread's session. */
  onOpenThread?: (threadId: string) => void
  /** The active pane repainted its transcript, so the side panel's list may have moved. */
  onSubagentsChanged?: () => void
}

/** Everything typed into an unsent composer: the text, the attached paths, and where each image came from. */
export interface DraftInput {
  readonly text: string
  readonly paths: readonly AttachedPath[]
  readonly quotes?: readonly SelectionQuote[]
  readonly images: readonly AttachmentImportSource[]
}

/** One import's settled result, kept by draft id so a staged send can read it after the draft left the strip. */
type AttachmentImportOutcome =
  | { ok: true; ref: ImageAttachmentRef; animated?: boolean }
  | { ok: false; reason: string; message: string }

/**
 * A message the composer has taken but the host does not have yet, because its
 * pictures are still importing.
 *
 * It is a bubble from the moment the user presses Enter — the message leaving is
 * the feedback — and it is handed over as soon as every picture settles. The
 * bubble is dropped then, and the host's `turn-start` puts the same words and
 * pictures back as the real message. A failed import surrenders this entry:
 * the bubble goes, the text and the drafts come back to the composer.
 */
interface StagedSend {
  readonly id: string
  /**
   * The session the composer belonged to when Enter was pressed. A `/clear` or
   * `/resume` rebinds the pane while the pictures are still importing, and this
   * message's refs and words belong to the conversation that is gone.
   */
  readonly sessionId: string | undefined
  /** Exactly what the composer held, restored verbatim if the send falls through. */
  readonly composerText: string
  /** What reaches the host: the text with its dropped-path blocks appended. */
  readonly text: string
  /** The drafts as taken; a failed import leaves its entry `failed` here for the restore. */
  drafts: AttachmentDrafts
  readonly paths: readonly AttachedPath[]
  readonly quotes: readonly SelectionQuote[]
  readonly images: readonly PendingSendImage[]
  readonly createdAt: string
}

export interface PaneSession {
  readonly lane: string
  readonly client: SessionClient
  readonly paneEl: HTMLElement
  /** The pane topology this pane's client last heard about. */
  readonly panes: readonly WirePaneInfo[]
  readonly ownProjectRoot: string | undefined
  readonly rewind: RewindState | undefined
  isActive(): boolean
  activate(): void
  deactivate(): void
  beginLayoutChange(): void
  findInTranscript(): void
  revealMessage(id: string): boolean
  syncMotion(): void
  /** Repaints so relative stamps (「刚刚」, 「N 分钟前」) move on; the minute tick's. */
  refreshTimes(): void
  dispose(): void
  /** The shared `hello()` startup sequence; safe to await again before activation. */
  start(): Promise<void>
  shellState(): ShellState
  note(text: string, level?: 'system' | 'error'): void
  hasConversation(): boolean
  /** A selection or pending send stays with its owning session. */
  hasBoundDraft(): boolean
  /** Resident-only work lost if the shell evicts this pane. */
  hasUnsentDraft(): boolean
  /** Puts `text` in this pane's composer: the live one when active, the banked draft otherwise. */
  restoreDraftText(text: string): void
  /** This pane's unsent input, for moving it to another session. */
  draftInput(): DraftInput
  /** Puts a moved draft in this pane; its images are imported into this pane's session once it is up. */
  restoreDraft(input: DraftInput): void
  /**
   * Repaint the empty state. `app.ts` calls it when the project list moves — an
   * idle pane's Hero names a project the sidebar just renamed or removed, and
   * nothing else would repaint it.
   */
  refreshWelcome(): void
  /**
   * Re-read the slash-command list. `app.ts` calls it after a settings change
   * that adds or removes skill commands — the composer's completion list is
   * cached per pane, and nothing else would notice a skill being switched off.
   */
  refreshCommands(): void
  /**
   * A window layer that covered this pane just closed (settings screen, projects
   * page, image viewer). A permission card was painted all along but could not
   * take the caret while it was covered (`revealOverlay`), and nothing else
   * would ever give it back.
   */
  revealOverlay(): void
  /** Every `Agent` call in this pane's transcript, for the side panel. */
  subagents(): readonly SubagentEntry[]
  /** Every file this session's tools edited, for the side panel's 改动 page. */
  edits(): TurnEdits | undefined
  /** The run the side panel is showing, highlighted on its row; `undefined` for none. */
  setSelectedSubagent(id: string | undefined): void
  // --- keyboard entry points (routed here by the app's global handler) ---
  handleOverlayKey(event: KeyboardEvent): void
  /** What a click in the question card means; the keyboard's twin is `handleOverlayKey`. */
  handleAskIntent(intent: AskIntent): void
  handleEnterPlanIntent(intent: EnterPlanIntent): void
  handleExitPlanIntent(intent: ExitPlanIntent): void
  /** The last plan the assistant proposed here; stays after the card is settled. */
  plan(): ExitDialogInput | undefined
  handleRewindIntent(intent: RewindIntent): void
  acceptCompletion(mode: 'accept' | 'submit'): Promise<void>
  moveCompletion(direction: 'up' | 'down'): void
  // --- mouse entry points (routed here by the two views' own listeners) ---
  /** An option row in the blocking dialog was clicked, by slot. */
  handleOverlayAction(action: OverlayAction): void
  /** A completion row was clicked, by slot. Accepts, and submits when Enter would. */
  acceptCompletionAt(index: number): Promise<void>
  closeCompletions(): void
  hideSurface(): void
  moveSurfaceSelection(direction: 'up' | 'down'): void
  activateSurfaceRow(): void
  interrupt(): Promise<void>
  /** The composer's permission pill; applies to the live gate, not to config. */
  setPermissionMode(mode: PermissionMode): Promise<void>
  send(): Promise<void>
  queueMessage(): Promise<void>
  /** The form/button path: the same send-or-queue verdict as the keymap. */
  submitFromForm(): Promise<void>
  /** `composing` while an IME composition is open: resize, but look nothing up. */
  onComposerInput(composing?: boolean): void
  // --- image attachments (S11) ---
  /** 「选择图片」: the OS picker, then one import per chosen path. */
  pickImages(): Promise<void>
  /** Paste and drop funnel into the same import state machine. */
  importImagesFromFiles(files: readonly File[]): Promise<void>
  importImagesFromPaths(paths: readonly string[]): Promise<void>
  /** Dropped files and folders, sent as paths beside the text. */
  addDraftPaths(paths: readonly AttachedPath[]): void
  removeDraftPath(path: string): void
  addDraftQuote(quote: SelectionQuote): boolean
  removeDraftQuote(index: number): void
  /** Removes one draft; a ready draft also releases its host-side hold. */
  removeDraftImage(draftId: string): Promise<void>
  /** Re-runs a failed import. A draft without a source (restored) cannot retry. */
  retryDraftImage(draftId: string): void
  /** Opens a ready draft's original (fire-and-forget, host-resolved). */
  openDraftImage(draftId: string): Promise<void>
  /** Opens a ready draft's tile in the window's fullscreen viewer (S12). */
  previewDraftImage(draftId: string): Promise<void>
  /** The viewer's zoom capsule and its wheel, routed back from the singleton view. */
  setViewerZoom(zoom: number): void
  /** The viewer reporting one of its own three dismissals. */
  onViewerClosed(): void
  // --- panel entry points ---
  openRewindPanel(): Promise<void>
  /**
   * `/model` and `/effort`'s own `#surface` cards. Still reached by the slash
   * commands; the composer chip goes through `openRuntimeMenu` instead.
   */
  openModelPicker(): Promise<void>
  openEffortPicker(): Promise<void>
  /**
   * The composer chip's popover. Fetches the model list, folds it together with
   * the runtime snapshot, and hands the rows to the composer — which is a
   * singleton, so only the active pane may fill it.
   *
   * The rows are the *same* ones the two pickers above draw, and choosing one
   * runs the same `run-command`, so the chip cannot drift from the slash
   * commands and the choice still persists.
   */
  openRuntimeMenu(request: RuntimeMenuRequest): Promise<void>
  runSurfaceAction(action: SurfaceAction): Promise<void>
  refreshPanes(): Promise<void>
}

export function createPaneSession(deps: PaneSessionDeps): PaneSession {
  const { lane, channel } = deps
  const client = new SessionClient(channel)
  function openFile(reference: FileReference, menu?: boolean): void {
    if (!active) return
    const sessionId = client.getSession()?.id
    if (!sessionId) { deps.onActionError?.('无法打开文件，来源会话已失效'); return }
    deps.onOpenFile?.(sessionId, reference, menu)
  }

  // One DOM subtree per pane. Visibility is the only thing that changes on a
  // switch: `show()` flips `hidden`, the scroll position stays where the user
  // left it, and no item is ever rebuilt because of a switch.
  const paneEl = el('div', 'pane')
  show(paneEl, false)
  // Before the transcript, so the startup notices a fresh draft carries read as a
  // footnote under the Hero rather than pushing it off the top of the canvas.
  const welcomeEl = el('div', 'welcome')
  let coordinatorWelcomeEl: HTMLElement | undefined
  let coordinatorWelcomeKey = ''
  let surveyPending = false
  let threadChipEl: HTMLElement | undefined
  let threadChipKey = ''
  const transcriptEl = el('div', 'transcript')
  transcriptEl.tabIndex = -1
  // A log: new entries are announced, old ones are not re-read. `aria-busy`
  // below holds the announcement while a turn streams, so a screen reader
  // reads the finished answer once instead of every half-sentence on the way.
  transcriptEl.setAttribute('role', 'log')
  transcriptEl.setAttribute('aria-label', '对话')
  transcriptEl.setAttribute('aria-live', 'polite')
  append(paneEl, [welcomeEl, transcriptEl])
  deps.mount.appendChild(paneEl)
  // `paneEl` is the float host: `.pane` is the positioned ancestor, and a button
  // placed inside the scroller would both be wiped by every repaint and anchor to
  // the bottom of the content instead of the viewport.
  const transcriptView: TranscriptView = createTranscriptView(transcriptEl, paneEl, {
    onHistoryChanged(turns) {
      if (disclosure.size) disclosure = pruneDisclosure(turns.flatMap(turn => turn.entries), disclosure)
    },
    onVisibleTurns(turns) {
      void loadTranscriptThumbnails(turns)
      if (disclosure.size) void loadExpandedShots(turns)
    },
    onOpenSessionReference: (ref) => deps.onOpenSessionReference?.(ref),
    onResolveSessionReference: deps.onResolveSessionReference,
    onToggle: (id, expanded) => toggleDisclosureAt(id, expanded),
    onOpenSubagent: (id) => deps.onOpenSubagent?.(id),
    ...(deps.onViewEdits ? { onViewEdits: deps.onViewEdits } : {}),
    ...(deps.onOpenTasks ? { onOpenBackgroundTasks: deps.onOpenTasks } : {}),
    onFocusRequest: focusStatusRequest,
    onOpenThread: (id) => deps.onOpenThread?.(id),
    ...(deps.onOpenProviderSettings ? { onOpenProviderSettings: deps.onOpenProviderSettings } : {}),
    onRetryTurn: (id) => { void retryTurn(id) },
    onCompactConversation: () => { void runSurfaceAction({ kind: 'run-command', line: '/compact' }) },
    // A receipt can name a plan the pane no longer holds (a reopened session), so
    // the plan it was decided on becomes the one the tab shows.
    onOpenPlan: (planContent) => {
      if (!active) return
      if (planContent !== undefined && planContent !== proposedPlan?.planContent) {
        proposedPlan = { planContent, planFilePath: proposedPlan?.planFilePath ?? '' }
      }
      deps.onOpenPlan?.()
    },
    // A search hit's path, clicked: the pane hands over exactly what the tool
    // printed (a cwd-relative path, and the hit's line) — resolving it to a
    // project and bounding it there is the shell's half of the bargain.
    onOpenPath: (path, line) => openFile({ path, line }),
    onFileReference: openFile,
    // An image above a user bubble, clicked (S12): the window's fullscreen
    // viewer, seeded with the thumbnail already in hand.
    onViewImage: (image) => { void viewImage(image) },
    // The thumbnail the pane holds for that id, or nothing yet. The fetch is
    // `loadTranscriptThumbnails` below; this is only the lookup.
    imageThumbUrl: (imageId) => previewDataUrl(previewCache, imageId),
    // A screenshot's screen-sized copy, once the row showing it has asked —
    // `loadExpandedShots` is that ask. `undefined` until then, so the body falls
    // back to the thumbnail rather than to a hole.
    imageViewUrl: (imageId) => shotViews.get(imageId),
    // The registry this lane completes from, read live: a sent message's `/name`
    // is drawn in its bubble by the same rule the composer drew it by, and the
    // list arrives after the transcript's first paint.
    commands: () => commands,
    cwd: () => workingDir,
    // The clipboard lives here rather than in the view: `navigator` is a host
    // object, and `dom/transcriptView.ts` is the half of this that runs against a
    // hand-written DOM stub in tests. A failure is the button's own cross; a
    // note in the conversation as well would report a click as an event.
    onCopy: (text) => copyText(text),
    onRewind: (messageId) => { void openRewindPanel(messageId) },
    onEditPending: (itemId) => { void editPendingMessage(itemId) },
  })
  const welcome = createWelcomeView(welcomeEl, {
    onBranchIntent: (intent) => runBranchPickerIntent(intent),
    onBranchKey: (chord) => {
      const intent = branchPickerKeyToIntent(chord, branchPickerView(branchPicker))
      if (intent.kind === 'none') return false
      runBranchPickerIntent(intent)
      return true
    },
    onProjectIntent: (intent) => runProjectPickerIntent(intent),
    onProjectKey: (chord) => {
      const intent = projectPickerKeyToIntent(chord, projectPickerView(projectPickerState()))
      if (intent.kind === 'none') return false
      runProjectPickerIntent(intent)
      return true
    },
    loadUsage: deps.loadUsage,
  })

  // --- state -----------------------------------------------------------------

  /**
   * Tool captions, resolved host-side (T1) and asked for at the moment an item is
   * built — the client has already absorbed the map by the time it hands over the
   * event, and a caption outlives the payload that introduced it.
   */
  const toolDisplays: ToolDisplayLookup = (recordId) => client.getToolDisplay(recordId)

  let transcript: TranscriptState = createTranscriptState([], toolDisplays)
  /**
   * The activity groups and steps the user opened or closed by hand, as absolute
   * answers (§5.2). Per pane, like every other `let` here — a window-level map
   * would fold a step in a session the user never touched.
   */
  let disclosure: DisclosureState = NO_DISCLOSURE
  /** `/resume` can rebind this pane; each session keeps its own manual answers. */
  const sessionDisclosures = new Map<string, DisclosureState>()
  /** A 「重试」 between its press and the turn it starts. */
  let retrying = false
  /**
   * The model's checklist, or `undefined` for none; drawn as the transcript's
   * task card while a turn runs.
   *
   * Held here rather than derived from the transcript: the list's source is the
   * newest `taskSnapshot`, which `TranscriptState` does not keep, and the pane
   * never keeps the record list either. `hello` and `transcript-reset` project it
   * from a whole list; every other record advances it one step.
   */
  let taskList: TaskListState | undefined
  /**
   * When the running turn started, epoch ms — the live status's clock, and
   * nothing else reads it. Per pane, and cleared at `turn-end`: a background
   * pane's turn is still its own turn.
   */
  let turnStartedAt: number | undefined
  let shownTurnTokens: number | undefined
  let shownTaskCount = 0
  let queue: UiQueueState = createUiQueue()
  let completions: CompletionState = NO_COMPLETIONS
  let sessionSuggestionTimer: ReturnType<typeof setTimeout> | undefined
  let commands: WireCommandInfo[] = []
  let panes: readonly WirePaneInfo[] = Object.freeze([])
  let ownProjectRoot: string | undefined
  /** From `hello`, for the welcome screen's Hero and its context pills. */
  let projectName: string | undefined
  /** From `hello`: this pane runs in the global (home-rooted) workspace. */
  let projectGlobal = false
  let gitBranch: string | undefined
  /** From `hello`: where this scope's tools run, for naming their files from it. */
  let workingDir: string | undefined
  /**
   * The welcome screen's branch switcher. Per pane like every other `let` here:
   * the popover belongs to the pill it hangs off, and the branch it lists is
   * this pane's project's.
   */
  let branchPicker: BranchPickerState = createBranchPickerState()
  /**
   * Discards the answer of a `list-branches` the user has already moved past —
   * closing and reopening the popover starts a second pull, and the first one
   * arriving late would repaint a list nobody asked for.
   */
  let branchListToken = 0
  /**
   * The empty state's project switcher, per pane like the branch one. Only
   * visibility, query and cursor live here — the rows and the ticked project are read
   * fresh at every paint by {@link projectPickerState}, because both belong to
   * `app.ts` and to `hello` rather than to this popover.
   */
  let projectPickerOpen = false
  let projectQuery = ''
  let projectSelectedIndex = -1
  /**
   * Messages the host holds for the running turn's next step — a mirror of
   * `client.getQueuedMessages()`, drawn from the last `queued-messages` event
   * as user bubbles at the transcript's tail.
   */
  let queued: readonly PersistedQueuedMessage[] = Object.freeze([])
  let surfaceView: SurfaceView | undefined
  let surfaceIndex = 0
  /**
   * A slash command's information table, which shares the `#surface` node with
   * the pickers but is state of its own.
   *
   * Held rather than painted and forgotten: `hideSurface` and the Escape/press-
   * outside paths that call it both read the pane's state, so a panel the pane
   * does not remember is a panel nothing can close.
   */
  let commandView: { title: string; rows: readonly CommandViewRow[] } | undefined
  let rewind: RewindState | undefined
  let boundSessionId: string | undefined
  /** One resolver per outstanding request, keyed the way the queue is. */
  const resolvers = new Map<string, (response: unknown) => void>()
  let permissionIndex = 0
  let askState: AskState | undefined
  let overlayStatusKey: string | undefined
  let exitPlan: ExitPlanState | undefined
  let proposedPlan: ExitDialogInput | undefined
  let planShownFor: string | undefined
  let preparedId: string | undefined
  /** The composer text while this pane is not active; the composer owns it while it is. */
  let draftText = ''
  /**
   * This pane's draft image attachments (S11). Per pane like the text draft:
   * the strip and the send gate below read the same list, so a background
   * pane's import can settle into its own state without touching the composer
   * the *active* pane is painting.
   */
  let draftImages: AttachmentDrafts = Object.freeze([])
  /** Dropped files and folders waiting beside the text draft, per pane like the images. */
  let draftPaths: readonly AttachedPath[] = []
  let draftQuotes: readonly SelectionQuote[] = []
  /** Monotonic draft ids, so an import settling late can never collide with a newer draft. */
  let draftSeq = 0
  /** Monotonic staged-send ids; they only have to be unique inside this pane. */
  let stagedSeq = 0
  /** Messages already shown as bubbles but still waiting on their pictures, oldest first. */
  let stagedSends: StagedSend[] = []
  const retractingMessages = new Set<string>()
  let reservedDraftImages = 0
  /** The imports still running, by draft id: a staged send awaits its own before it goes out. */
  const importJobs = new Map<string, Promise<void>>()
  /** How each finished import settled, readable after the draft left the strip. */
  const importOutcomes = new Map<string, AttachmentImportOutcome>()
  /** Local `blob:` previews, each revoked once the send that held it settles. */
  const objectUrls = new Set<string>()
  /** Set while a submit waits for its `turn-start`, so the next staged send queues behind it. */
  let turnStartWaiter: { resolve: () => void; reject: (error: unknown) => void } | undefined
  let markStarted!: () => void
  /** Settles once `hello` has bound the session that imports are filed under. */
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  /**
   * This pane's thumbnail data URLs (S12): one on-demand
   * `get-attachment-preview` per image id, LRU-bounded in the model. The
   * snapshots a streaming turn posts carry refs only, so the host never
   * re-sends pixels with them; this map is the renderer's half of that —
   * a cached URL is painted straight from it, no request, per frame.
   */
  let previewCache: AttachmentPreviewCache = new Map()
  /** In-flight preview loads, so a repaint before the settle does not fire a second request. */
  const previewLoads = new Set<string>()
  /**
   * The screenshots an opened browser row is showing, at screen size: the
   * thumbnail is a 256px sliver made for a tile, and blown up to a card's width
   * it is a blur. Fetched on the first paint that draws the row open, bounded so
   * a long conversation cannot pile up data URLs, and never part of a snapshot.
   */
  let shotViews = new Map<string, string>()
  /** Ids being fetched, and ids whose fetch failed — neither is asked twice. */
  const shotLoads = new Set<string>()
  const shotFailures = new Set<string>()
  /** How many screen-sized copies this pane keeps: a card or two, not the conversation. */
  const MAX_SHOT_VIEWS = 6
  /**
   * The fullscreen viewer's state, or `undefined` while it is shut. Per pane
   * like everything else here: a viewer opened in this conversation must not
   * survive a switch to another one, which `deactivate` enforces.
   */
  let viewerState: ImageViewerState | undefined
  let active = false

  // --- rendering (state always updates; paint only when active) --------------

  /** The project switcher's whole state: the rows are read, not stored. */
  function projectPickerState(): ProjectPickerState {
    return createProjectPickerState({
      open: projectPickerOpen,
      projects: deps.listProjects?.() ?? [],
      current: projectGlobal ? undefined : ownProjectRoot,
      query: projectPickerOpen ? projectQuery : '',
      selectedIndex: projectSelectedIndex,
    })
  }

  function runProjectPickerIntent(intent: ProjectPickerIntent): void {
    switch (intent.kind) {
      case 'open':
        if (projectPickerOpen) return
        // One popover at a time: the two pills sit side by side, and leaving the
        // branch list open under a project list is two dialogs over one screen.
        branchPicker = createBranchPickerState()
        projectPickerOpen = true
        projectQuery = ''
        projectSelectedIndex = -1
        renderTranscript()
        welcome.focusProjectPicker()
        return
      case 'close':
        if (!projectPickerOpen) return
        projectPickerOpen = false
        projectSelectedIndex = -1
        renderTranscript()
        // Focus has to land somewhere the user expects, and the composer is
        // where they were going anyway.
        deps.composer.focus()
        return
      case 'search':
        projectQuery = intent.query
        projectSelectedIndex = -1
        renderTranscript()
        return
      case 'move':
        projectSelectedIndex = moveProjectSelection(
          projectPickerView(projectPickerState()),
          intent.direction,
        )
        renderTranscript()
        return
      case 'add':
      case 'clear':
      case 'pick':
        // Closed before the switch rather than after it: opening a session is a
        // window-level act that ends with another pane on screen, and a popover
        // left open would be drawn again the next time this one is looked at.
        projectPickerOpen = false
        projectSelectedIndex = -1
        renderTranscript()
        if (intent.kind === 'add') deps.onOpenProject?.()
        else deps.onSwitchProject?.(intent.kind === 'pick' ? intent.root : undefined)
        return
      case 'none':
        return
      default:
        assertNever(intent)
    }
  }

  function runBranchPickerIntent(intent: BranchPickerIntent): void {
    switch (intent.kind) {
      case 'open':
        if (branchPicker.open) return
        // See `runProjectPickerIntent`: only one of the two pills' popovers is
        // ever on screen.
        projectPickerOpen = false
        projectSelectedIndex = -1
        // Opened empty and loading, then filled: branches are created and
        // deleted in a terminal beside this window, so a list cached from the
        // last open would be a lie by the second one.
        branchPicker = {
          ...createBranchPickerState(),
          open: true,
          loading: true,
          current: gitBranch,
        }
        renderTranscript()
        welcome.focusBranchPicker()
        void loadBranches()
        return
      case 'close':
        if (!branchPicker.open) return
        branchPicker = createBranchPickerState()
        renderTranscript()
        // Focus has to land somewhere the user expects, and the composer is
        // where they were going anyway.
        deps.composer.focus()
        return
      case 'move':
        branchPicker = {
          ...branchPicker,
          selectedIndex: moveBranchSelection(branchPickerView(branchPicker), intent.direction),
        }
        renderTranscript()
        return
      case 'pick':
        void switchBranch(intent.branch)
        return
      case 'none':
        return
      default:
        assertNever(intent)
    }
  }

  /** The list behind an open popover. Never throws: a failure is an empty list. */
  async function loadBranches(): Promise<void> {
    branchListToken += 1
    const token = branchListToken
    try {
      const result = await client.listBranches()
      if (token !== branchListToken || !branchPicker.open) return
      branchPicker = {
        ...branchPicker,
        loading: false,
        branches: result.branches,
        current: result.current,
      }
      // The pill draws from `gitBranch`, and this is a fresher read of HEAD than
      // `hello` left behind — a branch switched in a terminal lands here.
      gitBranch = result.current
    } catch (error) {
      if (token !== branchListToken || !branchPicker.open) return
      branchPicker = { ...branchPicker, loading: false, error: describe(error) }
    }
    renderTranscript()
  }

  /**
   * `git switch`, host-side. A refusal — a dirty worktree, most often — comes
   * back as a result rather than a throw, and it is drawn *in* the popover: the
   * user is looking at the list they just clicked, and a notice behind it is a
   * notice nobody reads. It is also posted to the transcript, which survives the
   * popover closing.
   */
  // A command may finish long after the user moved to another editor. Only
  // return focus if the initiating control still owns it (or its repaint left
  // focus on the page), and only in the same live conversation.
  function retainComposerFocus(): () => void {
    const origin = document.activeElement
    const sessionId = client.getSession()?.id
    return () => {
      const focused = document.activeElement
      if (active && !activeRequest(queue) && sessionId === client.getSession()?.id
        && (focused === origin || (origin && !origin.isConnected && focused === document.body))) deps.composer.focus()
    }
  }

  async function switchBranch(branch: string): Promise<void> {
    if (branchPicker.switching) return
    const returnFocus = retainComposerFocus()
    branchPicker = { ...branchPicker, switching: true, error: undefined }
    renderTranscript()
    try {
      const result = await client.switchBranch(branch)
      gitBranch = result.current
      if (result.ok) {
        branchPicker = createBranchPickerState()
        renderTranscript()
        returnFocus()
        return
      }
      const message = result.message ?? `无法切换到 ${branch}`
      // The picker shows it beside the branch that refused; a note under the
      // conversation as well would say it twice, once out of context.
      branchPicker = { ...branchPicker, switching: false, current: result.current, error: message }
      renderTranscript()
    } catch (error) {
      const message = describe(error)
      branchPicker = { ...branchPicker, switching: false, error: message }
      renderTranscript()
    }
  }

  function startSurvey(): void {
    if (surveyPending || !deps.onStartSurvey) return
    surveyPending = true
    renderTranscript()
    void deps.onStartSurvey().then((started) => {
      if (started) return
      surveyPending = false
      renderTranscript()
    })
  }

  function renderTranscript(): void {
    if (!active) return
    const { isStreaming, turnOutputTokens } = client.getSnapshot()
    if (isStreaming) transcriptEl.setAttribute('aria-busy', 'true')
    else transcriptEl.removeAttribute('aria-busy')
    const queuedShown = withQueuedMessages(withDetachedRuns(transcript, runningAgentCalls(client.getBackgroundTasks())), queued)
    // No 「重试」 while a turn runs or a retry is on its way: a second press would send it twice.
    // Staged sends sit after everything the host knows about: they are newer.
    const shown = withPendingSends(
      isStreaming || retrying ? queuedShown : withFailureActions(queuedShown),
      stagedViews(),
    )
    const approvals = permissionRequests(queue).map((request) => request.payload)
    const presented = presentationTranscript(withPendingApprovals(shown, approvals))
    // A pane can find itself mid-turn without having seen `turn-start` — it was
    // resumed, or the turn began while this pane was in the background — and a
    // row counting from `undefined` would have no clock at all. Noticing the
    // turn is the honest floor for 「how long have I been waiting」.
    if (isStreaming && turnStartedAt === undefined) turnStartedAt = Date.now()
    const coordinator = deps.isCoordinator?.() ?? false
    if (coordinator) {
      const survey = coordinatorSurvey({ table: deps.coordinationTable?.(), transcript, pending: surveyPending })
      const input = { projectName, survey }
      const key = JSON.stringify(input)
      if (key !== coordinatorWelcomeKey || !coordinatorWelcomeEl) {
        coordinatorWelcomeKey = key
        coordinatorWelcomeEl = createCoordinatorWelcome(input, () => deps.onOpenOverview?.(), startSurvey)
      }
    }
    const strip = deps.threadStrip?.()
    const stripKey = strip ? JSON.stringify(strip) : ''
    if (stripKey !== threadChipKey) {
      threadChipKey = stripKey
      threadChipEl = strip ? threadChip(strip, (target) => deps.onOpenThreads?.(target)) : undefined
    }
    // Before the transcript paints, so what it measures is the layout it will
    // keep: the first message's anchor is computed with the welcome gone.
    // The one place that decides whether this pane has a conversation, so the
    // transcript and the welcome screen cannot disagree about it.
    welcome.render(welcomeView({
      coordinator,
      transcript: shown,
      projectName,
      global: projectGlobal,
      branch: gitBranch,
      // The global workspace is the home directory, which is not a checkout
      // anyone should be switching from a Hero screen; everywhere else the pill
      // is a control as soon as there is a branch to name.
      canSwitchBranch: !projectGlobal,
      branchPicker,
      projectPicker: projectPickerState(),
    }))
    paneEl.classList.toggle('empty', !coordinator && isTranscriptEmpty(shown))
    const asking = askState ? askViewModel(askState)?.header : undefined
    const taskCount = shownTaskCount = runningTaskCount(client.getBackgroundTasks())
    const card = taskCard(taskList, isStreaming)
    transcriptView.render(presented, disclosure, {
      isStreaming,
      startedAt: turnStartedAt,
      turnId: transcript.turnId,
      ...(turnOutputTokens === undefined ? {} : { outputTokens: turnOutputTokens }),
      outputTokenTurnId: transcript.lastTurnId,
      ...(asking === undefined ? {} : { asking }),
      ...(approvals.length === 0 ? {} : { awaitingApproval: true }),
      ...(taskCount === 0 ? {} : { backgroundTasks: taskCount }),
      ...(transcript.phase ? { phase: transcript.phase } : {}),
      activity: transcript.activity,
      ...(card ? { taskCard: card } : {}),
    }, selectedSubagent, coordinator ? coordinatorWelcomeEl : undefined, threadChipEl)
    subagentList = undefined
    editList = undefined
    deps.onSubagentsChanged?.()
  }

  /**
   * One `get-attachment-preview` per image id the transcript shows.
   *
   * Shares `previewCache` with the composer's tiles, so an image sent from this
   * pane keeps the thumbnail it already had — the submit moves it from the
   * draft list to a message, not from one cache to another.
   */
  async function loadTranscriptThumbnails(turns: readonly TranscriptTurn[]): Promise<void> {
    const ids: string[] = []
    for (const item of turns.flatMap(turn => turn.items)) {
      if (item.kind === 'tool') {
        if (item.tool?.browser !== undefined || item.toolName === COMPUTER_TOOL) {
          for (const image of item.tool?.images ?? []) ids.push(image.id)
        }
        continue
      }
      if (item.kind !== 'user') continue
      for (const image of item.images ?? []) ids.push(image.id)
      for (const image of item.pendingImages ?? []) {
        if ('ref' in image) ids.push(image.ref.id)
      }
    }
    let arrived = false
    for (const id of ids) {
      const begun = beginPreviewLoad(previewCache, id)
      if (!begun.started || previewLoads.has(id)) continue
      previewCache = begun.cache
      previewLoads.add(id)
      try {
        const result = await client.getAttachmentPreview(id)
        previewCache = result.ok
          ? settlePreviewLoad(previewCache, id, result.dataUrl)
          : failPreviewLoad(previewCache, id, result.message)
        arrived = arrived || result.ok
      } catch (error) {
        previewCache = failPreviewLoad(previewCache, id, describe(error))
      } finally {
        previewLoads.delete(id)
      }
    }
    // One repaint for the batch, and only when pixels actually arrived: the
    // node signatures carry the URLs, so a failed load changes nothing to draw.
    if (arrived && active) renderTranscript()
  }

  /**
   * The screen-sized copy behind every screenshot whose row is open, one request
   * per id. Only an open row asks: folded, the sliver it draws is the thumbnail.
   */
  async function loadExpandedShots(turns: readonly TranscriptTurn[]): Promise<void> {
    const ids = new Set<string>()
    for (const entry of turns.flatMap(turn => turn.entries)) {
      if (entry.kind !== 'run') continue
      for (const step of entry.run.steps) {
        if (step.kind !== 'tool' || (step.tool.browser === undefined && step.toolName !== COMPUTER_TOOL)) continue
        if (!isExpanded(disclosure, step.id)) continue
        for (const image of step.tool.images ?? []) {
          if (!shotViews.has(image.id)) ids.add(image.id)
        }
      }
    }
    if (ids.size === 0) return
    let arrived = false
    for (const id of ids) {
      if (shotLoads.has(id) || shotFailures.has(id)) continue
      shotLoads.add(id)
      try {
        const result = await client.getAttachmentView(id)
        if (!result.ok) {
          shotFailures.add(id)
          continue
        }
        shotViews.set(id, result.dataUrl)
        while (shotViews.size > MAX_SHOT_VIEWS) {
          const oldest = shotViews.keys().next().value
          if (oldest === undefined) break
          shotViews.delete(oldest)
        }
        arrived = true
      } catch {
        // The thumbnail is still on screen; a second ask would only wait again.
        shotFailures.add(id)
      } finally {
        shotLoads.delete(id)
      }
    }
    if (arrived && active) renderTranscript()
  }

  /**
   * The conversation-presence edge the sidebar's visibility hangs on. Tracked
   * here rather than in `app.ts` so the "empty → content" moment is one
   * decision, made where the transcript is folded.
   */
  let hadConversation = false
  function noteConversationState(): void {
    const has = !isTranscriptEmpty(transcript)
    if (has && !hadConversation) deps.onFirstContent?.()
    hadConversation = has
  }

  /** Whether this pane's session has had any input or output. */
  function hasConversation(): boolean {
    return !isTranscriptEmpty(transcript)
  }

  /** `expanded` is what that row shows right now, so the click inverts what is seen. */
  let selectedSubagent: string | undefined
  /** Derived per paint, lazily: only the active pane with the panel open ever asks. */
  let subagentList: readonly SubagentEntry[] | undefined
  let editList: { readonly edits: TurnEdits | undefined } | undefined

  function setSelectedSubagent(id: string | undefined): void {
    if (id === selectedSubagent) return
    selectedSubagent = id
    renderTranscript()
  }

  function toggleDisclosureAt(id: string, expanded: boolean): void {
    disclosure = toggleDisclosure(disclosure, id, expanded)
    renderTranscript()
  }

  /**
   * The one place `#surface` is painted. A picker wins over an information
   * table because opening either clears the other, so at most one is set.
   */
  function renderSurface(): void {
    if (!active) return
    if (surfaceView) deps.surface.showSurface(surfaceView, surfaceIndex)
    else if (commandView) deps.surface.showCommandView(commandView.title, commandView.rows)
  }

  function hideSurface(): void {
    surfaceView = undefined
    surfaceIndex = 0
    commandView = undefined
    if (active) deps.surface.hide()
  }

  function renderRewind(): void {
    if (!active) return
    if (rewind) deps.rewindPanel.render(rewindViewModel(rewind))
  }

  function closeRewindPanel(): void {
    rewind = undefined
    if (active) {
      deps.rewindPanel.hide()
      deps.composer.focus()
    }
  }

  function renderStatus(): void {
    if (!active) return
    deps.status.render(client.getSnapshot())
    deps.composer.setStreaming(client.getSnapshot().isStreaming)
    const runtime = client.getRuntimeSnapshot()
    // The runtime controls are repainted even when the snapshot is missing, so a
    // pane that has not finished starting shows the placeholder rather than the
    // previous pane's model.
    deps.composer.renderRuntime(
      runtime,
      contextGaugeView(client.getContextUsedTokens(), runtime),
      deps.isCoordinator?.() ?? false,
    )
    renderAttachmentGate()
    const session = client.getSession()
    if (session) deps.status.renderSession(session)
  }

  function renderSuggestions(): void {
    if (!active) return
    deps.suggestions.render(completions)
  }

  // --- image attachments (S11) ----------------------------------------------------

  /** The strip's one view model, shared by the paint and the send gate. */
  function attachmentsView() {
    return attachmentStripView(draftImages, client.getRuntimeSnapshot(), (imageId) =>
      previewDataUrl(previewCache, imageId))
  }

  function paintAttachmentStrip(): void {
    deps.composer.renderAttachments(attachmentsView(), draftPaths, draftQuotes)
  }

  function renderAttachments(): void {
    if (!active) return
    paintAttachmentStrip()
    // Thumbnails arrive on demand: after the paint shows the row, each ready
    // row without a cached URL asks once. A turn streaming in the meantime
    // repaints the strip per snapshot tick, and `beginPreviewLoad` keeps the
    // answer one request per id — the bounded half of S12's promise is here,
    // not in the paint.
    void loadMissingThumbnails()
  }

  /** One `get-attachment-preview` per image id per cache generation, settled into the LRU. */
  async function loadMissingThumbnails(): Promise<void> {
    const ready = readyAttachmentRefs(draftImages)
    for (const ref of ready) {
      const begun = beginPreviewLoad(previewCache, ref.id)
      if (!begun.started || previewLoads.has(ref.id)) continue
      previewCache = begun.cache
      previewLoads.add(ref.id)
      try {
        const result = await client.getAttachmentPreview(ref.id)
        previewCache = result.ok
          ? settlePreviewLoad(previewCache, ref.id, result.dataUrl)
          : failPreviewLoad(previewCache, ref.id, result.message)
      } catch (error) {
        previewCache = failPreviewLoad(previewCache, ref.id, describe(error))
      } finally {
        previewLoads.delete(ref.id)
      }
      // Only the strip's own repaint; the row gained a thumbUrl, which is a
      // signature change even though the drafts did not move.
      if (active) paintAttachmentStrip()
    }
  }

  /** Retargets the strip after the runtime snapshot moved. */
  function renderAttachmentGate(): void {
    renderAttachments()
  }

  async function importSources(sources: readonly AttachmentImportSource[]): Promise<void> {
    if (sources.length === 0) return
    // Registered first, imports after — the same rule `importImagesFromFiles`
    // follows for a paste: a path'd drop of several pictures is one input, and
    // an Enter must not find only the first of them in the strip.
    // Never skipped: an over-quota paste is turned into the reason the user
    // can act on, not a silent partial import.
    const jobs: Array<{ draftId: string; source: AttachmentImportSource }> = []
    for (const source of sources) {
      const draftId = beginImport(source)
      if (draftId === undefined) break
      jobs.push({ draftId, source })
    }
    for (const job of jobs) await startImport(job.draftId, job.source)
  }

  /**
   * Registers a draft and paints it. The entry exists before its bytes do, which
   * is the point: a paste followed by an immediate Enter must find the picture
   * in the strip, or the text goes out alone.
   */
  function beginImport(source: AttachmentImportSource): string | undefined {
    if (draftImages.length + reservedDraftImages >= MAX_DRAFT_IMAGES) {
      fail('已达到单次输入最多 10 张图片的上限；请先移除一些再继续。')
      return undefined
    }
    const draftId = `draft-${lane}-${++draftSeq}`
    draftImages = beginAttachmentImport(draftImages, source, draftId)
    renderAttachments()
    return draftId
  }

  /** Runs the import and keeps its promise, so a staged send can wait for it. */
  function startImport(draftId: string, source: AttachmentImportSource): Promise<void> {
    const job = runImport(draftId, source)
    importJobs.set(draftId, job)
    void job.then(() => importJobs.delete(draftId))
    return job
  }

  async function runImport(draftId: string, source: AttachmentImportSource): Promise<void> {
    // Bound to the session that owned the moment the import started: an id
    // settled after a `/clear`/`/resume` rebind belongs to the old session's
    // store, and landing it in the new draft list would hang a ref the new
    // session's submits cannot resolve.
    const sessionId = client.getSession()?.id
    // A rejected request settles the draft as failed like any other refusal;
    // left unsettled it would read 「导入中…」 for good, with no way to retry.
    const settled = await readForImport(source).catch((error: unknown) => ({
      ok: false as const,
      reason: imageBlockReasonOf(error) ?? 'import-failed',
      message: source.kind === 'file' ? `无法读取图片 ${source.name}：${describe(error)}` : describe(error),
    }))
    if (sessionId === undefined || sessionId !== client.getSession()?.id) return
    const outcome: AttachmentImportOutcome = settled.ok
      ? { ok: true, ref: settled.attachment.ref, ...(settled.attachment.animated ? { animated: true } : {}) }
      : { ok: false, reason: settled.reason, message: settled.message }
    // Read by a staged send whose draft has already left the strip.
    importOutcomes.set(draftId, outcome)
    const next = settleAttachmentImport(draftImages, draftId, outcome)
    if (next) {
      draftImages = next
      renderAttachments()
    }
  }

  /** A pasted file is read here; a path is read by the host itself. */
  async function readForImport(source: AttachmentImportSource) {
    if (source.kind !== 'file') return client.importAttachment(source)
    return client.importAttachment({ kind: 'bytes', name: source.name, bytes: await source.read() })
  }

  async function importImagesFromFiles(files: readonly File[]): Promise<void> {
    // Registered synchronously, before any bytes are read: the strip shows the
    // picture on the paste's own turn, and an Enter in the same breath waits for
    // it instead of sending the text alone.
    const jobs: Array<{ draftId: string; source: AttachmentImportSource }> = []
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue
      const source = fileSource(file)
      const draftId = beginImport(source)
      if (draftId === undefined) break
      jobs.push({ draftId, source })
    }
    for (const job of jobs) await startImport(job.draftId, job.source)
  }

  /** A pasted or dropped file, as a source the draft can hold before its bytes are read. */
  function fileSource(file: File): AttachmentImportSource {
    const previewUrl = previewObjectUrl(file)
    return {
      kind: 'file',
      name: file.name,
      read: async () => new Uint8Array(await file.arrayBuffer()),
      ...(previewUrl !== undefined ? { previewUrl } : {}),
    }
  }

  /** A local preview for a picture that has no stored id yet; revoked when its send settles. */
  function previewObjectUrl(file: File): string | undefined {
    if (typeof URL.createObjectURL !== 'function') return undefined
    const url = URL.createObjectURL(file)
    objectUrls.add(url)
    return url
  }

  function releaseObjectUrl(url: string | undefined): void {
    if (url === undefined || !objectUrls.delete(url)) return
    URL.revokeObjectURL(url)
  }

  async function importImagesFromPaths(paths: readonly string[]): Promise<void> {
    await importSources(paths.map((path) => ({ kind: 'path' as const, path })))
  }

  async function pickImages(): Promise<void> {
    if (!deps.onPickImages) return
    try {
      const paths = await deps.onPickImages()
      if (paths !== undefined) await importImagesFromPaths(paths)
    } catch (error) {
      fail(`选择图片失败：${describe(error)}`)
    }
  }

  function addDraftPaths(paths: readonly AttachedPath[]): void {
    const known = new Set(draftPaths.map((entry) => entry.path))
    const added = paths.filter((entry) => !known.has(entry.path) && known.add(entry.path))
    if (added.length === 0) return
    draftPaths = [...draftPaths, ...added]
    renderAttachments()
  }

  function setDraftQuotes(quotes: readonly SelectionQuote[]): void {
    const hadQuotes = draftQuotes.length > 0
    draftQuotes = quotes
    if (hadQuotes !== (quotes.length > 0) && !hasConversation()) deps.onShellChanged?.()
  }

  function addDraftQuote(quote: SelectionQuote): boolean {
    try {
      const next = [...draftQuotes, snapshotQuote(quote)]
      const limit = quoteLimit(next)
      if (limit) throw new Error(limit)
      setDraftQuotes(next)
      renderAttachments()
      return true
    } catch (error) {
      fail(describe(error))
      return false
    }
  }

  function removeDraftQuote(index: number): void {
    setDraftQuotes(draftQuotes.filter((_, i) => i !== index))
    renderAttachments()
  }

  // A failure or a withdrawal may merge two valid drafts. Never drop either;
  // ask the user to shorten the combination before the next handoff.
  function checkQuoteBudget(): boolean {
    const limit = quoteLimit(draftQuotes)
    if (limit) fail(limit)
    return limit === undefined
  }

  function removeDraftPath(path: string): void {
    draftPaths = draftPaths.filter((entry) => entry.path !== path)
    renderAttachments()
  }

  async function removeDraftImage(draftId: string): Promise<void> {
    const removed = draftImages.find((draft) => draft.draftId === draftId)
    const { drafts, releasedImageId } = removeAttachmentDraft(draftImages, draftId)
    draftImages = drafts
    importJobs.delete(draftId)
    importOutcomes.delete(draftId)
    if (removed?.source?.kind === 'file') releaseObjectUrl(removed.source.previewUrl)
    renderAttachments()
    if (releasedImageId === undefined) return
    try {
      await client.removeAttachment(releasedImageId)
    } catch (error) {
      // A released-but-unheld id is idempotent host-side; only a dead lane
      // reaches here, and the files still fall to the retention window.
      fail(`移除图片失败：${describe(error)}`)
    }
  }

  function retryDraftImage(draftId: string): void {
    const retrying = retryAttachmentImport(draftImages, draftId)
    if (!retrying) return
    const entry = retrying.find((draft) => draft.draftId === draftId)
    draftImages = retrying
    renderAttachments()
    if (entry?.kind === 'importing') void startImport(draftId, entry.source)
  }

  async function openDraftImage(draftId: string): Promise<void> {
    const entry = draftImages.find((draft) => draft.draftId === draftId)
    if (entry?.kind !== 'ready') return
    try {
      const result = await client.openAttachment(entry.ref.id)
      if (!result.ok) fail(formatImageFailure(result.reason, result.message))
    } catch (error) {
      fail(`打开图片失败：${describe(error)}`)
    }
  }

  /** A draft tile's click: the same viewer a sent message's thumbnail opens. */
  async function previewDraftImage(draftId: string): Promise<void> {
    const entry = readyDraftRef(draftImages, draftId)
    if (entry === undefined) return
    await viewImage(entry.ref, entry.animated)
  }

  /**
   * The fullscreen viewer (S12).
   *
   * Two tiers of pixels, in the order they can be had. The 256px thumbnail the
   * tile is already painting opens the viewer on the same frame as the click,
   * so a press never lands on an empty scrim; `get-attachment-view` then brings
   * a screen-sized copy, because the thumbnail blown up to the window is a
   * blur. The failure stays *in* the viewer rather than becoming a transcript
   * note — the user is looking at the picture, not at the conversation.
   */
  async function viewImage(ref: ImageAttachmentRef, animated = false): Promise<void> {
    if (!active) return
    const dimensions = imageDimensions(ref, animated)
    const thumbUrl = previewDataUrl(previewCache, ref.id)
    viewerState = openImageViewer({
      imageId: ref.id,
      name: ref.name,
      dimensions,
      width: ref.width,
      height: ref.height,
      ...(thumbUrl !== undefined ? { thumbUrl } : {}),
      zoom: openingZoom(ref),
    })
    deps.imageViewer.show(viewerState)

    try {
      const result = await client.getAttachmentView(ref.id)
      const next = result.ok
        ? settleImageViewer(viewerState, ref.id, result.dataUrl)
        : failImageViewer(viewerState, ref.id, formatImageFailure(result.reason, result.message))
      // `undefined` is the staleness guard: the viewer closed, or moved to
      // another image, while this round trip was out.
      if (next === undefined) return
      viewerState = next
    } catch (error) {
      const next = failImageViewer(viewerState, ref.id, describe(error))
      if (next === undefined) return
      viewerState = next
    }
    if (active) deps.imageViewer.show(viewerState)
  }

  /**
   * The zoom an image opens at: fitted to the stage, never enlarged. Measuring
   * is what mounts the shut layer — a hidden box has no layout — so the fit is
   * the real one even on the first open in the window.
   */
  function openingZoom(ref: ImageAttachmentRef): number {
    const stage = deps.imageViewer.stageSize()
    return stage === undefined ? 1 : fitZoom({ width: ref.width, height: ref.height }, stage)
  }

  /** The zoom capsule and the wheel, which both hand back an already-clamped factor. */
  function setViewerZoom(zoom: number): void {
    if (viewerState === undefined) return
    viewerState = withZoom(viewerState, zoom)
    deps.imageViewer.show(viewerState)
  }

  /** The viewer reporting that it shut itself — ✕, Escape, or a press on the scrim. */
  function onViewerClosed(): void {
    viewerState = undefined
  }

  /** Shuts the viewer from this side: a pane switch, a session rebind, disposal. */
  function closeImageViewer(): void {
    if (viewerState === undefined) return
    viewerState = undefined
    deps.imageViewer.close()
  }

  /**
   * The two repaints a streaming turn drives, coalesced to one per frame each.
   *
   * Only the two host-event paths go through these — every other call site
   * (a click, `activate()`, the `hello` sequence) keeps calling the render
   * functions directly, because those paint once and then hand focus to a node
   * the paint had to have built. `createRepaint` is leading-edge, so a first
   * request out of an idle beat is synchronous anyway; what is deferred is the
   * second and later chunk of a burst.
   */
  const streamRepaint = createRepaint(() => {
    renderTranscript()
  })
  /**
   * `snapshot` arrives per chunk too, and the sidebar's badges hang off it — but
   * only off the few fields in `shellKey`, so a chunk that moves none of them is
   * the status line's alone. (`hasOverlay` announces its own edges.)
   */
  let shellKey: string | undefined
  const statusRepaint = createRepaint(() => {
    renderStatus()
    const key = [
      client.getSnapshot().isStreaming,
      client.getBackgroundTasks().some((task) => task.status === 'running'),
      hasConversation(),
      client.getSession()?.id,
    ].join()
    if (key === shellKey) return
    shellKey = key
    deps.onShellChanged?.()
  })

  /**
   * An interface action failed — a picker that would not open, an image that
   * would not attach, a send the host refused. The shell reports it beside its
   * source or in a toast (`reportError`): the conversation is the record of the
   * session, and a failed click is not part of it. Without a shell (tests), it
   * falls back to a transcript note so the failure is never silent.
   */
  function fail(text: string): void {
    if (deps.onActionError) deps.onActionError(text)
    else note(text, 'error')
  }

  function note(text: string, level: 'system' | 'error' = 'system'): void {
    transcript = applySessionEvent(transcript, { type: 'notice', level, content: text }, toolDisplays).state
    renderTranscript()
  }

  // --- the four blocking requests --------------------------------------------

  /**
   * Parks a request until the user answers it. Every one of these *must* be
   * answered: `PermissionGate.approve` has no timeout, so a dropped request
   * parks the agent loop for the life of the pane. `SessionClient.answer`
   * catches a throw from the handler and falls back per kind — the second net
   * under the same rule.
   */
  function enqueue<T>(request: UiRequest): Promise<T> {
    return new Promise<T>((resolve) => {
      queue = addUiRequest(queue, request)
      resolvers.set(request.requestId, resolve as (response: unknown) => void)
      prepareActive()
      renderOverlay()
      // The sidebar's `awaiting-input` badge is derived from `shellState().hasOverlay`
      // (`app.ts:242`), and the sidebar only repaints when it is told to. Without
      // this the badge rides on whatever unrelated snapshot tick happens next:
      // it appeared only because tool activity follows a permission request, and
      // it stayed on a row whose prompt had been answered until something else
      // moved. Both `hasOverlay` transitions have to announce themselves.
      deps.onShellChanged?.()
      deps.onAttentionNeeded?.()
    })
  }

  function settle(requestId: string, response: unknown): void {
    const resolve = resolvers.get(requestId)
    resolvers.delete(requestId)
    queue = removeUiRequest(queue, requestId)
    // Reply before visual exit work. hasOverlay reads this queue, never the
    // closing panel, so the shell is unblocked even while pixels remain.
    resolve?.(response)
    prepareActive()
    renderOverlay()
    deps.onShellChanged?.()
  }

  /** Resets the focused dialog's cursor state whenever the active request changes. */
  function prepareActive(): void {
    const activeRequestNow = activeRequest(queue)
    if (activeRequestNow?.requestId === preparedId) return
    preparedId = activeRequestNow?.requestId

    askState = undefined
    exitPlan = undefined
    if (!activeRequestNow) return

    if (activeRequestNow.kind === 'permission') permissionIndex = initialPermissionIndex(activeRequestNow.payload)
    if (activeRequestNow.kind === 'ask-user-question') askState = createAskState(activeRequestNow.payload)
    if (activeRequestNow.kind === 'exit-plan') {
      exitPlan = createExitPlanState(activeRequestNow.payload)
      proposedPlan = activeRequestNow.payload
    }
  }

  function renderOverlay(): void {
    const header = askState ? askViewModel(askState)?.header : undefined
    const key = [header, queue.activeId, ...queue.entries.map((request) => request.requestId)].join('\n')
    if (key !== overlayStatusKey) {
      overlayStatusKey = key
      renderTranscript()
    }
    const current = activeRequest(queue)
    if (!current) {
      if (active) {
        // Closing a card may return its own focus. It must not take focus
        // from an independent editor that the user moved into while it waited.
        const returnFocus = !!document.activeElement?.closest('#composer-request')
        deps.permissionRequest.hide()
        if (returnFocus) deps.composer.focus()
      }
      return
    }

    // An empty ask cannot be drawn — answer it rather than showing nothing,
    // even on a background pane: the loop is parked either way.
    if (current.kind === 'ask-user-question') {
      const view = askState ? askViewModel(askState) : undefined
      if (!view) {
        settle(current.requestId, { kind: 'rejected', feedback: 'No questions were asked.' })
        return
      }
      if (active) deps.questionCard.show(view)
      return
    }
    if (!active) return

    switch (current.kind) {
      case 'permission': {
        const others = permissionRequests(queue)
          .filter((entry) => entry.requestId !== current.requestId)
          .map((entry) => entry.payload)
        deps.permissionRequest.show(permissionViewModel({
          request: current.payload,
          selectedIndex: permissionIndex,
          activeIndex: activeIndex(queue),
          total: queue.entries.length,
          others,
        }))
        return
      }
      case 'enter-plan':
        deps.planCard.showEnter(enterPlanViewModel(deps.platform))
        return
      case 'exit-plan':
        if (exitPlan) {
          deps.planCard.showExit(exitPlanViewModel(exitPlan, deps.platform))
          if (planShownFor !== current.requestId) {
            planShownFor = current.requestId
            deps.onPlanProposed?.()
          }
        }
        return
    }
  }

  /**
   * The app's word that a layer covering this pane has closed. The card has been
   * painted and open the whole time; `dock.show` will not move focus into a card
   * that is already open, so the caret is handed over here instead — after the
   * repaint, which is the order every other focus move keeps.
   *
   * Only a permission request, and only this pane's own: the other two cards are
   * not part of this and keep the behaviour they have.
   */
  function revealOverlay(): void {
    if (!active || activeRequest(queue)?.kind !== 'permission') return
    renderOverlay()
    deps.permissionRequest.focus()
  }

  function focusStatusRequest(kind: 'permission' | 'ask-user-question'): void {
    if (!active) return
    const current = activeRequest(queue)
    const request = current?.kind === kind ? current : queue.entries.find((entry) => entry.kind === kind)
    if (!request) return
    queue = { ...queue, activeId: request.requestId }
    prepareActive()
    renderOverlay()
    if (kind === 'permission') deps.permissionRequest.focus()
    else deps.questionCard.focus()
  }

  /** Routes a keystroke to whichever dialog is on top. */
  function handleOverlayKey(event: KeyboardEvent): void {
    const current = activeRequest(queue)
    if (!current) return
    // A focused button keeps Enter and Space: pressing it is its own click.
    const onButton = event.target instanceof HTMLButtonElement && (event.key === 'Enter' || event.key === ' ')
    if (onButton && (current.kind === 'enter-plan' || current.kind === 'exit-plan')) return
    const chord = {
      key: event.key,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
    }
    // The card takes only the keys it answers. Everything else keeps its native
    // meaning: Tab moves focus through the card, Space presses its focused
    // button, Ctrl+C copies a selection, and typing in 「其他」 or the plan's
    // 修改… field is the browser's.
    const take = (kind: string): void => {
      if (kind !== 'none') event.preventDefault()
    }

    switch (current.kind) {
      case 'permission': {
        const view = permissionViewModel({ request: current.payload, selectedIndex: permissionIndex })
        const intent = permissionKeyToIntent(chord, { selectedIndex: permissionIndex, options: view.options })
        take(intent.kind)
        applyPermissionIntent(current.requestId, intent)
        return
      }

      case 'ask-user-question': {
        if (!askState) return
        const intent = askKeyToIntent(chord, askState)
        take(intent.kind)
        applyAsk(current.requestId, intent)
        return
      }

      case 'enter-plan': {
        const intent = enterPlanKeyToIntent(chord)
        take(intent.kind)
        applyEnterPlanIntent(current.requestId, intent)
        return
      }

      case 'exit-plan': {
        if (!exitPlan) return
        const intent = exitPlanKeyToIntent(chord, exitPlan)
        take(intent.kind)
        applyExitPlan(current.requestId, intent)
        return
      }
    }
  }

  /**
   * Routes a click in the permission card's button bar. It goes through the same
   * `*IndexToIntent` its key uses, so the mouse cannot answer anything the
   * keyboard would not.
   */
  function handleOverlayAction(action: OverlayAction): void {
    const current = activeRequest(queue)
    if (!current) return

    switch (current.kind) {
      case 'permission': {
        if (action.kind !== 'slot') return
        const view = permissionViewModel({ request: current.payload, selectedIndex: permissionIndex })
        applyPermissionIntent(current.requestId, permissionIndexToIntent(action.index, view.options))
        return
      }
    }
  }

  // The intents, applied. Each one is reached from both the keyboard and the
  // mouse, so cursor state, `settle` and the repaint stay in one place per dialog.

  function applyPermissionIntent(requestId: string, intent: PermissionIntent): void {
    if (intent.kind === 'move') {
      permissionIndex = intent.selectedIndex
      renderOverlay()
      return
    }
    if (intent.kind === 'cycle') {
      queue = cycleActive(queue, intent.direction)
      prepareActive()
      renderOverlay()
      return
    }
    if (intent.kind === 'answer') settle(requestId, permissionResponseFor(intent.action))
  }

  function handleAskIntent(intent: AskIntent): void {
    const current = activeRequest(queue)
    if (current?.kind === 'ask-user-question') applyAsk(current.requestId, intent)
  }

  function applyAsk(requestId: string, intent: AskIntent): void {
    if (!askState) return
    const outcome = applyAskIntent(askState, intent)
    askState = outcome.state
    if ('result' in outcome) settle(requestId, outcome.result)
    else renderOverlay()
  }

  function applyEnterPlanIntent(requestId: string, intent: EnterPlanIntent): void {
    if (intent.kind === 'answer') settle(requestId, intent.approved)
  }

  function handleEnterPlanIntent(intent: EnterPlanIntent): void {
    const current = activeRequest(queue)
    if (current?.kind === 'enter-plan') applyEnterPlanIntent(current.requestId, intent)
  }

  function handleExitPlanIntent(intent: ExitPlanIntent): void {
    const current = activeRequest(queue)
    if (current?.kind === 'exit-plan') applyExitPlan(current.requestId, intent)
  }

  function applyExitPlan(requestId: string, intent: ExitPlanIntent): void {
    if (!exitPlan) return
    const outcome = applyExitPlanIntent(exitPlan, intent)
    exitPlan = outcome.state
    if ('decision' in outcome) settle(requestId, outcome.decision)
    else renderOverlay()
  }

  // Installed before `hello()`: the host may post a `ui-request` at any time,
  // and with no handler the client answers the way a missing UI would.
  client.setHandlers({
    permission: (request: PermissionRequestDto, requestId) =>
      enqueue<{ approved: boolean; alwaysAllow?: boolean }>({
        kind: 'permission',
        requestId,
        payload: request,
      }),
    askUserQuestion: (request: AskUserQuestionRequest, requestId) =>
      enqueue<AskUserQuestionResult>({ kind: 'ask-user-question', requestId, payload: request }),
    withdrawPermission: requestId => {
      if (resolvers.has(requestId)) settle(requestId, { approved: false })
    },
    withdrawQuestion: requestId => {
      if (resolvers.has(requestId)) settle(requestId, { kind: 'rejected' } satisfies AskUserQuestionResult)
    },
    enterPlan: () => enqueue<boolean>({ kind: 'enter-plan', requestId: crypto.randomUUID() }),
    exitPlan: (input: ExitDialogInput) =>
      enqueue<ExitPlanDecision>({
        kind: 'exit-plan',
        requestId: crypto.randomUUID(),
        payload: input,
      }),
  })

  // --- host events -------------------------------------------------------------

  client.onEvent((event) => {
    // The waiting row's clock, set before the paint that may draw it. The turn's
    // own boundaries rather than `isStreaming`'s edges: the snapshot flag is
    // polled, and 「已等待」 must start at the moment the user pressed Enter.
    if (event.type === 'turn-start') {
      turnStartedAt = Date.now()
      // The submit behind a staged send has its answer: the bubble it drew has
      // been replaced by the host's own message.
      settleTurnStart()
    }
    if (event.type === 'turn-end') turnStartedAt = undefined
    const outcome = applySessionEvent(transcript, event, toolDisplays, Date.now())
    transcript = outcome.state
    noteConversationState()

    // Not a `default`-free switch, and deliberately so: the task list cares
    // about three of a dozen event kinds, and `applySessionEvent` above is the
    // one that must stay exhaustive over `SessionEvent`.
    if (event.type === 'record') taskList = advanceTaskList(taskList, event.record)
    // `/clear`, `/resume` and a rewind all arrive here: the new record list is
    // the whole truth, and an empty one has no snapshot, so a cleared session
    // drops the list without a case of its own.
    if (event.type === 'transcript-reset') taskList = taskListState(event.records)
    // A new request, a beat before its record lands.
    if (event.type === 'turn-start' && event.retryOf === undefined) taskList = taskListAtTurnStart(taskList, event.displayInput)

    // Coalesce streamed text and the matching usage snapshot on the same beat.
    streamRepaint.request()
    // The boundaries are flushed rather than left to the frame: a turn's last
    // state is what a reader is left looking at, and `transcript-reset` is a
    // different session's records — neither may land a frame late behind
    // whatever runs next.
    if (event.type === 'turn-end' || event.type === 'transcript-reset') streamRepaint.flush()

    // The controller rolled back an interrupted prompt; the record is already
    // gone from disk, so dropping this destroys the user's message.
    if (outcome.restoreInput !== undefined) {
      restoreDraftText(outcome.restoreInput, true)
      // The images the interrupt rolled back come back as drafts. Restoring
      // never *overwrites* — the strip is appended to only when the restored
      // ids are not already in it, so a draft the user rebuilt while the turn
      // was failing is left alone (the same rule the text restore follows:
      // the event fires once, and the shell decides when to write).
      const restored = restoredAttachmentDrafts(outcome.restoreImages ?? [])
      const existing = new Set(readyAttachmentRefs(draftImages).map((ref) => ref.id))
      const missing = restored.filter((draft) => draft.kind === 'ready' && !existing.has(draft.ref.id))
      if (missing.length > 0) {
        draftImages = [...draftImages, ...missing]
        renderAttachments()
      }
    }
    // `outcome.activeModel` is deliberately not drawn: the controller emits
    // `active-model` at the end of *every* turn, so the notice it used to mint
    // said "Switched to X." after a turn that switched nothing — a row under
    // each answer, and one without a `turnId`, which split the turn's run and
    // left its elapsed time drawn twice. Each assistant message names its own
    // model on hover instead (`dom/transcriptView.ts`'s `modelLabel`).
  })

  client.onCommandEffect((effect) => {
    const intent = commandEffectToIntent(effect)
    switch (intent.kind) {
      case 'write-line':
        note(intent.text, intent.tone ?? 'system')
        return
      case 'show-view':
        surfaceView = undefined
        surfaceIndex = 0
        commandView = { title: intent.view.title, rows: intent.rows }
        renderSurface()
        deps.onShellChanged?.()
        return
      case 'open-surface':
        // Two surfaces are resolved by name before the four that build a
        // `SurfaceView`: the rewind panel is a modal of its own, and the
        // provider panel is the settings screen, which is window-level.
        if (intent.surface === 'rewind-panel') {
          void openRewindPanel()
          return
        }
        if (intent.surface === 'provider-panel') {
          if (deps.onOpenProviderSettings) deps.onOpenProviderSettings()
          else fail('此界面无法打开服务商设置。')
          return
        }
        if (intent.surface === 'background-tasks') {
          deps.onOpenTasks?.()
          return
        }
        if (isSupportedSurface(intent.surface)) void openSurface(intent.surface)
        return
    }
  })

  client.onPanesChanged((next) => {
    panes = next
    deps.onShellChanged?.()
  })

  client.onQueueChanged((next) => {
    queued = next
    renderTranscript()
  })

  client.subscribe(() => {
    // Per streamed chunk, like the event above — the usage numbers, the context
    // ring and every sidebar badge ride on this one snapshot.
    statusRepaint.request()
    // The turn's token count reads on the transcript's status line, and a
    // response's usage may land after its records have already painted.
    const tokens = client.getSnapshot().turnOutputTokens
    if (tokens !== shownTurnTokens) {
      shownTurnTokens = tokens
      streamRepaint.request()
    } else if (runningTaskCount(client.getBackgroundTasks()) !== shownTaskCount) renderTranscript()
    // A `/clear` or `/resume` rebinds the host to another session, and the
    // checkpoints on screen belong to the one it left: every option would
    // resolve to a message the new session has never heard of.
    const session = client.getSession()
    if (session && session.id !== boundSessionId) {
      if (boundSessionId !== undefined) sessionDisclosures.set(boundSessionId, disclosure)
      disclosure = sessionDisclosures.get(session.id) ?? NO_DISCLOSURE
      boundSessionId = session.id
      // A rebind (`/clear`, `/resume`) moves the conversation: the old
      // session's drafts stay with the old session's files (S23 owns the
      // ownership rules; S11 only makes sure no ref dangles here).
      draftImages = Object.freeze([])
      draftPaths = []
      setDraftQuotes([])
      // A staged send names the session it was written for; after a rebind its
      // images and its message belong to a conversation that is no longer here.
      cancelStagedSends()
      if (rewind) closeRewindPanel()
      // A rebind is not a streaming tick: the header and the status line are
      // about a different session from this point, so they are drawn now.
      statusRepaint.flush()
      renderAttachments()
    }
  })

  channel.onClose(() => deps.onClosed?.())

  // --- surfaces -----------------------------------------------------------------

  async function openSurface(name: SupportedSurface): Promise<void> {
    try {
      const view = await buildSurfaceView(name)
      surfaceView = view
      surfaceIndex = initialSurfaceSelection(view)
      renderSurface()
    } catch (error) {
      fail(`无法打开${SURFACE_LABEL[name]}：${describe(error)}`)
    }
  }

  async function buildSurfaceView(name: SupportedSurface): Promise<SurfaceView> {
    switch (name) {
      case 'model-picker':
        return modelPickerView(await client.listModels())
      case 'effort-picker': {
        const runtime = client.getRuntimeSnapshot()
        return effortPickerView({
          current: runtime?.effort ?? '',
          ...(runtime?.status === 'ready' && runtime.supportedEfforts ? { supportedEfforts: runtime.supportedEfforts } : {}),
        })
      }
      case 'resume-picker':
        return resumePickerView({
          sessions: await client.listSessions(),
          ...(client.getSession() ? { currentSessionId: client.getSession()!.id } : {}),
        })
    }
  }

  /**
   * The composer chip's popover. A failed model list still opens it: the effort
   * half is answerable from the snapshot alone, and a chip that silently refuses
   * to open reads as the app having hung.
   */
  async function openRuntimeMenu(request: RuntimeMenuRequest): Promise<void> {
    if (client.getRuntimeSnapshot()?.status === 'needs_configuration') {
      request.respond()
      deps.onOpenProviderSettings?.()
      return
    }
    const sessionId = client.getSession()?.id
    const stillCurrent = () => active && request.current && sessionId === client.getSession()?.id
    let models: WireModelsResult | undefined
    try {
      models = await client.listModels()
    } catch (error) {
      if (stillCurrent()) fail(`无法读取模型列表：${describe(error)}`)
    }
    request.respond(stillCurrent() ? runtimeMenuView({ runtime: client.getRuntimeSnapshot(), models }) : undefined)
  }

  /**
   * Runs whatever the chosen row asked for. The panel closes first: every one
   * of these changes what the panel was describing.
   */
  async function runSurfaceAction(action: SurfaceAction): Promise<void> {
    hideSurface()
    try {
      switch (action.kind) {
        case 'run-command':
          await client.runCommand(action.line)
          void refreshCommands()
          return
        case 'open-pane':
          await client.openPane({ sessionId: action.sessionId })
          return
        default:
          return assertNever(action)
      }
    } catch (error) {
      fail(`操作失败：${describe(error)}`)
    }
  }

  // --- the rewind panel ---------------------------------------------------------

  /**
   * Opens `/rewind`. The dismissible panel is closed first: a surface does not
   * block the composer, so a user can open `/model`, type `/rewind` and submit
   * it, which would otherwise leave two panels stacked. A failed checkpoint
   * read still opens the panel, empty — showing "No checkpoints available"
   * explains itself; a command that appears to do nothing does not.
   *
   * `messageId` is a user bubble's 回退 button: the panel opens on that
   * message's confirm screen, or on the list when it has no checkpoint.
   */
  async function openRewindPanel(messageId?: string): Promise<void> {
    if (messageId !== undefined && client.getSnapshot().isStreaming) {
      fail('回合进行中，无法回退。')
      return
    }
    hideSurface()
    try {
      rewind = createRewindState(await client.getCheckpoints())
    } catch (error) {
      rewind = failRewindRun(createRewindState([]), describe(error))
    }
    if (messageId !== undefined) rewind = applyRewindIntent(rewind, { kind: 'select-row', id: messageId }).state
    renderRewind()
  }

  function handleRewindIntent(intent: RewindIntent): void {
    if (!rewind) return
    const outcome = applyRewindIntent(rewind, intent)
    rewind = outcome.state

    if ('close' in outcome) {
      closeRewindPanel()
      return
    }
    if ('run' in outcome) {
      rewind = beginRewindRun(rewind)
      renderRewind()
      void executeRewind(outcome.run.decision, outcome.run.checkpoint)
      return
    }
    renderRewind()
  }

  /**
   * Runs the chosen decision, then closes. The transcript is *not* rebuilt
   * here: the host's `afterRewind()` reloads the session and pushes a
   * `transcript-reset`, which the regular `onEvent` path already folds in.
   */
  async function executeRewind(
    decision: Parameters<typeof runRewind>[1],
    checkpoint: Parameters<typeof runRewind>[2],
  ): Promise<void> {
    try {
      const result = await runRewind(client, decision, checkpoint)
      closeRewindPanel()
      note(result.message, result.partial ? 'error' : 'system')
    } catch (error) {
      if (!rewind) return
      rewind = failRewindRun(rewind, describe(error))
      renderRewind()
    }
  }

  // --- completions --------------------------------------------------------------

  /**
   * Recomputes the dropdown after a keystroke. Commands are answered from the
   * list already in hand; a file mention asks the host, and the answer is
   * folded in later — and only if no newer request has been issued since,
   * which is what the echoed `seq` decides. Nothing here awaits.
   */
  function refreshCompletions(): void {
    if (sessionSuggestionTimer !== undefined) clearTimeout(sessionSuggestionTimer)
    sessionSuggestionTimer = undefined
    const text = deps.composer.value()
    const query = fileCompletionQuery(text, deps.composer.cursorPos())
    if (!query) {
      completions = commandCompletions(completions, text, commands)
      renderSuggestions()
      return
    }

    const started = beginFileRequest(completions)
    completions = started.state
    let files: readonly FileSuggestion[] = []
    let sessions: readonly FileSuggestion[] = []
    const apply = (): void => {
      completions = applyFileResponse(completions, started.seq, mergeMentionSuggestions(files, sessions))
      renderSuggestions()
    }
    void client.fileSuggestions(query.input, query.cursorPos).then((found) => {
      files = found
      apply()
    }).catch(() => {})
    const at = query.input.slice(0, query.cursorPos).match(/(?:^|\s)@([^\s"/]*)$/)?.[1]
    if (at !== undefined && !at.includes('\\') && deps.sessionSuggestions) {
      sessionSuggestionTimer = setTimeout(() => {
        sessionSuggestionTimer = undefined
        if (completions.seq !== started.seq) return
        void deps.sessionSuggestions!(at, ownProjectRoot, client.getSession()?.id).then((result) => {
          sessions = result.results.map((hit) => ({
            id: `session:${hit.sessionId}`,
            displayText: hit.title,
            metadata: { kind: 'session', path: hit.uri, replacementText: sessionReferenceMarkdown(hit), projectName: hit.projectIsGlobal ? '最近' : hit.projectName, updatedAt: hit.updatedAt, currentProject: hit.projectRoot === ownProjectRoot },
          }))
          apply()
        }).catch(() => {})
      }, 120)
    }
  }

  function closeCompletions(): void {
    if (sessionSuggestionTimer !== undefined) clearTimeout(sessionSuggestionTimer)
    sessionSuggestionTimer = undefined
    completions = clearCompletions(completions)
    renderSuggestions()
  }

  // --- input --------------------------------------------------------------------

  function promptText(raw: string, classified: InputClass): string {
    // A quoted question keeps its original spacing, just like the snapshot.
    if (draftQuotes.length || classified.kind === 'command') return raw
    return classified.kind === 'prompt' ? classified.text : ''
  }

  async function send(): Promise<void> {
    const text = deps.composer.value()
    const classified = classifyInput(text, commands)
    const question = promptText(text, classified)
    if (classified.kind !== 'command' && client.getRuntimeSnapshot()?.status === 'needs_configuration') {
      note('请先配置可用模型，当前草稿已保留。', 'system')
      deps.onOpenProviderSettings?.()
      return
    }
    // An image-only input is a real message: the draft list is part of the
    // composer's content the way the textarea is, and `classifyInput`'s
    // emptiness is only about text.
    if (classified.kind === 'empty' && draftImages.length === 0 && draftPaths.length === 0 && draftQuotes.length === 0) return
    if (classified.kind !== 'command' && !checkQuoteBudget()) return
    const gate = classified.kind === 'command'
      ? undefined
      : attachmentSendGate(draftImages, client.getRuntimeSnapshot())
    if (gate !== undefined && gate.kind !== 'importing') {
      fail(gate.note)
      return
    }
    // Pictures still arriving no longer hold the message back: it is staged, so
    // the bubble appears now and the send goes out when the images land. A send
    // that follows a staged one is staged too, or the two could cross.
    if (classified.kind !== 'command' && (gate?.kind === 'importing' || stagedSends.length > 0)) {
      stageSend(text, question)
      return
    }
    const imageIds = readyAttachmentRefs(draftImages).map((ref) => ref.id)
    // The whole input, held for the failure path: the composer was optimistically
    // cleared below, and a rejected submit must hand the user back exactly what
    // was in it — text and attachments both.
    const sentText = text
    const sentDrafts = draftImages
    const sentPaths = draftPaths
    const sentQuotes = draftQuotes
    const sessionId = client.getSession()?.id
    deps.composer.clear()
    // Commands keep their drafts (see below); a prompt takes them with it, so
    // the strip empties with the textarea and the failure path below is what
    // puts both back.
    if (classified.kind !== 'command') clearDraftAttachments()
    closeCompletions()
    if (active) deps.composer.focus()

    try {
      if (classified.kind === 'command') {
        // Commands keep the draft attachments, exactly as the TUI does:
        // `/model` mid-compose must not eat the images waiting beside it.
        const result = await client.runCommand(classified.line)
        if (result.exit) deps.onExit()
        // The command set can change under us (`/skills reload`), so re-read it.
        void refreshCommands()
        if (result.handled) return
        const fallbackGate = attachmentSendGate(sentDrafts, client.getRuntimeSnapshot())
        if (fallbackGate && fallbackGate.kind !== 'importing') throw new Error(fallbackGate.note)
        if (fallbackGate?.kind === 'importing' || stagedSends.length > 0) {
          stageSend(sentText, sentText)
          return
        }
        clearDraftAttachments()
      }
      // Before the round trip, not after it: the message is on its way, and the
      // panel's「已接管」badge should clear as the composer does rather than a
      // network hop later.
      deps.onUserMessage?.()
      await client.submit(
        composeMessage(question, sentPaths, sentQuotes),
        imageIds.length > 0 ? { imageIds } : {},
      )
    } catch (error) {
      if (sessionId !== client.getSession()?.id) return
      mergeDraftText(sentText)
      if (draftQuotes !== sentQuotes) setDraftQuotes([...draftQuotes, ...sentQuotes])
      fail(`发送失败：${describe(error)}`)
      restoreDraftImages(sentDrafts)
      addDraftPaths(sentPaths)
      renderAttachments()
    }
  }

  /**
   * Takes the composer's input and paints it as a bubble instead of sending it:
   * its pictures are still importing. `flushStagedSends` hands it over once they
   * land, and `restoreStaged` gives it back if one of them cannot.
   */
  function stageSend(composerText: string, text: string): void {
    const drafts = draftImages
    const paths = draftPaths
    const entry: StagedSend = {
      id: `${lane}-${++stagedSeq}`,
      sessionId: client.getSession()?.id,
      composerText,
      text: composeMessage(text, paths, draftQuotes),
      quotes: draftQuotes,
      drafts,
      paths,
      images: drafts.map(stagedImage),
      createdAt: new Date().toISOString(),
    }
    stagedSends = [...stagedSends, entry]
    deps.composer.clear()
    clearDraftAttachments()
    closeCompletions()
    renderTranscript()
    void flushStagedSends()
  }

  /** One draft as the staged bubble draws it: a stored ref, or a file's local preview while it is read. */
  function stagedImage(draft: AttachmentDraft): PendingSendImage {
    if (draft.kind === 'ready') return { kind: 'ready', ref: draft.ref }
    const previewUrl = draft.source.kind === 'file' ? draft.source.previewUrl : undefined
    return { kind: 'loading', name: draft.name, ...(previewUrl !== undefined ? { previewUrl } : {}) }
  }

  /** The staged sends as the transcript draws them, oldest first. */
  function stagedViews(): PendingSendEntry[] {
    return stagedSends.map((entry) => ({
      id: entry.id,
      text: entry.text,
      images: entry.images,
      createdAt: entry.createdAt,
    }))
  }

  /**
   * Hands staged sends over in the order they were taken.
   *
   * One at a time, and each waits for its submit's `turn-start` rather than for
   * the turn to end — so a second staged message queues mid-turn exactly as a
   * second Enter would have.
   */
  let flushingStaged = false
  async function flushStagedSends(): Promise<void> {
    if (flushingStaged) return
    flushingStaged = true
    try {
      while (stagedSends.length > 0) {
        const entry = stagedSends[0]!
        await waitForImportJobs(entry.drafts)
        // A rebind or a cancel can drop the queue while the imports ran.
        if (stagedSends[0]?.id !== entry.id) continue
        const resolution = resolveStaged(entry)
        stagedSends = stagedSends.slice(1)
        renderTranscript()
        if (!resolution.ok) {
          restoreStaged(entry)
          fail(resolution.message)
          // Its previews are not released here: the drafts are back in the strip
          // and keep their sources, and a retry that is staged again paints the
          // same local picture.
          continue
        }
        await handStaged(entry, resolution.imageIds)
        releaseStagedUrls(entry)
      }
    } finally {
      flushingStaged = false
    }
  }

  async function waitForImportJobs(drafts: AttachmentDrafts): Promise<void> {
    const jobs = drafts.flatMap((draft) => draft.kind === 'importing' ? [importJobs.get(draft.draftId)] : [])
    await Promise.all(jobs.filter((job): job is Promise<void> => job !== undefined))
  }

  /**
   * What the staged message would be sent with.
   *
   * A draft it took may have settled after leaving the strip, so the outcome is
   * read by id; an import that never settled (a rebind dropped it) is a failure
   * rather than a message that silently loses a picture.
   */
  function resolveStaged(entry: StagedSend):
    | { ok: true; imageIds: string[] }
    | { ok: false; message: string } {
    let drafts = entry.drafts
    const imageIds: string[] = []
    for (const draft of entry.drafts) {
      if (draft.kind === 'ready') {
        imageIds.push(draft.ref.id)
        continue
      }
      const outcome: AttachmentImportOutcome = (draft.kind === 'importing' ? importOutcomes.get(draft.draftId) : undefined)
        ?? { ok: false, reason: 'import-failed', message: '导入被中断，请重试。' }
      drafts = settleAttachmentImport(drafts, draft.draftId, outcome) ?? drafts
      if (!outcome.ok) {
        entry.drafts = drafts
        return { ok: false, message: formatImageFailure(outcome.reason, outcome.message) }
      }
      imageIds.push(outcome.ref.id)
    }
    entry.drafts = drafts
    return { ok: true, imageIds }
  }

  /** A staged send that fell through: the words, the paths and the drafts back where they were. */
  function restoreStaged(entry: StagedSend): void {
    // The conversation it was written for is gone: its refs cannot be submitted
    // here, so there is nothing to hand back to.
    if (entry.sessionId !== client.getSession()?.id) return
    mergeDraftText(entry.composerText)
    setDraftQuotes([...draftQuotes, ...entry.quotes])
    restoreDraftImages(entry.drafts)
    addDraftPaths(entry.paths)
    renderAttachments()
    renderTranscript()
  }

  function restoreDraftImages(drafts: AttachmentDrafts): void {
    const known = new Set(draftImages.map((draft) => draft.draftId))
    draftImages = [...draftImages, ...drafts.filter((draft) => !known.has(draft.draftId))]
  }

  function mergeDraftText(text: string): void {
    const current = active ? deps.composer.value() : draftText
    const merged = current && text ? `${current}\n\n${text}` : current || text
    if (active) deps.composer.setValue(merged, merged.length)
    else draftText = merged
  }

  async function editPendingMessage(itemId: string): Promise<void> {
    if (retractingMessages.has(itemId)) return
    const staged = stagedSends.find((entry) => `sending:${entry.id}` === itemId)
    const message = queued.find((entry) => `queued:${entry.id}` === itemId)
    if (!staged && !message) return
    const imageCount = staged ? staged.drafts.length : message?.images?.length ?? 0
    if (draftImages.length + reservedDraftImages + imageCount > MAX_DRAFT_IMAGES) {
      fail('撤回后会超过 10 张图片；请先移除输入框中的一些图片，再撤回。')
      return
    }
    if (staged) {
      // Completed imports belong to this draft again; unfinished ones settle in place.
      for (const draft of staged.drafts) {
        const outcome = importOutcomes.get(draft.draftId)
        if (outcome) staged.drafts = settleAttachmentImport(staged.drafts, draft.draftId, outcome) ?? staged.drafts
      }
      stagedSends = stagedSends.filter((entry) => entry.id !== staged.id)
      restoreStaged(staged)
      if (active) deps.composer.focus()
      return
    }
    if (!message) return
    const returnFocus = retainComposerFocus()
    retractingMessages.add(itemId)
    reservedDraftImages += imageCount
    const sessionId = client.getSession()?.id
    try {
      const restored = await client.retractMessage(message.id)
      if (sessionId !== client.getSession()?.id) return
      const { text, paths, quotes } = splitMessage(restored.content)
      setDraftQuotes([...draftQuotes, ...quotes])
      mergeDraftText(text)
      draftImages = [...draftImages, ...(restored.images ?? []).map((ref): AttachmentDraft => ({
        kind: 'ready', draftId: `retracted-${lane}-${++draftSeq}`, ref,
      }))]
      addDraftPaths(paths)
      renderAttachments()
      returnFocus()
    } catch (error) {
      fail(`撤回失败：${describe(error)}`)
    } finally {
      reservedDraftImages -= imageCount
      retractingMessages.delete(itemId)
    }
  }

  /** The local previews a settled send no longer needs. */
  function releaseStagedUrls(entry: StagedSend): void {
    for (const draft of entry.drafts) {
      if (draft.source?.kind === 'file') releaseObjectUrl(draft.source.previewUrl)
    }
  }

  /** Hands one staged message over: a queue entry mid-turn, a new turn otherwise. */
  async function handStaged(entry: StagedSend, imageIds: readonly string[]): Promise<void> {
    const options = imageIds.length > 0 ? { imageIds: [...imageIds] } : {}
    if (client.getSnapshot().isStreaming) {
      try {
        await client.enqueueMessage(entry.text, options)
      } catch (error) {
        restoreStaged(entry)
        fail(`排队失败：${describe(error)}`)
      }
      return
    }
    deps.onUserMessage?.()
    await submitStaged(entry, options)
  }

  /**
   * Submits a staged send and returns at the host's `turn-start`, not at the
   * turn's end — that is what lets the next staged message queue behind it. A
   * rejection before the turn starts hands the message back to the composer; a
   * turn that starts and then fails is the transcript's own business.
   */
  async function submitStaged(entry: StagedSend, options: { imageIds?: string[] }): Promise<void> {
    const started = awaitTurnStart()
    void client.submit(entry.text, options).then(() => settleTurnStart(), (error: unknown) => settleTurnStart(error))
    try {
      await started
    } catch (error) {
      restoreStaged(entry)
      fail(`发送失败：${describe(error)}`)
    }
  }

  function awaitTurnStart(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      turnStartWaiter = { resolve, reject }
    })
  }

  /** Answers the submit waiting for a turn boundary; a later answer is a no-op. */
  function settleTurnStart(error?: unknown): void {
    const waiter = turnStartWaiter
    turnStartWaiter = undefined
    if (waiter === undefined) return
    if (error === undefined) waiter.resolve()
    else waiter.reject(error)
  }

  /** Drops every staged send unsent: the conversation they were written for is gone. */
  function cancelStagedSends(): void {
    if (stagedSends.length === 0) return
    const dropped = stagedSends
    stagedSends = []
    for (const entry of dropped) releaseStagedUrls(entry)
    renderTranscript()
  }

  /**
   * 「重试」 on a failed turn: the host runs the turn again on the message
   * already on screen, carrying on from the request that failed.
   */
  async function retryTurn(failureId: string): Promise<void> {
    if (retrying || client.getSnapshot().isStreaming) return
    retrying = true
    renderTranscript()
    try {
      deps.onUserMessage?.()
      await client.retryTurn(failureId)
    } catch (error) {
      fail(`重试失败：${describe(error)}`)
    } finally {
      retrying = false
      renderTranscript()
    }
  }

  /**
   * Hands the composer's text and draft attachments to the host's queue
   * instead of starting a turn. A slash command is *not* queued — commands are
   * not prompts. The composer is cleared optimistically, then restored on
   * failure, text and attachments together.
   */
  async function queueMessage(): Promise<void> {
    const raw = deps.composer.value()
    const classified = classifyInput(raw, commands)
    if (classified.kind === 'empty' && draftImages.length === 0 && draftPaths.length === 0 && draftQuotes.length === 0) return
    if (classified.kind === 'command') {
      await send()
      return
    }
    if (!checkQuoteBudget()) return
    const gate = attachmentSendGate(draftImages, client.getRuntimeSnapshot())
    if (gate !== undefined && gate.kind !== 'importing') {
      fail(gate.note)
      return
    }
    const text = promptText(raw, classified)
    if (gate?.kind === 'importing' || stagedSends.length > 0) {
      stageSend(raw, text)
      return
    }

    const imageIds = readyAttachmentRefs(draftImages).map((ref) => ref.id)
    const queuedDrafts = draftImages
    const queuedPaths = draftPaths
    const queuedQuotes = draftQuotes
    const sessionId = client.getSession()?.id
    deps.composer.clear()
    clearDraftAttachments()
    closeCompletions()
    if (active) deps.composer.focus()
    try {
      // A queued message releases the taken-over tabs just as a sent one does:
      // mid-turn — the usual moment for a takeover — Enter queues, not sends.
      deps.onUserMessage?.()
      await client.enqueueMessage(composeMessage(text, queuedPaths, queuedQuotes), imageIds.length > 0 ? { imageIds } : {})
    } catch (error) {
      if (sessionId !== client.getSession()?.id) return
      mergeDraftText(raw)
      setDraftQuotes([...draftQuotes, ...queuedQuotes])
      fail(`排队失败：${describe(error)}`)
      restoreDraftImages(queuedDrafts)
      addDraftPaths(queuedPaths)
      renderAttachments()
    }
  }

  /** Empties the strip in the one step a send or a queue hand-off shares. */
  function clearDraftAttachments(): void {
    if (draftImages.length === 0 && draftPaths.length === 0 && draftQuotes.length === 0) return
    draftImages = Object.freeze([])
    draftPaths = []
    setDraftQuotes([])
    renderAttachments()
  }

  async function refreshCommands(): Promise<void> {
    try {
      commands = localizeCommands(await client.listCommands())
      if (active) {
        deps.composer.setCommands(commands)
        refreshCompletions()
        // The bubbles already on screen decorate their leading `/name` through
        // this list (a skill swaps the slash for a mark), so the answer that
        // just arrived is a repaint — signed, and the array's identity changed.
        renderTranscript()
      }
    } catch {
      // Completion is a convenience; losing it must not break the composer.
    }
  }

  async function refreshPanes(): Promise<void> {
    try {
      panes = await client.listPanes()
    } catch {
      return
    }
    deps.onShellChanged?.()
  }

  // --- activation -----------------------------------------------------------------

  function restoreDraftText(input: string, merge = false): void {
    const { text, paths, quotes } = splitMessage(input)
    setDraftQuotes([...draftQuotes, ...quotes])
    addDraftPaths(paths)
    renderAttachments()
    if (merge) return mergeDraftText(text)
    setDraftText(text)
  }

  function setDraftText(text: string): void {
    if (active) {
      deps.composer.setValue(text, text.length)
      deps.composer.focus()
    } else {
      draftText = text
    }
  }

  function restoreDraft(input: DraftInput): void {
    setDraftText(input.text)
    setDraftQuotes((input.quotes ?? []).map(snapshotQuote))
    renderAttachments()
    addDraftPaths(input.paths)
    for (const source of input.images) {
      const draftId = beginImport(source)
      if (draftId === undefined) break
      void started.then(() => startImport(draftId, source))
    }
  }

  function activate(): void {
    if (active) return
    active = true
    show(paneEl, true)
    deps.switcherMount.appendChild(welcome.pills)
    // The draft was banked when this pane went to the background; the composer
    // is the source of truth again from here until the next deactivation.
    deps.composer.setValue(draftText, draftText.length, commands)
    transcriptView.syncMotion(document.hidden)
    renderTranscript()
    renderAttachments()
    renderOverlay()
    renderRewind()
    if (surfaceView || commandView) renderSurface()
    else deps.surface.hide()
    renderSuggestions()
    renderStatus()
    // Everything above is the whole surface, so a frame still owed from before
    // the switch has nothing left to draw.
    streamRepaint.cancel()
    statusRepaint.cancel()
    deps.composer.focus()
  }

  function deactivate(): void {
    if (!active) return
    closeCompletions()
    draftText = deps.composer.value()
    // Shut while still active so the welcome page repaints them closed: a hidden
    // pane's popover still counts as open for `dom/dismiss.ts`.
    if (branchPicker.open || projectPickerOpen) {
      branchPicker = createBranchPickerState()
      projectPickerOpen = false
      projectSelectedIndex = -1
      renderTranscript()
    }
    active = false
    show(paneEl, false)
    welcome.pills.remove()
    // Clear the *paint* this pane left on the singleton panels, not the state:
    // a background pane's open dialogs must not leak onto whichever pane
    // becomes active, and `activate()` repaints from this pane's state when it
    // comes back. Keys never reach a background pane (the app routes to the
    // active one), so a painted-but-inert dialog would be a trap.
    // The composer is a singleton too, so a background pane's request would
    // otherwise sit in the next pane's capsule and answer *its* gate.
    deps.permissionRequest.hide(true)
    deps.rewindPanel.hide()
    deps.surface.hide()
    deps.suggestions.render(NO_COMPLETIONS)
    // The composer is a singleton the active pane drives, so an open permission
    // menu would hang over the next pane and act on *its* runtime.
    deps.composer.closeMenus()
    // The viewer is a singleton too, and the picture in it belongs to *this*
    // conversation — a switch must not leave it hanging over another one. The
    // state goes with the paint: there is nothing worth restoring about "which
    // image was open" the way there is about a draft or a checklist.
    closeImageViewer()
    // Singleton surfaces must finish their exits before the next pane paints.
    finishPresenceWithin(document)
    // Ditto the attachment strip: this pane's drafts must not ride the next
    // pane's send. `activate()` repaints from this pane's own state.
    deps.composer.renderAttachments(
      attachmentStripView(Object.freeze([]), client.getRuntimeSnapshot(), (imageId) => previewDataUrl(previewCache, imageId)))
    // Nothing repaints a hidden pane, so the waiting row's clock would tick on
    // against a node nobody can see, and the working mark would play to nobody.
    // `activate()` resumes the mark where it stopped, and its `renderTranscript()`
    // restarts the clock from the same `turnStartedAt`, so no time is lost.
    transcriptView.syncMotion(true)
    // A frame owed to a pane nobody can see: the render functions would return
    // at their `if (!active)` guard anyway, but the sidebar half of
    // `statusRepaint` would not, and `activate()` repaints all of it.
    streamRepaint.cancel()
    statusRepaint.cancel()
  }

  /**
   * Answers everything this pane is still waiting on, by rejecting it.
   *
   * `dispose()` is the last thing that happens to a pane and its lane is already
   * gone or going, so nothing will ever answer a parked request: without this,
   * `enqueue`'s promise — and a `PermissionGate.approve` with no timeout behind
   * it — outlives everything that could resolve it.
   *
   * Rejecting, rather than resolving with an answer of its own, is what keeps
   * the per-kind answers in *one* place: `SessionClient.answer` catches a
   * throwing handler and replies with `UI_REQUEST_FALLBACKS[kind]`, which is
   * exactly "the UI is not mounted". A pane being disposed is that case — it is
   * gone before the reply is due — so the tool is denied, the question rejected,
   * the plan exit rejected, and entering plan mode approved (it only ever
   * restricts). A second table here would drift the day a request kind is added.
   */
  function abandonRequests(): void {
    for (const request of queue.entries) {
      const resolve = resolvers.get(request.requestId)
      if (!resolve) continue
      resolve(Promise.reject(new Error('The pane was closed before the request was answered.')))
    }
    resolvers.clear()
    queue = createUiQueue()
  }

  function dispose(): void {
    // An active pane owns the singleton panels on screen, and `deactivate()` is
    // the one place that knows every one of them. A dispose that skipped it left
    // the permission card (or the rewind panel, a suggestion popover, the
    // attachment strip) painted over whichever pane the shell activated next,
    // acting on a client that no longer exists — closing the *last* pane was the
    // reliable way to see it, since a switch repaints over most of it.
    // A background pane must not run it: those panels belong to the active one.
    if (active) deactivate()
    abandonRequests()
    // A staged send's local previews belong to a message that will never be
    // handed over now; nothing else would revoke them.
    stagedSends = []
    for (const url of objectUrls) URL.revokeObjectURL(url)
    objectUrls.clear()
    welcome.dispose()
    transcriptView.dispose()
    streamRepaint.cancel()
    statusRepaint.cancel()
    client.dispose()
    paneEl.remove()
  }

  // --- the hello sequence ----------------------------------------------------------

  let startup: Promise<void> | undefined

  async function start(): Promise<void> {
    const hello = await client.hello()
    markStarted()

    // Before the first paint, not with the other `hello` bookkeeping below: the
    // welcome screen names the project, and setting these after
    // `renderTranscript()` would show one frame of the「当前项目」fallback.
    projectName = hello.projectName
    projectGlobal = hello.projectIsGlobal
    gitBranch = hello.gitBranch
    workingDir = hello.cwd

    transcript = createTranscriptState(hello.records, toolDisplays)
    for (const notice of hello.notices) {
      transcript = applySessionEvent(transcript, {
        type: 'notice',
        level: 'system',
        content: notice.content,
      }, toolDisplays).state
    }
    // Baseline, not an edge: a session opened *with* history already has its
    // content — only later transitions are "first content".
    hadConversation = !isTranscriptEmpty(transcript)
    // The reverse scan, once per pane: a session resumed mid-checklist gets its
    // list back from the records alone.
    taskList = taskListState(hello.records)
    renderTranscript()
    renderStatus()

    boundSessionId = hello.session.id
    // Which project this pane belongs to, so the bar can tell its own tabs
    // from another project's. `projectRoot`, not `cwd`: the pane list carries
    // the normalized key, and on Windows the raw path may differ in case.
    ownProjectRoot = hello.projectRoot

    // Whatever the last window left waiting. The queue is replayed from the
    // session log, so this is not always empty even on a cold start.
    queued = hello.queuedMessages
    renderTranscript()

    await refreshCommands()

    // Best-effort initial load; a `pane-list` event will arrive shortly after.
    try {
      panes = await client.listPanes()
    } catch {
      panes = Object.freeze([])
    }

    if (hello.initialQueuedPrompt) {
      if (active) {
        deps.composer.setValue(hello.initialQueuedPrompt, hello.initialQueuedPrompt.length)
      } else {
        draftText = hello.initialQueuedPrompt
      }
    }
    deps.onShellChanged?.()
  }

  function shellState(): ShellState {
    return {
      hasOverlay: activeRequest(queue) !== undefined,
      hasRewind: rewind !== undefined,
      hasSurface: surfaceView !== undefined,
      hasCommandView: commandView !== undefined,
      completions: completions.kind,
      isStreaming: client.getSnapshot().isStreaming,
      // The drafts count as composer content: an image-only draft must make
      // Enter mean "submit" rather than fall through to `newline`'s guard —
      // `keymap.ts`'s `inputEmpty` already carries exactly this meaning.
      inputEmpty: deps.composer.value().trim().length === 0 && readyAttachmentRefs(draftImages).length === 0 && draftPaths.length === 0 && draftQuotes.length === 0,
    }
  }

  async function acceptCompletion(mode: 'accept' | 'submit'): Promise<void> {
    const applied = applyCompletion(completions, deps.composer.value(), deps.composer.cursorPos())
    if (mode === 'accept') {
      if (applied) (deps.composer.editValue ?? deps.composer.setValue)(applied.text, applied.cursorPos)
      closeCompletions()
      return
    }
    closeCompletions()
    if (!applied) return
    // Accept *and* run, the way the terminal does; Tab is accept-only. Only
    // command suggestions reach here — `keymap.ts` degrades a file mention to
    // accept-only, because it is a fragment of a sentence, not a line.
    deps.composer.setValue(applied.text.trim())
    await send()
  }

  function moveCompletion(direction: 'up' | 'down'): void {
    completions = moveCompletionState(completions, direction)
    renderSuggestions()
  }

  /**
   * A clicked completion row: focus it, then accept it exactly as Enter would.
   *
   * `completionAcceptMode` is the keymap's own rule, so a click on `/model` runs
   * it and a click on an `@` mention only fills it in — the difference is not
   * restated here.
   */
  async function acceptCompletionAt(index: number): Promise<void> {
    completions = selectCompletion(completions, index)
    renderSuggestions()
    await acceptCompletion(completionAcceptMode(shellState()))
  }

  function moveSurfaceSelection(direction: 'up' | 'down'): void {
    if (!surfaceView) return
    surfaceIndex = stepSurfaceSelection(surfaceView, surfaceIndex, direction)
    renderSurface()
  }

  function activateSurfaceRow(): void {
    if (!surfaceView) return
    const chosen = chooseSurfaceRow(surfaceView, surfaceIndex)
    if (chosen) void runSurfaceAction(chosen)
  }

  async function interrupt(): Promise<void> {
    try {
      await client.interrupt('user-cancel')
    } catch (error) {
      fail(`停止失败：${describe(error)}`)
    }
  }

  /**
   * The composer's permission pill.
   *
   * Straight to `set-permission-mode` rather than through a slash command,
   * unlike the model and effort chips: the mode applies to the live gate, and
   * the host remembers it as the global startup mode for the sessions that
   * follow. It posts a fresh runtime snapshot on the way out, so the pill
   * repaints from the same path everything else does instead of holding an
   * optimistic guess.
   */
  async function setPermissionMode(mode: PermissionMode): Promise<void> {
    try {
      await client.setPermissionMode(mode)
    } catch (error) {
      fail(`切换权限模式失败：${describe(error)}`)
    }
  }

  async function submitFromForm(): Promise<void> {
    // The button path must reach the same verdict as the key map. The button
    // is not disabled mid-turn, so this branch is load-bearing.
    if (client.getSnapshot().isStreaming) {
      await queueMessage()
      return
    }
    await send()
  }

  return {
    lane,
    client,
    paneEl,
    get panes() {
      return panes
    },
    get ownProjectRoot() {
      return ownProjectRoot
    },
    get rewind() {
      return rewind
    },
    isActive: () => active,
    activate,
    deactivate,
    beginLayoutChange: () => transcriptView.beginLayoutChange(),
    findInTranscript: () => transcriptView.openFind(),
    revealMessage: id => transcriptView.revealMessage(id),
    syncMotion() {
      transcriptView.stopClock()
      transcriptView.syncMotion(document.hidden || !active)
      if (!document.hidden) renderTranscript()
    },
    // The paint's signatures carry each stamp's text, so only the stamps that
    // changed are rebuilt.
    refreshTimes() {
      if (!document.hidden) renderTranscript()
    },
    dispose,
    start: () => startup ??= start(),
    shellState,
    note,
    hasConversation,
    hasBoundDraft: () => draftQuotes.length > 0 || stagedSends.length > 0 || flushingStaged,
    restoreDraftText,
    hasUnsentDraft: () => !!((active ? deps.composer.value() : draftText)
      || draftPaths.length || draftImages.length || draftQuotes.length || stagedSends.length || flushingStaged
      || retractingMessages.size),
    draftInput: () => ({
      text: active ? deps.composer.value() : draftText,
      paths: draftPaths,
      ...(draftQuotes.length ? { quotes: [...draftQuotes] } : {}),
      images: draftImageSources(draftImages),
    }),
    restoreDraft,
    subagents: () => (subagentList ??= subagentEntries(presentationTranscript(withDetachedRuns(transcript, runningAgentCalls(client.getBackgroundTasks()))).items)),
    edits: () => (editList ??= { edits: sessionEdits(presentationTranscript(transcript).items) }).edits,
    setSelectedSubagent,
    refreshWelcome: renderTranscript,
    refreshCommands: () => {
      void refreshCommands()
    },
    revealOverlay,
    handleOverlayKey,
    handleAskIntent,
    handleEnterPlanIntent,
    handleExitPlanIntent,
    plan: () => proposedPlan,
    handleRewindIntent,
    acceptCompletion,
    moveCompletion,
    handleOverlayAction,
    acceptCompletionAt,
    closeCompletions,
    hideSurface,
    moveSurfaceSelection,
    activateSurfaceRow,
    interrupt,
    setPermissionMode,
    send,
    queueMessage,
    submitFromForm,
    onComposerInput: (composing = false) => {
      deps.composer.autosize()
      // Mid-IME the text holds the romanisation, not what will be committed:
      // `@zhong` would be looked up on the way to `@中`. The commit's own
      // `compositionend` calls back in with the settled text.
      if (!composing) refreshCompletions()
    },
    pickImages,
    importImagesFromFiles,
    addDraftPaths,
    removeDraftPath,
    addDraftQuote,
    removeDraftQuote,
    importImagesFromPaths,
    removeDraftImage,
    retryDraftImage,
    openDraftImage,
    previewDraftImage,
    setViewerZoom,
    onViewerClosed,
    openRewindPanel,
    openModelPicker: () => openSurface('model-picker'),
    openEffortPicker: () => openSurface('effort-picker'),
    openRuntimeMenu,
    runSurfaceAction,
    refreshPanes,
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled variant: ${JSON.stringify(value)}`)
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
