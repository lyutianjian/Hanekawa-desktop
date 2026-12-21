import type { SelectionQuote } from '../../media/selectionQuotes.js'
import { createSidechatView } from './dom/sidechatView.js'
import { FileExplorerPanel } from './dom/fileExplorerView.js'
import { parseSessionReferences, sessionReferenceMarkdown } from '../../runtime/sessionReferenceText.js'
import { SESSION_REFERENCE_MIME } from './model/sessionReferenceTransfer.js'
/**
 * The renderer for the Electron desktop shell: wiring only.
 *
 * Everything this file knows about the host arrives through `window.hanekawa`,
 * which the preload exposes via `contextBridge`. Anything imported here is
 * bundled by esbuild into `dist/desktop/renderer/app.js`.
 *
 * Three architectural rules, each with a test behind it:
 *
 * 1. Deep-import `runtime/protocol/client.js`, not the protocol barrel — the
 *    barrel transitively pulls `host.ts`/`permissionDto.ts`, which pull
 *    `node:fs` (`test/protocolClientParity.test.ts`).
 * 2. No value import of `harness/`, `services/`, `sessions/`, `commands/` or
 *    `tui/`, and no Node global. `test/rendererImports.test.ts` is the guard,
 *    because neither typecheck pass can see either problem: the renderer program
 *    already contains ~130 host files through the wire types, which is also how
 *    `@types/node`'s globals get into scope despite `"types": []`.
 * 3. Decisions live in `model/`, which is DOM-free and unit-tested; this file,
 *    `dom/` and `paneSession.ts` only turn those decisions into nodes and
 *    events. That split is mandatory rather than tidy — a `model/` module
 *    imported by a test is compiled in the base tsconfig program, which has no
 *    DOM lib.
 *
 * This file owns the window, not any conversation: the lane mux over the
 * bridge, one `ShellClient` on the `__shell` lane, one `PaneSession` per pane
 * lane, and the singleton views the *active* pane drives. Switching panes is a
 * renderer-local act (the sidebar never asks the host to focus anything) —
 * which is the whole point of the single-window design: a background pane
 * keeps streaming and its prompts keep parking until the user comes back.
 *
 * It also owns the three pieces of bookkeeping that make the sidebar and the
 * resident-pane budget work, and that nothing else can hold: which lane was
 * activated when, each lane's last streaming state (the falling edge is the cue
 * to re-read the history), and the last pulled session list. The *decisions*
 * over that state live in `model/sidebar.ts` and `../paneBudget.ts`.
 */

import { createBridgeChannel } from './bridgeChannel.js'
import { installSelectionBar } from './dom/selectionBar.js'
import { createPaneSession, type PaneSession, type PaneSessionDeps } from './paneSession.js'
import { ShellClient } from './shellClient.js'
import { SHELL_LANE } from '../shellProtocol.js'
import { DEFAULT_PANE_LIMIT, selectEvictions, type PaneBudgetEntry } from '../paneBudget.js'
import { findDraft, planNewSession, type DraftCandidate } from './model/draftSession.js'
import { createLaneMux } from '../../runtime/protocol/laneChannel.js'
import {
  ownedByTarget,
  resolveKey,
  type KeyAction,
  type KeyTarget,
  type ShellState,
  type WindowLayers,
} from './model/keymap.js'
import { overlayVisible, type OverlayScene } from './model/overlayVisibility.js'
import { desktopShortcut, isPrimaryModifier } from './model/desktopShortcuts.js'
import {
  createSidebarState,
  moveSelection,
  newSessionIntent,
  nextCollapsePhase,
  nextUnreadLanes,
  toggleProject,
  sidebarChordToIntent,
  sidebarKeyToIntent,
  sessionDeletionTargets,
  sidebarView as buildSidebarView,
  type SidebarCollapsePhase,
  type SidebarIntent,
  type SidebarLaneStatus,
  type SidebarProjectSessions,
  type SidebarListLoad,
  type SidebarState,
} from './model/sidebar.js'
import { rewindKeyToIntent } from './model/rewindPanel.js'
import { setModelNames } from './model/modelNames.js'
import {
  SIDEBAR_WIDTH_STORAGE_KEY,
  clampSidebarWidth,
  parseSidebarWidth,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  SIDEBAR_WIDTH_VARIABLE,
  resizerKeyWidth,
  sidebarWidthVariable,
} from './model/sidebarWidth.js'
import {
  applySettingsIntent,
  createSettingsState,
  loadSettings,
  runSettingsChanges,
  settingsChordToIntent,
  settingsKeyToIntent,
  settingsView,
  type PendingMutation,
  type SettingsIntent,
  type SettingsOAuthAction,
  codexQuotaTargets,
  withCodexQuota,
  type SettingsProbeRequest,
  type SkillFileAction,
} from './model/settings.js'
import type { SettingsChange, WireEditor, WireShellProbeEndpointResult } from '../shellProtocol.js'
import {
  THEME_STORAGE_KEY,
  parseThemePreference,
  resolveTheme,
  systemThemeFromMatches,
  type ThemePreference,
} from './model/theme.js'
import { canvasHeaderView, canvasIsEmpty, composerLockReason, type CanvasHeaderMenuItem } from './model/canvasHeader.js'
import { el, replace, required, show } from './dom/dom.js'
import type { AttachedPath } from '../../media/attachedPaths.js'
import { icon } from './dom/icons.js'
import { button } from './dom/controls.js'
import { closeAllDismissables, closeTopDismissable, hasOpenDismissable, onPressOutside } from './dom/dismiss.js'
import { createCanvasHeaderView } from './dom/canvasHeaderView.js'
import { createSettingsView } from './dom/settingsView.js'
import { createUsageDashboardView } from './dom/usageDashboardView.js'
import { createScheduledPage } from './dom/scheduledPage.js'
import { createProjectsPageView } from './dom/projectsPageView.js'
import { projectCards } from './model/projectsPage.js'
import { createDockedCard } from './dom/dockedCard.js'
import { createPermissionRequestView } from './dom/permissionRequestView.js'
import { createPlanCardView } from './dom/planCardView.js'
import { createPlanPanelView } from './dom/planPanelView.js'
import { createChangesPanelView } from './dom/changesPanelView.js'
import { createQuestionCardView } from './dom/questionCardView.js'
import { createRewindView } from './dom/rewindView.js'
import { createFullAccessConfirmView } from './dom/fullAccessConfirmView.js'
import { createNoSessionView } from './dom/noSessionView.js'
import { createSurfacePanel } from './dom/surfaceView.js'
import { createComposerView } from './dom/composerView.js'
import { createImageViewerView } from './dom/imageViewerView.js'
import { createStatusView } from './dom/statusView.js'
import { createSuggestionsView } from './dom/suggestionsView.js'
import { createSidebarView } from './dom/sidebarView.js'
import { createTitleBarView } from './dom/titleBarView.js'
import { NEEDS_PROJECT, sideRailView, titleBarMenus, type TitleBarAction } from './model/titleBar.js'
import { createBrowserPanelView, browserPanelNodes } from './dom/browserPanelView.js'
import { createSubagentPanelView } from './dom/subagentPanelView.js'
import {
  SIDE_WIDTH_STORAGE_KEYS,
  SIDE_WIDTH_VARIABLES,
  SIDE_WIDTH_MAX,
  SIDE_WIDTH_MIN,
  newTabsForLane,
  clampSideWidth,
  parseSideWidth,
  resolveActiveTab,
  tabsForLane,
} from './model/browserPanel.js'
import { bindWindowChrome, type WindowControlsOverlay } from './dom/windowChrome.js'
import { REDUCED_MOTION_QUERY } from './model/reducedMotion.js'
import { RELATIVE_TIME_REFRESH_MS } from './model/timeLabel.js'
import { finishPresenceWithin } from './dom/presence.js'
import type { WireComputerBinding, WireCoordinationThreads, WireThreadMerge, WireThreadStatus } from '../shellProtocol.js'
import { THREAD_STATUS_LABEL, coordinationCounts, threadBySession, threadFinished, threadTone } from './model/coordinationStatus.js'
import { nextThreadSeen, threadPanelView, type ThreadGroup, type ThreadPanelIntent } from './model/threadPanel.js'
import { createComputerPipView } from './dom/computerPipView.js'
import { createComputerPopoverView } from './dom/computerPopoverView.js'
import { mergeBarView, type MergeBarIntent } from './model/mergeBar.js'
import {
  PANEL_CLOSED_STORAGE_KEY,
  SECTIONS_COLLAPSED_STORAGE_KEY,
  SIDE_SECTIONS,
  isSectionCollapsed,
  parsePanelClosed,
  parseSectionsCollapsed,
  serializePanelClosed,
  serializeSectionsCollapsed,
  keepSelectedSubagent,
  threadsHeadView,
  sidePanelView,
  threadStripView,
  withSectionCollapsed,
  type SideMode,
  type SidePanelInput,
  type SideSection,
} from './model/sidePanel.js'
import { backgroundTaskGroups } from './model/backgroundTasks.js'
import { createBackgroundTasksView } from './dom/backgroundTasksView.js'
import type { TurnEdits } from './model/turnEdits.js'
import { threadPage, type ThreadSelection } from './model/threadDetail.js'
import { createThreadPanelView } from './dom/threadPanelView.js'
import { createThreadDetailView } from './dom/threadDetailView.js'
import { createMergeBarView } from './dom/mergeBarView.js'
import { copyText } from './dom/clipboard.js'
import { createToastHost } from './dom/toastView.js'
import { showStartupFailure } from './dom/startupFailureView.js'
import { errorPlace, errorText, type ErrorPlace, type ErrorSite } from './model/errorReport.js'
import { TOAST_LIFETIME_MS } from './model/toasts.js'
import { sheetStore } from './dom/workingMarkView.js'

const bridge = window.hanekawa
if (!bridge) {
  document.body.textContent = '没有加载到预加载脚本，请重新安装应用。'
  throw new Error('Preload bridge is missing')
}
/** Held apart from `bridge` so hoisted functions below read it without a guard. */
const platform = bridge.platform

// Reserve native controls before any button is mounted, including while the
// overlay API is still waiting for its first geometry notification.
const overlayApi = (window.navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay
const disposeWindowChrome = bindWindowChrome(document.documentElement, bridge.platform, window, overlayApi)
window.addEventListener('pagehide', disposeWindowChrome, { once: true })
const titleMenus = titleBarMenus(bridge.platform)
const railChord = desktopShortcut(bridge.platform, 'toggle-sidebar')

// One transport, many lanes: session traffic rides per-pane lanes untouched,
// and the reserved `__shell` lane speaks for the window.
const mux = createLaneMux(createBridgeChannel(bridge, window))
const shellClient = new ShellClient(mux.lane(SHELL_LANE))
// Settled either way: the usage card waits on it, and without names it shows API ids.
const modelNamesLoaded = shellClient.modelNames().then((result) => setModelNames(result.models), () => {})

// Theme. The preference lives in localStorage; the resolved theme is written to
// `documentElement.dataset.theme`, which the stylesheet reads. "Follow system"
// is resolved here (in JS), so the sheet stays flat token blocks — see
// `model/theme.ts`. The first frame is not this block's: `theme-boot.js`, a
// same-origin script in `<head>`, writes the attribute before the stylesheet
// paints (CSP forbids an *inline* one, not that), and `main.ts` opens the
// window on the remembered theme's colours. This block takes over from there.
//
// This block must stay *after* the transport: `applyResolvedTheme` runs at
// module top level and tells the main process to repaint the native overlay, so
// `shellClient` has to be initialised by then. It was below once, and reading a
// `const` still in its temporal dead zone threw before a single view was built
// — a window with nothing in it but the static HTML.
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)')
let themePreference: ThemePreference = parseThemePreference(localStorage.getItem(THEME_STORAGE_KEY))
function applyResolvedTheme(preference: ThemePreference): void {
  const theme = resolveTheme(preference, systemThemeFromMatches(darkQuery.matches))
  document.documentElement.dataset.theme = theme
  // The window's three buttons are painted by the OS into chrome the document
  // does not reach (5g), so the main process has to be told. Fire-and-forget:
  // a shell without an overlay answers `ok`, and there is nothing here for the
  // user to act on if it does not. The preference goes too: main follows it
  // with `nativeTheme.themeSource`, so a "follow system" switch can move this
  // query again — the listener below answers that second change.
  void shellClient.setWindowTheme(theme, preference).catch(() => {})
}
applyResolvedTheme(themePreference)
darkQuery.addEventListener('change', () => {
  if (themePreference === 'system') applyResolvedTheme(themePreference)
})

const motionQuery = window.matchMedia(REDUCED_MOTION_QUERY)
document.documentElement.dataset.reducedMotion = String(motionQuery.matches)

// The rail's width. A local preference like the theme above, and written the
// same way: a custom property on the document element, which both `#sidebar` and
// `.sidebar-shell` read. Never `.style.width` — painting and layout numbers
// belong to the stylesheet, and a property it declares a fallback for is the one
// hole that keeps them there.
let sidebarWidth = parseSidebarWidth(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY))
function applySidebarWidth(px: number): void {
  sidebarWidth = clampSidebarWidth(px)
  document.documentElement.style.setProperty(
    SIDEBAR_WIDTH_VARIABLE,
    sidebarWidthVariable(sidebarWidth),
  )
  markResizer(required('sidebar-resizer'), sidebarWidth, SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX)
}

/** A drag handle's value, for the screen reader that hears it as a slider. */
function markResizer(node: HTMLElement, now: number, min: number, max: number): void {
  node.setAttribute('aria-valuenow', String(Math.round(now)))
  node.setAttribute('aria-valuemin', String(min))
  node.setAttribute('aria-valuemax', String(max))
  node.setAttribute('aria-valuetext', `${Math.round(now)} 像素`)
}
applySidebarWidth(sidebarWidth)

// --- the singleton views ------------------------------------------------------

// The blocking requests are cards in one dock that transforms the composer. The
// window-level singletons only ever paint for the active pane, so a click belongs
// to `activePane()` — the same routing `surface` and `rewindPanel` below use.
const composerDock = createDockedCard(required('composer'), required('composer-request'), {
  onLayoutChange: () => activePane()?.beginLayoutChange(),
  onReturnFocus: () => composer.focus(),
})
const permissionRequest = createPermissionRequestView(composerDock, required('composer-request'), (action) => {
  activePane()?.handleOverlayAction(action)
}, () => overlayVisible(coveredScene()))
const questionCard = createQuestionCardView(composerDock, required('composer-request'), (intent) => {
  activePane()?.handleAskIntent(intent)
}, bridge.platform)
const planCard = createPlanCardView(composerDock, required('composer-request'), {
  onEnterIntent: (intent) => activePane()?.handleEnterPlanIntent(intent),
  onExitIntent: (intent) => activePane()?.handleExitPlanIntent(intent),
  onOpenPlan: () => showSideTab('plan'),
})
const surface = createSurfacePanel(required('surface'), (action) => {
  void activePane()?.runSurfaceAction(action)
})
const suggestions = createSuggestionsView(required('suggestions'), (index) => {
  void activePane()?.acceptCompletionAt(index)
}, required('input'))
const status = createStatusView({
  usage: required('status-usage'),
})
// The question behind the pill's 完全访问权限 row. Built before the composer
// because the composer's action opens it; 「了解更多」 lands on the settings
// card that states what the mode actually skips.
const fullAccessConfirm = createFullAccessConfirmView(required('permission-confirm'), {
  onLearnMore: () => runSettingsIntent({ kind: 'open', category: 'permissions' }),
})
function revealQuote({ source, text }: SelectionQuote): void {
  const pane = activePane()
  const sessionId = pane?.client.getSession()?.id
  if (pane && sessionId) {
    if (source.kind === 'file') {
      filesPanel.open({ sessionId, client: pane.client }, {
        path: source.path, line: source.startLine, column: source.startColumn,
      }, () => showSideTab('files'), {
        kind: 'quote',
        expectedText: text, textOffset: source.textOffset,
      })
      return
    }
    if (source.kind === 'sidechat' && sessionId === source.sessionId && activeSidechat()?.reveal(source.messageId, text, source.textOffset)) return
    if (source.kind === 'message' && sessionId === source.sessionId && pane.revealMessage(source.messageId, text, source.textOffset)) return
  }
  toastHost.push('error', '引用来源已失效，无法跳转。')
}

const composer = createComposerView({
  editor: required('composer-editor'),
  input: required<HTMLTextAreaElement>('input'),
  submit: required<HTMLButtonElement>('submit'),
  stop: required<HTMLButtonElement>('stop'),
  attach: required<HTMLButtonElement>('composer-attach'),
  contextIndicator: required('composer-context'),
  chipRuntime: required<HTMLButtonElement>('chip-runtime'),
  chipShell: required('composer-chip'),
  chipPermission: required<HTMLButtonElement>('chip-permission'),
  permissionShell: required('composer-permission'),
  attachStrip: required('composer-attachments'),
}, {
  // The chip's popover is built from the same picker rows `/model` and `/effort`
  // open, and picking from it runs the same slash command — so the choice
  // persists. See `dom/composerView.ts`'s header for why not `setModel`.
  onOpenRuntimeMenu: (request) => {
    const pane = activePane()
    if (pane) void pane.openRuntimeMenu(request)
    else request.respond()
  },
  onRuntimeAction: (action) => void activePane()?.runSurfaceAction(action),
  // The pill is the exception: the mode applies to the live gate, so it goes
  // straight to `set-permission-mode` (which also remembers it globally) and
  // repaints off the snapshot that comes back.
  onSelectPermissionMode: (mode) => void activePane()?.setPermissionMode(mode),
  // Full access has no guard left to fall back on, so it is asked for rather
  // than applied on the click that revealed it. The pane is captured now: the
  // answer belongs to the conversation the question was asked in.
  onRequestFullAccess: () => {
    const pane = activePane()
    if (pane) fullAccessConfirm.open(() => void pane.setPermissionMode('bypass'))
  },
  onAttach: () => activePane()?.onComposerInput(),
  // The S11 attachment entrances. Every one routes to the *active* pane, the
  // same routing the popovers above use — the strip and its imports belong to
  // whichever conversation the composer is currently speaking for.
  onPickImages: () => void activePane()?.pickImages(),
  onRemoveAttachment: (draftId) => void activePane()?.removeDraftImage(draftId),
  onRevealQuote: revealQuote,
  onRemovePath: (path) => activePane()?.removeDraftPath(path),
  onRetryAttachment: (draftId) => activePane()?.retryDraftImage(draftId),
  onOpenAttachment: (draftId) => void activePane()?.openDraftImage(draftId),
  onPreviewAttachment: (draftId) => void activePane()?.previewDraftImage(draftId),
  onOpenSessionReference: (ref) => void openSessionReference(ref),
  onResolveSessionReference: (ref) => shellClient.resolveSessionReference(ref).then((source) => ({ title: source.title, projectName: source.projectIsGlobal ? '最近' : source.projectName })),
  onPasteImages: (files) => void activePane()?.importImagesFromFiles(files),
  onLoadContextBreakdown: () => activePane()?.client.getContextBreakdown() ?? Promise.resolve({}),
})
const form = required<HTMLFormElement>('input-row')
const editorPreference = 'hanekawa.preferredEditor'
let editorRequest = 0
let editorOptions: WireEditor[] = []
async function refreshEditors(preferred = localStorage.getItem(editorPreference) ?? undefined): Promise<void> {
  const request = ++editorRequest
  const options = await shellClient.editorOptions(preferred)
  if (request !== editorRequest) return
  editorOptions = options
  renderCanvasHeader()
  filesPanel.updateEditors()
}

const editorPicker = {
  options: () => editorOptions,
  select: async (name: string) => {
    localStorage.setItem(editorPreference, name)
    await refreshEditors(name)
  },
}

const filesPanel = new FileExplorerPanel(required('files-view'), (error) => reportError({ action: '文件操作' }, error))
const sidebarContainer = required('sidebar')
const canvas = required('canvas')
const rewindPanel = createRewindView(required('rewind'), required('rewind-panel'), (intent) => {
  activePane()?.handleRewindIntent(intent)
})
// The fullscreen image viewer. Window-level like the two above and routed the
// same way — but fixed over the whole window rather than inside `#canvas`,
// because an image at full size has nothing to do with one lane.
let imageViewerOpen = false
const imageViewerView = createImageViewerView(required('lightbox'), {
  onZoom: (zoom) => activePane()?.setViewerZoom(zoom),
  onClose: () => {
    imageViewerOpen = false
    renderBrowser()
    activePane()?.onViewerClosed()
    revealCoveredOverlay()
  },
})
// The browser page is a native view above the document, so the viewer has to
// tell it to stop painting or the page shows through the scrim.
const imageViewer: typeof imageViewerView = {
  ...imageViewerView,
  show(state) {
    imageViewerView.show(state)
    if (imageViewerOpen) return
    imageViewerOpen = true
    renderBrowser()
  },
}

// --- the pane sessions ----------------------------------------------------------

const transcriptArea = required('transcript-area')
/** One live pane per lane, in attach order; the last entry is the fallback on removal. */
const sidechats = new Map<string, ReturnType<typeof createSidechatView>>()
const paneSessions = new Map<string, PaneSession>()
let activeLane: string | undefined

/**
 * When each lane was last activated. A monotonic counter rather than a clock,
 * because `paneBudget` orders on it and two activations inside a millisecond are
 * a real tie.
 */
const lastActiveTick = new Map<string, number>()
/** Lanes whose turn ended while another was on screen; `nextUnreadLanes` owns the rule. */
let unreadLanes: ReadonlySet<string> = new Set()
let laneWasStreaming: ReadonlyMap<string, boolean> = new Map()
let tick = 0
/** Whether any pane has attached yet; see `canvasIsEmpty`. */
let hadPane = false
// After the panes' mount, not inside it: a pane appends its own subtree there.
const noSessionView = createNoSessionView(transcriptArea, {
  onNewSession: () => runSidebarIntent(newSessionIntent(buildSidebarView(currentSidebarState()).activeProjectRoot)),
  onOpenProject: () => runSidebarIntent({ kind: 'open-project' }),
})
/** Lanes already asked to close for budget reasons, so a repeat pass is a no-op. */
const evicting = new Set<string>()

function activeSidechat() {
  return activeLane === undefined ? undefined : sidechats.get(activeLane)
}

function activePane(): PaneSession | undefined {
  return activeLane !== undefined ? paneSessions.get(activeLane) : undefined
}

function attachPaneSession(lane: string): void {
  if (paneSessions.has(lane)) return
  hadPane = true
  const openFile: NonNullable<PaneSessionDeps['onOpenFile']> = (sessionId, reference, menu) => {
    if (activeLane !== lane || activePane() !== session || session.client.getSession()?.id !== sessionId) return
    filesPanel.open({ sessionId, client: session.client }, reference, () => showSideTab('files'), menu ? 'menu' : 'open')
  }
  const session = createPaneSession({
    lane,
    platform,
    channel: mux.lane(lane),
    mount: transcriptArea,
    switcherMount: required('composer-switchers'),
    permissionRequest,
    questionCard,
    planCard,
    onPlanProposed: () => showSideTab('plan'),
    onOpenPlan: () => showSideTab('plan'),
    rewindPanel,
    surface,
    suggestions,
    status,
    composer,
    imageViewer,
    sessionSuggestions: (query, root, sessionId) => shellClient.sessionSuggestions(query, root, sessionId),
    onRevealQuote: revealQuote,
    onOpenSessionReference: (ref) => void openSessionReference(ref),
    onResolveSessionReference: (ref) => shellClient.resolveSessionReference(ref).then((source) => ({ title: source.title, projectName: source.projectIsGlobal ? '最近' : source.projectName })),
    loadUsage: () => modelNamesLoaded.then(() => shellClient.usageStats()).then((result) => result.days),
    onShellChanged: () => {
      // Every pane repaints the sidebar, not just the active one: the badges are
      // per row, so a background pane starting a turn has to show up. Cached
      // state only — the view's own signature guard absorbs the ticks that
      // change nothing, and the filesystem pull hangs off `turn-end` below.
      renderSidebar()
      if (canvasPage === 'scheduled') scheduledPage.refreshWaiting()
      // The header names the active session, and a `/clear` or a rename moves
      // that name without any lane opening or closing.
      renderCanvasHeader()
    },
    // The sidebar's row for a lane-only session appears on this edge, and the
    // pull it triggers is what swaps「未命名会话」for the real first-message
    // title — the same trigger `turn-end` uses, one interaction earlier.
    onFirstContent: () => void refreshSessions(),
    // A failed click in the pane — a picker, an attachment, a send — is said
    // where `reportError` decides, never as a note in the conversation.
    onActionError: (text) => toastHost.push('error', text),
    // Any pane, not just the active one: a background session asking for
    // permission is exactly the one the user is not looking at.
    onAttentionNeeded: () => shellClient.requestAttention(),
    onOpenFile: openFile,
    onOpenSubagent: (id) => openSubagent(id),
    onViewEdits: (edits, path) => viewEdits(lane, edits, path),
    onOpenTasks: () => showSideTab('running'),
    // A wake note's [查看]: the thread table of this lane's project names the
    // thread's session, which then opens like any other.
    onOpenThread: (threadId) => {
      const root = shellClient.getLanes().find((info) => info.lane === lane)?.projectRoot
      if (root === undefined) return
      const thread = coordinationByRoot.get(root)?.threads.find((candidate) => candidate.threadId === threadId)
      if (thread) openSessionById(root, thread.sessionId)
    },
    onSubagentsChanged: () => renderSubagents(),
    isCoordinator: () => shellClient.getLanes().find((info) => info.lane === lane)?.coordinationRole === 'coordinator',
    onOpenOverview: () => showSideTab('threads'),
    threadStrip: () => {
      const info = shellClient.getLanes().find((one) => one.lane === lane)
      return threadStripView(info?.coordinationRole !== undefined, info && coordinationByRoot.get(info.projectRoot))
    },
    onOpenThreads: (target) => {
      if (target.kind === 'overview') showSideTab('threads')
      else openSessionById(activeLaneInfo()!.projectRoot, target.sessionId)
    },
    coordinationTable: () => {
      const root = shellClient.getLanes().find((info) => info.lane === lane)?.projectRoot
      return root === undefined ? undefined : coordinationByRoot.get(root)
    },
    onStartSurvey: async () => {
      const root = shellClient.getLanes().find((info) => info.lane === lane)?.projectRoot
      if (root === undefined) return false
      return shellClient.startSurvey(root).then(() => true, (error: unknown) => {
        reportError({ action: '读取项目' }, error)
        return false
      })
    },
    onExit: () => {
      // `/exit` closes this pane, not the window: the single window holds every
      // other lane, and `window.close()` would take them all down.
      const paneId = session.client.getSession()?.id
      if (paneId !== undefined) {
        void session.client.closePane(paneId).catch((error) => reportError({ action: '关闭会话' }, error))
      }
    },
    // 「选择图片」 (S11): the OS picker over the Electron boundary. The paths
    // are handed back to this pane, which imports them through the host — the
    // renderer never reads the files itself.
    onPickImages: async () => {
      // Anchored to the lane's project so the dialog opens somewhere the
      // conversation can actually see, the same anchoring `onOpenFile` uses.
      const root = shellClient.getLanes().find((info) => info.lane === lane)?.projectRoot
      const result = await shellClient.pickImages(root)
      return result.paths
    },
    onClosed: () => removePaneSession(lane),
    onOpenProject: () => runSidebarIntent({ kind: 'open-project' }),
    listProjects: () =>
      projects
        .filter((project) => project.isGlobal !== true)
        .map((project) => ({ root: project.projectRoot, name: project.projectName })),
    onSwitchProject: (root) => {
      if (root === undefined) {
        if (globalRoot !== undefined) runSidebarIntent(newSessionIntent(globalRoot))
        else void shellClient.listSessions()
          .then(result => runSidebarIntent(newSessionIntent(result.globalRoot)))
          .catch(error => reportError({ action: '不在项目中工作' }, error))
        return
      }
      // The rail first: the group the new session lands in has to be visible, or
      // the switch leaves the user looking at a sidebar that never moved.
      revealProject(root)
      // Then the same path「新会话」takes, so "open or reuse" is decided once.
      runSidebarIntent(newSessionIntent(root))
    },
    // `/provider` is the settings screen's `provider` page — the same editor
    // `Ctrl+,` reaches, named explicitly so the command lands on it rather than
    // on whichever page the user last left open.
    onOpenProviderSettings: () => runSettingsIntent({ kind: 'open', category: 'provider' }),
    // Sending the agent a message is the other half of「交还」— the same
    // statement, made by asking for something instead of by pressing a button.
    // This lane's, not the active one's: a queued send can land on a pane the
    // user has already switched away from.
    onUserMessage: () => releaseTakenOverTabs(lane),
  })
  paneSessions.set(lane, session)
  if (!lastActiveTick.has(lane)) lastActiveTick.set(lane, tick)

  // A finished turn is when the store's derived fields move — the title a
  // session gets from its first message, its `messageCount`, its `updatedAt`.
  // The event says so directly; watching `isStreaming` for a falling edge was a
  // per-lane map reconstructing a signal already on the wire. It also fires for
  // an aborted or failed turn, which move those fields too.
  session.client.onEvent((event) => {
    if (event.type !== 'turn-end') return
    void refreshSessions()
    // A pane pinned by its turn is evictable again the moment the turn ends.
    applyPaneBudget()
  })

  // A lane can be reused for a different session. Drop its temporary UI
  // before accepting input or displaying an event for the new owner.
  function bindSidechat(): void {
    const id = session.client.getSession()?.id
    const current = sidechats.get(lane)
    if (current?.sessionId === id || paneSessions.get(lane) !== session) return
    current?.dispose()
    sidechats.delete(lane)
    if (!id) return
    const view = createSidechatView(sidePanel, id, session.client, {
      revealQuote,
      onFileReference: (reference, menu) => openFile(id, reference, menu),
      quote: quote => {
        if (session === activePane() && session.client.getSession()?.id === id && session.addDraftQuote(quote)) {
          if (!session.shellState().hasOverlay) composer.focus()
        }
      },
      open: () => showSideTab('sidechat'),
      close: () => {
        closeSidePanel()
        if (session.shellState().hasOverlay) session.revealOverlay()
        else composer.focus()
      },
      onBusyChanged: () => { if (activeLane === lane) renderTitleBar() },
      onOccupiedChanged: () => { renderSidebar(); renderCanvasHeader() },
    })
    sidechats.set(lane, view)
    if (activeLane === lane) renderSubagents()
  }
  bindSidechat()
  session.client.subscribe(() => { bindSidechat(); openModelSetupIfNeeded() })
  void session.start().then(() => {
    // hello sets getSession() without a notification, including on cold reopen.
    bindSidechat()
    openModelSetupIfNeeded()
  }).catch((error) => reportError({ action: '启动会话' }, error))
}

function activateLane(lane: string): void {
  leavePage()
  if (!paneSessions.has(lane) || activeLane === lane) return
  // Whatever the route in — the sidebar, `Ctrl+T`, the title bar menu, a lane the
  // host opened and asked us to focus — a session coming on screen is the end of
  // the settings screen. This is the single choke point for every one of them.
  leaveSettings()
  activeSidechat()?.activate(false)
  activePane()?.deactivate()
  activeLane = lane
  lastActiveTick.set(lane, ++tick)
  pruneSidePanel()
  applyPaneBudget()
  renderSidebar()
  // A switch changes which session the header is about, so a rename in progress
  // and a pending confirmation both belong to the pane being left.
  headerRenaming = false
  headerMenuOpen = false
  headerPendingDelete = undefined
  renderCanvasHeader()
  // The panel follows the lane: a switch changes which tabs exist and which one
  // is on screen, so the native view has to be repositioned or hidden.
  renderBrowser()
  // The merge bar belongs to the lane's project and role: hide what the last
  // lane showed now, and pull this one's after the debounce.
  renderMergeBar()
  paneSessions.get(lane)!.activate()
  scheduleMergePull()
  openModelSetupIfNeeded()
}

function removePaneSession(lane: string): void {
  const session = paneSessions.get(lane)
  if (!session) return
  sidechats.get(lane)?.dispose()
  sidechats.delete(lane)
  paneSessions.delete(lane)
  lastActiveTick.delete(lane)
  evicting.delete(lane)
  panelOpenLanes.delete(lane)
  const fileSessionId = session.client.getSession()?.id
  if (fileSessionId) filesPanel.release(fileSessionId)
  session.dispose()
  if (activeLane === lane) {
    activeLane = undefined
    // Nothing is active now; the composer showed the removed pane's draft.
    composer.clear()
    // The most recently *used* pane, not the most recently attached: the same
    // order `paneBudget` evicts by, so the fallback is the one the budget would
    // have protected.
    const next = [...paneSessions.keys()].sort(
      (a, b) => (lastActiveTick.get(b) ?? 0) - (lastActiveTick.get(a) ?? 0),
    )[0]
    if (next !== undefined) activateLane(next)
  }
  renderSidebar()
  renderCanvasHeader()
}

// --- the resident-pane budget ---------------------------------------------------

/** What each live lane contributes that no wire field carries. Built once per pass. */
function laneStatuses(): Map<string, SidebarLaneStatus> {
  const statuses = new Map<string, SidebarLaneStatus>()
  const portable = currentDraft()?.lane
  const streaming = new Map<string, boolean>()
  for (const [lane, session] of paneSessions) streaming.set(lane, session.client.getSnapshot().isStreaming)
  unreadLanes = nextUnreadLanes(unreadLanes, laneWasStreaming, streaming, activeLane)
  laneWasStreaming = streaming
  for (const [lane, session] of paneSessions) {
    statuses.set(lane, {
      streaming: streaming.get(lane) === true,
      unread: unreadLanes.has(lane),
      // `hasOverlay` is "a blocking request is drawn *or* parked" — the pane
      // folds every request into its queue whether or not it is painting.
      blocked: session.shellState().hasOverlay,
      // A background process the loop left behind keeps the session busy.
      processes: session.client.getBackgroundTasks().some((task) => task.status === 'running'),
      hasConversation: session.hasConversation(),
      // Removing a last quote or clearing a sidechat can leave two ordinary
      // drafts. Only one of them is reachable through the new-session button.
      temporaryTitle: sidechats.get(lane)?.occupied() ? '侧边聊天'
        : lane !== portable && session.hasUnsentDraft() ? '未发送草稿' : undefined,
    })
  }
  return statuses
}

/**
 * Releases the coldest idle panes when too many are resident.
 *
 * Closing a pane is not closing a session: the session stays on disk and the
 * sidebar keeps its row, just without a lane. The decision is
 * `paneBudget.selectEvictions`, which never picks the active pane, one running a
 * turn, or one holding an unanswered prompt — the last because a pane's teardown
 * drains its bridge with a *denial*, so evicting it would fail the user's tool
 * call instead of asking about it.
 */
function applyPaneBudget(): void {
  const statuses = laneStatuses()
  const tabs = shellClient.getBrowserTabs()
  const laneInfos = shellClient.getLanes()
  const draft = currentDraft()?.lane
  const entries: PaneBudgetEntry[] = [...paneSessions].map(([lane, session]) => ({
    lane,
    active: lane === activeLane,
    streaming: statuses.get(lane)?.streaming ?? false,
    pending: !!sidechats.get(lane)?.occupied() || !session.client.getSession() || session.client.getQueuedMessages().length > 0 || filesPanel.hasPending(session.client.getSession()?.id ?? ''),
    blocked: statuses.get(lane)?.blocked ?? false,
    processes: statuses.get(lane)?.processes ?? false,
    tabs: tabsForLane(tabs, lane).length > 0,
    computer: computerBindings.some(binding => binding.lane === lane),
    coordinator: laneInfos.find((info) => info.lane === lane)?.coordinationRole === 'coordinator',
    draft: lane === draft || session.hasUnsentDraft(),
    lastActiveTick: lastActiveTick.get(lane) ?? 0,
  }))

  for (const lane of selectEvictions({ entries, limit: DEFAULT_PANE_LIMIT })) {
    if (evicting.has(lane)) continue
    const session = paneSessions.get(lane)
    const paneId = session?.client.getSession()?.id
    if (!session || paneId === undefined) continue
    evicting.add(lane)
    // Through the lane's own client, exactly like a close from the sidebar: it
    // reaches whichever `SessionWorkspace` owns the pane.
    void session.client.closePane(paneId, { onlyIfIdle: true }).then((closed) => {
      if (!closed) evicting.delete(lane)
    }).catch(() => {
      // The pane may already be gone; the `lanes` diff is the source of truth.
      evicting.delete(lane)
    })
  }
}

// --- reporting errors -----------------------------------------------------------

const toastHost = createToastHost(required('toasts'))
const OPEN_COORDINATOR: ErrorSite = { action: '打开项目调度', place: 'projects-page' }
const OPEN_IN_EDITOR: ErrorSite = { action: '在编辑器中打开' }
/** Whether the thread list and the merge bar are on screen: the two places, besides the projects page, an error can sit beside its source. */
let threadListShown = false
let mergeBarShown = false

function visibleErrorPlaces(): ReadonlySet<ErrorPlace> {
  const places = new Set<ErrorPlace>()
  if (canvasPage === 'projects') places.add('projects-page')
  // Both sit in the canvas, which the projects screen replaces and the settings scrim covers.
  const canvasShown = !settingsState.open && !canvasPage
  if (threadListShown && canvasShown) places.add('thread-panel')
  if (mergeBarShown && canvasShown) places.add('merge-bar')
  return places
}

/**
 * A failed action says so beside its source when that is on screen, and in a
 * toast otherwise. Never in a transcript: the pane that would hold the note may
 * be behind another screen, or not the one the user is looking at.
 */
function reportError(site: ErrorSite, error: unknown): void {
  const text = errorText(site, describe(error))
  switch (errorPlace(site, visibleErrorPlaces())) {
    case 'projects-page':
      projectsError = text
      renderCanvasPage()
      return
    case 'thread-panel':
      showThreadNotice(text, 'error')
      return
    case 'merge-bar': {
      const sessionId = activeLaneInfo()?.sessionId
      if (sessionId !== undefined) mergeError = { sessionId, text }
      renderMergeBar()
      return
    }
    case 'toast':
      toastHost.push('error', text, site.retry ? { label: '重试', run: site.retry } : undefined)
  }
}

// --- the sidebar ----------------------------------------------------------------

/** History, as last pulled. Kept so a repaint never has to reach the host. */
let projects: readonly SidebarProjectSessions[] = []
let globalRoot: string | undefined
/** What the user last asked the rail to be. */
let collapsed = false
/** Where the rail has got to. Lags `collapsed` by one animation. */
let collapsePhase: SidebarCollapsePhase = 'expanded'
let selectedIndex = -1
let pendingDelete: string | undefined
/** The project heading with a context menu open, if any. */
let projectMenu: string | undefined
/** The project heading asking "remove from the sidebar?", if any. */
let pendingRemoveProject: string | undefined
/**
 * Deletes and removals already on screen, waiting for the host to catch up.
 *
 * Renderer-local and never persisted: they exist only for the length of one
 * round trip. `deleteSession` / `removeProject` add and then always drop them,
 * so a failure needs no rollback — the next `refreshSessions()` is the truth.
 */
const deletingSessions = new Set<string>()
/** See `SidebarState.openingSessions`. */
const openingSessions = new Set<string>()
const removingProjects = new Set<string>()
let searchQuery = ''
/** The workspaces folded shut in the sidebar. View state; nothing persists it. */
let collapsedProjects: ReadonlySet<string> = new Set()
/** The workspaces showing their whole session list rather than the newest few. */
let expandedProjects: ReadonlySet<string> = new Set()
let helpOpen = false
/** Whether the history has been read yet; until it has, the rail draws skeleton rows. */
let listLoad: SidebarListLoad = 'loading'
/** The title bar's open menu, if any. Window-level, like the bar itself. */
let titleBarMenu: string | undefined
let sessionsInFlight = false
let sessionsAgain = false

function currentSidebarState(): SidebarState {
  return createSidebarState({
    projects,
    lanes: shellClient.getLanes(),
    laneStatus: laneStatuses(),
    activeLane,
    collapsed,
    collapsePhase,
    selectedIndex,
    pendingDelete,
    projectMenu,
    pendingRemoveProject,
    deletingSessions,
    removingProjects,
    openingSessions,
    now: Date.now(),
    // Both buttons open something, which is wrong while a blocking dialog is up.
    canCreate: !(activePane()?.shellState().hasOverlay ?? false),
    searchQuery,
    collapsedProjects,
    expandedProjects,
    helpOpen,
    scheduledOpen: canvasPage === 'scheduled',
    projectsOpen: canvasPage === 'projects',
    listLoad,
    coordination: coordinationByRoot,
  })
}

function renderSidebar(): void {
  const view = buildSidebarView(currentSidebarState())
  sidebar.render(view)
  renderCanvasPage()
  // The bar's two live fields are the sidebar's: whether the rail is collapsed,
  // and whether anything may be opened right now. One call site, so they cannot
  // drift apart — the bar's own signature guard absorbs the repaints.
  titleBar.render({
    menus: titleMenus,
    railChord,
    openMenu: titleBarMenu,
    sidebarCollapsed: view.collapsed,
    side: sideRail(),
    canCreate: view.canCreate,
  })
}

/** Expand a group without changing the rail width. */
function revealProject(projectRoot: string): void {
  collapsedProjects = toggleProject(collapsedProjects, projectRoot, false)
  renderSidebar()
}

/** The title bar's side buttons, from the session on screen. */
function sideRail() {
  const view = sidePanelView(sidePanelInput())
  const pane = activePane()
  const info = activeLaneInfo()
  return sideRailView({
    modes: view.modes,
    chatRunning: activeSidechat()?.busy(),
    open: view.open && !canvasPage ? view.mode : undefined,
    running: (pane?.client.getBackgroundTasks().some((task) => task.status === 'running') ?? false)
      || (pane?.subagents().some((entry) => entry.status === 'running' || entry.status === 'awaiting-approval') ?? false),
    blockedThreads: info === undefined ? 0 : coordinationCounts(coordinationByRoot.get(info.projectRoot)?.threads ?? []).blocked,
  })
}

function renderTitleBar(): void {
  renderSidebar()
}

/**
 * Pulls the session history, coalescing concurrent callers.
 *
 * This is the only thing in the renderer that reaches the filesystem, so it runs
 * on four occasions and no others: startup, a topology change, a turn ending, and
 * a delete. A second request while one is in flight is folded into one more pass
 * rather than queued — the answer is a whole snapshot, so only the last one
 * matters.
 */
async function refreshSessions(): Promise<void> {
  if (sessionsInFlight) {
    sessionsAgain = true
    return
  }
  sessionsInFlight = true
  try {
    do {
      sessionsAgain = false
      const result = await shellClient.listSessions()
      projects = result.projects
      globalRoot = result.globalRoot
      listLoad = 'ready'
      // A removed project takes its thread table, and so its pinned row and card, with it.
      for (const root of coordinationByRoot.keys()) {
        if (!projects.some((project) => project.projectRoot === root)) coordinationByRoot.delete(root)
      }
      renderSidebar()
      // The empty state's project switcher reads this list, and nothing else
      // repaints an idle pane — a project added while the Hero is up would
      // otherwise be missing from the popover until the next keystroke.
      activePane()?.refreshWelcome()
      // The thread tables ride on the same occasions: a delete, a project added
      // or removed, a turn that started a thread.
      pullCoordination()
    } while (sessionsAgain)
  } catch (error) {
    // Keep the last good list: a sidebar that empties itself on a transient
    // failure looks like the sessions were deleted. With no list yet, the rail
    // says the read failed and offers 重试 in place of its rows.
    if (listLoad !== 'ready') {
      listLoad = 'failed'
      renderSidebar()
    }
    reportError({ action: '读取会话列表', retry: () => void refreshSessions() }, error)
  } finally {
    sessionsInFlight = false
  }
}

function closeLane(lane: string): void {
  const session = paneSessions.get(lane)
  const paneId = session?.client.getSession()?.id
  if (!session || paneId === undefined) return
  void session.client.closePane(paneId).catch((error) => reportError({ action: '关闭会话' }, error))
}

async function openSessionReference(ref: string): Promise<void> {
  try {
    const source = await shellClient.resolveSessionReference(ref)
    leaveSettings()
    leavePage()
    runSidebarIntent({ kind: 'open', projectRoot: source.projectRoot, sessionId: source.sessionId })
  } catch (error) {
    reportError({ action: '打开引用会话' }, error)
  }
}

function runSidebarIntent(intent: SidebarIntent): void {
  switch (intent.kind) {
    case 'copy-session-link':
      void copyText(sessionReferenceMarkdown({ sessionId: intent.sessionId, title: intent.title })).then((copied) => {
        if (copied) toastHost.push('info', '会话链接已复制')
        else reportError({ action: '复制会话链接' }, new Error('剪贴板不可用'))
      })
      return
    case 'switch':
      // Every live row is a pane that already exists, so switching is local — no
      // `focus-pane` round trip, nothing for the host to do.
      activateLane(intent.lane)
      return
    case 'open':
      // The second click on a row that is still opening is the same request.
      if (openingSessions.has(intent.sessionId)) return
      openingSessions.add(intent.sessionId)
      renderSidebar()
      void shellClient
        .openSession({ sessionId: intent.sessionId, projectRoot: intent.projectRoot })
        .catch((error) => reportError({ action: '打开会话', retry: () => runSidebarIntent(intent) }, error))
        .finally(() => {
          openingSessions.delete(intent.sessionId)
          renderSidebar()
        })
      return
    case 'close':
      closeLane(intent.lane)
      return
    case 'new': {
      // Before anything else, and unconditionally: "new session" means "put me in
      // a conversation", so it leaves the settings screen whether or not a lane
      // ends up moving. Waiting for the host's round trip (or for the early
      // return below) would leave the click looking like it did nothing.
      leaveSettings()
      leavePage()
      // Only a portable draft has no sidebar row. Reuse it or move it to the
      // selected project before showing the new pane.
      const draft = currentDraft()
      const target = intent.projectRoot ?? activeLaneInfo()?.projectRoot
      const plan = planNewSession(target, draft)
      if (plan.kind === 'reuse') {
        activateLane(plan.lane)
        composer.focus()
        return
      }
      const clickedFrom = activeLane
      void shellClient
        .openSession({ ...(target !== undefined ? { projectRoot: target } : {}), activate: false })
        .then(async (opened) => {
          const next = paneSessions.get(opened.lane)
          if (!next) return
          // Keep the current pane visible until the replacement can paint its
          // project and branch without an intermediate fallback label.
          await next.start()
          // Read at the reply, not the click: the round trip is long enough to
          // keep typing, or to send — and a sent draft is a conversation now,
          // not something to move or close.
          const from = plan.carryFrom === undefined ? undefined : paneSessions.get(plan.carryFrom)
          const carry = from && !hasSessionContent(from) ? from : undefined
          if (carry) next.restoreDraft(carry.draftInput())
          // A session the user opened in the meantime stays on screen; the new
          // draft waits for the next「新会话」, ranked as the most recent.
          if (activeLane === clickedFrom) activateLane(opened.lane)
          else lastActiveTick.set(opened.lane, ++tick)
          if (carry) closeLane(plan.carryFrom!)
        })
        .catch((error) => reportError({ action: '新建会话' }, error))
      return
    }
    case 'open-project':
      // The shell puts up a native directory picker; the new project's first
      // lane arrives as a `lanes` event once it is up.
      void shellClient.openProject().catch((error) => reportError({ action: '打开项目' }, error))
      return
    case 'open-settings':
      leavePage()
      runSettingsIntent({ kind: 'open' })
      return
    case 'toggle-collapse':
      collapsed = !collapsed
      collapsePhase = nextCollapsePhase(collapsePhase, collapsed, 'intent')
      renderSidebar()
      return
    case 'collapse-settled': {
      // Arrives from the view's `transitionend` or its fallback timer, and both
      // can be late — a settle that no longer matches the intent comes back
      // unchanged, and an unchanged phase must not repaint.
      const next = nextCollapsePhase(collapsePhase, collapsed, 'settled')
      if (next === collapsePhase) return
      collapsePhase = next
      renderSidebar()
      return
    }
    case 'search':
      searchQuery = intent.query
      renderSidebar()
      return
    case 'toggle-project':
      collapsedProjects = toggleProject(collapsedProjects, intent.projectRoot)
      renderSidebar()
      return
    case 'toggle-project-expanded':
      expandedProjects = toggleProject(expandedProjects, intent.projectRoot)
      renderSidebar()
      return
    case 'open-project-menu': {
      // "Close whatever is open" arrives on every `focusout`, so a no-op has to
      // stay a no-op rather than a repaint per focus change.
      const next = projectMenu === intent.projectRoot ? undefined : intent.projectRoot
      if (next === projectMenu) return
      // Right-clicking the heading that already has a menu closes it, the same
      // toggle the title bar's menus use.
      projectMenu = next
      // A menu opening cancels a confirmation on some *other* heading: two
      // headings asking two different questions at once is a state nobody asked
      // for and the keyboard cannot navigate.
      if (projectMenu !== undefined) pendingRemoveProject = undefined
      renderSidebar()
      return
    }
    case 'request-remove-project':
      projectMenu = undefined
      pendingRemoveProject = intent.projectRoot
      renderSidebar()
      return
    case 'cancel-remove-project':
      if (pendingRemoveProject === undefined) return
      pendingRemoveProject = undefined
      renderSidebar()
      return
    case 'open-coordinator':
      projectMenu = undefined
      renderSidebar()
      void shellClient.openCoordinator(intent.projectRoot).catch((error) => reportError(OPEN_COORDINATOR, error))
      return
    case 'confirm-remove-project':
      void removeProject(intent.projectRoot)
      return
    case 'toggle-help':
      helpOpen = !helpOpen
      renderSidebar()
      return
    case 'retry-load':
      listLoad = 'loading'
      renderSidebar()
      void refreshSessions()
      return
    case 'toggle-projects':
      togglePage('projects')
      return
    case 'toggle-scheduled':
      togglePage('scheduled')
      return
    case 'request-delete':
      pendingDelete = intent.sessionId
      renderSidebar()
      return
    case 'cancel-delete':
      if (pendingDelete === undefined) return
      pendingDelete = undefined
      renderSidebar()
      return
    case 'confirm-delete':
      if (pendingDelete !== intent.sessionId) return
      void deleteSession(intent.projectRoot, intent.sessionId, 'sidebar')
      return
    case 'move':
      selectedIndex = moveSelection(buildSidebarView(currentSidebarState()), intent.direction)
      renderSidebar()
      return
    case 'none':
      return
    default:
      // Exhaustiveness, the `commandSchema.ts` discipline. Without it this
      // switch compiles with a variant missing and silently does nothing — a
      // sidebar button that looks wired and is not. A warn rather than a throw
      // because this runs on a keystroke, and a dead intent should not take the
      // window down.
      assertNeverIntent(intent)
  }
}

function assertNeverIntent(value: never): void {
  console.warn('Unhandled sidebar intent', value)
}

/**
 * Deletes a session for good.
 *
 * The confirmation is withdrawn *before* the request rather than after: the row
 * is about to disappear, and leaving it asking while the delete is in flight
 * invites a second Enter.
 */
async function deleteSession(projectRoot: string, sessionId: string, source: 'sidebar' | 'header'): Promise<void> {
  // Read the current table when a thread workspace can be affected. The
  // sidebar snapshot may still be waiting for a coalesced coordination push.
  const hasThreads = shellClient.getLanes().some((lane) => lane.projectRoot === projectRoot && lane.coordinationRole === 'thread')
  let table: WireCoordinationThreads | undefined
  if (hasThreads) {
    try {
      table = await shellClient.coordinationThreads(projectRoot)
    } catch (error) {
      reportError({ action: '检查关联线程' }, error)
      return
    }
  }
  const targets = sessionDeletionTargets(sessionId, table)
  const action = targets.size > 1 ? '删除协调会话及其线程' : '删除会话'
  if (!await filesPanel.guard(action, (id) => targets.has(id))) return
  // The asynchronous guard can outlive the question. Consume the matching
  // answer once, on the same paint that moves focus to the neighbouring row.
  if (source === 'sidebar') {
    if (pendingDelete !== sessionId) return
    pendingDelete = undefined
  }
  // The row goes *now*, not when the host answers. Deleting a session detaches
  // its lane, releases a runtime and re-lists the store, and leaving the row on
  // screen for that round trip reads as "the click did nothing" — which is
  // exactly how a second, unwanted delete gets pressed.
  deletingSessions.add(sessionId)
  renderSidebar()
  try {
    await shellClient.deleteSession(projectRoot, sessionId)
  } catch (error) {
    reportError({ action: '删除会话' }, error)
  } finally {
    // The list below is the truth either way: on success the session is gone
    // from it, and on failure the row comes back on its own.
    deletingSessions.delete(sessionId)
  }
  // Always, even on failure: the host may have closed the lane before throwing.
  await refreshSessions()
}

/**
 * Takes a project off the sidebar and deletes its history.
 *
 * The host unregisters the root, releases its lanes and then deletes every one
 * of that project's sessions from disk — re-opening the directory brings back an
 * empty project, not its conversations. The confirmation is withdrawn before the
 * request for the same reason `deleteSession` withdraws its own: the heading is
 * about to disappear, and one still asking invites a second answer.
 */
async function removeProject(projectRoot: string): Promise<void> {
  if (pendingRemoveProject !== projectRoot) return
  const inProject = (id: string) => shellClient.getLanes().some((lane) => lane.projectRoot === projectRoot && lane.sessionId === id)
  if (!await filesPanel.guard('移除项目', inProject) || pendingRemoveProject !== projectRoot) return
  pendingRemoveProject = undefined
  projectMenu = undefined
  // Same rule as `deleteSession`: the group leaves on the click, not on the
  // reply. Removing a project detaches every one of its lanes first.
  removingProjects.add(projectRoot)
  renderSidebar()
  try {
    await shellClient.removeProject(projectRoot)
  } catch (error) {
    reportError({ action: '移除项目' }, error)
  } finally {
    removingProjects.delete(projectRoot)
  }
  // Always: a failure may still have closed lanes, and the list is the truth.
  await refreshSessions()
}

// --- project coordination ---------------------------------------------------------

/**
 * Each project's thread table, as last pulled or pushed. The shell client fires
 * `onCoordinationThreads` for both, so this map is written in one place.
 */
const coordinationByRoot = new Map<string, WireCoordinationThreads>()
/** Thread ids with a stop or resolve in flight, from the panel or the breadcrumb. */
const pendingThreads = new Set<string>()
/** Thread groups folded or opened against their default. View state; nothing persists it. */
let threadGroupsToggled: ReadonlySet<ThreadGroup> = new Set()
/** The thread whose row menu is open. */
let threadMenu: string | undefined
/** Per thread id, the activity the user has seen; what the rows' unread dots compare against. */
let threadSeen: ReadonlyMap<string, string> = new Map()

/** Marks seen the threads on screen: the active lane's, and the one whose page is open. */
function markThreadsSeen(state: WireCoordinationThreads | undefined): void {
  const watching = new Set<string>()
  const active = activeLaneInfo()?.sessionId
  if (active !== undefined) watching.add(active)
  const viewed = viewedThread && state?.threads.find((thread) => thread.threadId === viewedThread!.threadId)
  if (viewed) watching.add(viewed.sessionId)
  threadSeen = nextThreadSeen(threadSeen, state, watching)
}

/** Statuses a user stop applies to — the same set the thread panel offers 停止 on. */
const STOPPABLE_THREAD: ReadonlySet<WireThreadStatus> = new Set(['running', 'needs-you', 'awaiting-coordinator'])

/** Pulls every project's thread table; replies land through `onCoordinationThreads`. */
function pullCoordination(): void {
  for (const project of projects) {
    if (project.isGlobal === true) continue
    void shellClient.coordinationThreads(project.projectRoot).catch(() => {})
  }
}

function activeCoordination(): WireCoordinationThreads | undefined {
  const root = activeLaneInfo()?.projectRoot
  return root === undefined ? undefined : coordinationByRoot.get(root)
}

/** Puts a session on screen: its live lane when it has one, otherwise the host opens it. */
function openSessionById(projectRoot: string, sessionId: string): void {
  const live = shellClient.getLanes().find((info) => info.sessionId === sessionId)
  if (live) {
    activateLane(live.lane)
    return
  }
  runSidebarIntent({ kind: 'open', sessionId, projectRoot })
}

/** A user stop or 结案 of one thread; the push that follows repaints its status. */
function runThreadCommand(projectRoot: string, threadId: string, kind: 'stop' | 'resolve'): void {
  if (pendingThreads.has(threadId)) return
  pendingThreads.add(threadId)
  renderSubagents()
  const request = kind === 'stop' ? shellClient.threadStop(projectRoot, threadId) : shellClient.threadResolve(projectRoot, threadId)
  void request
    .catch((error) => reportError({ action: kind === 'stop' ? '停止线程' : '结案线程', place: 'thread-panel' }, error))
    .finally(() => {
      pendingThreads.delete(threadId)
      renderSubagents()
      renderCanvasHeader()
    })
}

function runThreadPanelIntent(intent: ThreadPanelIntent): void {
  const root = activeLaneInfo()?.projectRoot
  switch (intent.kind) {
    case 'view':
      if (root === undefined) return
      viewedThread = { projectRoot: root, threadId: intent.threadId }
      threadNotice = undefined
      renderSubagents()
      return
    case 'open':
      if (root !== undefined) openSessionById(root, intent.sessionId)
      return
    case 'stop':
    case 'resolve':
      if (root !== undefined) runThreadCommand(root, intent.threadId, intent.kind)
      return
    case 'toggle-group': {
      const next = new Set(threadGroupsToggled)
      if (!next.delete(intent.group)) next.add(intent.group)
      threadGroupsToggled = next
      renderSubagents()
      return
    }
    case 'menu':
      if (threadMenu === intent.threadId) return
      threadMenu = intent.threadId
      renderSubagents()
      return
    default:
      assertNeverIntent(intent)
  }
}

// --- desktop control --------------------------------------------------------------

let computerBindings: WireComputerBinding[] = []
let computerPopoverOpen = false
const pendingComputerRelease = new Set<string>()
const pendingComputerPreview = new Set<string>()
async function releaseComputer(ids: readonly string[]) {
  const releasing = ids.filter(id => !pendingComputerRelease.has(id))
  if (!releasing.length) return
  for (const id of releasing) pendingComputerRelease.add(id)
  renderComputerControls()
  const results = await Promise.allSettled(releasing.map(id => shellClient.releaseComputer(id)))
  for (const id of releasing) pendingComputerRelease.delete(id)
  renderComputerControls()
  for (const result of results) {
    if (result.status === 'rejected') reportError({ action: '释放桌面控制' }, result.reason)
  }
}

async function setComputerPreview(id: string, enabled: boolean) {
  if (pendingComputerPreview.has(id) || pendingComputerRelease.has(id)) return
  pendingComputerPreview.add(id)
  renderComputerControls()
  try { await shellClient.setComputerPreview(id, enabled) }
  catch (error) { reportError({ action: enabled ? '打开窗口预览' : '关闭窗口预览' }, error) }
  finally { pendingComputerPreview.delete(id); renderComputerControls() }
}

const computerPopover = createComputerPopoverView({
  preview: setComputerPreview,
  jump: activateLane,
  release: ids => void releaseComputer(ids),
  onOpenChanged: open => {
    computerPopoverOpen = open
    // The native browser view would otherwise cover the part below the title bar.
    renderBrowser()
  },
})

const computerPip = createComputerPipView(required('computer-pip'), canvas, required('input-row'), {
  preview: setComputerPreview,
  surface: lane => void shellClient.setComputerPreviewSurface(lane)
    .catch(error => reportError({ action: '切换窗口预览' }, error)),
})
shellClient.onComputerPreview(computerPip.accept)

function renderComputerPip() {
  const occluded = settingsState.open || !!canvasPage || imageViewerOpen ||
    document.body.classList.contains('browser-maximized')
  const info = occluded ? undefined : activeLaneInfo()
  computerPip.render(info?.lane ?? null, info?.sessionId, computerBindings)
}

function renderComputerControls() {
  computerPopover.render(computerBindings, activeLane, pendingComputerRelease, pendingComputerPreview)
  renderComputerPip()
}
shellClient.onComputerState(bindings => {
  const released = bindings.length < computerBindings.length
  computerBindings = bindings
  renderComputerControls()
  if (released) applyPaneBudget()
})

// --- the merge bar ------------------------------------------------------------------

const mergeBarNode = required('merge-bar')
/** The active project's pending branches, as last pulled, and the root they belong to. */
let merges: readonly WireThreadMerge[] = []
let mergesRoot: string | undefined
/** Bumped per pull; a reply whose number is no longer current is dropped. */
let mergeSeq = 0
let mergeTimer: ReturnType<typeof setTimeout> | undefined
let mergeExpanded = false
/** Thread ids whose merge, resolve or dismiss is in flight. */
const pendingMerges = new Set<string>()
/** The last merge action that failed, said in the bar of the session it was pressed in. */
let mergeError: { readonly sessionId: string; readonly text: string } | undefined

/**
 * Pulls the merges after a 200ms quiet period. `pendingMerges` runs git per
 * thread host-side, so a burst of pushes is folded into one pull.
 */
function scheduleMergePull(): void {
  if (mergeTimer !== undefined) clearTimeout(mergeTimer)
  mergeTimer = setTimeout(() => {
    mergeTimer = undefined
    void pullMerges()
  }, 200)
}

async function pullMerges(): Promise<void> {
  const seq = ++mergeSeq
  const info = activeLaneInfo()
  // Only a coordination canvas draws the bar; anything else has nothing to pull.
  if (!info || info.coordinationRole === undefined) {
    merges = []
    mergesRoot = undefined
    renderMergeBar()
    return
  }
  try {
    const result = await shellClient.threadMerges(info.projectRoot)
    if (seq !== mergeSeq) return
    merges = result.merges
    mergesRoot = info.projectRoot
  } catch {
    // A failed pull keeps the last answer: the bar is a reminder, not a gate.
    return
  }
  renderMergeBar()
}

function renderMergeBar(): void {
  renderComputerControls()
  const info = activeLaneInfo()
  const role = info?.coordinationRole
  const view = !info || role === undefined || mergesRoot !== info.projectRoot
    ? { kind: 'hidden' as const }
    : mergeBarView({
        role,
        ...(role === 'thread'
          ? { threadId: threadBySession(coordinationByRoot.get(info.projectRoot), info.sessionId)?.threadId }
          : {}),
        projectName: info.projectName,
        merges,
        expanded: mergeExpanded,
        pending: pendingMerges,
      })
  // A paint can remove the button the user just pressed (a merge that landed
  // takes its row with it). Focus goes back to the composer, after the paint.
  const hadFocus = mergeBarNode.contains(document.activeElement)
  mergeBarShown = view.kind !== 'hidden'
  mergeBar.render(view, info !== undefined && mergeError?.sessionId === info.sessionId ? mergeError.text : undefined)
  if (hadFocus && !mergeBarNode.contains(document.activeElement)) composer.focus()
}

function runMergeIntent(intent: MergeBarIntent): void {
  if (intent.kind === 'toggle-expanded') {
    mergeExpanded = !mergeExpanded
    renderMergeBar()
    return
  }
  const root = mergesRoot
  const threadId = intent.threadId
  if (root === undefined || pendingMerges.has(threadId)) return
  pendingMerges.add(threadId)
  mergeError = undefined
  renderMergeBar()
  const origin = activeLaneInfo()?.sessionId
  // Said in the bar the button was in; if the user has moved to another session
  // since, that bar is not this one's to speak in, and the toast says it.
  const site = (action: string, bare = false): ErrorSite => ({
    action,
    bare,
    ...(activeLaneInfo()?.sessionId === origin ? { place: 'merge-bar' as const } : {}),
  })
  const run = async (): Promise<void> => {
    switch (intent.kind) {
      case 'merge': {
        const result = await shellClient.mergeThread(root, threadId)
        // Every outcome but a landed merge is a refusal the user has to act on.
        if (result.kind !== 'merged') reportError(site('合并线程', true), result.message ?? '合并未完成')
        return
      }
      case 'resolve':
        await shellClient.resolveThreadMerge(root, threadId)
        return
      case 'dismiss':
        await shellClient.dismissThreadMerge(root, threadId)
        return
      default:
        assertNeverIntent(intent)
    }
  }
  void run()
    .catch((error) => reportError(site(intent.kind === 'resolve' ? '让线程解决冲突' : intent.kind === 'dismiss' ? '隐藏提醒' : '合并线程'), error))
    .finally(() => {
      pendingMerges.delete(threadId)
      renderMergeBar()
      scheduleMergePull()
    })
}

const mergeBar = createMergeBarView(mergeBarNode, (intent) => runMergeIntent(intent))

shellClient.onCoordinationThreads((state) => {
  coordinationByRoot.set(state.projectRoot, state)
  markThreadsSeen(state)
  if (state.projectRoot === activeLaneInfo()?.projectRoot) {
    activePane()?.refreshWelcome()
  }
  renderSidebar()
  renderCanvasHeader()
  renderSubagents()
  if (state.projectRoot === activeLaneInfo()?.projectRoot) scheduleMergePull()
})

// --- the canvas header ----------------------------------------------------------

/**
 * Session identity, at the top of the canvas.
 *
 * Window-level like the sidebar, and for the same reason: everything it draws is
 * on `WireLaneInfo`, which the host re-broadcasts whenever a title, a session or
 * a project moves. No pane is involved, so `paneSession.ts` gained nothing for
 * it — and a rename started here survives the repaint that answering it causes.
 */
let headerMenuOpen = false
let headerRenaming = false
/** The session the header's delete is asking about, not a flag — see the model. */
let headerPendingDelete: string | undefined

// Quoted file paths are relative to this session. Use the same ownership
// decision for sidebar visibility, draft selection and the post-open handoff.
function hasSessionContent(session: PaneSession | undefined): boolean {
  return session !== undefined && (session.hasConversation() || session.hasBoundDraft() || sidechats.get(session.lane)?.occupied() === true)
}

function currentDraft(): DraftCandidate | undefined {
  const candidates = shellClient.getLanes().flatMap((info) => {
    const session = paneSessions.get(info.lane)
    if (!session) return []
    return [{
      lane: info.lane,
      projectRoot: info.projectRoot,
      hasConversation: hasSessionContent(session),
      coordinated: info.coordinationRole !== undefined,
      lastActiveTick: lastActiveTick.get(info.lane) ?? 0,
    }]
  })
  return findDraft(candidates, activeLane)
}

function activeLaneInfo() {
  return activeLane === undefined
    ? undefined
    : shellClient.getLanes().find((info) => info.lane === activeLane)
}

/** The thread the active lane runs, when it is a coordination thread. */
function activeThread() {
  const info = activeLaneInfo()
  if (info?.coordinationRole !== 'thread') return undefined
  return threadBySession(coordinationByRoot.get(info.projectRoot), info.sessionId)
}

function renderCanvasHeader(): void {
  const info = activeLaneInfo()
  const thread = activeThread()
  canvasHeader.render(canvasHeaderView({
    editor: editorOptions.find(editor => editor.selected),
    lane: info,
    ...(info?.coordinationRole === undefined ? {} : { role: info.coordinationRole }),
    ...(thread === undefined
      ? {}
      : {
          thread: {
            title: thread.title,
            statusLabel: THREAD_STATUS_LABEL[thread.status],
            tone: threadTone(thread.status),
            canStop: STOPPABLE_THREAD.has(thread.status) && !pendingThreads.has(thread.threadId),
          },
        }),
    menuOpen: headerMenuOpen,
    renaming: headerRenaming,
    pendingDelete: headerPendingDelete,
    // A draft draws no header: see the model. The pane is the only holder of
    // that answer — the lane list cannot tell a fresh session from an empty one.
    hasConversation: hasSessionContent(activePane()),
  }))
  const empty = canvasIsEmpty({ hadPane, hasActivePane: activePane() !== undefined })
  noSessionView.set(empty)
  composer.setLocked(composerLockReason({ empty, threadFinished: thread !== undefined && threadFinished(thread.status) }))
}

function closeHeaderMenu(): void {
  // Idempotent, the 5f rule: a `focusout` fires whether or not a menu is open,
  // and an unconditional repaint here would run on every click in the header.
  if (!headerMenuOpen && headerPendingDelete === undefined) return
  headerMenuOpen = false
  headerPendingDelete = undefined
  renderCanvasHeader()
}

function runHeaderMenuItem(id: CanvasHeaderMenuItem['id']): void {
  const lane = activeLaneInfo()
  if (!lane) return
  switch (id) {
    case 'rename':
      headerMenuOpen = false
      headerRenaming = true
      renderCanvasHeader()
      return
    case 'delete':
      headerPendingDelete = lane.sessionId
      renderCanvasHeader()
      return
    case 'cancel-delete':
      headerPendingDelete = undefined
      renderCanvasHeader()
      return
    case 'confirm-delete':
      headerMenuOpen = false
      headerPendingDelete = undefined
      renderCanvasHeader()
      // The same path the sidebar's confirmation takes, so a delete is one
      // choreography however it was asked for.
      void deleteSession(lane.projectRoot, lane.sessionId, 'header')
      return
  }
}

const canvasHeader = createCanvasHeaderView(required('canvas-header'), {
  onToggleMenu: () => {
    headerMenuOpen = !headerMenuOpen
    if (!headerMenuOpen) headerPendingDelete = undefined
    renderCanvasHeader()
  },
  onCloseMenu: () => closeHeaderMenu(),
  onMenuItem: (id) => runHeaderMenuItem(id),
  onRename: (title) => {
    const lane = activeLaneInfo()
    headerRenaming = false
    renderCanvasHeader()
    if (!lane) return
    void shellClient
      .renameSession(lane.projectRoot, lane.sessionId, title)
      // The lanes broadcast that follows is what repaints the title, here and in
      // the sidebar; nothing is written locally in the meantime.
      .catch((error) => reportError({ action: '重命名会话' }, error))
  },
  onCancelRename: () => {
    if (!headerRenaming) return
    headerRenaming = false
    renderCanvasHeader()
    composer.focus()
  },
  onOpenLocation: () => {
    const lane = activeLaneInfo()
    if (!lane) return
    void shellClient
      .openInEditor(lane.projectRoot)
      .catch((error) => reportError(OPEN_IN_EDITOR, error))
  },
  onBackToCoordinator: () => {
    const lane = activeLaneInfo()
    if (!lane) return
    void shellClient.openCoordinator(lane.projectRoot).catch((error) => reportError(OPEN_COORDINATOR, error))
  },
  onStopThread: () => {
    const lane = activeLaneInfo()
    const thread = activeThread()
    if (lane && thread) runThreadCommand(lane.projectRoot, thread.threadId, 'stop')
  },
})

// --- the projects page ---------------------------------------------------------

/**
 * Fills the canvas with one card per coordination project. Unlike settings the
 * sidebar stays up, and any lane activation ends it — the same choke point.
 */
type CanvasPage = 'projects' | 'scheduled'
let canvasPage: CanvasPage | undefined
const scheduledNode = required('scheduled')
const scheduledPage = createScheduledPage(scheduledNode, shellClient, {
  activeRoot: () => activeLaneInfo()?.projectRoot,
  open: (projectRoot, sessionId) => runSidebarIntent({ kind: 'open', projectRoot, sessionId }),
  waiting: id => [...paneSessions.values()].some(pane => pane.client.getSession()?.id === id && pane.shellState().hasOverlay),
  error: error => reportError({ action: '定时任务' }, error),
})
let projectsError: string | undefined
const projectsNode = required('projects')
projectsNode.tabIndex = -1
const projectsPage = createProjectsPageView(projectsNode, {
  onOpen: (projectRoot) => {
    projectsError = undefined
    void shellClient.openCoordinator(projectRoot).catch((error) => reportError(OPEN_COORDINATOR, error))
  },
  onNew: () => {
    projectsError = undefined
    void shellClient.newCoordinatorProject().catch((error) => reportError({ action: '新建项目', place: 'projects-page' }, error))
  },
})

function renderCanvasPage(): void {
  projectsNode.hidden = canvasPage !== 'projects'
  scheduledNode.hidden = canvasPage !== 'scheduled'
  canvas.classList.toggle('projects-open', !!canvasPage)
  document.body.classList.toggle('projects-open', !!canvasPage)
  if (canvasPage === 'projects') {
    const canCreate = !(activePane()?.shellState().hasOverlay ?? false)
    projectsPage.render(projectCards(projects, coordinationByRoot, removingProjects, Date.now()), projectsError, canCreate)
  }
}

function togglePage(page: CanvasPage): void {
  if (canvasPage === page) return leavePage()
  if (canvasPage === 'scheduled') scheduledPage.close()
  leaveSettings()
  closeAllDismissables()
  canvasPage = page
  projectsError = undefined
  renderSidebar()
  renderBrowser()
  if (page === 'scheduled') return scheduledPage.open()
  // Into the page: the composer behind it is hidden, and Escape must reach the page.
  const first = projectsNode.querySelector<HTMLElement>('.project-card, .projects-new')
  ;(first ?? projectsNode).focus()
}

function leavePage(): void {
  if (!canvasPage) return
  if (canvasPage === 'scheduled') scheduledPage.close()
  canvasPage = undefined
  renderSidebar()
  renderBrowser()
  composer.focus()
  revealCoveredOverlay()
}

// --- settings ---------------------------------------------------------------

/**
 * The settings screen. Window-level, like the sidebar — one instance, not one
 * per pane, because there is one `ConfigService` per *project* and the screen
 * can be pointed at a project none of the open lanes belong to.
 */
let settingsState = createSettingsState()
let modelSetupOpened = false
// Seed the model with the persisted theme so the appearance picker shows it.
settingsState = { ...settingsState, themePref: themePreference }

const usageDashboardView = createUsageDashboardView(() => shellClient.usageDashboard(), action => shellClient.usagePricing(action))
shellClient.onPricingChanged = () => {
  if (settingsState.open && settingsState.category === 'usage') void usageDashboardView.refresh()
}

const settingsView_ = createSettingsView(
  required('settings'),
  (intent) => runSettingsIntent(intent),
  (chord) => {
    const intent = settingsKeyToIntent(chord, settingsState)
    if (intent.kind === 'none') return false
    runSettingsIntent(intent)
    return true
  },
  usageDashboardView.element,
)

function renderSettings(): void {
  // A native view is not in the document and would paint over the modal's scrim.
  renderBrowser()
  settingsView_.render(settingsView(settingsState))
}

/** Once per window, including panes that finish their hello after activation. */
function openModelSetupIfNeeded(): void {
  if (modelSetupOpened || activePane()?.client.getRuntimeSnapshot()?.status !== 'needs_configuration') return
  modelSetupOpened = true
  if (!settingsState.open) runSettingsIntent({ kind: 'open', category: 'provider', setup: true })
}

/**
 * Leaves the settings screen, if it is up.
 *
 * Called from every path that puts a *conversation* on screen, which is what
 * makes "new session" outrank the screen the user happens to be on: settings is
 * a place you go, never a place a session opens behind. Idempotent, so the
 * activation path can call it unconditionally.
 */
function leaveSettings(): void {
  if (!settingsState.open) return
  runSettingsIntent({ kind: 'close' })
}

async function refreshComputerPermissions() {
  if (platform !== 'darwin' || !settingsState.open || settingsState.category !== 'permissions' || settingsState.snapshot?.permissionsScope !== 'personal') return
  try {
    const macOSPermissions = await shellClient.computerPermissions()
    settingsState = { ...settingsState, macOSPermissions }
    renderSettings()
  } catch (error) { reportError({ action: '读取桌面控制权限' }, error) }
}
window.addEventListener('focus', () => void refreshComputerPermissions())

function runSettingsIntent(intent: SettingsIntent): void {
  if (intent.kind === 'computer-permission') {
    void shellClient.openComputerPermission(intent.target, intent.prompt).catch(error => reportError({ action: '打开系统设置' }, error))
    return
  }
  const wasOpen = settingsState.open
  const outcome = applySettingsIntent(settingsState, intent)
  settingsState = outcome.state
  // The modal covers the window: a menu left open behind it would
  // swallow the first press made on the screen.
  if (!wasOpen && settingsState.open) closeAllDismissables()
  renderSettings()
  if (wasOpen && !settingsState.open) {
    composer.focus()
    revealCoveredOverlay()
  }
  if (outcome.themePreference) {
    themePreference = outcome.themePreference
    localStorage.setItem(THEME_STORAGE_KEY, themePreference)
    applyResolvedTheme(themePreference)
  }
  if (outcome.load) void loadSettingsNow()
  else if (intent.kind === 'select-category' || intent.kind === 'open') void refreshComputerPermissions()
  if (settingsState.open && settingsState.category === 'usage' && (!wasOpen || intent.kind === 'select-category' || intent.kind === 'open')) {
    void usageDashboardView.enter()
  }
  if (outcome.probe) void runProbeNow(outcome.probe)
  if (outcome.refreshQuota) void refreshCodexQuota(outcome.refreshQuota)
  if (intent.kind === 'select-category' || intent.kind === 'edit-endpoint' || intent.kind === 'chatgpt-oauth-result'
    || (intent.kind === 'draft-field' && (intent.field === 'authMode' || intent.field === 'accountId'))) {
    refreshVisibleQuotas()
  }
  if (outcome.oauthAction) void runOAuthActionNow(outcome.oauthAction)
  if (outcome.skillAction) void runSkillAction(outcome.skillAction)
  // The pending batch, not the raw changes: the rows are already drawn as though
  // they landed, and `runSettingsChanges` retires them by id as the replies come.
  if (outcome.pending) void runSettingsChangesNow(outcome.pending)
}

async function runProbeNow({ seq, ...request }: SettingsProbeRequest): Promise<void> {
  let result: WireShellProbeEndpointResult
  try {
    const projectRoot = settingsState.projectRoot
    if (projectRoot === undefined) throw new Error('没有打开的项目')
    result = await shellClient.probeEndpoint({ projectRoot, ...request })
  } catch (error) {
    result = { ok: false, reason: 'other', detail: error instanceof Error ? error.message : String(error) }
  }
  runSettingsIntent({ kind: 'probe-result', seq, result })
}

// A cancelled login can reply after the user has started a different one.
let oauthRequest = 0
async function runOAuthActionNow(action: SettingsOAuthAction): Promise<void> {
  const request = ++oauthRequest
  if (action.kind === 'cancel') {
    await shellClient.cancelChatGptOAuth().catch(error => reportError({ action: '取消 ChatGPT 登录' }, error))
    return
  }
  const operation = action.kind === 'start' ? 'login' : 'disconnect'
  try {
    const result = action.kind === 'start'
      ? await shellClient.startChatGptOAuth(action.accountId)
      : await shellClient.disconnectChatGptOAuth(action.accountId)
    if (request !== oauthRequest) return
    runSettingsIntent({ kind: 'chatgpt-oauth-result', action: operation, result })
    if (operation === 'disconnect') {
      toastHost.push('info', '已在本机断开该 ChatGPT 账号。如需彻底撤销授权，请前往 ChatGPT 设置移除。')
    }
  } catch (error) {
    if (request !== oauthRequest) return
    runSettingsIntent({
      kind: 'chatgpt-oauth-result',
      action: operation,
      result: { error: error instanceof Error ? error.message : String(error) },
    })
  }
}

function refreshVisibleQuotas(): void {
  for (const id of codexQuotaTargets(settingsState, Date.now())) void refreshCodexQuota(id)
}

async function refreshCodexQuota(accountId: string): Promise<void> {
  if (settingsState.quotaRequests?.get(accountId) === 'loading') return
  settingsState = withCodexQuota(settingsState, accountId, 'loading')
  renderSettings()
  try {
    const quota = await shellClient.refreshCodexQuota(accountId)
    settingsState = withCodexQuota(settingsState, accountId, quota)
  } catch {
    settingsState = withCodexQuota(settingsState, accountId, 'failed')
  }
  renderSettings()
}

async function loadSettingsNow(): Promise<void> {
  settingsState = await loadSettings(shellClient, settingsState, () => settingsState)
  refreshVisibleQuotas()
  void refreshComputerPermissions()
  if (settingsState.snapshot) setModelNames(settingsState.snapshot.models)
  renderSettings()
}

const SKILL_ACTION_LABELS: Readonly<Record<SkillFileAction['kind'], string>> = {
  open: '打开技能文件',
  reveal: '在文件夹中显示技能',
  copy: '复制技能内容',
  preview: '读取技能内容',
}

/**
 * A skill dialog's file actions. The copy reads the whole `SKILL.md` first —
 * the snapshot carries only a preview — and says so in a toast, because a copy
 * that worked looks exactly like a button that did nothing.
 */
async function runSkillAction(action: SkillFileAction): Promise<void> {
  const projectRoot = settingsState.projectRoot
  if (projectRoot === undefined) return
  try {
    if (action.kind === 'preview') {
      const { raw } = await shellClient.readSkill(projectRoot, action.name, action.skillsScope)
      runSettingsIntent({ kind: 'skill-preview-result', projectRoot, name: action.name, skillsScope: action.skillsScope, result: { raw } })
      return
    }
    if (action.kind === 'copy') {
      const { raw } = await shellClient.readSkill(projectRoot, action.name, action.skillsScope)
      if (!(await copyText(raw))) throw new Error('系统剪贴板不可用。')
      toastHost.push('info', `已复制 ${action.name} 的 SKILL.md`)
      return
    }
    if (action.kind === 'open') await shellClient.openSkill(projectRoot, action.name, action.skillsScope)
    else await shellClient.revealSkill(projectRoot, action.name, action.skillsScope)
  } catch (error) {
    if (action.kind === 'preview') {
      runSettingsIntent({ kind: 'skill-preview-result', projectRoot, name: action.name, skillsScope: action.skillsScope, result: { error: error instanceof Error ? error.message : String(error) } })
      return
    }
    reportError({ action: SKILL_ACTION_LABELS[action.kind] }, error)
  }
}

/** Changes that add or remove skill slash commands, so the panes' cached completion list is stale. */
function changesCommandSet(changes: readonly SettingsChange[]): boolean {
  return changes.some(
    (change) =>
      change.kind === 'set-skill-enabled'
      || change.kind === 'reload-skills'
      || change.kind === 'import-skill'
      // A skill that was uninstalled takes its slash command with it, the same
      // edge an import adds one.
      || change.kind === 'remove-skill',
  )
}

async function runSettingsChangesNow(batch: readonly PendingMutation[]): Promise<void> {
  const projectRoot = settingsState.projectRoot
  const changes = batch.map((entry) => entry.change)
  settingsState = await runSettingsChanges(shellClient, settingsState, batch, () => settingsState)
  if (settingsState.snapshot) setModelNames(settingsState.snapshot.models)
  renderSettings()
  // The host rebuilt the runtimes, but the composer's completion list is the
  // renderer's own cache, refreshed only after a slash command runs.
  if (changesCommandSet(changes)) {
    for (const pane of paneSessions.values()) {
      if (pane.ownProjectRoot === projectRoot) pane.refreshCommands()
    }
  }
  // A provider edit can move the model every open lane runs on, and the status
  // bar reads it off the pane's own snapshot — which the host has already
  // re-posted from `refreshAfterConfigChange`. Nothing to pull here; the
  // sidebar is repainted only because the project list may have moved.
  renderSidebar()
  // Coordination settings (quiet / auto-resolve days) move effective statuses.
  pullCoordination()
}

/**
 * The title bar's menus, which only ever re-enter the app through intents that
 * already existed — the rule `model/titleBar.ts` states.
 */
function runTitleBarAction(action: TitleBarAction): void {
  switch (action) {
    case 'new-session':
      runSidebarIntent(newSessionIntent(buildSidebarView(currentSidebarState()).activeProjectRoot))
      return
    case 'open-project':
      runSidebarIntent({ kind: 'open-project' })
      return
    case 'open-settings':
      runSidebarIntent({ kind: 'open-settings' })
      return
    case 'toggle-sidebar':
      runSidebarIntent({ kind: 'toggle-collapse' })
      return
    case 'toggle-tasks':
      toggleSide('tasks')
      return
    case 'toggle-threads':
      toggleSide('threads')
      return
    case 'toggle-changes':
      toggleSide('changes')
      return
    case 'toggle-sidechat':
      toggleSide('sidechat')
      return
    case 'toggle-files':
      toggleSide('files')
      return
    case 'toggle-browser':
      toggleSide('browser')
      return
    case 'toggle-help':
      // Opening the chord panel means showing the sidebar it lives in.
      if (collapsed) runSidebarIntent({ kind: 'toggle-collapse' })
      if (!helpOpen) runSidebarIntent({ kind: 'toggle-help' })
      return
    default:
      assertNeverIntent(action)
  }
}

// --- the browser panel ----------------------------------------------------------

/**
 * The panel's width per mode, stored and applied like the rail's: a custom
 * property the stylesheet reads, never an inline `width`. `undefined` leaves the
 * stylesheet's default in force.
 */
function applySideWidth(mode: SideMode, px: number | undefined): void {
  // An empty value removes the declaration (CSSOM `setProperty`).
  document.documentElement.style.setProperty(SIDE_WIDTH_VARIABLES[mode], px === undefined ? '' : `${clampSideWidth(px)}px`)
}
for (const mode of ['tasks', 'threads', 'changes', 'files', 'sidechat', 'browser'] as const) {
  applySideWidth(mode, parseSideWidth(localStorage.getItem(SIDE_WIDTH_STORAGE_KEYS[mode])))
}

/**
 * The lanes whose panel is up. State rather than a derivation from "this lane
 * has tabs", because it has to be possible to *close* a panel whose lane still
 * has tabs — a derived flag would spring straight back open.
 */
const panelOpenLanes = new Set<string>()
// Temporary chats belong to one live session, even in a coordination project.
const chatPages = new WeakSet<ReturnType<typeof createSidechatView>>()
/** The page an ordinary session's panel shows while it is open. */
let sideMode: SideMode = 'tasks'
/** A coordinator or thread session ignores `panelOpenLanes`: its switch is remembered per project. */
let panelClosed = parsePanelClosed(localStorage.getItem(PANEL_CLOSED_STORAGE_KEY))
/** The page a coordination session has up, kept apart from the ordinary session's `sideMode`. */
let coordMode: SideMode = 'threads'
/** Per-project section choices relative to their default folds. */
let sectionsCollapsed = parseSectionsCollapsed(localStorage.getItem(SECTIONS_COLLAPSED_STORAGE_KEY))

function coordinated(): boolean {
  return activeLaneInfo()?.coordinationRole !== undefined
}

function sidePanelInput(): SidePanelInput {
  const root = activeLaneInfo()?.projectRoot
  const pane = activePane()
  const isCoordinated = coordinated()
  const chat = activeSidechat()
  const groups = backgroundTasks.visibleGroups(activeLaneInfo()?.sessionId ?? '', backgroundTaskGroups(pane?.client.getBackgroundTasks() ?? [], pane?.subagents() ?? []))
  return {
    coordinated: isCoordinated,
    laneOpen: activeLane !== undefined && panelOpenLanes.has(activeLane),
    mode: chat && chatPages.has(chat) ? 'sidechat' : isCoordinated ? coordMode : sideMode,
    panelClosed: root !== undefined && panelClosed.has(root),
    has: {
      plan: pane?.plan() !== undefined,
      running: groups.running.length > 0,
      finished: groups.finished.length > 0,
    },
  }
}

function setMode(mode: SideMode): void {
  const chat = activeSidechat()
  if (mode === 'sidechat') {
    if (chat) chatPages.add(chat)
    return
  }
  if (chat) chatPages.delete(chat)
  if (coordinated()) coordMode = mode
  else sideMode = mode
}

/** Drops a sub-agent selection the session on screen has nothing behind. */
function pruneSidePanel(): void {
  const entries = activePane()?.subagents() ?? []
  selectedSubagent = keepSelectedSubagent(selectedSubagent, entries.map((entry) => entry.id))
}

function browserPanelShown(): boolean {
  const { open, mode } = sidePanelView(sidePanelInput())
  return open && mode === 'browser'
}

/** Opens or collapses the panel: per project in a coordination session, per lane elsewhere. */
function setPanelOpen(open: boolean): void {
  const root = activeLaneInfo()?.projectRoot
  if (coordinated() && root !== undefined) {
    const next = new Set(panelClosed)
    if (open) next.delete(root)
    else next.add(root)
    panelClosed = next
    try {
      localStorage.setItem(PANEL_CLOSED_STORAGE_KEY, serializePanelClosed(next))
    } catch {
      // Storage full or blocked: the choice still holds for this window.
    }
  } else if (activeLane !== undefined) {
    if (open) panelOpenLanes.add(activeLane)
    else panelOpenLanes.delete(activeLane)
  }
}

function setSectionCollapsed(section: SideSection, fold: boolean): void {
  const root = activeLaneInfo()?.projectRoot
  if (root === undefined || isSectionCollapsed(sectionsCollapsed, root, section) === fold) return
  sectionsCollapsed = withSectionCollapsed(sectionsCollapsed, root, section, fold)
  try {
    localStorage.setItem(SECTIONS_COLLAPSED_STORAGE_KEY, serializeSectionsCollapsed(sectionsCollapsed))
  } catch {
    // Storage full or blocked: the choice still holds for this window.
  }
}

/** The file an edited-files card asked the 改动 page to scroll to; `seq` moves on every ask. */
let changesFocus: { path: string | undefined; seq: number } = { path: undefined, seq: 0 }

function viewEdits(lane: string, edits: TurnEdits, path: string | undefined): void {
  if (lane !== activeLane) return
  changesFocus = { path: path ?? edits.files[0]?.path, seq: changesFocus.seq + 1 }
  showSideTab('changes')
}

/** The sub-agent on its own page in the panel; `undefined` is the list. */
let selectedSubagent: string | undefined
/** Which tab each lane last had on screen, so switching back restores it. */
const browserActiveTab = new Map<string, string>()

/** The browser panel's own banner shrinks the native view, so its failures are toasts. */
function noteBrowserError(error: unknown): void {
  reportError({ action: '浏览器操作' }, error)
}

const browserPanel = createBrowserPanelView(browserPanelNodes(), {
  onSelectTab: (tabId) => {
    if (activeLane !== undefined) browserActiveTab.set(activeLane, tabId)
    renderBrowser()
  },
  onCloseTab: (tabId) => void shellClient.browserCloseTab(tabId).catch(noteBrowserError),
  onNewTab: () => {
    if (activeLane !== undefined) createPanelTab(activeLane)
  },
  onNavigate: (tabId, url) => void shellClient.browserNavigate(tabId, url).catch(noteBrowserError),
  onBack: (tabId) => void shellClient.browserGoBack(tabId).catch(noteBrowserError),
  onForward: (tabId) => void shellClient.browserGoForward(tabId).catch(noteBrowserError),
  onReload: (tabId) => void shellClient.browserReload(tabId).catch(noteBrowserError),
  onTakeOver: (tabId) => void shellClient.browserTakeOver(tabId).catch(noteBrowserError),
  onRelease: (tabId) => void shellClient.browserRelease(tabId).catch(noteBrowserError),
  // Fire-and-forget by construction — see `ShellClient.browserSetBounds`.
  onBounds: (tabId, rect, visible) => shellClient.browserSetBounds(tabId, rect, visible),
})

function renderBrowser(): void {
  const tabs = shellClient.getBrowserTabs()
  const lane = activeLane
  const activeTabId = resolveActiveTab(
    tabs,
    lane,
    lane === undefined ? undefined : browserActiveTab.get(lane),
  )
  if (lane !== undefined && activeTabId !== undefined) browserActiveTab.set(lane, activeTabId)
  browserPanel.render({
    tabs,
    lane,
    activeTabId,
    open: browserPanelShown(),
    // The settings screen and the image viewer own the window; a page painted
    // beside them would be the one thing on screen they do not cover.
    occluded: settingsState.open || !!canvasPage || imageViewerOpen,
    nativeOccluded: computerPopoverOpen && browserMaximized,
  })
  renderSubagents()
}

// --- the side panel's other half: sub-agents -----------------------------------

const sidePanel = required('browser-panel')
const sideClose = required('side-close')
sideClose.appendChild(icon('close'))
sideClose.addEventListener('click', closeSidePanel)
function closeSidePanel(): void {
  browserMaximized = false
  setPanelOpen(false)
  renderSidebar()
  renderBrowser()
}
/** 放大: the browser covers the canvas. Window-wide, and dropped when the panel closes. */
let browserMaximized = false
const browserMaximize = required('browser-maximize')
browserMaximize.addEventListener('click', () => {
  browserMaximized = !browserMaximized
  renderSubagents()
  browserPanel.measure()
})
const sideResizer = required('browser-resizer')
const subagentHost = required('subagent-view')
const subagentPanel = createSubagentPanelView(subagentHost, {
  onSelect: (id) => {
    selectedSubagent = id
    renderSubagents()
  },
  loadTranscript: async (agentId) => (await activePane()?.client.getSubagentTranscript(agentId))?.records ?? [],
  onOpenPath: (path, line) => {
    if (activeLane !== undefined) openInEditor(activeLane, path, line)
  },
  onError: (message) => toastHost.push('error', message),
})
const planPanel = createPlanPanelView(required('plan-view'))
const changesHost = required('changes-view')
const changesPanel = createChangesPanelView(changesHost, {
  onOpenPath: (path) => {
    if (activeLane !== undefined) openInEditor(activeLane, path, undefined)
  },
})
const backgroundTasks = createBackgroundTasksView({ running: required('running-tasks-view'), finished: required('finished-tasks-view') }, {
  loadOutput: async (taskId) => (await activePane()?.client.peekTaskOutput(taskId, COMMAND_OUTPUT_BYTES)) ?? '',
  onSelectAgent: (id) => openSubagent(id),
  onStop: (row) => {
    const client = activePane()?.client
    const taskId = row.kind === 'shell' ? row.id : client?.getBackgroundTasks().find((task) => task.toolUseId === row.id && task.status === 'running')?.id
    if (taskId !== undefined) void client?.killTask(taskId).catch((error) => reportError({ action: '停止任务' }, error))
  },
  onClearFinished: () => renderSubagents(),
})
backgroundTasks.clearButton.hidden = true
required('side-actions').insertBefore(backgroundTasks.clearButton, browserMaximize)
const threadsPage = required('threads-page')
const threadView = required('thread-view')
const threadPanel = createThreadPanelView(threadView, (intent) => runThreadPanelIntent(intent))
const threadDetailHost = required('thread-detail-view')
const threadDetail = createThreadDetailView(threadDetailHost, {
  onBack: () => {
    viewedThread = undefined
    renderSubagents()
  },
  onOpen: (sessionId) => {
    const root = activeLaneInfo()?.projectRoot
    if (root !== undefined) openSessionById(root, sessionId)
  },
  onStop: (threadId) => {
    const root = activeLaneInfo()?.projectRoot
    if (root !== undefined) runThreadCommand(root, threadId, 'stop')
  },
  loadTranscript: (threadId, since) => viewedThread === undefined ? Promise.reject(new Error('没有打开的线程')) : shellClient.threadTranscript(viewedThread.projectRoot, threadId, since),
  onOpenPath: (path, line) => {
    if (activeLane !== undefined) openInEditor(activeLane, path, line)
  },
  onError: (message) => toastHost.push('error', message),
})
/** The thread on its own page in the 线程 page; `undefined` is the list. */
let viewedThread: ThreadSelection | undefined
/** Why the page the user was on went back to the list; gone after a few seconds. */
let threadNotice: { readonly text: string; readonly tone?: 'error' } | undefined
let threadNoticeTimer: ReturnType<typeof setTimeout> | undefined

interface SectionNode { section: HTMLElement; head: HTMLElement; title: HTMLElement; count: HTMLElement; body: HTMLElement }
const sectionNodes: Record<SideSection, SectionNode> = {
  plan: sectionNode('plan'),
  running: sectionNode('running'),
  finished: sectionNode('finished'),
}
const sideSections = required('side-sections')
const tasksHead = required('tasks-head')
const tasksEmpty = required('tasks-empty')
/** The tail of a command's output the task list shows. */
const COMMAND_OUTPUT_BYTES = 16_000
const overviewHead = required('overview-head')
const overviewSummary = required('overview-summary')
const overviewStopAll = button('overview-stop-all', '全部停止', '停止所有运行中的线程', () => {
  const root = activeLaneInfo()?.projectRoot
  if (root !== undefined) void shellClient.stopAllCoordination(root).catch((error) => reportError({ action: '停止全部线程', place: 'thread-panel' }, error))
})
required('overview-summary-row').appendChild(overviewStopAll)

function sectionNode(id: SideSection): SectionNode {
  const section = required(`side-section-${id}`)
  const head = required(`side-section-${id}-head`)
  const title = el('span', 'side-section-title')
  const count = el('span', 'side-section-count')
  replace(head, title, count, icon('chevron-down'))
  head.addEventListener('click', () => {
    setSectionCollapsed(id, head.getAttribute('aria-expanded') === 'true')
    renderSubagents()
  })
  return { section, head, title, count, body: required(`side-section-${id}-body`) }
}

/** A line above the thread list, gone after a few seconds (an error's stays longer). */
function armThreadNotice(text: string, tone?: 'error'): void {
  threadNotice = tone === undefined ? { text } : { text, tone }
  clearTimeout(threadNoticeTimer)
  threadNoticeTimer = setTimeout(() => {
    threadNotice = undefined
    renderSubagents()
  }, tone === 'error' ? TOAST_LIFETIME_MS.error : 4000)
}

function showThreadNotice(text: string, tone?: 'error'): void {
  armThreadNotice(text, tone)
  renderSubagents()
}

function renderSubagents(): void {
  const input = sidePanelInput()
  const view = sidePanelView(input)
  const visible = view.open && !canvasPage
  show(sidePanel, visible)
  show(sideResizer, visible)
  for (const mode of ['tasks', 'threads', 'changes', 'files', 'sidechat'] as const) sidePanel.classList.toggle(mode, view.mode === mode)
  activeSidechat()?.activate(visible && view.mode === 'sidechat')
  show(sideClose, visible)
  const onBrowser = visible && view.mode === 'browser'
  const onFiles = visible && view.mode === 'files' && !settingsState.open && !imageViewerOpen
  filesPanel.retain(new Set(shellClient.getLanes().map((lane) => lane.sessionId)))
  const filePane = activePane()
  const fileSession = filePane?.client.getSession()
  const source = filePane && fileSession ? { client: filePane.client, sessionId: fileSession.id } : undefined
  filesPanel.setSource(source)
  show(required('files-view'), onFiles)
  filesPanel.render(onFiles && source ? { ...source, editors: editorPicker, label: activeLaneInfo()?.projectName ?? '工作目录' } : undefined)
  show(browserMaximize, onBrowser || onFiles)
  document.body.classList.toggle('browser-maximized', (onBrowser || onFiles) && browserMaximized)
  renderComputerPip()
  const maximizeLabel = browserMaximized ? '还原' : '放大'
  if (browserMaximize.title !== maximizeLabel) {
    browserMaximize.title = maximizeLabel
    browserMaximize.setAttribute('aria-label', maximizeLabel)
    replace(browserMaximize, icon(browserMaximized ? 'minimize' : 'maximize'))
  }
  const pane = activePane()
  const root = activeLaneInfo()?.projectRoot
  const onChanges = visible && view.mode === 'changes'
  show(changesHost, onChanges)
  changesPanel.render(onChanges ? { edits: pane?.edits(), root, focus: changesFocus.path, focusSeq: changesFocus.seq } : undefined)

  const onTasks = visible && view.mode === 'tasks'
  const entries = onTasks ? pane?.subagents() ?? [] : []
  const tasks = onTasks ? pane?.client.getBackgroundTasks() ?? [] : []
  const groups = backgroundTasks.visibleGroups(activeLaneInfo()?.sessionId ?? '', backgroundTaskGroups(tasks, entries))
  const selected = entries.find((entry) => entry.id === selectedSubagent)
  const onAgentPage = onTasks && selected !== undefined
  show(tasksHead, onTasks && !onAgentPage)
  show(backgroundTasks.clearButton, onTasks && !onAgentPage)
  show(sideSections, onTasks)
  show(tasksEmpty, onTasks && !onAgentPage && view.sections.length === 0)
  const folded = new Set(SIDE_SECTIONS.filter((id) => isSectionCollapsed(sectionsCollapsed, root, id)))
  const titles: Record<SideSection, string> = { plan: '计划', running: '运行中', finished: '已完成' }
  const counts: Record<SideSection, string> = {
    plan: '',
    running: String(groups.running.length),
    finished: String(groups.finished.length),
  }
  for (const id of SIDE_SECTIONS) {
    const node = sectionNodes[id]
    const open = !folded.has(id)
    show(node.section, onTasks && !onAgentPage && view.sections.includes(id))
    node.head.setAttribute('aria-expanded', String(open))
    node.title.textContent = titles[id]
    node.count.textContent = counts[id]
    show(node.body, open)
  }
  const bodyOpen = (id: SideSection): boolean => onTasks && !onAgentPage && view.sections.includes(id) && !folded.has(id)
  if (bodyOpen('plan')) planPanel.render(pane?.plan())
  backgroundTasks.render(onTasks && !onAgentPage ? {
    sessionId: activeLaneInfo()?.sessionId ?? '',
    groups,
    open: new Set((['running', 'finished'] as const).filter(bodyOpen)),
  } : undefined)
  show(subagentHost, onAgentPage)
  if (onAgentPage) subagentPanel.render({ entries, selected: selectedSubagent })
  subagentPanel.setVisible(onAgentPage)

  const onThreads = visible && view.mode === 'threads'
  const coordination = activeCoordination()
  show(threadsPage, onThreads)
  const page = onThreads ? threadPage(viewedThread, coordination, pendingThreads) : undefined
  const detail = page?.kind === 'detail' ? page : undefined
  // The head stands over the list; a thread's own page needs the height.
  const head = onThreads && detail === undefined ? threadsHeadView(threadStripView(coordinated(), coordination)) : undefined
  show(overviewHead, head !== undefined)
  if (head !== undefined) {
    overviewSummary.textContent = head.summary
    overviewStopAll.disabled = !head.canStopAll
  }
  if (page?.kind === 'list' && page.clear) {
    viewedThread = undefined
    if (page.notice !== undefined) {
      armThreadNotice(page.notice)
    }
  }
  threadListShown = onThreads && detail === undefined
  show(threadView, threadListShown)
  show(threadDetailHost, onThreads && detail !== undefined)
  threadDetail.render(onThreads ? detail : undefined)
  if (!threadListShown) {
    threadMenu = undefined
    threadPanel.closeMenu()
  }
  if (threadListShown) {
    markThreadsSeen(coordination)
    threadPanel.render(threadPanelView({
      state: coordination,
      now: Date.now(),
      activeSessionId: activeLaneInfo()?.sessionId,
      toggled: threadGroupsToggled,
      pending: pendingThreads,
      seen: threadSeen,
      menuThreadId: threadMenu,
      ...(threadNotice === undefined ? {} : { notice: threadNotice.text, ...(threadNotice.tone === undefined ? {} : { noticeTone: threadNotice.tone }) }),
    }))
  }
  pane?.setSelectedSubagent(onAgentPage ? selectedSubagent : undefined)
}

/**
 * Raise the panel onto a page. A section of the task page named here is
 * unfolded, so the thing the user asked to see is not behind a closed head.
 */
function showSideTab(target: SideMode | SideSection): void {
  const isSection = (SIDE_SECTIONS as readonly string[]).includes(target)
  if (isSection) {
    selectedSubagent = undefined
    setSectionCollapsed(target as SideSection, false)
  }
  setPanelOpen(true)
  setMode(isSection ? 'tasks' : target as SideMode)
  // The title bar's buttons draw which page is up.
  renderSidebar()
  // Opening onto nothing would be a blank panel, so the browser's first showing mints a tab.
  if (target === 'browser' && activeLane !== undefined && tabsForLane(shellClient.getBrowserTabs(), activeLane).length === 0) {
    createPanelTab(activeLane)
  }
  renderBrowser()
}

/** A title bar button: its page, or the panel closed when that page is already up. */
function toggleSide(mode: SideMode): void {
  const view = sidePanelView(sidePanelInput())
  if (view.open && view.mode === mode) {
    setPanelOpen(false)
    renderSidebar()
    renderBrowser()
    return
  }
  if (mode === 'sidechat') activeSidechat()?.open()
  else showSideTab(mode)
}

function openSubagent(id: string): void {
  selectedSubagent = id
  showSideTab('tasks')
}

/**
 * Every tab the host has announced, so an arrival can be told from a change.
 *
 * Across every lane, not just the active one: a tab that first appears on a
 * background lane is not new any more when that lane is activated, and raising
 * the panel then would be the agent calling from a conversation the user has
 * already left.
 */
let knownBrowserTabs: ReadonlySet<string> = new Set()

/**
 * The user is talking to the agent again, so the browser goes back to it.
 *
 * Quiet on failure, unlike the button: this rides every send, the tab may have
 * closed under it, and a message the user sent is not the place to report that.
 */
function releaseTakenOverTabs(lane: string): void {
  for (const tab of tabsForLane(shellClient.getBrowserTabs(), lane)) {
    if (tab.takenOver === true) void shellClient.browserRelease(tab.tabId).catch(() => {})
  }
}

/** Panel-minted tabs whose create has not answered yet. */
let mintingTabs = 0

/**
 * A tab the user asked the panel for. Its arrival must not count as the agent
 * opening a page: the broadcast can land before or after the reply, and a panel
 * closed in between would otherwise be raised again by its own tab.
 */
function createPanelTab(lane: string): void {
  mintingTabs++
  void shellClient
    .browserCreateTab(lane)
    .then(({ tabId }) => {
      knownBrowserTabs = new Set([...knownBrowserTabs, tabId])
      browserActiveTab.set(lane, tabId)
      renderBrowser()
    })
    .catch(noteBrowserError)
    .finally(() => {
      mintingTabs--
    })
}

const titleBar = createTitleBarView(
  required('titlebar'),
  (action) => runTitleBarAction(action),
  (id) => {
    titleBarMenu = id
    renderTitleBar()
  },
  required('canvas-header'),
  computerPopover.host,
)

const sidebar = createSidebarView(
  sidebarContainer,
  (intent) => runSidebarIntent(intent),
  (chord) => {
    const intent = sidebarKeyToIntent(chord, currentSidebarState())
    if (intent.kind === 'none') return false
    runSidebarIntent(intent)
    return true
  },
  bridge.platform,
)

// Settle existing work when the OS preference changes or the window hides.
// Views read the current preference for every new intent; business state and
// pending requests remain owned by each pane throughout this visual cleanup.
function syncMotion(): void {
  document.documentElement.dataset.reducedMotion = String(motionQuery.matches)
  document.documentElement.dataset.windowHidden = String(document.hidden)
  finishPresenceWithin(document)
  sidebar.finishMotion()
  permissionRequest.finishMotion()
  for (const pane of paneSessions.values()) pane.syncMotion()
  activeSidechat()?.syncMotion()
  if (motionQuery.matches || document.hidden) {
    // Changing transition-duration does not retime an already-running CSS
    // transition when its target value is unchanged. Apply the settled style
    // immediately; presence/fallback cleanup above already handled lifecycle.
    for (const animation of document.getAnimations?.() ?? []) {
      if ('transitionProperty' in animation) animation.cancel()
    }
  }
}
motionQuery.addEventListener('change', syncMotion)
document.addEventListener('visibilitychange', syncMotion)

// Relative stamps move on by the minute, or a 「刚刚」 stays up for as long as
// nothing else repaints. Only what is on screen: the active pane, and the
// projects page or thread list when one is open; a hidden window skips the tick.
const timeTicker = setInterval(() => {
  if (document.hidden) return
  activePane()?.refreshTimes()
  if (settingsState.open && settingsState.category === 'provider') renderSettings()
  if (canvasPage === 'scheduled') scheduledPage.refreshTimes()
  else if (canvasPage === 'projects') renderCanvasPage()
  else renderSubagents()
}, RELATIVE_TIME_REFRESH_MS)
// Decoded once the window is idle, so the first turn's mark grows in rather than starting as a dot.
sheetStore.prefetch()
window.addEventListener('pagehide', () => {
  motionQuery.removeEventListener('change', syncMotion)
  document.removeEventListener('visibilitychange', syncMotion)
  clearInterval(timeTicker)
  syncMotion()
  filesPanel.dispose()
  for (const pane of paneSessions.values()) pane.dispose()
})

function detectLocalEditors(): void {
  void refreshEditors().catch(error => reportError({ action: '检测编辑器' }, error))
}
window.addEventListener('focus', () => {
  filesPanel.refresh()
  detectLocalEditors()
})
shellClient.onPrepareFileQuit(() => filesPanel.guard('退出应用'))

// --- the rail's drag handle ---------------------------------------------------

/**
 * Dragging the sidebar's right edge.
 *
 * Pointer events with capture rather than document-level mouse listeners: the
 * pointer leaves the 3px handle on the first frame of any real drag, and capture
 * is what keeps the moves coming without a listener the teardown has to
 * remember. `body.resizing` is not cosmetic — `#sidebar` transitions
 * `flex-basis` for the collapse, so without it every dragged frame would chase a
 * layout curve.
 */
const sidebarResizer = required('sidebar-resizer')
let dragStartX = 0
let dragStartWidth = SIDEBAR_WIDTH_DEFAULT

sidebarResizer.addEventListener('pointerdown', (event) => {
  // Primary button only: a right-click here belongs to nothing, and starting a
  // drag on it would leave the rail following a pointer the user is not moving.
  if (event.button !== 0) return
  event.preventDefault()
  dragStartX = event.clientX
  dragStartWidth = sidebarWidth
  sidebarResizer.setPointerCapture(event.pointerId)
  document.body.classList.add('resizing')
})

sidebarResizer.addEventListener('pointermove', (event) => {
  if (!sidebarResizer.hasPointerCapture(event.pointerId)) return
  applySidebarWidth(dragStartWidth + (event.clientX - dragStartX))
})

function endSidebarDrag(event: PointerEvent): void {
  if (!sidebarResizer.hasPointerCapture(event.pointerId)) return
  sidebarResizer.releasePointerCapture(event.pointerId)
  document.body.classList.remove('resizing')
  // Written once at the end, not per frame: a drag is one decision, and
  // `localStorage` is synchronous.
  localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth))
}
sidebarResizer.addEventListener('pointerup', endSidebarDrag)
// A cancelled pointer (the window losing focus mid-drag) must not leave the body
// stuck in `resizing`, which would kill the collapse animation for good.
sidebarResizer.addEventListener('pointercancel', endSidebarDrag)

sidebarResizer.addEventListener('dblclick', () => {
  applySidebarWidth(SIDEBAR_WIDTH_DEFAULT)
  localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth))
})

// The keyboard's drag: the handle is in the tab order, and answers a slider's
// keys (`resizerKeyWidth`). Enter puts the default back, as the double-click does.
sidebarResizer.addEventListener('keydown', (event) => {
  const next = event.key === 'Enter'
    ? SIDEBAR_WIDTH_DEFAULT
    : resizerKeyWidth(event.key, event.shiftKey, sidebarWidth, { min: SIDEBAR_WIDTH_MIN, max: SIDEBAR_WIDTH_MAX, grows: 'right' })
  if (next === undefined) return
  // Stopped here: with focus on a non-editable element, the window's keymap
  // would also hand the arrows to a waiting card.
  event.preventDefault()
  event.stopPropagation()
  applySidebarWidth(next)
  localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth))
})

/**
 * The browser panel's drag handle — the rail's, mirrored.
 *
 * The sign is the whole difference: this handle is on the panel's *left* edge,
 * so dragging left (a falling `clientX`) makes the panel wider.
 */
const browserResizer = required('browser-resizer')
let browserDragStartX = 0
let browserDragStartWidth = 0
let browserDragWidth = 0
/** The mode whose width the drag writes; fixed at the press so a repaint mid-drag cannot switch it. */
let browserDragMode: SideMode = 'browser'

browserResizer.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return
  event.preventDefault()
  browserDragMode = sidePanelView(sidePanelInput()).mode
  browserDragStartX = event.clientX
  // Measured rather than remembered: the default is a share of the window, not a number.
  browserDragStartWidth = browserDragWidth = sidePanel.getBoundingClientRect().width
  browserResizer.setPointerCapture(event.pointerId)
  document.body.classList.add('resizing')
})

browserResizer.addEventListener('pointermove', (event) => {
  if (!browserResizer.hasPointerCapture(event.pointerId)) return
  browserDragWidth = clampSideWidth(browserDragStartWidth - (event.clientX - browserDragStartX))
  applySideWidth(browserDragMode, browserDragWidth)
  // The hole moved with the column. `ResizeObserver` would catch this too, but
  // only after a layout pass — measuring now is what keeps the page glued to
  // the panel instead of trailing it by a frame.
  browserPanel.measure()
})

function endBrowserDrag(event: PointerEvent): void {
  if (!browserResizer.hasPointerCapture(event.pointerId)) return
  browserResizer.releasePointerCapture(event.pointerId)
  document.body.classList.remove('resizing')
  localStorage.setItem(SIDE_WIDTH_STORAGE_KEYS[browserDragMode], String(browserDragWidth))
  markBrowserResizer()
}

/** Measured: an unset width is a share of the window, not a stored number. */
function markBrowserResizer(): void {
  markResizer(browserResizer, sidePanel.getBoundingClientRect().width, SIDE_WIDTH_MIN, SIDE_WIDTH_MAX)
}
browserResizer.addEventListener('focus', markBrowserResizer)
browserResizer.addEventListener('pointerup', endBrowserDrag)
browserResizer.addEventListener('pointercancel', endBrowserDrag)

browserResizer.addEventListener('dblclick', () => {
  const mode = sidePanelView(sidePanelInput()).mode
  applySideWidth(mode, undefined)
  browserPanel.measure()
  localStorage.removeItem(SIDE_WIDTH_STORAGE_KEYS[mode])
  markBrowserResizer()
})

browserResizer.addEventListener('keydown', (event) => {
  const mode = sidePanelView(sidePanelInput()).mode
  if (event.key === 'Enter') {
    event.preventDefault()
    event.stopPropagation()
    applySideWidth(mode, undefined)
    localStorage.removeItem(SIDE_WIDTH_STORAGE_KEYS[mode])
  } else {
    const current = sidePanel.getBoundingClientRect().width
    const next = resizerKeyWidth(event.key, event.shiftKey, current, { min: SIDE_WIDTH_MIN, max: SIDE_WIDTH_MAX, grows: 'left' })
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    const width = clampSideWidth(next)
    applySideWidth(mode, width)
    localStorage.setItem(SIDE_WIDTH_STORAGE_KEYS[mode], String(width))
  }
  browserPanel.measure()
  markBrowserResizer()
})

// --- the window's own dismissals ---------------------------------------------------

/**
 * The two popovers anchored to the composer — the `/model` and `/effort` cards
 * in `#surface`, and the slash-command completions — close on a press outside
 * the input row.
 *
 * Window-level rather than inside `composerView.ts` because both belong to a
 * *pane*: `#surface` and `#suggestions` are singletons the active pane fills, and
 * only `PaneSession` knows what closing one means. Their only exit used to be
 * Escape, which is the same gap every menu had — a card hanging over the
 * transcript that a click on the transcript does not dismiss.
 *
 * `#input-row` is the whole form, so the textarea, the chip and the send button
 * are all "inside": typing on with a completion list open is what the list is
 * for.
 *
 * Both calls are gated on the shell state rather than made unconditionally: this
 * runs on every click anywhere in the window, and `closeCompletions()` repaints
 * the suggestion list whether or not there was one.
 */
onPressOutside([form], () => {
  const pane = activePane()
  // The composer is covered by these screens, so nothing of it is on show to dismiss.
  if (!pane || settingsState.open || !!canvasPage) return false
  const state = pane.shellState()
  const hasSurface = state.hasSurface || state.hasCommandView
  if (state.completions !== 'none') pane.closeCompletions()
  if (hasSurface) pane.hideSurface()
  return state.completions !== 'none' || hasSurface
})

// --- the global key handler -------------------------------------------------------

/** What the key map sees when no pane is active: nothing is open, nothing blocks. */
const EMPTY_SHELL_STATE: ShellState = {
  hasOverlay: false,
  hasRewind: false,
  hasSurface: false,
  hasCommandView: false,
  completions: 'none',
  isStreaming: false,
  inputEmpty: true,
}

const composerInput = required<HTMLTextAreaElement>('input')

installSelectionBar({
  session: () => {
    const pane = activePane()
    return overlayVisible(coveredScene()) && !pane?.rewind && !pane?.shellState().hasOverlay
      ? pane?.client.getSession()?.id : undefined
  },
  ask: quote => activeSidechat()?.open(quote),
  add: quote => { if (activePane()?.addDraftQuote(quote)) composer.focus() },
  stale: () => toastHost.push('error', '引用来源已失效，请重新选择。'),
})

/**
 * The layers that cover the canvas, as `model/overlayVisibility.ts` reads them:
 * one answer for the key map below, the permission card's focus, and
 * `revealCoveredOverlay`. Read live, never captured — a request arrives while a
 * layer may already be up, and the layer closes while the card waits.
 */
function coveredScene(): OverlayScene {
  return {
    paneActive: activePane()?.isActive() === true,
    screen: settingsState.open || !!canvasPage,
    viewer: imageViewerOpen,
  }
}

/**
 * What is open above the conversation.
 *
 * Escape unwinds it — and `screen`/`viewer` are also what makes a blocked lane's
 * card off screen: a request behind them answers no key at all. Cheap on every
 * keystroke: the popover registry is a handful of in-memory booleans, never a
 * DOM query.
 */
function windowLayers(): WindowLayers {
  return { ...coveredScene(), popover: hasOpenDismissable() }
}

/**
 * A layer that covered the canvas just closed: the card it was hiding is on
 * screen again. Its paint never stopped, and `dock.show` will not hand it the
 * caret — the card has been open the whole time — so the pane is told to give it
 * one. Called after the closing layer's own exit focus, so the card is last.
 */
function revealCoveredOverlay(): void {
  if (!overlayVisible(coveredScene())) return
  activePane()?.revealOverlay()
}

const requestCardHost = required('composer-request')
const rewindLayer = required('rewind')

/** Where focus sits, for `ownedByTarget` in `model/keymap.ts`; the decision is there. */
function keyTarget(event: KeyboardEvent, action: KeyAction): KeyTarget {
  const target = event.target
  if (!(target instanceof HTMLElement)) return { composer: false, editable: false, pressable: false, inLayer: false }
  const layer = action === 'overlay' ? requestCardHost : action === 'rewind' ? rewindLayer : undefined
  return {
    composer: target === composerInput,
    editable: target.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])'),
    pressable: target.matches('button, a[href], [role="button"]'),
    inLayer: layer?.contains(target) === true,
  }
}

document.addEventListener('keydown', (event) => {
  // Mid-IME composition every key belongs to the input method: Enter commits the
  // pinyin letters, Escape cancels them. 229 covers the commit keydown some
  // platforms report with `isComposing` already false.
  if (event.isComposing || event.keyCode === 229) return
  if (canvasPage === 'scheduled' && !settingsState.open && scheduledPage.handleKey(event)) return
  const chord = {
    key: event.key,
    shiftKey: event.shiftKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
  }

  // Sidebar chords are checked before the global keymap: a Ctrl+T is always
  // "new session" regardless of the active dialog, mirroring the browser's tab
  // behavior. Only safe because `sidebarChordToIntent` answers `'none'` for
  // anything without the platform's primary modifier — an unmodified key
  // resolving there would shadow every dialog in the window.
  //
  // That same modifier test is repeated here rather than left to the model, so a
  // plain keystroke never pays for `currentSidebarState()` — which walks every
  // pane and reads the composer draft once per pane, on every keypress while
  // typing.
  if (isPrimaryModifier(chord, bridge.platform)) {
    if (!event.defaultPrevented && !event.shiftKey && event.key.toLowerCase() === 'f'
      && overlayVisible(coveredScene()) && !activePane()?.rewind && !activePane()?.shellState().hasOverlay
      && !(event.target instanceof HTMLElement && event.target.closest('.cm-editor'))) {
      event.preventDefault()
      if (!filesPanel.find()) activePane()?.findInTranscript()
      return
    }
    // Settings first, and for the same reason: it answers `'none'` without the
    // modifier, so a bare comma still reaches the composer.
    const settingsIntent = settingsChordToIntent(chord, bridge.platform)
    if (settingsIntent.kind !== 'none') {
      event.preventDefault()
      runSettingsIntent(settingsIntent)
      return
    }
    const sidebarIntent = sidebarChordToIntent(chord, currentSidebarState(), bridge.platform)
    if (sidebarIntent.kind !== 'none') {
      event.preventDefault()
      runSidebarIntent(sidebarIntent)
      return
    }
  }

  const pane = activePane()
  // The layers go in for every key, not just Escape: whether a waiting card is
  // on screen is what decides who owns the rest of them.
  const action = resolveKey(chord, pane?.shellState() ?? EMPTY_SHELL_STATE, windowLayers())
  if (ownedByTarget(chord.key, action, keyTarget(event, action))) return
  switch (action) {
    case 'overlay':
      pane?.handleOverlayKey(event)
      // The card replaces the composer's field; a key still landing there would
      // type into a draft nobody can see.
      if (event.target === composerInput) event.preventDefault()
      return
    case 'rewind':
      event.preventDefault()
      if (pane?.rewind) pane.handleRewindIntent(rewindKeyToIntent(chord, pane.rewind))
      return
    case 'close-viewer':
      event.preventDefault()
      imageViewer.close()
      return
    case 'close-popover':
      event.preventDefault()
      closeTopDismissable()
      return
    case 'close-screen':
      // The key a focused screen would have handled itself: the settings screen
      // unwinds one layer at a time, and the page hides its lane instead of
      // interrupting that lane's turn.
      event.preventDefault()
      if (settingsState.open) {
        const intent = settingsKeyToIntent(chord, settingsState)
        if (intent.kind !== 'none') runSettingsIntent(intent)
      } else {
        leavePage()
      }
      return
    case 'accept-completion':
      event.preventDefault()
      void pane?.acceptCompletion('accept')
      return
    case 'submit-completion':
      event.preventDefault()
      void pane?.acceptCompletion('submit')
      return
    case 'move-completion-up':
      event.preventDefault()
      pane?.moveCompletion('up')
      return
    case 'move-completion-down':
      event.preventDefault()
      pane?.moveCompletion('down')
      return
    case 'close-completions':
      event.preventDefault()
      pane?.closeCompletions()
      return
    case 'close-surface':
      event.preventDefault()
      pane?.hideSurface()
      return
    case 'move-surface-up':
      event.preventDefault()
      pane?.moveSurfaceSelection('up')
      return
    case 'move-surface-down':
      event.preventDefault()
      pane?.moveSurfaceSelection('down')
      return
    case 'activate-surface':
      event.preventDefault()
      pane?.activateSurfaceRow()
      return
    case 'interrupt':
      event.preventDefault()
      void pane?.interrupt()
      return
    case 'submit':
      event.preventDefault()
      void pane?.send()
      return
    case 'enqueue':
      event.preventDefault()
      void pane?.queueMessage()
      return
    case 'newline':
    case 'none':
      return
  }
})

composerInput.addEventListener('input', (event) => {
  activePane()?.onComposerInput((event as InputEvent).isComposing)
})
// Chromium fires the composition's last `input` before `compositionend`, still
// flagged as composing, so the settled text is looked up from here.
composerInput.addEventListener('compositionend', () => {
  activePane()?.onComposerInput()
})

form.addEventListener('submit', (event) => {
  event.preventDefault()
  // Enter is handled by the global key map, which decides between sending and
  // queueing; this is the button path and it must reach the same verdict.
  void activePane()?.submitFromForm()
})

required<HTMLButtonElement>('stop').addEventListener('click', () => {
  void activePane()?.interrupt()
})

// Drag-and-drop onto the chat area: images import as picture attachments, any
// other file or folder rides the next message as its path. Every drop over the
// canvas is swallowed — Electron would otherwise navigate to the dropped file
// and blank the shell. The projects page and settings are not drop targets.
const dropOverlay = el('div', 'drop-overlay', el('span', 'drop-overlay-label', '拖放到此处以添加到对话'))
canvas.appendChild(dropOverlay)
let dragDepth = 0
const dropTarget = (event: DragEvent): boolean =>
  (event.dataTransfer?.types.includes('Files') === true || event.dataTransfer?.types.includes(SESSION_REFERENCE_MIME) === true)
  && !canvas.classList.contains('projects-open')
  && !settingsState.open
  && activePane() !== undefined
  && !composerInput.disabled
function endDrag(): void {
  dragDepth = 0
  canvas.classList.remove('drop-active')
}
document.addEventListener('dragend', endDrag)
canvas.addEventListener('dragenter', (event) => {
  event.preventDefault()
  if (!dropTarget(event)) return
  dragDepth += 1
  dropOverlay.firstElementChild!.textContent = event.dataTransfer?.types.includes(SESSION_REFERENCE_MIME) ? '松开以引用会话' : '拖放到此处以添加到对话'
  canvas.classList.add('drop-active')
})
canvas.addEventListener('dragover', (event) => {
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = dropTarget(event) ? 'copy' : 'none'
})
canvas.addEventListener('dragleave', () => {
  if (dragDepth > 0 && --dragDepth === 0) endDrag()
})
canvas.addEventListener('drop', (event) => {
  event.preventDefault()
  const accepted = dropTarget(event)
  endDrag()
  const pane = activePane()
  if (!accepted || !pane || !event.dataTransfer) return
  const reference = event.dataTransfer.getData(SESSION_REFERENCE_MIME)
  if (reference) {
    if (parseSessionReferences(reference).length === 0) {
      reportError({ action: '引用会话' }, new Error('无效的会话链接'))
      return
    }
    if (event.target instanceof Node && composerInput.contains(event.target)) composer.placeCaretAtPoint?.(event.clientX, event.clientY)
    composer.insertText(reference, true)
    pane.onComposerInput()
    return
  }
  const images: File[] = []
  const paths: AttachedPath[] = []
  // Read synchronously: the items are gone once the handler returns.
  for (const item of Array.from(event.dataTransfer.items)) {
    const file = item.kind === 'file' ? item.getAsFile() : null
    if (!file) continue
    const folder = item.webkitGetAsEntry()?.isDirectory === true
    if (!folder && file.type.startsWith('image/')) {
      images.push(file)
      continue
    }
    const path = bridge.pathForFile(file)
    if (path) paths.push({ path, kind: folder ? 'folder' : 'file' })
  }
  pane.addDraftPaths(paths)
  if (images.length > 0) void pane.importImagesFromFiles(images)
  composer.focus()
})

// --- startup --------------------------------------------------------------------

// Topology arrives as events from here on; the diff against the live sessions
// is what attaches new lanes and retires gone ones.
shellClient.onLanes((lanes) => {
  computerPip.retain(new Set(lanes.map(info => info.sessionId)))
  const live = new Set(lanes.map((info) => info.lane))
  for (const info of lanes) attachPaneSession(info.lane)
  for (const lane of [...paneSessions.keys()]) {
    if (!live.has(lane)) removePaneSession(lane)
  }
  applyPaneBudget()
  renderSidebar()
  renderCanvasHeader()
  // A topology change is also a history change: a new draft appeared, or a
  // `/clear` moved a pane onto a session the last pull had never heard of.
  void refreshSessions()
  // A lane that went away took its tabs with it, host-side.
  renderBrowser()
  // The active lane's coordination role can move with the topology.
  renderMergeBar()
  activePane()?.refreshWelcome()
  scheduleMergePull()
})

shellClient.onActivate((lane) => activateLane(lane))

// The macOS menu bar (`desktop/appMenu.ts`). Its items carry no accelerator of
// their own — the chords stay this window's keydown handler's — so a click here
// is the only way in, and it is gated exactly as the drawn menu's item is.
shellClient.onMenuAction((action) => {
  if (action === 'close-session') {
    if (activeLane !== undefined) runSidebarIntent({ kind: 'close', lane: activeLane })
    return
  }
  if (NEEDS_PROJECT.has(action) && !currentSidebarState().canCreate) return
  runTitleBarAction(action)
})

// Inactive windows dim their chrome on both platforms; the stylesheet reads it.
// Starts active: a push main sent before this listener existed was dropped, and
// a window wrongly dimmed reads as broken where one wrongly lit does not.
document.documentElement.dataset.windowActive = 'true'
shellClient.onWindowFocus((focused) => {
  document.documentElement.dataset.windowActive = String(focused)
})

shellClient.onBrowserState((tabs) => {
  // A *new* tab on the active lane raises the panel: the agent opening a page is
  // the request to look at it. Nothing else does — a load finishing, a title
  // changing, a navigation, a failure are all the same tab going about its
  // business, and a panel the user closed would otherwise be shoved back open by
  // a page that is merely still loading. It never closes the panel either; that
  // stays the user's decision, which is why `panelOpenLanes` is state.
  const arrived = newTabsForLane(tabs, activeLane, knownBrowserTabs)
  knownBrowserTabs = new Set(tabs.map((tab) => tab.tabId))
  const latest = arrived.at(-1)
  if (latest !== undefined && activeLane !== undefined && (sidePanelView(sidePanelInput()).open || mintingTabs === 0)) {
    // A coordination panel the user collapsed stays collapsed.
    if (!coordinated()) setPanelOpen(true)
    setMode('browser')
    // Onto the new tab, not whichever one was last on screen: the page the agent
    // just opened is the one it is asking about.
    browserActiveTab.set(activeLane, latest.tabId)
    // The title bar's buttons draw the panel's page, and `renderSidebar` is the
    // only call site that paints the bar.
    renderSidebar()
  }
  pruneSidePanel()
  renderBrowser()
})

async function pullTopology(): Promise<void> {
  // Pull the topology rather than trusting early pushes: anything main posted
  // before the bridge listener existed was dropped by Electron, so a pane
  // created before this point reaches the renderer only through this call.
  //
  // The history pull is *not* repeated here: `panes()` applies the lane list
  // synchronously, which fires `onLanes` above, which already owns that trigger.
  const lanes = await shellClient.panes()
  detectLocalEditors()
  // Repaint the native overlay now that a round trip has proved the transport
  // is up. The module-eval call above happens before anything has answered, and
  // `main.ts` opens the window on the dark chrome unconditionally — so a light
  // user whose first send went nowhere would keep a dark three-button strip.
  // Idempotent: same `dataset.theme`, same command, `setTitleBarOverlay` twice.
  applyResolvedTheme(themePreference)
  for (const info of lanes) attachPaneSession(info.lane)
  const first = lanes[0]
  if (first) activateLane(first.lane)
  renderSidebar()
  renderCanvasHeader()
}

/** The first pull. A failure puts up a page whose 「重试」 runs it again. */
function start(): void {
  pullTopology().catch((error) => showStartupFailure(document.body, describe(error), start))
}
start()

/** A path a tool printed, relative to the lane's project, opened in the user's editor. */
function openInEditor(lane: string, path: string, line: number | undefined): void {
  const root = shellClient.getLanes().find((info) => info.lane === lane)?.projectRoot
  if (root === undefined) return
  void shellClient
    .openInEditor(root, { path, ...(line === undefined ? {} : { line }) })
    .catch((error) => reportError(OPEN_IN_EDITOR, error))
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
