/**
 * The Electron main process.
 *
 * Single window, N live panes. One `BrowserWindow` owns one lane multiplexer
 * over its IPC channel; each pane is a lane carrying an untouched
 * `SessionHost`, and the reserved `__shell` lane carries a `ShellHost` — the
 * class every lane/project decision lives in, because nothing in this file is
 * testable (`app.requestSingleInstanceLock()` runs at module top level, so
 * `main.ts` cannot even be imported under plain node). What stays here: the
 * `BrowserWindow`'s lifecycle, the native dialogs, and `bootstrap()` — the
 * shell owns the MCP trust prompt and the error boxes, the same split
 * `ProjectDirectory` already draws.
 *
 * Lifecycle:
 *  1. `ensureProject(cwd)` is the only way a project comes into existence, and
 *     the first project goes through it exactly like the fifth. Inside it,
 *     `bootstrap()` runs with a `confirmMcpTrust` that drives a native
 *     `dialog.showMessageBox` for each untrusted MCP server — this fires
 *     before any channel exists, the only place a pre-channel prompt can live.
 *     Every project is entered through a *new empty session* — `openProject`
 *     from startup/`--cwd=`/the picker, or the shell's on-demand path when a
 *     history row of a not-yet-open project is clicked. Startup resolves the
 *     directory from the "added projects" registry (the project of the most
 *     recent session anywhere), falling back to the global workspace — the
 *     home directory, whose records land in `~/.hanekawa`. The registry keeps
 *     *added* order and re-opening does not move an entry, because it is also
 *     the sidebar's group order.
 *  2. `ensureShell()` builds the one window there is, wires the transport,
 *     the mux and the `ShellHost`, then loads the page. The initial lane opens
 *     after the window is up: the renderer's startup pulls the topology with
 *     `panes` rather than trusting anything posted before it attached
 *     (Electron drops pre-load IPC), so the ordering is a convenience, not a
 *     correctness requirement.
 *  3. A project is shut down when its last lane closes (`ShellHost.detachLane`)
 *     — `ProjectRuntime.shutdown` is the only call that stops background tasks
 *     and MCP clients, so a lane-less project would leave child processes
 *     running with nothing on screen to stop them.
 *  4. On `before-quit` we tear every lane down in order and wait for it, then
 *     shut every project down — but only up to `SHUTDOWN_DEADLINE_MS`. The
 *     window is destroyed in the first half of `teardown()`, so a project that
 *     never finishes draining used to leave a running process with nothing on
 *     screen. Ordinary close on macOS/Windows hides the live window; explicit
 *     quit goes through the same gate: every quit request is
 *     cancelled until `teardown()` has settled, and only the single release
 *     afterwards is allowed through (`quitCoordinator.ts`).
 *
 * Two keys, and they are not interchangeable: lane keys are minted by the
 * `ShellHost` and never move (session ids travel under `/clear` and `/resume`),
 * and the project map inside `ProjectDirectory` is keyed by the normalized
 * project root.
 *
 * The `node:fs` imports and the wall-clock commands stay here, never in the
 * renderer bundle.
 */
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  screen,
  shell as electronShell, systemPreferences,
  Tray,
  type MessageBoxOptions,
  type OpenDialogOptions,
} from 'electron'
import { existsSync } from 'node:fs'
import { Scheduler } from '../runtime/scheduled/scheduler.js'
import { TaskStore } from '../runtime/scheduled/store.js'
import { submitTask } from '../runtime/scheduled/execute.js'
import type { TaskInput } from '../runtime/protocol/scheduledTasks.js'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionStore, type SessionMeta } from '../sessions/service.js'
import { logDiagnostics } from '../harness/diagnostics.js'
import { IMAGE_FILE_EXTENSIONS } from '../tools/imageFile.js'
import type { McpServerConfig } from '../services/mcp/index.js'
import type { SkillImportPrompt } from '../services/skills/importSkill.js'
import { bootstrap, RuntimeStartupError } from '../runtime/index.js'
import {
  ProjectDirectory,
  projectRootKey,
  SHUTDOWN_DEADLINE_MS,
  type ProjectEntry,
} from '../runtime/projectDirectory.js'
import { getGlobalHanekawaDir, isGlobalWorkspaceRoot, userHome } from '../utils/paths.js'
import {
  recordProjectOpen,
  resolveStartupRoot,
  loadRecentProjects,
  forgetRecentProject,
} from './recentProjects.js'
import {
  SessionWorkspace,
  type SessionPane,
} from '../runtime/sessionWorkspace.js'
import { SessionHost } from '../runtime/protocol/host.js'
import { createLaneMux } from '../runtime/protocol/laneChannel.js'
import type { RuntimeHost } from '../runtime/types.js'
import { modelPrices } from '../config/modelPricing.js'
import { ShellHost } from './shellHost.js'
import { ChatGptOAuthService, type SecretCipher } from '../config/oauth/index.js'
import { QuitCoordinator } from './quitCoordinator.js'
import { PowerSaveController } from './powerSave.js'
import { loadUserSettings } from '../config/settings.js'
import { DesktopTray } from './tray.js'
import { ComputerStatusTray } from './computer/statusTray.js'
import { closeWindowAction, focusBackgroundWindow, shouldQuitAfterWindowsClosed } from './backgroundWindow.js'
import { InteractionAttention } from './interactionAttention.js'
import { SystemNotifications } from './systemNotifications.js'
import { interactionNotificationEnabled } from '../config/notifications.js'
import { explicitCwd, secondLaunchIntent } from './launchArgs.js'
import { fixUserDataPaths, legacyUserDataPath, migrateLegacyUserData } from './userDataMigration.js'
import { migrateLegacyGlobalData } from '../utils/legacyDataMigration.js'
import {
  RendererRecovery,
  RENDERER_RECOVERY_ATTEMPTS,
  type RendererGoneDetails,
  type RestorableLane,
} from './rendererRecovery.js'
import { StartupPreparation } from './startupPreparation.js'
import { restoreGuiPath } from './guiPath.js'
import { BrowserTabHost } from './browser/tabs.js'
import { DesktopBrowserHost } from './browser/host.js'
import { createBrowserTool } from '../tools/BrowserTool/BrowserTool.js'
import { DesktopComputerHost } from './computer/host.js'
import { watchComputerDesktop } from './computer/lifecycle.js'
import { createComputerTool } from '../tools/ComputerTool/ComputerTool.js'
import { createScheduledTaskTool } from '../tools/ScheduledTaskTool/ScheduledTaskTool.js'
import { createCoordinationTools } from '../tools/coordinationTools.js'
import { CoordinationService } from '../runtime/coordination/service.js'
import { CoordinationWakeEngine } from '../runtime/coordination/wakeEngine.js'
import type { CoordinationLaneControl } from '../runtime/protocol/coordinationHost.js'
import { ConfigService } from '../config/service.js'
import type { CoordinationDays } from '../config/coordination.js'
import { migrateCoordinationSettings } from '../config/coordinationMigration.js'
import { LocalEditors, macIconResource } from './localEditors.js'
import { workspaceActions, workspaceApplications } from './workspaceActions.js'
import { appMenuTemplate, isPageMenuChord } from './appMenu.js'
import { FILE_MENU_CHANNEL, type FileChoice } from './fileMenu.js'
import { contextMenuTemplate, fileMenuTemplate } from './contextMenu.js'
import type { WireMenuAction } from './shellProtocol.js'
import {
  DEFAULT_WINDOW_STATE,
  WINDOW_STATE_FILE,
  createWindowStateWriter,
  loadWindowState,
  minimumSize,
  placeWindow,
  type WindowState,
} from './windowState.js'
import {
  createElectronMainChannel,
  type MainSideIpc,
} from './ipc/electronChannel.js'

/**
 * Where this module's own siblings live — `preload.js` and `renderer/` are
 * emitted next to `main.js` under `dist/desktop/`.
 *
 * Anchored to the module rather than counted back to the repo root on purpose.
 * The previous `new URL('..', import.meta.url)` was written as if this file sat
 * one level deep, but the *emitted* file is `dist/desktop/main.js`, so it
 * resolved to `dist/` and every asset path came out as `dist/dist/desktop/…`.
 * Depth is now nobody's business but the bundler's.
 */
const bundleDir = dirname(fileURLToPath(import.meta.url))

/**
 * The caption band's height, `--titlebar-height` in `styles.css`. The OS paints
 * its window controls onto the same band, so the two numbers move together or
 * the caption row and the controls stop sharing a centre line.
 */
const TITLEBAR_HEIGHT = 40

/**
 * The native title-bar overlay, per theme.
 *
 * The one place in the app that spells colours outside `styles.css`, and it has
 * to be: these are painted by Windows into chrome the document does not reach,
 * so no stylesheet rule and no renderer token can describe them. Kept in step
 * with `--surface-canvas` / `--text-secondary` by hand — a drift here shows up
 * as a three-button strip that does not match what is under it.
 */
const WINDOW_CHROME = {
  // `--surface-canvas`, not the frame's `--surface-base`: the three buttons sit
  // at the window's right edge, and what the document paints there is always
  // canvas — `#titlebar::before` with the side panel shut, the panel's gutter
  // with it open, and the settings screen's full-width strip. A base-coloured
  // overlay read as a grey tab stuck onto the corner.
  dark: { color: '#151515', symbolColor: '#bfbfbf', height: TITLEBAR_HEIGHT },
  light: { color: '#fcfcfc', symbolColor: '#515151', height: TITLEBAR_HEIGHT },
} as const

/**
 * What the window is painted with before the document's first frame, per
 * theme: `body`'s `--surface-base`. Hand-kept beside `WINDOW_CHROME` for the
 * same reason — no stylesheet reaches a window that has not loaded one yet.
 */
const WINDOW_BACKGROUND = { dark: '#1a1a1a', light: '#f2f2f2' } as const

/**
 * Windows 11 22H2 and later can draw an acrylic backdrop behind the window —
 * the platform's stand-in for macOS's sidebar vibrancy. `styles.css` tints
 * `body` on `win32` exactly as it does on `darwin`, so the material shows
 * through the frame, and the canvas stays opaque over it.
 *
 * Older Windows cannot, and there the same tint blends over `WINDOW_BACKGROUND`
 * — the token it is mixed from — so the frame stays the flat colour it always
 * was rather than asking for a backdrop nothing will draw.
 *
 * `getSystemVersion` reads `RtlGetVersion`; `os.release` still answers 10.0 on
 * Windows 11 unless the executable carries a compatibility manifest.
 */
const WINDOW_MATERIAL = process.platform === 'win32'
  && Number(process.getSystemVersion().split('.')[2] ?? '0') >= 22000

// A plain annotation rather than `as unknown as`: `ipcMain` really is
// assignable to `MainSideIpc`, and letting the compiler confirm that is what
// keeps the structural types honest about the Electron API.
const mainIpc: MainSideIpc = ipcMain

/**
 * The name the native chrome shows: the about panel, the macOS menu's 关于 /
 * 隐藏 / 退出, the Windows notification identity. Not `app.setName`: that also
 * moves `userData`, and with it the theme and every other renderer preference
 * stored under the old name.
 */
const APP_DISPLAY_NAME = 'Hanekawa'

// Product display names must not change the lock, preferences or Chromium storage root.
fixUserDataPaths(app)

/**
 * The last window's placement and theme, loaded once at ready and kept current
 * while a window is up — see `windowState.ts` for why the theme lives here too.
 */
let windowState: WindowState = { ...DEFAULT_WINDOW_STATE }
const windowStateFile = (): string => join(app.getPath('userData'), WINDOW_STATE_FILE)

/** The one window, its mux, and the host that owns every lane decision. */
interface Shell {
  window: BrowserWindow
  host: ShellHost<RuntimeHost, SessionPane, SessionWorkspace>
}

/** Every open project. All decisions that used to be module-level variables live here. */
const powerSave = new PowerSaveController(powerSaveBlocker, (message, error) => {
  if (error) console.error(`[hanekawa] ${message}`, error)
  else console.info(`[hanekawa] ${message}`)
})
const directory = new ProjectDirectory({
  onAdded: (entry) => {
    const tasks = entry.project.backgroundTasks
    powerSave.watch(entry, { isActive: () => tasks.hasRunningWork(), subscribe: tasks.subscribe })
  },
  onClosed: (entry) => powerSave.unwatch(entry),
})
/**
 * The browser's tabs, for every lane.
 *
 * Module-level and built before any window, deliberately: `openProject` runs
 * `ensureProject` — which is where a project's tools are assembled — *before*
 * `ensureShell`, so the browser has to be addressable while there is still
 * nothing to paint on. `attachWindow` gives it somewhere to draw later; until
 * then a tab can exist and load, it just is not on screen.
 */
const browserTabs = new BrowserTabHost()
/** The single window's shell, once the first project has opened it. */
let shell: Shell | undefined

let creatingShell: Promise<Shell> | undefined
let systemEnding = false
let checkingFileQuit = false
let fileQuitApproved = false
let nativeInteractions = 0
const isExiting = (): boolean => systemEnding || quit.isQuitting()
const canAcceptAction = (): boolean => !isExiting() && !rendererRecovery.isRecovering()
/**
 * The quit gate: every `before-quit` is cancelled while `teardown()` runs, and
 * exactly one `app.quit()` is released afterwards. See `quitCoordinator.ts`.
 */
const quit = new QuitCoordinator({
  teardown,
  release: () => app.quit(),
  onError: (error) => {
    // The drain failed, but a running process with no window is worse: the
    // release below still exits. This is a forced exit, not a clean one.
    console.error('[hanekawa] 退出收尾未完成，强制退出：', error)
  },
})
/**
 * The way back from a dead renderer: a crash leaves the window standing with
 * nothing to draw, so the app asks once, rebuilds the window, and reopens the
 * lanes whose sessions were written down. Quitting always wins — during
 * `before-quit` the teardown owns the window.
 */
const rendererRecovery = new RendererRecovery({
  isQuitting: () => isExiting(),
  confirm: (details) => confirmRendererGone(details),
  captureLanes: () => captureRestorableLanes(),
  rebuild: (lanes) => rebuildWindowAfterCrash(lanes),
  reportFailure: (error, attempt) => reportRecoveryFailure(error, attempt),
  quit: () => app.quit(),
  log: (message) => console.error(message),
})
/** Lane keys are minted here so they are monotonic for the process lifetime. */
let laneCounter = 0
/**
 * The one startup repair every project bootstrap waits on. The pre-ready
 * entries (`second-instance`, `activate`, the menu) share it, so none can
 * bootstrap tools on the launch PATH while the probe is still running.
 */
const startupEnv = new StartupPreparation(async () => {
  const result = await restoreGuiPath()
  if (result.status === 'failed') {
    console.error(
      `[hanekawa] GUI PATH 恢复失败（${result.reason}）`
        + `${result.detail ? `：${result.detail}` : ''}，沿用启动时的 PATH`,
    )
  }
})
/**
 * The agent-facing half of the browser, and the `Browser` tool built over it.
 *
 * Module-level for the same reason the tab host is: the tool is handed to
 * `bootstrap()` while there is still no window. The lane lookup therefore reads
 * `shell` lazily — a session that asks before the shell exists has no lane, and
 * is told so rather than opening a tab nobody can see.
 */
const browserHost = new DesktopBrowserHost({
  tabs: browserTabs,
  laneForSession: (sessionId) => shell?.host.laneForSessionId(sessionId),
})
const browserTool = createBrowserTool(browserHost)
const computerHost = new DesktopComputerHost({
  executable: join(app.isPackaged ? process.resourcesPath : bundleDir, 'computer', 'native', 'hanekawa-computer'),
  laneForSession: (sessionId) => shell?.host.laneForSessionId(sessionId),
  isTurnRunning: (sessionId) => directory.entries().some(({ workspace }) => workspace.paneForSession(sessionId)?.controller.busyKind() === 'turn'),
  focusLane: lane => {
    if (!canAcceptAction()) return
    showMainWindow()
    shell?.host.requestActivate(lane)
  },
})
const computerTool = createComputerTool(computerHost)
let unwatchComputerDesktop: (() => void) | undefined
let unwatchComputerStatus: (() => void) | undefined

const chatGptCipher: SecretCipher = {
  get isAvailable() {
    return safeStorage.isEncryptionAvailable()
  },
  encrypt: (plaintext) => safeStorage.encryptString(plaintext),
  decrypt: (ciphertext) => safeStorage.decryptString(ciphertext),
}

const chatGptOAuth = new ChatGptOAuthService({
  cipher: chatGptCipher,
  openExternal: async (url) => {
    await electronShell.openExternal(url)
  },
})

// All project runtimes, including the global workspace, use the same write queue.
const settingsConfig = new ConfigService(userHome(), { getDynamicSecrets: () => chatGptOAuth.getActiveSecrets() })

/** The two day counts every project shares. */
function coordinationDays(): CoordinationDays {
  return settingsConfig.getCoordination()
}

/** What the retired per-project values could not settle; shown in 线程调度. */
let coordinationMigrationFindings: string[] = []

/**
 * Project coordination: the wake engine, the service the seven tools call,
 * and the tools themselves. Module-level for the browser's reason — the tools
 * go to `bootstrap()` before any window exists — so every lane lookup reads
 * `shell` lazily, and a lane that has to be opened builds the window first.
 *
 * Two ports, because the engine and the service want different stores out of
 * `storeFor`: the engine the project's thread table (the service's own
 * instance, so there is one per project), the service the session store.
 */
const coordinationEngine = new CoordinationWakeEngine({
  storeFor: (cwd) => coordination.coordinationStore(cwd),
  laneControl: (sessionId) => shell?.host.laneControlFor(sessionId),
  openLane: (cwd, sessionId, options) => openCoordinationLane(cwd, sessionId, options.activate),
  // Approval notices join the same preference-aware path as ordinary sessions.
  notify: () => interactionAttention.refresh(),
  // Lazy: the service is built after the engine.
  reseedCoordinator: (cwd, sessionId) => coordination.reseedCoordinator(cwd, sessionId),
  onError: (error) => {
    console.error('[hanekawa] coordination:', error)
  },
})
const coordination = new CoordinationService(
  {
    configFor: (cwd) => {
      const entry = directory.get(cwd)
      if (!entry) throw new Error(`No project is open at ${cwd}`)
      return entry.project.config
    },
    storeFor: (cwd) => {
      const entry = directory.get(cwd)
      if (!entry) throw new Error(`No project is open at ${cwd}`)
      return entry.project.store
    },
    laneControl: (sessionId) => shell?.host.laneControlFor(sessionId),
    openLane: (cwd, sessionId, options) => openCoordinationLane(cwd, sessionId, options.activate),
    closeLane: async (_cwd, sessionId) => { shell?.host.detachLaneBySessionId(sessionId, 'thread-start-failed') },
    notify: (notice) => notifyCoordination(notice),
    days: () => coordinationDays(),
  },
  coordinationEngine,
)
const coordinationTools = createCoordinationTools(coordination)
const systemNotifications = new SystemNotifications({
  focused: () => mainWindowFocused(),
  supported: () => !isExiting() && Notification.isSupported(),
  create: (options) => new Notification(options),
  attention: () => {
    const window = liveWindow()
    if (!window || isExiting()) return
    if (process.platform === 'darwin') app.dock?.bounce('informational')
    else window.flashFrame(true)
  },
  error: (error) => console.error('[hanekawa] 系统通知失败：', error),
})
const interactionAttention = new InteractionAttention({
  unfocused: () => !isExiting() && liveWindow() !== undefined && !mainWindowFocused(),
  enabled: (kind) => interactionNotificationEnabled(systemNotifications.preferences(), kind),
  show: showMainWindow,
  notify: (kinds, title, click, closed) => systemNotifications.interaction(kinds, title, click, closed),
  schedule: (callback) => { setImmediate(callback) },
})
const tray = new DesktopTray({
  loadImage: (path) => nativeImage.createFromPath(path),
  create: (image) => new Tray(image),
  setMenu: (item, template) => item.setContextMenu(Menu.buildFromTemplate(template)),
}, {
  available: canAcceptAction,
  show: () => showMainWindow(),
  run: runMenuAction,
  quit: () => app.quit(),
  error: (error) => console.error('[hanekawa] 托盘不可用：', error),
})
const computerStatusTray = new ComputerStatusTray(join(bundleDir, 'assets', 'computer-trayTemplate.png'), {
  loadTemplateImage: (path) => nativeImage.createFromPath(path),
  create: (image) => new Tray(image),
  setMenu: (item, template) => item.setContextMenu(Menu.buildFromTemplate(template)),
}, {
  available: canAcceptAction,
  showWindow: showMainWindow,
  activateLane: (lane) => shell?.host.requestActivate(lane),
  release: (appId) => computerHost.releaseByUser(appId),
  setPreview: (appId, enabled) => computerHost.setPreviewByUser(appId, enabled),
  releaseAll: async (appIds) => { await Promise.all(appIds.map(id => computerHost.releaseByUser(id))) },
  error: (error) => console.error('[hanekawa] 桌面控制菜单栏操作失败：', error),
})
/** Old-data moves that could not finish; the first window tells the user. */
const startupWarnings: string[] = []

if (!app.requestSingleInstanceLock()) {
  // `app.quit()` does not stop module evaluation, so everything below has to
  // stay inside the else — otherwise a second instance runs a whole
  // `bootstrap()` (MCP connects, store init) on a process that is exiting.
  app.quit()
} else {
  // The lock lives in the new `userData`, so it is safe to read the old one
  // here: no other instance of this version can be writing it.
  if (migrateLegacyUserData(legacyUserDataPath(app.getPath('appData')), app.getPath('userData')) === 'failed') {
    startupWarnings.push('旧窗口位置和主题偏好迁移失败，将使用默认窗口设置。')
  }

  app.on('second-instance', (_event, argv) => {
    if (!canAcceptAction()) return
    // Only `--cwd=` is intent — `launchArgs.ts` explains why the event's own
    // working directory is not, and is where the decision is tested. With a
    // window, a plain second launch is "come to the front"; without one it is
    // the same request as a Dock click, because the process has to build a
    // window before it can show anything at all.
    const intent = secondLaunchIntent(argv, { hasWindow: liveWindow() !== undefined })
    if (intent.kind === 'open') {
      const window = liveWindow()
      if (window) focusWindow(window)
      void openProjectInteractive(intent.cwd)
      return
    }
    if (intent.kind === 'focus') {
      const window = liveWindow()
      if (window) focusWindow(window)
      return
    }
    reopenWindow()
  })

  app.on('window-all-closed', () => {
    if (shouldQuitAfterWindowsClosed(process.platform, rendererRecovery.isRecovering())) {
      app.quit()
    }
  })

  app.on('before-quit', (event) => {
    if (systemEnding) return
    if (!quit.isQuitting() && !fileQuitApproved && !rendererRecovery.isRecovering() && shell && !shell.window.isDestroyed() && !shell.window.webContents.isCrashed()) {
      event.preventDefault()
      if (!checkingFileQuit) {
        checkingFileQuit = true
        void shell.host.prepareFileQuit().then((approved) => {
          checkingFileQuit = false
          if (!approved) return
          fileQuitApproved = true
          app.quit()
        }).catch(() => { checkingFileQuit = false })
      }
      return
    }
    // Electron will not wait for an async handler, so every request is
    // cancelled until the drain settles; the gate then lets the single
    // `app.quit()` it issues afterwards through. This also covers
    // `window-all-closed`'s own `app.quit()` — it has no bypass.
    if (quit.onBeforeQuit()) event.preventDefault()
  })

  app.on('activate', () => {
    showMainWindow()
  })

  void app.whenReady().then(async () => {
    unwatchComputerDesktop = watchComputerDesktop(computerHost, powerMonitor)
    powerSave.watch(computerHost, computerHost.displayActivity)
    unwatchComputerStatus = computerHost.onStateChange(() => computerStatusTray.update(process.platform, computerHost.listActiveBindings()))
    powerMonitor.on('resume', resumePowerSave)
    if (process.platform === 'darwin') powerMonitor.on('shutdown', handleSystemEnd)
    tray.create(process.platform, join(bundleDir, 'assets', 'tray.png'))
    const legacyData = migrateLegacyGlobalData(userHome())
    startupWarnings.push(...legacyData.warnings)
    if (startupWarnings.length > 0) {
      await dialog.showMessageBox({
        type: 'warning',
        title: 'Hanekawa 数据迁移',
        message: '部分旧数据没有自动迁移',
        detail: startupWarnings.join('\n\n'),
      })
    }

    await startupEnv.ready()
    try {
      await modelPrices.load()
      void modelPrices.sync()
    } catch (error) {
      console.warn('无法加载模型价格', error)
    }
    // Windows ties notifications and the taskbar button to this id; without
    // one a toast can be dropped or credited to "electron.app". A dev run has
    // no installer to register a shortcut under a stable id, so it borrows the
    // executable's path — the id Windows gives an unregistered process anyway.
    if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'com.hanekawa.desktop' : process.execPath)
    // Menus (5g). Windows and Linux get none: the window is frameless and the
    // renderer draws 文件 / 视图 in the title bar. macOS gets its menu bar in
    // Chinese (`appMenu.ts`) — removing it would also remove 退出 and the
    // clipboard roles, and Electron's default is English and reloads on ⌘R.
    if (process.platform === 'darwin') {
      app.setAboutPanelOptions({ applicationName: APP_DISPLAY_NAME, applicationVersion: app.getVersion() })
      Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate({
        appName: APP_DISPLAY_NAME,
        devTools: !app.isPackaged,
        run: runMenuAction,
      })))
    } else {
      Menu.setApplicationMenu(null)
    }
    // Before any native surface exists: the theme the window, the caption
    // overlay and every dialog open in is the one the renderer last reported.
    windowState = await loadWindowState(windowStateFile())
    nativeTheme.themeSource = windowState.themePreference
    const userSettings = await loadUserSettings()
    powerSave.setEnabled(userSettings.preventSleep !== false)
    systemNotifications.setPreferences(userSettings.notifications ?? {})
    try {
      await migrateCoordinationOnce()
      await openProject(await resolveStartupProject())
      scheduler.start()
    } catch (error) {
      if (error instanceof RuntimeStartupError) {
        dialog.showErrorBox('Hanekawa 无法启动', error.message)
      } else {
        dialog.showErrorBox(
          'Hanekawa 无法启动',
          error instanceof Error ? (error.stack ?? error.message) : String(error),
        )
      }
      app.quit()
    }
  })
}

/**
 * A window for a process that has none — the Dock icon clicked, a second
 * launch, or a menu item chosen, after the last window closed (macOS keeps
 * running). Projects did not survive the window (their last lane died with it),
 * so this reopens whichever entry is left and, when nothing is, the registry's
 * answer: the same resolution a fresh launch would make.
 *
 * One at a time, and one catch-all. A Dock click is cheap enough to make twice,
 * and two runs used to race: the second found `directory` still holding the
 * first's project — a project that is closing is not a window — and returned
 * without building anything, so the click appeared to do nothing. The second
 * request now waits for the first and then focuses what it built.
 */
let reopening: Promise<void> | undefined

function reopenWindow(): void {
  if (!canAcceptAction()) return
  if (reopening !== undefined) {
    void reopening.then(() => {
      const window = liveWindow()
      if (window) focusWindow(window)
    })
    return
  }
  reopening = reopenWindowOnce().finally(() => {
    reopening = undefined
  })
  void reopening
}

async function reopenWindowOnce(): Promise<void> {
  try {
    const built = await ensureShell()
    if (built.host.laneKeys().length > 0) {
      const window = liveWindow()
      if (window) focusWindow(window)
      return
    }
    const first = directory.entries()[0]
    if (first === undefined) {
      await openProject((await resolveStartupRoot()).root)
    } else {
      // An entry outlives its window by the length of a `shutdown()`, so
      // "the registry has this project" is not "there is a window showing it".
      // Waiting the close out is what makes the reopen bootstrap a fresh one.
      await directory.whenClosed(first.cwd)
      await openProject(first.cwd)
    }
    await ensureVisibleLane(built)
  } catch (error) {
    if (isExiting()) return
    dialog.showErrorBox(
      '无法打开窗口',
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    )
  }
}

/**
 * The last step of a reopen: a window with no lane paints an empty canvas, and
 * `openProject` can legitimately end that way (another request is bootstrapping
 * the same root and owns its first pane, so this caller has nothing to open).
 * A draft lane is the single-window equivalent of the empty window the click
 * asked for.
 */
async function ensureVisibleLane(built: Shell): Promise<void> {
  if (built.host.laneKeys().length > 0) return
  const entry = directory.entries()[0]
  if (entry === undefined) return
  await built.host.openLane(entry, {})
}

/** The window, while there is one to parent a dialog or receive an event. */
function liveWindow(): BrowserWindow | undefined {
  return shell && !shell.window.isDestroyed() ? shell.window : undefined
}

/**
 * Asks whether to rebuild after the renderer died.
 *
 * Unparented on purpose: the only window there is has a dead renderer, and a
 * sheet attached to it would be the one dialog nobody can see.
 */
async function confirmRendererGone(details: RendererGoneDetails): Promise<boolean> {
  const window = liveWindow()
  if (window) focusWindow(window)
  const { response } = await dialog.showMessageBox({
    type: 'error',
    title: '窗口已停止运行',
    message: '界面进程意外退出，窗口已经无法绘制。',
    detail:
      `原因：${details.reason}（退出码 ${details.exitCode}）\n\n`
      + '已保存的会话仍在磁盘上，恢复后会重新打开；正在进行的回复无法恢复。',
    buttons: ['恢复窗口', '退出 Hanekawa'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  return response === 0
}

/** A, or the second, failed rebuild: retry or leave. */
async function reportRecoveryFailure(error: unknown, attempt: number): Promise<'retry' | 'quit'> {
  const { response } = await dialog.showMessageBox({
    type: 'error',
    title: '无法恢复窗口',
    message: '重新创建窗口失败。',
    detail:
      (error instanceof Error ? error.message : String(error))
      + (attempt >= RENDERER_RECOVERY_ATTEMPTS ? '\n\n再次失败将退出 Hanekawa。' : ''),
    buttons: ['重试', '退出 Hanekawa'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  return response === 0 ? 'retry' : 'quit'
}

/**
 * The lanes worth reopening, read while the dead window still knows them.
 *
 * Only sessions the store can resolve appear: a lane on an in-memory draft has
 * no record to reopen, and restoring it would mean minting an empty session
 * under a new id — a transcript that looks like the user's, with none of it.
 */
async function captureRestorableLanes(): Promise<readonly RestorableLane[]> {
  const built = shell
  if (!built || built.window.isDestroyed()) return []
  const lanes = built.host.describeLanes()
  const restorable: RestorableLane[] = []
  for (const entry of directory.entries()) {
    for (const lane of lanes) {
      if (lane.projectRoot !== entry.root) continue
      if ((await entry.project.store.resolve(lane.sessionId)) === undefined) continue
      restorable.push({
        cwd: entry.cwd,
        sessionId: lane.sessionId,
        coordination: lane.coordinationRole !== undefined,
      })
    }
  }
  return restorable
}

/**
 * Destroys what is left of the dead window and builds a new one over the same
 * projects.
 *
 * The destroy is the point: `closed` is where every lane is detached (their
 * blocking requests settled, their tabs closed) and every project told it lost
 * its UI, and it is the one path the app already trusts for "the window is
 * gone". Waiting for `shell` to clear is waiting for that handler.
 */
async function rebuildWindowAfterCrash(lanes: readonly RestorableLane[]): Promise<void> {
  if (quit.isQuitting()) return
  const dead = shell
  if (dead && !dead.window.isDestroyed()) dead.window.destroy()
  await waitForShellToGo()
  if (quit.isQuitting()) return
  await ensureShell()
  for (const [index, lane] of lanes.entries()) {
    if (quit.isQuitting()) return
    const activate = index === lanes.length - 1
    // Coordination lanes go through their own door: the role rules that decide
    // whether a coordinator or thread session may open are not bypassed by a
    // recovery.
    if (lane.coordination) {
      await openCoordinationLane(lane.cwd, lane.sessionId, activate)
      continue
    }
    const { entry } = await ensureProject(lane.cwd, { sessionId: lane.sessionId })
    const rebuilt = await ensureShell()
    await rebuilt.host.openLane(entry, { sessionId: lane.sessionId, activate })
  }
}

/** `window.destroy()` emits `closed` synchronously, but not on every platform — so wait. */
async function waitForShellToGo(): Promise<void> {
  for (let attempt = 0; attempt < 100 && shell !== undefined; attempt++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  if (shell !== undefined) throw new Error('旧窗口没有关闭，无法重建窗口。')
}

/**
 * A macOS menu item. The renderer decides what it means — the same intents the
 * title-bar menu reaches on Windows. With no window, the two items that make
 * one still work; the rest have nothing to act on.
 */
function runMenuAction(action: WireMenuAction): void {
  if (!canAcceptAction()) return
  if (liveWindow() || creatingShell) {
    void ensureShell().then((built) => {
      if (!canAcceptAction()) return
      focusWindow(built.window)
      built.host.postMenuAction(action)
    }).catch((error) => console.error('[hanekawa] 菜单动作失败：', error))
    return
  }
  if (action === 'new-session') reopenWindow()
  else if (action === 'open-project') void openProjectInteractive()
}

const scheduler = new Scheduler(new TaskStore(join(getGlobalHanekawaDir(), 'scheduled-tasks.json')), executeScheduledTask)

async function executeScheduledTask(task: TaskInput, onSession: (id: string) => void) {
  if (!shell || !canAcceptAction()) throw new Error('桌面窗口暂不可用')
  const { host } = shell
  const cwd = await host.cwdForRoot(task.projectRoot)
  if (!cwd || !existsSync(cwd)) throw new Error('任务目录不存在或已移除，请重新选择')
  const { entry, session } = await ensureProject(cwd, { task })
  // A cold bootstrap already owns a draft. A warm project needs its own scope.
  const pane = session
    ? entry.workspace.paneForSession(session.id)!
    : entry.workspace.adopt(
        await entry.project.openScope(entry.project.store.createDraft(task.name), task.mode),
        { modelKey: task.model },
      )
  const sessionId = pane.getSession().id
  const { lane } = await host.openLane(entry, { sessionId, activate: false })
  try {
    if (!canAcceptAction() || shell?.host !== host) throw new Error('桌面窗口已关闭')
    pane.runtimeSlot.requireCurrent()
    onSession(sessionId)
    return await submitTask(pane.controller, task.instructions)
  } catch (error) {
    host.detachLane(lane, 'scheduled-task-start-failed')
    throw error
  }
}

interface ProjectOpenOptions {
  sessionId?: string
  task?: TaskInput
}

/**
 * Brings a project into the process — bootstrap, pane, directory, registry —
 * without opening a lane.
 *
 * Split from `openProject` because two callers need the halves separately: the
 * sidebar's history opens a *named* session of a not-yet-open project
 * (bootstrapped over that session, so the project's first pane is the pane the
 * click asked for, never a throwaway), while startup and "open project…" want
 * a fresh draft.
 *
 * Idempotent: `directory.add` refuses a duplicate root, since two
 * `ProjectRuntime`s over one `.hanekawa/` means two `SessionStore`s appending
 * to the same JSONL files, so an already-open project is handed back as-is —
 * which is also what makes repeated "open this project" requests safe.
 *
 * A request that arrives while the same root is still bootstrapping waits for
 * that bootstrap instead of starting a second one, and is answered like the
 * already-open case: the bootstrap session belongs to the first caller.
 *
 * Throws for bootstrap failures; the startup path wants an error box and a
 * quit.
 */
async function ensureProject(
  cwd: string,
  options: ProjectOpenOptions = {},
): Promise<{ entry: ProjectEntry; session: SessionMeta | undefined }> {
  if (isExiting()) throw new Error('应用正在退出。')
  const open = directory.get(cwd)
  if (open) return { entry: open, session: undefined }

  const key = projectRootKey(cwd)
  const pending = bootstrapping.get(key)
  if (pending) return { entry: (await pending).entry, session: undefined }

  const started = bootstrapProject(cwd, options)
  bootstrapping.set(key, started)
  try {
    return await started
  } finally {
    bootstrapping.delete(key)
  }
}

/** Bootstraps in flight, by root key — what keeps `ensureProject` from racing itself. */
const bootstrapping = new Map<string, Promise<{ entry: ProjectEntry; session: SessionMeta }>>()

async function bootstrapProject(
  cwd: string,
  options: ProjectOpenOptions,
): Promise<{ entry: ProjectEntry; session: SessionMeta }> {
  await startupEnv.ready()
  // A macOS Dock reopen can land while the last window's close is still
  // shutting this root down; two runtimes over one `.hanekawa/` must not overlap.
  await directory.whenClosed(cwd)
  const store = new SessionStore(cwd)
  await store.init()
  // Nothing of this project runs before its bootstrap, so a thread still
  // marked running was interrupted. Fail-open: a broken thread table must not
  // keep the project from opening.
  try {
    await coordination.reconcileOnStartup(cwd)
  } catch (error) {
    console.error('[hanekawa] coordination reconcile failed:', error)
  }

  // Every entry into a project is a *new* session — startup never resumes
  // history (`sessions.at(0)` is gone). A history row names the session it
  // wants, so the bootstrap scope is built over it; anything else gets an
  // in-memory draft, and nothing touches disk until the first `message`
  // record either way.
  let session: SessionMeta
  if (options.sessionId !== undefined) {
    const named = await store.resolve(options.sessionId)
    if (!named) throw new Error(`Session not found: ${options.sessionId}`)
    session = named
  } else {
    session = store.createDraft(options.task?.name)
  }

  const project = await bootstrap({
    cwd,
    store,
    session,
    scheduledMode: options.task?.mode,
    globalConfig: settingsConfig,
    oauthTokenProvider: chatGptOAuth,
    confirmMcpTrust: promptTrustMcpServer,
    listSessionProjectRoots: async () => [...await loadRecentProjects(), ...directory.entries().map((entry) => entry.cwd)],
    getSessionLiveState: (sessionId) => {
      const pane = directory.entries().flatMap((entry) => entry.workspace.list()).find((pane) => pane.getSession().id === sessionId)
      return pane ? pane.controller.getSnapshot().isStreaming ? 'running' : 'idle' : 'unknown'
    },
    // Desktop-owned tools reach native resources through pure host interfaces.
    // The coordination tools ride along: they reach the shell through
    // `CoordinationService`, and `Tool.sessionRoles` keeps each one to the
    // coordinator or thread sessions it belongs to.
    extraTools: [browserTool, computerTool, ...coordinationTools, createScheduledTaskTool(scheduler, projectRootKey(cwd))],
  })

  if (isExiting()) {
    await project.shutdown('app-quit')
    throw new Error('应用正在退出。')
  }

  logDiagnostics(project.diagnostics)
  const workspace = new SessionWorkspace(project)
  // The bootstrap session is the first pane; `adopt` registers the existing
  // scope without rebuilding it (which `open` would). Handing the session back
  // alongside the entry is what lets `openProject` open its lane *on this
  // pane*, rather than minting a second draft and leaving this one lane-less.
  workspace.adopt(project, { modelKey: options.task?.model })
  const entry = directory.add(project, workspace)

  // The registry is the desktop's memory of "added projects": it decides the
  // next launch's startup directory and the sidebar's full history *and its
  // order*, which is why this write appends rather than hoists. The global
  // workspace is implicit — always a startup candidate, never a member.
  if (!isGlobalWorkspaceRoot(cwd)) await recordProjectOpen(cwd)
  return { entry, session }
}

/**
 * Opens a project and lands in a new empty session — the path every explicit
 * "open this project" takes: startup, `--cwd=`, a second instance, the
 * directory picker. An already-open project is focused instead.
 */
async function openProject(cwd: string): Promise<void> {
  const { entry, session } = await ensureProject(cwd)
  // No session of its own: the project was already open, or another request
  // is bootstrapping it and owns its first pane.
  if (session === undefined) {
    focusProject(entry)
    return
  }
  try {
    const built = await ensureShell()
    // The bootstrap pane (over the fresh draft) is the lane's pane — exactly
    // one pane per open, never a ghost draft pane left in the workspace.
    await built.host.openLane(entry, { sessionId: session.id })
  } catch (error) {
    dialog.showErrorBox(
      '无法打开会话',
      error instanceof Error ? error.message : String(error),
    )
    await directory.closeProject(entry, 'window-failed')
  }
}

/**
 * The interactive policy for `openProject`: pick a directory if none was given,
 * report failures without taking the process down.
 */
async function openProjectInteractive(path?: string): Promise<void> {
  if (!canAcceptAction()) return
  try {
    const target = path ?? (await promptForProjectDirectory())
    if (!target || !canAcceptAction()) return
    await openProject(target)
  } catch (error) {
    if (isExiting()) return
    dialog.showErrorBox(
      '无法打开这个项目',
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * A native open dialog, parented to the window when there is one: a sheet that
 * slides out of the title bar on macOS, a modal that stays in front of its owner
 * on Windows — rather than a free-floating panel that can land behind it.
 * `message` repeats the title because macOS does not draw a dialog title.
 */
async function showOpenDialog(options: OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> {
  const parent = liveWindow()
  const withMessage = { ...options, ...(options.title !== undefined ? { message: options.title } : {}) }
  if (parent) focusWindow(parent)
  nativeInteractions++
  try {
    return await (parent ? dialog.showOpenDialog(parent, withMessage) : dialog.showOpenDialog(withMessage))
  } finally {
    nativeInteractions--
  }
}

async function showMessageBox(options: MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  const parent = liveWindow()
  if (parent) focusWindow(parent)
  nativeInteractions++
  try {
    return await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options))
  } finally {
    nativeInteractions--
  }
}

/** Native directory picker. Cancelling is a no-op, not an error. */
async function promptForDirectory(options: {
  title: string
  buttonLabel: string
}): Promise<string | undefined> {
  const result = await showOpenDialog({
    title: options.title,
    buttonLabel: options.buttonLabel,
    properties: ['openDirectory', 'createDirectory'],
  })
  if (result.canceled) return undefined
  return result.filePaths[0]
}

async function promptForProjectDirectory(): Promise<string | undefined> {
  return promptForDirectory({ title: '打开项目', buttonLabel: '打开' })
}

/**
 * The image picker's filter list, from the pipeline's own candidate set: the
 * extension only nominates, the pipeline's content sniff decides — and a
 * known-but-unsupported format (BMP, HEIC…) is *offered* so its rejection is
 * the pipeline's explainable one rather than the picker's silence.
 */
const IMAGE_PICKER_EXTENSIONS = [...IMAGE_FILE_EXTENSIONS].map((extension) => extension.slice(1))

/**
 * Builds the single window: transport, lane mux, `ShellHost`, page — in that
 * order, so every lane that ever opens has a host to land on before the
 * renderer exists.
 *
 * Idempotent: the second and every later project share the first window.
 */
async function ensureShell(): Promise<Shell> {
  if (isExiting()) throw new Error('应用正在退出。')
  if (creatingShell) return creatingShell
  if (shell) return shell
  creatingShell = createShell().finally(() => { creatingShell = undefined })
  return creatingShell
}

async function createShell(): Promise<Shell> {
  // Where the last window was, if that is still on a screen; otherwise room for
  // the sidebar, a full reading column and a side panel beside it, centred on
  // the primary display (`windowState.ts`). The minimums are where the two
  // columns and the composer's action bar still fit without wrapping — clamped
  // to the work area, because a laptop at 125% has less height than that.
  const placement = placeWindow(
    windowState.bounds,
    screen.getAllDisplays().map((display) => display.workArea),
    screen.getPrimaryDisplay().workArea,
  )
  const floor = minimumSize(placement.workArea)
  const theme = windowState.theme
  const frame = process.platform === 'darwin'
    ? { vibrancy: 'sidebar' as const, visualEffectState: 'active' as const, backgroundColor: '#00000000' }
    : WINDOW_MATERIAL
      ? { backgroundMaterial: 'acrylic' as const, backgroundColor: '#00000000' }
      : { backgroundColor: WINDOW_BACKGROUND[theme] }
  const window = new BrowserWindow({
    ...placement.bounds,
    minWidth: floor.width,
    minHeight: floor.height,
    // Hidden until the first frame is painted, then shown in one step — no
    // empty frame, and a remembered maximized window does not flash at its
    // restored size first. `reveal` below.
    show: false,
    // Frameless chrome (5g): the renderer draws the title bar — the rail toggle
    // and the Chinese menus — and Windows keeps drawing its own three buttons
    // into `titleBarOverlay`, so no window-control IPC has to exist at all.
    //
    // `frame` is the window's material and the fill it is painted with before
    // the document's first frame: macOS and Windows 11 keep the window clear so
    // `body`'s translucent fill lets the backdrop through, everywhere else the
    // fill is opaque — without one the app opens as a white flash.
    ...frame,
    titleBarStyle: 'hidden',
    titleBarOverlay: process.platform === 'darwin' ? { height: TITLEBAR_HEIGHT } : WINDOW_CHROME[theme],
    webPreferences: {
      preload: join(bundleDir, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  guardNavigation(window)

  // A crashed renderer leaves this window standing with a dead document:
  // `closed` never fires, so no other path in the app would notice. The
  // recovery asks, rebuilds, and reopens what was written down.
  window.webContents.on('render-process-gone', (_event, details) => {
    void rendererRecovery.handle({ reason: details.reason, exitCode: details.exitCode })
  })

  // `guardNavigation` locks *this* window's one document down — it denies every
  // in-window navigation, because the app shell only ever loads its own file.
  // The browser's views are the deliberate exception and carry their own policy
  // (`browser/tabs.ts`): they exist to navigate to arbitrary sites, and they are
  // children of `contentView` rather than this `webContents`, so nothing above
  // applies to them.
  browserTabs.attachWindow(window)

  if (process.platform === 'darwin') {
    // The menu bar lists the app's own chords (⌘T, ⌘W, …) but the page handles
    // them — only it knows whether a prompt is up or which lane is active. AppKit
    // would fire the menu item as well, so the menu stands aside for exactly
    // those keys while this document has focus (`appMenu.ts`); copy, paste,
    // quit and full screen are reset to the menu's on every other input.
    window.webContents.on('before-input-event', (_event, input) => {
      window.webContents.setIgnoreMenuShortcuts(isPageMenuChord(input))
    })
  }

  window.webContents.ipc.handle(FILE_MENU_CHANNEL, (event, input: unknown) => {
    if (event.senderFrame !== window.webContents.mainFrame) return
    return new Promise<FileChoice | undefined>(resolve => {
      const items = fileMenuTemplate(input, process.platform, resolve)
      Menu.buildFromTemplate(items).popup({ window, callback: () => resolve(undefined) })
    })
  })

  // Right-click (`contextMenu.ts`). Chromium shows nothing on its own, so a
  // selected path in the transcript could not be copied with the mouse.
  window.webContents.on('context-menu', (_event, params) => {
    const contents = window.webContents
    const template = contextMenuTemplate(params, process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux', {
      replaceMisspelling: (word) => contents.replaceMisspelling(word),
      addToDictionary: (word) => {
        contents.session.addWordToSpellCheckerDictionary(word)
      },
      copyText: (text) => clipboard.writeText(text),
      onCopyError: (error) => console.error('[hanekawa] 复制链接失败：', error),
      copyImageAt: (x, y) => contents.copyImageAt(x, y),
    })
    if (template.length > 0) Menu.buildFromTemplate(template).popup({ window })
  })

  // Placement is remembered as it changes, debounced; `close` flushes, because
  // by `closed` the bounds are gone. Bounds are read only from a window in its
  // normal state — a minimized or full-screen window's rectangle is not where
  // the user left it — and `getNormalBounds` is the restore rectangle of a
  // maximized one.
  const snapshot = (): WindowState | undefined => {
    if (window.isDestroyed()) return undefined
    const fullScreen = window.isFullScreen()
    const bounds = fullScreen || window.isMinimized() ? windowState.bounds : window.getNormalBounds()
    windowState = {
      ...windowState,
      ...(bounds !== undefined ? { bounds } : {}),
      maximized: window.isMaximized(),
      fullScreen,
    }
    return windowState
  }
  const stateWriter = createWindowStateWriter(windowStateFile(), snapshot)
  const scheduleState = (): void => stateWriter.schedule()
  window.on('resize', scheduleState)
  window.on('move', scheduleState)
  window.on('maximize', scheduleState)
  window.on('unmaximize', scheduleState)
  window.on('enter-full-screen', scheduleState)
  window.on('leave-full-screen', scheduleState)
  window.on('close', (event) => {
    void stateWriter.flush()
    const action = closeWindowAction({
      platform: process.platform,
      quitting: isExiting(),
      nativeInteraction: nativeInteractions > 0 || rendererRecovery.isRecovering(),
      trayAvailable: tray.isAvailable(),
    })
    if (action === 'close') return
    event.preventDefault()
    if (action === 'hide') {
      window.hide()
      tray.explainBackground()
      interactionAttention.refresh()
    } else {
      focusWindow(window)
      if (action === 'tray-unavailable') {
        void showMessageBox({
          type: 'warning', title: '无法隐藏 Hanekawa',
          message: '托盘不可用，暂时无法隐藏。',
          detail: '保留窗口可让任务继续运行；选择退出会结束应用及其任务。',
          buttons: ['保留窗口', '退出 Hanekawa'], defaultId: 0, cancelId: 0,
        }).then(({ response }) => { if (response === 1) app.quit() })
      }
    }
  })
  if (process.platform === 'win32') {
    // query-session-end is only an inquiry and may be cancelled by the user.
    window.on('session-end', handleSystemEnd)
  }

  let revealed = false
  const reveal = (): void => {
    if (revealed || window.isDestroyed()) return
    revealed = true
    // `maximize` shows the window itself; full screen needs a shown window.
    if (windowState.maximized) window.maximize()
    window.show()
    if (windowState.fullScreen) window.setFullScreen(true)
  }
  window.once('ready-to-show', reveal)

  // One transport for the whole window; panes are lanes on it, not senders of
  // their own — which is the whole reason the lane mux exists.
  const channel = createElectronMainChannel(mainIpc, window.webContents)
  const mux = createLaneMux(channel)

  // The occupant factory closes the loop: the ShellHost owns lane bookkeeping,
  // and each lane's occupant is a SessionHost wired straight back into it.
  // `shellHost` is assigned below; every callback here fires long after.
  let shellHost: ShellHost<RuntimeHost, SessionPane, SessionWorkspace> | undefined
  const editors = new LocalEditors(
    async file => {
      const image = process.platform === 'darwin' && file.endsWith('.app')
        ? await nativeImage.createThumbnailFromPath(await macIconResource(file), { width: 64, height: 64 })
        : await app.getFileIcon(file, { size: 'normal' })
      return image.toDataURL()
    },
    async file => {
      const error = await electronShell.openPath(file)
      if (error) throw new Error(error)
    },
  )
  const applications = workspaceApplications(window, editors)
  const host = new ShellHost<RuntimeHost, SessionPane, SessionWorkspace>({
    mux,
    scheduler,
    directory,
    chatGptOAuth,
    nextLaneKey: () => `${++laneCounter}`,
    onPreventSleepChanged: (enabled) => powerSave.setEnabled(enabled),
    onNotificationsChanged: (settings) => {
      systemNotifications.setPreferences(settings)
      interactionAttention.refresh()
    },
    createOccupant: (attach) => {
      // A finished turn hands the session's browser tabs back to the user: the
      // 「agent 正在操作」banner goes, and touching the page stops counting as
      // a takeover. The id is read at the event, not captured here — the pane
      // outlives any one session in it.
      const controller = attach.pane.controller
      const offPowerSave = powerSave.watch(controller, {
        isActive: () => controller.isActive(), subscribe: controller.onActivityChange,
      })
      const offTurnEnd = controller.onEvent((event) => {
        if (event.type !== 'turn-end') return
        const session = attach.pane.getSession()
        browserHost.turnEnded(session.id)
        computerHost.turnEnded(session.id)
        systemNotifications.turnEnded(event, session.title ?? '新会话', () => activateNotificationSession(session.id))
      })
      const sessionHost = new SessionHost({
        channel: attach.channel,
        controller: attach.pane.controller,
        runtimeSlot: attach.pane.runtimeSlot,
        project: attach.project.project,
        scope: attach.pane.scope,
        workspace: attach.project.workspace,
        // A pane opened by this lane's host (`open-pane` from its renderer):
        // the host has already registered it in the workspace, the shell
        // attaches its lane — dedup on pane identity activates instead.
        onPaneOpened: (pane) => {
          shellHost?.attachPane(attach.project, pane)
        },
        onPaneClosed: (paneId) => {
          shellHost?.detachLaneBySessionId(paneId, 'pane-closed')
        },
        // The renderer no longer sends `focus-pane` (activation is local to
        // the single window), but the command stays on the wire for the TUI —
        // and it maps naturally onto "activate that pane's lane".
        onFocusPane: (paneId) => {
          const lane = shellHost?.laneForSessionId(paneId)
          if (lane === undefined) return false
          shellHost?.requestActivate(lane)
          return true
        },
        onOpenProject: () => {
          void openProjectInteractive()
        },
        // `open-attachment` resolved to its on-disk path: the host stays
        // Electron-free, so `shell.openPath` lives here. The path is
        // host-derived from a registered `(session, imageId)` pair — never a
        // renderer-supplied `file://` value.
        workspaceApplications: applications,
        onWorkspaceAction: workspaceActions(window, editors),
        onOpenAttachment: async (filePath) => {
          const error = await electronShell.openPath(filePath)
          if (error) throw new Error(error)
        },
        // The shell answers from its lane map so every row the renderer draws
        // is a row it can switch to.
        describePanes: () => shellHost?.describeLanes() ?? [],
        // The host just told its own lane; every other lane and the shell lane
        // are ours to tell.
        onPaneListChanged: () => {
          void computerHost.reapClosedSessions()
          shellHost?.broadcastLanes()
        },
      })
      // Thread turn-ends become coordinator notes, and coordinator turn-ends
      // re-evaluate waking it; the engine ignores lanes with no role.
      const offCoordination = coordinationEngine.attachLane(attach.project.cwd, controller, sessionHost)
      const offAttention = interactionAttention.watch(sessionHost, {
        pending: () => sessionHost.pendingNotificationRequests().map((request) => ({
          ...request, title: attach.pane.getSession().title ?? '新会话',
        })),
        subscribe: (listener) => sessionHost.onStateChange(listener),
        activate: () => { if (canAcceptAction()) shellHost?.requestActivate(attach.lane) },
      })
      // Delegated one for one rather than handing the `SessionHost` over as the
      // occupant: `LaneOccupant` is what `ShellHost` is allowed to say to a
      // lane, and keeping it a three-method view is what stops the shell from
      // reaching into a session's runtime.
      return {
        dispose: () => {
          offPowerSave()
          offAttention()
          offTurnEnd()
          offCoordination()
          sessionHost.dispose()
        },
        refreshAfterConfigChange: (options) => {
          sessionHost.refreshAfterConfigChange(options)
        },
        refreshSessionMeta: (session) => {
          sessionHost.refreshSessionMeta(session)
        },
        activeModelKey: () => sessionHost.activeModelKey(),
        coordination: sessionHost,
      }
    },
    onOpenProject: () => {
      void openProjectInteractive()
    },
    onPickDirectory: (options) => promptForDirectory(options),
    onConfirmSkillImport: (prompt) => promptSkillImport(prompt),
    // 在 Finder 中显示 for a skill's folder: the host resolved the folder
    // through the skills service, so the renderer never names a path here.
    onRevealPath: (target) => {
      electronShell.showItemInFolder(target)
    },
    // 「选择图片」 (S11): the Electron boundary's half of the composer's
    // attachment entrance. Multi-select, images only — every format the import
    // pipeline can classify, so an unsupported one (BMP, say) is *rejected by
    // the pipeline with a reason* rather than never offered at all. The
    // `defaultPath` anchor arrives shell-resolved.
    onPickImages: async (options) => {
      const result = await showOpenDialog({
        title: '选择图片',
        buttonLabel: '添加',
        properties: ['openFile', 'multiSelections'],
        ...(options.defaultPath !== undefined ? { defaultPath: options.defaultPath } : {}),
        filters: [{ name: '图片', extensions: IMAGE_PICKER_EXTENSIONS }],
      })
      if (result.canceled) return undefined
      return result.filePaths
    },
    // The sidebar's history is every *added* project, most of them without an
    // open runtime — the registry is the source, read live so a project added
    // by another window (or a stale root) is never cached wrong.
    knownProjects: async () =>
      (await loadRecentProjects()).filter(
        (cwd) => !isGlobalWorkspaceRoot(cwd) && existsSync(cwd),
      ),
    // A history row of a not-yet-open project bootstraps it on demand, over
    // the session the click named.
    ensureProject: async (cwd, options) => (await ensureProject(cwd, options)).entry,
    ensureProjectFresh: async (cwd) => {
      const { entry, session } = await ensureProject(cwd)
      return { entry, ...(session ? { session } : {}) }
    },
    // The write half of "从侧边栏移除": registry only. The shell has already
    // closed the lanes by the time this runs, and nothing on disk is deleted —
    // opening the directory again restores the group and its history.
    onForgetProject: async (cwd) => {
      await forgetRecentProject(cwd)
    },
    // Returned rather than fired-and-forgotten: the shell awaits it so "code is
    // not installed" comes back as a `fail` the renderer writes into the
    // transcript, instead of a native box no test can see. A `target` (T15) is
    // one search hit's file and line, already resolved and bounded host-side.
    onEditorOptions: preferred => editors.list(preferred),
    onOpenInEditor: (cwd, target) => editors.open(cwd, target),
    // The overlay is drawn by the OS, so the renderer — where the theme
    // preference lives — cannot repaint it itself. `setTitleBarOverlay` only
    // exists on Windows; elsewhere the command still answers `ok`, because the
    // shell treats a missing overlay as "this platform has none".
    onWindowTheme: ({ theme, preference }) => {
      // Native surfaces follow the app rather than the OS: the traffic lights,
      // dialogs, a `<select>`'s popup, scrollbars and the embedded browser's
      // `prefers-color-scheme`. Set only on a change — every assignment makes
      // Chromium re-evaluate the media query in every renderer.
      if (nativeTheme.themeSource !== preference) nativeTheme.themeSource = preference
      // The window's own fill shows wherever the document has not painted yet:
      // the edge a Windows resize drag uncovers, a reload's first frame. Left
      // dark under a light theme, it flashed black there. A window with a
      // backdrop keeps the clear fill — an opaque one would cover the material.
      if (process.platform !== 'darwin' && !WINDOW_MATERIAL) window.setBackgroundColor(WINDOW_BACKGROUND[theme])
      // Remembered for the next launch's first frame.
      if (windowState.theme !== theme || windowState.themePreference !== preference) {
        windowState = { ...windowState, theme, themePreference: preference }
        stateWriter.schedule()
      }
      if (process.platform === 'darwin') return
      window.setTitleBarOverlay(WINDOW_CHROME[theme])
    },
    // A prompt is waiting. Only while the user is elsewhere: the window in front
    // already shows the card, and flashing it would be nagging.
    onRequestAttention: () => {
      if (window.isDestroyed() || window.isFocused()) return
      if (process.platform === 'darwin') app.dock?.bounce('informational')
      else window.flashFrame(true)
    },
    browser: browserTabs,
    computer: computerHost,
    openComputerPermission: async (target, prompt) => {
      if (process.platform !== 'darwin') throw new Error('桌面控制权限设置仅适用于 macOS')
      if (target === 'accessibility' && prompt) systemPreferences.isTrustedAccessibilityClient(true)
      const pane = { accessibility: 'Accessibility', screenRecording: 'ScreenCapture', inputMonitoring: 'ListenEvent' }[target]
      await electronShell.openExternal(`x-apple.systempreferences:com.apple.preference.security?Privacy_${pane}`)
    },
    coordination,
    coordinationMigrationFindings: () => coordinationMigrationFindings,
    isQuitting: () => isExiting(),
  })
  shellHost = host

  // The tab host is the only side that knows a page finished loading or changed
  // its title; the shell lane is the only way to tell the renderer. Bursts are
  // already coalesced upstream, so this is one call per page load, not five.
  const stopTabUpdates = browserTabs.onChanged((tabs) => {
    host.broadcastBrowserState(tabs)
  })
  // Every thread-table write, from the service and the wake engine alike;
  // the host coalesces them per project before re-reading the table.
  const stopThreadUpdates = coordination.onThreadsChanged((cwd) => host.broadcastCoordinationThreads(cwd))
  // Switching apps leaves the current conversation and its window capture intact.
  const updateComputerPreview = () => computerHost.setPreviewVisible(
    !window.isDestroyed() && window.isVisible() && !window.isMinimized())
  window.on('show', updateComputerPreview)
  window.on('hide', updateComputerPreview)
  window.on('minimize', updateComputerPreview)
  window.on('restore', updateComputerPreview)
  window.webContents.on('render-process-gone', () => computerHost.setPreviewSurface(null))
  // Dim inactive chrome and clear the Windows taskbar flash on focus.
  window.on('focus', () => {
    interactionAttention.refresh()
    window.flashFrame(false)
    host.broadcastWindowFocus(true)
  })
  window.on('blur', () => {
    interactionAttention.refresh()
    host.broadcastWindowFocus(false)
  })
  window.on('hide', () => interactionAttention.refresh())
  window.on('minimize', () => interactionAttention.refresh())

  const built: Shell = { window, host }
  shell = built

  // The renderer is gone: every lane dies with it. The transport is already
  // dead by the time 'closed' fires, so `detachLane`'s control frames are
  // dropped by the mux and the local cleanup is the whole job.
  window.on('closed', () => {
    // Before the guard: the tab host outlives the window, and a failed load
    // destroys the window after `shell` was already reset.
    stopTabUpdates()
    stopThreadUpdates()
    host.dispose()
    if (shell !== built) return
    computerHost.setPreviewVisible(false)
    computerHost.setPreviewSurface(null)
    shell = undefined
    // Before the lanes: `detachLane` closes each lane's tabs one by one, and
    // every one of those would be reaching into a `contentView` that is already
    // gone. Dropping the views first makes that a no-op instead of a race.
    browserTabs.detachWindow()
    for (const key of host.laneKeys()) host.detachLane(key, 'window-closed')
  })

  try {
    await window.loadFile(join(bundleDir, 'renderer', 'index.html'))
    // `ready-to-show` normally comes first; this is the net for a page whose
    // first paint never reports (it must not leave a loaded window hidden).
    reveal()
  } catch (error) {
    // The one window failed to build: nothing can be shown at all.
    shell = undefined
    if (!window.isDestroyed()) window.destroy()
    throw error
  }

  return built
}

async function teardown(): Promise<void> {
  try {
    chatGptOAuth.cancelLogin()
    await scheduler.stop()
    await computerHost.dispose()
    // Lanes first, in the fixed order inside `workspace.close`
    // (`interrupt('exit')` → controller → slot → scope), then the projects: a
    // project shut down under a live pane pulls the tools out from beneath a turn
    // that is still draining. `detachLane` skips project shutdown while quitting
    // — `shutdownAll` owns that ordering.
    if (shell) {
      for (const key of shell.host.laneKeys()) shell.host.detachLane(key, 'app-quit')
      if (!shell.window.isDestroyed()) shell.window.destroy()
    }
    // After the window, like every other native child: a `WebContentsView` whose
    // parent is already destroyed has nothing left to detach from, and this call
    // is then only closing whatever web contents outlived it.
    browserHost.dispose()
    browserTabs.dispose()
    // Bounded, because `before-quit` has already cancelled the real quit and is
    // waiting on this: an unbounded await here is how "the window closed but the
    // process is still running" happens. Timing out is not a failure to report to
    // the user — there is no UI left — so it goes to stderr like every other
    // main-process diagnostic.
    const outcome = await directory.shutdownAll('app-quit', { timeoutMs: SHUTDOWN_DEADLINE_MS })
    if (outcome === 'timed-out') {
      console.error(`[hanekawa] shutdown did not drain in ${SHUTDOWN_DEADLINE_MS}ms; quitting anyway`)
    }
  } finally {
    disposeBackground()
  }
}

/**
 * An already-open project: focus the window and activate its newest lane —
 * the single-window equivalent of raising that project's window.
 */
function focusProject(project: ProjectEntry): void {
  if (!canAcceptAction()) return
  const built = shell
  if (!built || built.window.isDestroyed()) return
  focusWindow(built.window)
  const lanes = built.host.describeLanes().filter((lane) => lane.projectRoot === project.root)
  const latest = lanes.at(-1)
  if (latest) built.host.requestActivate(latest.lane)
}

/**
 * Opens a session's lane for coordination. The window is built first when
 * there is none, so a cold-opened thread or a wake still has a lane to run on.
 */
async function openCoordinationLane(
  cwd: string,
  sessionId: string,
  activate: boolean,
): Promise<CoordinationLaneControl> {
  const built = await ensureShell()
  return built.host.openLaneForCwd(cwd, sessionId, activate)
}

/** A coordination notice as an OS notification; clicking it brings that session's lane forward. */
function notifyCoordination(notice: { title: string; body: string; sessionId: string }): void {
  systemNotifications.coordination(notice.title, notice.body, () => activateNotificationSession(notice.sessionId))
}

function activateNotificationSession(sessionId: string): void {
  if (!canAcceptAction()) return
  const built = shell
  if (!built || built.window.isDestroyed()) return
  focusWindow(built.window)
  const lane = built.host.laneForSessionId(sessionId)
  if (lane !== undefined) built.host.requestActivate(lane)
}

function mainWindowFocused(): boolean {
  const window = liveWindow()
  return window !== undefined && window.isVisible() && !window.isMinimized() && window.isFocused()
}

function focusWindow(window: BrowserWindow): void {
  focusBackgroundWindow(window)
}

function showMainWindow(): void {
  if (!canAcceptAction()) return
  const window = liveWindow()
  if (window && !creatingShell) focusWindow(window)
  else reopenWindow()
}

function resumePowerSave(): void { powerSave.resume() }

function handleSystemEnd(): void {
  systemEnding = true
  void teardown().catch((error) => console.error('[hanekawa] 系统结束时未完成排空：', error))
}

function disposeBackground(): void {
  unwatchComputerDesktop?.()
  unwatchComputerStatus?.()
  powerMonitor.removeListener('resume', resumePowerSave)
  powerMonitor.removeListener('shutdown', handleSystemEnd)
  powerSave.dispose()
  tray.dispose()
  computerStatusTray.dispose()
  interactionAttention.dispose()
  systemNotifications.dispose()
}

/**
 * Keep every navigation out of the pane's own window.
 *
 * The renderer is a single `loadFile`, so following a link in place would replace
 * the whole UI with a web page and leave every `SessionHost` talking to a
 * renderer that no longer exists. Markdown links (`dom/markdownView.ts`) carry
 * `target="_blank"`, which lands in `setWindowOpenHandler`; `will-navigate`
 * catches the rest (a dragged URL, a same-window link a future view forgets to
 * mark). Both hand `http(s)` to the OS browser and drop anything else — the href
 * already passed `safeHref` in the parser, and this is the second net.
 *
 * Untested, like everything else in this file: `main.ts` cannot be imported under
 * plain node.
 */
function guardNavigation(window: BrowserWindow): void {
  const openExternally = (url: string): void => {
    if (/^https?:\/\//i.test(url)) void electronShell.openExternal(url)
  }

  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url)
    return { action: 'deny' }
  })

  window.webContents.on('will-navigate', (event, url) => {
    event.preventDefault()
    openExternally(url)
  })
}

/**
 * MCP trust prompt. `confirmMcpTrust` is awaited inside `bootstrap()`, before
 * any channel exists, so this cannot be a renderer dialog — a native modal is
 * the only thing available this early. Every project asks for its own servers.
 *
 * The async `showMessageBox` answers `{ response }`; `showMessageBoxSync`,
 * which this used before, answers the bare button *index* — and reading
 * `.response` off that number once made this return `undefined`, silently
 * rejecting every server even when the user clicked 信任. The async form is
 * also the one that can take a parent window without blocking the main loop.
 */
async function promptTrustMcpServer(
  name: string,
  server: McpServerConfig,
): Promise<boolean> {
  const detail =
    server.transport === 'stdio'
      ? `命令：${[server.command, ...(server.args ?? [])].filter(Boolean).join(' ')}`
      : server.url
        ? `地址：${server.url}`
        : '未知的连接方式'
  const options: MessageBoxOptions = {
    type: 'question',
    buttons: ['信任', '拒绝'],
    // Both default to Reject: a dismissed dialog must not grant trust.
    defaultId: 1,
    cancelId: 1,
    title: '信任 MCP 服务器',
    // The line macOS shows in bold — it draws no title at all.
    message: `要信任 MCP 服务器「${name}」吗？`,
    detail,
  }
  // Parented when a window exists (a project opened after the first): a sheet
  // on macOS, a modal owned by the window on Windows. The first project's
  // servers are asked before any window is built, so that one floats.
  const { response } = await showMessageBox(options)
  return response === 0
}

/**
 * Import confirmation for a skill that can do more than supply text.
 *
 * The same native modal as the MCP prompt above and for the same reason: an
 * import runs inside a settings change on the host, where there is no renderer
 * dialog to put up. `willBeDisabled` is the high-risk case — the copy lands
 * switched off, so the button says so rather than reading as a plain 导入.
 */
async function promptSkillImport(prompt: SkillImportPrompt): Promise<boolean> {
  const findings = prompt.inspection.findings.map((finding) => `• ${finding.message}`).join('\n')
  const options: MessageBoxOptions = {
    type: 'warning',
    buttons: [prompt.willBeDisabled ? '导入并保持关闭' : '导入', '取消'],
    // Both default to Cancel: a dismissed dialog must not import anything.
    defaultId: 1,
    cancelId: 1,
    title: '导入技能',
    message: `技能「${prompt.name}」${prompt.risk === 'high' ? '可以自动执行命令。' : '带有可执行内容。'}`,
    detail: [
      findings || undefined,
      `来源：${prompt.source}`,
      prompt.willBeDisabled ? '导入后默认关闭，在详情页读过内容再打开。' : undefined,
    ].filter(Boolean).join('\n\n'),
  }
  const { response } = await showMessageBox(options)
  return response === 0
}

/**
 * Where a fresh launch lands.
 *
 * An explicit `--cwd=` wins. Otherwise the registry's answer to
 * “最近一次会话的目录”： the project whose newest session is the newest
 * anywhere, the most recently added project when nothing has sessions yet, or
 * the global workspace (the home directory) when no project has ever been
 * added — the welcome-screen state whose records land in `~/.hanekawa`.
 */
async function resolveStartupProject(): Promise<string> {
  const explicit = explicitCwd()
  if (explicit !== undefined) return explicit
  return (await resolveStartupRoot()).root
}

/**
 * Promotes the retired per-project scheduling values once, before any project
 * opens.
 *
 * Fail-open: a migration that cannot finish logs and leaves the old files
 * untouched; the next launch retries. Nothing here blocks the app from
 * starting on the global config that is already there.
 */
async function migrateCoordinationOnce(): Promise<void> {
  try {
    await settingsConfig.load()
    const result = await migrateCoordinationSettings({
      config: settingsConfig,
      roots: await loadRecentProjects(),
    })
    coordinationMigrationFindings = result.findings
    for (const finding of result.findings) console.warn(`[hanekawa] 调度设置迁移：${finding}`)
  } catch (error) {
    // Not "migrated": the old files are untouched and the next launch retries,
    // so the screen says so rather than showing a clean card.
    coordinationMigrationFindings = [`旧调度设置迁移没有完成（${(error as Error).message}），下次启动会重试。`]
    console.error('[hanekawa] 调度设置迁移失败：', error)
  }
}
