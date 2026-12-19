import { isDeepStrictEqual } from 'node:util'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod/v3'
import { snapshotTokenBytes, pageCursorPattern, findRolePattern, validFindQuery, computerObservationScopes, isNarrowScope, computerTextFields, maxTextSource, maxTextPage, computerBatchSnapshotIssue, computerObservationOperations, computerWindowInputOperations, type ComputerBatchTargetClick, type ComputerActionEffect, type ComputerAppTarget, type ComputerHost, type ComputerRequest, type ComputerResponse, type ComputerOperation, type ComputerObservationScope } from '../../runtime/protocol/computerHost.js'
import { ComputerClient } from './client.js'
import { ComputerTrace } from './diagnostics.js'
import type { WireComputerBinding, WireComputerPreview } from '../shellProtocol.js'
import type { WorkActivity } from '../powerSave.js'
import { ComputerOwnership } from './ownership.js'
import { ComputerError, type Delivery } from './errors.js'
import { ElectronDrag, electronDragViewportSchema } from './electronDrag.js'
import { expandedCapture, validCaptureBudget, pageLeaseSchema, targetProbeSchema, textPageSchema, acknowledgementSchema, actionSchema, bindTargetSchema, listedAppSchema, launchTargetSchema, helloSchema, observationSchema, previewSchema, reopenWindowsSchema, resumeBindingSchema, screenshotSchema, targetWindowSchema, statusSchema, windowSchema, type ComputerNativeEvent, type ComputerNode, type ComputerObservation, type ComputerWindow } from './nativeSchema.js'
import { hasButtonTarget, locateButton } from './locator.js'
import { guardedWindow, trackLocalAction, type LocalEvidence } from './localObservation.js'
import { findElements } from './find.js'
import { restrictedProjectionRoot } from './publicRows.js'
import { captureFrame, captureImage, combinedCaptureSchema, visualContext } from './windowCapture.js'
import { readContent } from './reading.js'
import { isWebSubtree, renderObservation, renderPage, truncationDetails, type Row, type ObservationBaseline } from './observation.js'
import { checkCondition, pollObservation, stableObservation, webState, sampleWebReadiness, type WebReadiness, type ObservationSample } from './wait.js'

function newSnapshotId() {
  return 's' + randomBytes(snapshotTokenBytes).toString('hex')
}

type ScopedObservation = ComputerObservation & { webRoot?: boolean; restrictedProjection?: boolean }
interface ObservationInput {
  probeIndex?: number
  retainClickPath?: true
  windowId?: string
  scope?: ComputerObservationScope
  disableDiffing?: boolean
  rootRef?: string
  onBind?: { reopenIfEmpty: boolean }
  onWindowList?: (windows: ComputerWindow[]) => void
  operation?: 'get_state' | 'find' | 'read_content' | 'after_action'
}

// Some web grids acknowledge AXPress without activating the button.
// Choose one delivery before dispatch, using the unprojected AX ancestry.
function useGridButtonReturn(snapshot: NonNullable<Binding['snapshot']>, index: number) {
  if (snapshot.scope !== 'window' || snapshot.projection) return false
  const { nodes } = snapshot
  const position = nodes.findIndex(node => node.index === index)
  const button = nodes[position]!
  if (button.role !== 'AXButton' || !button.enabled || !button.writableAttributes.includes('AXFocused')) return false
  let depth = button.depth
  let row = false
  for (let i = position - 1; i >= 0 && depth; i--) {
    const parent = nodes[i]!
    if (parent.depth >= depth) continue
    depth--
    if (parent.depth !== depth || parent.role === 'AXWebArea') return false
    if (parent.role === 'AXRow') row = true
    if (parent.role === 'AXTable' || parent.role === 'AXGrid')
      return row && (snapshot.webRoot || isWebSubtree(nodes, parent.index))
  }
  return false
}

interface PageState {
  omitted: readonly Row[]
  offset: number
  cursor: string | null
  sampledAt: number
  windowId?: string
  layout: Map<string, ComputerWindow['bounds']>
  readiness?: WebReadiness
  reasons: string[]
}

interface Binding {
  id: string; sessionId: string; lane: string; client: ComputerClient
  app?: z.infer<typeof helloSchema>; windowId?: string
  windowNumber?: number
  lastWindowId?: number
  lastRevision?: number
  snapshot?: {
    id: string; revision: number; nodes: ComputerNode[]; scope: ComputerObservationScope; webRoot?: boolean
    canSeedDiff?: boolean; textIndices?: Set<number>; published?: boolean
    projection?: 'find' | 'local'; localSource?: ComputerObservation
    subtree?: boolean; restrictedProjection?: boolean; page?: PageState
    rows?: { visible: ReadonlySet<number>; omittedRoots?: ReadonlySet<number> }
  }
  approved?: boolean
  pausedReason?: 'locked'
  previewWanted?: boolean
  previewError?: string
  background?: boolean
  electronDrag?: ElectronDrag
  closing?: Promise<void>
  needsTurnCleanup?: boolean
  inFlight: number
  captureRestricted?: boolean
  captureGeneration?: symbol
  previousScope?: ComputerObservationScope
  previous?: ObservationBaseline
}
type BindInput = Extract<ComputerOperation, { operation: 'bind' | 'launch' }>
type BindTarget = z.infer<typeof bindTargetSchema>
interface PendingConsent {
  target: BindTarget
  ask: NonNullable<ComputerRequest['approveApp']>
  superseded: boolean
}
interface PreviewTarget { binding: Binding; windowId: string; windowNumber: number; streamId: number }
interface NativeCall {
  signal: AbortSignal
  /** Missing only for host-owned cleanup and user-initiated commands. */
  assertCurrent?(): void
}
interface ExecutionControls extends NativeCall {
  assertCurrent(): void
  remainingMs(): number
  markDispatched(): void
  acknowledge(delivery?: Delivery): void
}

// Parsing, rendering and projecting a large AX frame are synchronous. A
// delayed setTimeout callback cannot certify that a result is still on time.
// Use the same deadline adjusted for consent as the native request.
function assertObservationTime(controls: ExecutionControls) {
  controls.assertCurrent()
  if (controls.remainingMs() <= 0) throw new ComputerError('ETIMEDOUT', 'AX observation deadline expired. Read fresh state.')
}

export interface DesktopComputerOptions {
  executable: string
  /** Absence rejects a caller after its pane has closed. Tests can omit this. */
  laneForSession?: (sessionId: string) => string | undefined
  /** Diagnostic tool calls have their own turn IDs but are outside a session turn. */
  isTurnRunning?: (sessionId: string) => boolean
  focusLane?: (lane: string) => void
  platform?: string
}

/** One desktop queue, private persistent helpers and references per app/chat. */
export class DesktopComputerHost implements ComputerHost {
  private sessionLanes = new Map<string, string>()
  private ownership = new ComputerOwnership()
  private listeners = new Set<() => void>()
  private previewListeners = new Set<(event: WireComputerPreview) => void>()
  private dismissedPreviews = new Set<string>()
  private previewLane: string | null = null
  private previewVisible = false
  private previewSequence = 0
  private previewTarget?: PreviewTarget
  private previewRunning?: PreviewTarget
  private previewExecuting = false
  private takingScreenshot = false
  private previewClient?: ComputerClient
  private previewTask?: Promise<void>
  readonly displayActivity: WorkActivity = {
    level: 'display-sleep',
    isActive: () => this.unavailable.size === 0 && [...this.bindings.values()].some(binding =>
      binding.approved && !binding.pausedReason && !binding.client.isBroken && this.ownership.controlsDuringTurn(binding.sessionId)),
    subscribe: listener => this.onStateChange(listener),
  }
  async permissions() {
    const client = this.client('__permissions')
    try {
      const { accessibility, screenRecording, listenEvent } = statusSchema.parse(await client.request('status', {}, AbortSignal.timeout(5000)))
      return { accessibility, screenRecording, listenEvent }
    } finally { await this.close(client) }
  }
  listActiveBindings(): WireComputerBinding[] {
    return [...this.bindings.values()].flatMap(binding => {
      if (!binding.app || !binding.approved) return []
      const selected = binding.app.windows.find(window => window.id === binding.windowId)
      const title = selected?.title
      const driver = this.ownership.driver(binding.sessionId)
      return [{ appId: binding.id, lane: binding.lane, appName: binding.app.name, bundleId: binding.app.bundleId,
        ...(title ? { windowTitle: title } : {}), ...(binding.pausedReason ? { pausedReason: binding.pausedReason } : {}),
        previewAvailable: Boolean(binding.windowNumber && this.previewWindow(binding)),
        previewOpen: Boolean(binding.previewWanted),
        ...(this.previewTarget?.binding === binding ? { previewStreamId: this.previewTarget.streamId } : {}),
        ...(binding.previewError ? { previewError: binding.previewError } : {}),
        executing: !binding.pausedReason && binding.inFlight > 0, takenOver: driver === 'user', active: !binding.pausedReason && driver === 'agent' }]
    })
  }
  onStateChange(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  onPreview(listener: (event: WireComputerPreview) => void) {
    this.previewListeners.add(listener)
    return () => { this.previewListeners.delete(listener) }
  }
  private changed() {
    this.updatePreview()
    for (const listener of this.listeners) listener()
  }
  turnEnded(sessionId: string) {
    this.ownership.turnEnded(sessionId)
    this.enqueueTurnCleanup(sessionId)
    this.changed()
  }
  hasApprovedBinding(sessionId: string, appId: string): boolean {
    const binding = this.bindings.get(appId)
    return binding?.sessionId === sessionId && binding.approved === true && binding.app !== undefined &&
      this.isAppApproved(sessionId, binding.lane, binding.app.bundleId) && !binding.pausedReason && !binding.client.isBroken &&
      (!this.options.laneForSession || this.options.laneForSession(sessionId) === binding.lane)
  }
  private enqueueTurnCleanup(sessionId: string) {
    this.tail = this.tail.then(() => this.cleanTurnInputs(sessionId))
  }
  private async cleanTurnInputs(sessionId: string) {
    await Promise.all([...this.bindings.values()].filter(binding => binding.sessionId === sessionId &&
      binding.needsTurnCleanup && !binding.pausedReason && !binding.client.isBroken).map(async binding => {
      binding.needsTurnCleanup = false
      const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(1500)])
      try {
        acknowledgementSchema.parse(await binding.client.request('end_turn', {}, signal))
      } catch {
        // Terminating the helper also releases any focus held by this binding.
        if (!binding.pausedReason && this.bindings.has(binding.id)) await this.drop(binding)
      }
    }))
  }
  async releaseByUser(appId: string) {
    const binding = this.bindings.get(appId)
    if (!binding) return
    this.takeOver(binding.sessionId)
    await this.drop(binding)
  }
  setPreviewSurface(lane: string | null): void {
    if (lane === this.previewLane) return
    this.previewLane = lane
    this.changed()
  }

  setPreviewVisible(visible: boolean): void {
    if (visible === this.previewVisible) return
    this.previewVisible = visible
    this.changed()
  }

  async setPreviewByUser(appId: string, enabled: boolean): Promise<void> {
    const binding = this.bindings.get(appId)
    if (!binding?.approved) throw new Error('此应用的桌面控制已释放')
    if (this.unavailable.size || binding.pausedReason) throw new Error('桌面暂停期间无法切换预览')
    if (enabled) {
      if (!binding.windowNumber || !this.previewWindow(binding)) throw new Error('选择可预览的窗口后再试')
      this.dismissedPreviews.delete(binding.sessionId)
      this.selectPreview(binding)
      if (this.previewLane !== binding.lane || !this.previewVisible) this.options.focusLane?.(binding.lane)
    } else {
      this.dismissedPreviews.add(binding.sessionId)
      binding.previewWanted = false
      binding.previewError = undefined
    }
    this.changed()
    await this.previewTask
    if (enabled && binding.previewError) throw new Error(binding.previewError)
  }

  private previewWindow(binding: Binding): string | undefined {
    if (!binding.approved || binding.pausedReason || binding.client.isBroken) return
    return binding.app?.windows.find(window => window.id === binding.windowId && window.role === 'AXWindow')?.id
  }

  private selectPreview(binding: Binding): void {
    for (const other of this.bindings.values()) if (other.sessionId === binding.sessionId) {
      other.previewWanted = other === binding
      other.previewError = undefined
    }
  }

  private showPreviewAutomatically(binding: Binding): void {
    if (!binding.windowNumber || !this.previewWindow(binding) || this.dismissedPreviews.has(binding.sessionId) ||
      [...this.bindings.values()].some(other => other.sessionId === binding.sessionId && other.previewWanted)) return
    this.selectPreview(binding)
    this.changed()
  }

  private updatePreview(): void {
    const binding = this.previewVisible && this.previewLane !== null && !this.unavailable.size && !this.takingScreenshot
      ? [...this.bindings.values()].find(item => item.lane === this.previewLane && item.previewWanted && !item.previewError)
      : undefined
    const windowId = binding && this.previewWindow(binding)
    if (binding?.windowNumber && windowId) {
      if (this.previewTarget?.binding !== binding || this.previewTarget.windowId !== windowId ||
          this.previewTarget.windowNumber !== binding.windowNumber) {
        this.previewTarget = { binding, windowId, windowNumber: binding.windowNumber, streamId: ++this.previewSequence }
      }
    } else {
      this.previewTarget = undefined
    }
    if (!this.previewTask && this.previewNeedsUpdate()) {
      // Publish the new stream identity before the helper can emit its first frame.
      this.previewTask = this.reconcilePreview().finally(() => {
        this.previewTask = undefined
        this.updatePreview()
      })
    }
  }

  private previewNeedsUpdate(): boolean {
    return this.previewRunning !== this.previewTarget ||
      (this.previewTarget !== undefined && this.previewExecuting !== (this.previewTarget.binding.inFlight > 0))
  }

  private captureClient(stream: PreviewTarget): ComputerClient {
    // Keep ScreenCaptureKit in a dedicated process so ending a capture leaves
    // the input helpers and their bindings intact.
    const client = this.client('__preview', event => {
      if (this.previewClient === client && this.previewTarget === stream && 'streamId' in event) {
        this.publishPreview(stream.binding, event)
      }
    }, () => {
      if (this.previewClient !== client || this.previewTarget !== stream || this.previewRunning !== stream) return
      stream.binding.previewError = '窗口画面采集已停止'
      this.changed()
    })
    this.previewClient = client
    return client
  }

  private async reconcilePreview(): Promise<void> {
    while (this.previewNeedsUpdate()) {
      const target = this.previewTarget
      const running = this.previewRunning
      const executing = (target?.binding.inFlight ?? 0) > 0
      const starting = !running && target !== undefined
      const updating = target !== undefined && target === running
      this.previewRunning = starting || updating ? target : undefined
      this.previewExecuting = (starting || updating) && executing
      if (this.lifetime.signal.aborted) continue
      const client = starting ? this.captureClient(target) : this.previewClient
      if (!client || client.isBroken) {
        if (updating) { target.binding.previewError = '窗口画面采集已停止'; this.changed() }
        if (client) {
          this.previewClient = undefined
          await this.close(client)
        }
        continue
      }
      try {
        const signal = AbortSignal.any([this.lifetime.signal, this.desktop.signal, AbortSignal.timeout(5000)])
        if (starting) {
          const { processId, launchTimeMs } = target.binding.app!
          const { open } = previewSchema.parse(await client.request('set_preview', {
            enabled: true, processId, launchTimeMs, windowNumber: target.windowNumber, streamId: target.streamId, executing,
          }, signal))
          if (!open && this.previewTarget === target) {
            target.binding.previewError = '窗口画面采集已停止'
            this.changed()
          }
        } else if (updating) {
          acknowledgementSchema.parse(await client.request('preview_activity', { executing }, signal))
        } else {
          previewSchema.parse(await client.request('set_preview', { enabled: false }, signal))
        }
      } catch (error) {
        if ((starting || updating) && this.previewTarget === target) {
          target!.binding.previewError = (error as ComputerError).code === 'PERMISSION_REQUIRED'
            ? '请在系统设置中授予 Hanekawa 屏幕录制权限后重试'
            : message(error)
          this.changed()
        }
      } finally {
        if ((!starting && !updating) || client.isBroken) {
          if (this.previewClient === client) this.previewClient = undefined
          await this.close(client)
        }
      }
    }
  }
  private async captureScreenshot(binding: Binding, method: 'screenshot' | 'observe_with_screenshot', windowId: string, windowNumber: number, controls: ExecutionControls): Promise<unknown> {
    // ScreenCaptureKit's one-shot capture can interrupt the live window stream.
    this.takingScreenshot = true
    this.changed()
    try {
      const start = performance.now()
      await this.previewTask
      this.trace?.stage('preview_wait', performance.now() - start)
      assertObservationTime(controls)
      this.assertObservationOwner(binding, binding.client)
      return await this.native(binding.client, method, { windowId, windowNumber }, controls)
    } finally {
      this.takingScreenshot = false
      this.changed()
    }
  }
  private takeOver(sessionId: string, interrupt = true) {
    this.ownership.markTakenOver(sessionId, interrupt)
    for (const binding of this.bindings.values()) if (binding.sessionId === sessionId) {
      binding.snapshot = undefined
      binding.previous = undefined
      binding.previousScope = undefined
    }
    this.enqueueTurnCleanup(sessionId)
    this.changed()
  }
  private tail: Promise<unknown> = Promise.resolve()
  private lifetime = new AbortController()
  private desktop = new AbortController()
  private unavailable = new Set<'suspended' | 'locked'>()
  private bindings = new Map<string, Binding>()
  // An unanswered prompt is not a process lease. Remember intervening claims
  // only for outstanding prompts, even if the new owner releases before reply.
  private pendingConsents = new Set<PendingConsent>()
  private approvedApps = new Map<string, { lane: string; bundles: Set<string> }>()
  private lanes = new Map<string, AbortController>()
  private clients = new Map<ComputerClient, string>()
  private closing = new Map<ComputerClient, Promise<void>>()
  private closingDrags = new Set<Promise<void>>()
  private queued = 0
  private trace?: ComputerTrace
  constructor(private readonly options: DesktopComputerOptions) {}

  async run(request: ComputerRequest): Promise<ComputerResponse> {
    // Even observing a new turn revokes the previous owner's pending work.
    if (request.signal?.aborted) throw new ComputerError('ABORTED', 'Computer operation cancelled before dispatch.')
    if (this.unavailable.has('suspended')) throw desktopSuspended()
    if (this.unavailable.has('locked')) throw desktopLocked()
    if (this.queued >= 64) throw new ComputerError('TARGET_BUSY', 'Too many queued desktop calls.')
    const trace = new ComputerTrace(request)
    const lane = this.lane(request.sessionId)
    this.sessionLanes.set(request.sessionId, lane)
    const release = request.input.operation === 'release'
    const agentTurn = this.options.isTurnRunning?.(request.sessionId) ?? request.turnId !== undefined
    const turn = this.ownership.observeTurn(request.sessionId, request.turnId, agentTurn)
    const revision = turn.revision
    const revoked = turn.revoked.signal
    if (!release) this.ownership.assertAllowed(request.sessionId, revision)
    this.changed()
    const laneController = this.lanes.get(lane) ?? new AbortController()
    this.lanes.set(lane, laneController)
    const deadline = new AbortController()
    let expiresAt = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const pauseDeadline = () => {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    }
    const armDeadline = (ms: number) => {
      pauseDeadline()
      expiresAt = performance.now() + ms
      timer = setTimeout(() => deadline.abort(new ComputerError('ETIMEDOUT', 'Computer deadline expired. Bind again and observe before repeating input.', 'unknown')), ms)
    }
    armDeadline(request.timeoutMs)
    const approvalSignal = AbortSignal.any([this.lifetime.signal, this.desktop.signal, laneController.signal, ...(release ? [] : [turn.controller.signal]), ...(request.signal ? [request.signal] : [])])
    const signal = AbortSignal.any([approvalSignal, deadline.signal])
    this.queued++
    let started = false
    let queuedAt: number | undefined
    // A pending dispatch has no receipt yet. An explicit native refusal can
    // settle it, whereas an acknowledged but uncertain open stays uncertain.
    let delivery: Delivery | undefined = 'not_delivered'
    const controls: ExecutionControls = {
      signal,
      assertCurrent: () => {
        signal.throwIfAborted()
        if (!release) this.ownership.assertAllowed(request.sessionId, revision)
        if (this.lane(request.sessionId) !== lane) throw new ComputerError('SESSION_CLOSED', 'The calling pane has changed.')
      },
      remainingMs: () => Math.floor(expiresAt - performance.now()),
      markDispatched: () => { if (delivery === 'not_delivered') delivery = undefined },
      acknowledge: (receipt = 'delivered_unverified') => { delivery = receipt },
    }
    const enqueue = (consent?: PendingConsent) => {
      started = false
      const submittedAt = performance.now()
      queuedAt = submittedAt
      const job = this.tail.then(async () => {
        signal.throwIfAborted()
        await this.reapClosedSessions()
        await Promise.all(this.closing.values())
        await Promise.all(this.closingDrags)
        controls.assertCurrent()
        trace.data.queueMs += Math.round(performance.now() - submittedAt)
        queuedAt = undefined
        this.trace = trace
        started = true
        try {
          if ((this.options.platform ?? process.platform) !== 'darwin') throw new ComputerError('UNSUPPORTED', 'The native Computer backend currently supports macOS only. Browser remains available.')
          const { input } = request
          const response = input.operation === 'bind' || input.operation === 'launch'
            ? await this.bind(request, lane, input, controls, consent)
            : await this.execute(input, request.sessionId, lane, controls)
          if (!('envelope' in response)) return response
          if ((response.envelope.error as ComputerError | undefined)?.code === 'USER_TAKEOVER') {
            if (turn.revision === revision && !signal.aborted) this.takeOver(request.sessionId)
          } else if (response.envelope.ok) controls.assertCurrent()
          const action = response.envelope.ok && input.operation !== 'batch' &&
            (response.envelope.data as { action?: unknown } | undefined)?.action
          if ((action || response.image || response.stepImages?.length) && 'appId' in input) {
            // Even without an image the tool crosses an async boundary
            // outside the native queue. Recheck before reporting AX proof.
            const binding = this.bindings.get(input.appId)
            // A failed batch or a scalar selection can end with no
            // snapshot. Optional snapshot identity has an ABA hole here.
            const generation = binding?.captureGeneration
            const client = binding?.client
            response.captureCurrent = () => {
              if (!binding || !client || !generation || binding.captureGeneration !== generation || controls.remainingMs() <= 0) return false
              try { controls.assertCurrent(); this.assertObservationOwner(binding, client); return true }
              catch { return false }
            }
          }
          return response
        } catch (error) {
          // A late completion from an earlier turn must not revoke the next one.
          const interrupted = revoked.aborted
          const native = error instanceof ComputerError ? error : undefined
          if (interrupted || native?.code === 'USER_TAKEOVER') {
            if (!interrupted && !signal.aborted && turn.revision === revision) this.takeOver(request.sessionId)
            // A helper can explicitly reject input before dispatch. An abort
            // reason, in contrast, is not the helper's acknowledgement.
            const nativeReceipt = native?.delivery === 'delivered_unverified' ||
              (native?.code === 'USER_TAKEOVER' && native !== signal.reason && !interrupted)
            const receipt = nativeReceipt ? native.delivery : delivery ?? 'unknown'
            throw new ComputerError('USER_TAKEOVER', native?.code === 'USER_TAKEOVER' ? native.message : 'User took over desktop control.', receipt)
          }
          throw error
        } finally {
          if (this.options.isTurnRunning && !agentTurn) await this.cleanTurnInputs(request.sessionId)
        }
      }).finally(() => { if (this.trace === trace) this.trace = undefined })
      // Only native work and its cleanup own the queue, never a human prompt.
      this.tail = job.catch(() => {})
      return job
    }
    const dispatch = async () => {
      const first = await enqueue()
      if ('envelope' in first) return first
      started = false
      const approvalStart = performance.now()
      const remaining = expiresAt - approvalStart
      pauseDeadline()
      try {
        controls.assertCurrent()
        if (remaining <= 0) throw new ComputerError('ETIMEDOUT', 'Computer deadline expired before app approval.')
        try { await askForConsent(first, AbortSignal.any([approvalSignal, revoked])) }
        finally { trace.stage('app_approval', performance.now() - approvalStart) }
        controls.assertCurrent()
        armDeadline(remaining)
        const resumed = await enqueue(first)
        if (!('envelope' in resumed)) throw new ComputerError('PROCESS_CHANGED', 'Approval target changed. Bind again.')
        return resumed
      } finally { this.pendingConsents.delete(first) }
    }
    const pending = dispatch().finally(() => { this.queued-- })
    try {
      const response = await abortable(pending, signal)
      if (response.envelope.ok) this.acknowledgeObservation(request, response, controls)
      return { ...response, diagnostics: trace.finish(response) }
    }
    catch (error) {
      if (queuedAt !== undefined) trace.data.queueMs += Math.round(performance.now() - queuedAt)
      let failure = error
      if (signal.aborted) {
        const reason = signal.reason as { code?: string; message?: string }
        const disposition = started ? 'unknown' : 'not_delivered'
        failure = new ComputerError(typeof reason?.code === 'string' ? reason.code : 'ABORTED', reason?.message ?? 'Computer operation cancelled.', disposition)
        if (started && (request.input.operation === 'batch' || reason?.code === 'USER_TAKEOVER')) {
          // A batch may still report partial progress; takeover may have a
          // definitive native receipt. Prefer either to the cancellation alone.
          try {
            const response = await pending
            // A user can reclaim the desktop after readback but during
            // end_turn cleanup. The pending single receipt is no longer
            // publishable. Keep only its delivery acknowledgement.
            if (request.input.operation === 'batch' || !response.envelope.ok)
              return { ...response, diagnostics: trace.finish(response) }
          } catch (nativeError) {
            if (nativeError instanceof ComputerError && nativeError.code === 'USER_TAKEOVER') failure = nativeError
          }
        }
      }
      const result = requestFailure(failure, delivery)
      result.diagnostics = trace.finish(undefined, result)
      throw result
    } finally { pauseDeadline() }
  }
  private acknowledgeObservation(request: ComputerRequest, response: ComputerResponse, controls: ExecutionControls): void {
    const data = response.envelope.data as { appId?: string; snapshotId?: string } | undefined
    if (!data?.appId || !data.snapshotId) return
    const binding = this.bindings.get(data.appId)
    controls.assertCurrent()
    if (!binding) throw new ComputerError('DRIVER_LOST', 'AX binding closed before publication. Bind again.')
    const client = binding.client
    this.assertObservationOwner(binding, client)
    const snapshot = binding.snapshot
    if (!snapshot || snapshot.id !== data.snapshotId) return

    const overdue = () => {
      if (controls.remainingMs() > 0) return false
      if (binding.snapshot === snapshot) {
        binding.snapshot = undefined
        binding.previous = undefined
      }
      return true
    }
    if (overdue()) throw new ComputerError('ETIMEDOUT', 'AX publication deadline expired. Read fresh state.')
    // Only a separate, explicitly requested full-window read can lift a
    // capture fence. A wait, page, batch or action readback is not consent.
    const authorizesCapture = request.input.operation === 'get_state' && !request.input.includeScreenshot &&
      request.input.rootRef === undefined && (request.input.scope ?? 'window') === 'window' &&
      snapshot.rows && snapshot.scope === 'window' && !snapshot.projection && !snapshot.subtree
    const commit = () => {
      // The snapshot object doubles as a generation token. A new read,
      // takeover, close or lock supersedes it, even if the appId is reused.
      if (controls.signal.aborted || binding.snapshot !== snapshot || this.bindings.get(binding.id) !== binding ||
          binding.client !== client || client.isBroken || !binding.approved || binding.pausedReason || this.unavailable.size || overdue()) return
      snapshot.published = true
      if (authorizesCapture) binding.captureRestricted = false
      if (snapshot.canSeedDiff) binding.previous = { snapshotId: snapshot.id, revision: snapshot.revision, nodes: snapshot.nodes }
    }
    if (request.afterResultRecorded) request.afterResultRecorded(commit)
    else commit()
  }
  async reapClosedSessions(): Promise<void> {
    const laneForSession = this.options.laneForSession
    if (laneForSession) {
      for (const [sessionId, lane] of this.sessionLanes) if (laneForSession(sessionId) !== lane) {
        this.ownership.forget(sessionId)
        this.dismissedPreviews.delete(sessionId)
        this.sessionLanes.delete(sessionId)
      }
      for (const [sessionId, approved] of this.approvedApps) {
        if (laneForSession(sessionId) !== approved.lane) this.approvedApps.delete(sessionId)
      }
    }
    const stale = [...this.bindings.values()].filter(binding => (!binding.pausedReason && binding.client.isBroken) || (laneForSession && laneForSession(binding.sessionId) !== binding.lane))
    await Promise.all(stale.map(binding => this.drop(binding)))
  }
  closeLane(lane: string): void {
    this.lanes.get(lane)?.abort(new ComputerError('SESSION_CLOSED', 'The calling pane has closed.', 'not_delivered'))
    this.lanes.delete(lane)
    for (const [sessionId, owner] of this.sessionLanes) if (owner === lane) {
      this.ownership.forget(sessionId)
      this.dismissedPreviews.delete(sessionId)
      this.sessionLanes.delete(sessionId)
    }
    for (const [sessionId, approved] of this.approvedApps) {
      if (approved.lane === lane) this.approvedApps.delete(sessionId)
    }
    for (const binding of this.bindings.values()) if (binding.lane === lane) void this.drop(binding)
    for (const [client, owner] of this.clients) if (owner === lane) void this.close(client)
  }
  setDesktopUnavailable(reason: 'suspended' | 'locked', unavailable: boolean): void {
    if (this.lifetime.signal.aborted) return
    if (reason === 'locked') {
      if (unavailable === this.unavailable.has('locked')) return
      if (unavailable) {
        this.unavailable.add('locked')
        for (const binding of this.bindings.values()) {
          if (!binding.approved) continue
          binding.pausedReason = 'locked'
          binding.previewWanted = false
          binding.previewError = undefined
          binding.snapshot = undefined
          binding.previous = undefined
        }
        this.invalidateDesktop(desktopLocked('unknown'))
        this.enqueueLockTransition((binding, signal) => this.pauseLockedBinding(binding, signal))
        this.changed()
      } else {
        this.unavailable.delete('locked')
        if (!this.unavailable.has('suspended')) this.enqueueLockTransition((binding, signal) => this.restoreLockedBinding(binding, signal))
      }
      return
    }

    // A system resume also invalidates bindings when the suspend event was missed.
    if (unavailable) this.unavailable.add(reason)
    else this.unavailable.delete(reason)
    this.invalidateDesktop(desktopSuspended())
    this.approvedApps.clear()
    for (const binding of this.bindings.values()) void this.drop(binding)
    for (const client of this.clients.keys()) void this.close(client)
  }
  private invalidateDesktop(error: ComputerError): void {
    const old = this.desktop
    this.desktop = new AbortController()
    old.abort(error)
  }
  private enqueueLockTransition(transition: (binding: Binding, signal: AbortSignal) => Promise<void>): void {
    const signal = AbortSignal.any([this.desktop.signal, this.lifetime.signal])
    this.tail = this.tail.then(async () => {
      if (signal.aborted) return
      await this.reapClosedSessions()
      if (signal.aborted) return
      await Promise.all([...this.bindings.values()].filter(binding => binding.pausedReason === 'locked')
        .map(binding => transition(binding, signal)))
    })
  }
  private async pauseLockedBinding(binding: Binding, desktopSignal: AbortSignal): Promise<void> {
    binding.needsTurnCleanup = false
    try {
      const signal = AbortSignal.any([desktopSignal, AbortSignal.timeout(5000)])
      targetWindowSchema.parse(await this.native(binding.client, 'set_target_window', { enabled: false }, { signal }))
    } catch {
      // An interrupted or unresponsive helper must exit before any desktop work resumes.
      await this.close(binding.client)
    }
  }
  private async restoreLockedBinding(binding: Binding, desktopSignal: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([desktopSignal, AbortSignal.timeout(5000)])
    const { processId, launchTimeMs, bundleId } = binding.app!
    try {
      if (binding.client.isBroken) {
        await this.close(binding.client)
        if (desktopSignal.aborted || !this.bindings.has(binding.id)) return
        binding.client = this.bindingClient(binding.lane, binding.id)
      }
      const result = resumeBindingSchema.parse(await this.native(binding.client, 'resume_binding', {
        processId, launchTimeMs, bundleId, windowId: binding.windowId, windowNumber: binding.windowNumber,
        lastWindowId: binding.lastWindowId ?? 0, revision: binding.lastRevision ?? 0,
      }, { signal }))
      signal.throwIfAborted()
      if (result.processId !== processId || result.launchTimeMs !== launchTimeMs || result.bundleId !== bundleId) {
        throw new ComputerError('PROCESS_CHANGED', 'The original application process changed while the screen was locked.')
      }
      this.updateWindows(binding, result.windows)
      const windowId = result.windows.find(window => window.id === result.windowId)?.id
      await this.setTargetWindow(binding, windowId, { signal })
      signal.throwIfAborted()
      if (!this.bindings.has(binding.id)) return
      // While paused the lock transition owns disconnects, including EOF
      // immediately after the final acknowledgement.
      if (binding.client.isBroken) return this.drop(binding)
      binding.pausedReason = undefined
      this.changed()
    } catch (error) {
      if (desktopSignal.aborted || !this.bindings.has(binding.id)) return
      if ((error as ComputerError).code === 'PROCESS_CHANGED') this.approvedApps.get(binding.sessionId)?.bundles.delete(bundleId)
      await this.drop(binding)
    }
  }
  async dispose(): Promise<void> {
    this.lifetime.abort(new ComputerError('ABORTED', 'Computer host has closed.', 'unknown'))
    const clients = [...this.clients.keys()]
    const bindings = [...this.bindings.values()].map(binding => this.drop(binding))
    this.approvedApps.clear()
    this.lanes.clear()
    this.sessionLanes.clear()
    this.changed()
    this.listeners.clear()
    this.previewListeners.clear()
    this.dismissedPreviews.clear()
    await Promise.all([...bindings, ...this.closingDrags, ...clients.map(client => this.close(client))])
    await this.tail
    await this.previewTask
  }
  private lane(sessionId: string): string {
    if (this.lifetime.signal.aborted) throw new ComputerError('SESSION_CLOSED', 'Computer host has closed.')
    const lane = this.options.laneForSession ? this.options.laneForSession(sessionId) : sessionId
    if (!lane) throw new ComputerError('SESSION_CLOSED', 'Computer caller has no live pane.')
    return lane
  }
  private client(lane: string, onEvent?: (event: ComputerNativeEvent) => void, onDisconnect?: () => void): ComputerClient {
    const trace = this.trace
    const client = new ComputerClient(this.options.executable, ms => trace?.stage('helper_spawn', ms), onEvent, onDisconnect)
    this.clients.set(client, lane)
    return client
  }
  private close(client: ComputerClient): Promise<void> {
    const held = this.closing.get(client)
    if (held) return held
    const closed = client.close().finally(() => {
      this.clients.delete(client)
      this.closing.delete(client)
    })
    this.closing.set(client, closed)
    return closed
  }
  private drop(binding: Binding): Promise<void> {
    // Disconnect, RPC rejection and explicit release can all observe the same
    // failure. Invalidate once and let every caller await the same exit barrier.
    if (binding.closing) return binding.closing
    binding.snapshot = undefined
    const client = this.close(binding.client)
    const drag = binding.electronDrag?.close()
    if (drag) {
      this.closingDrags.add(drag)
      void drag.finally(() => this.closingDrags.delete(drag))
    }
    binding.closing = drag ? Promise.all([client, drag]).then(() => {}) : client
    if (this.bindings.get(binding.id) === binding) {
      this.bindings.delete(binding.id)
      this.changed()
    }
    return binding.closing
  }
  private async native(client: ComputerClient, method: string, params: Record<string, unknown>, call: NativeCall): Promise<unknown> {
    call.assertCurrent?.()
    const trace = this.trace
    const start = performance.now()
    if (trace) { trace.data.nativeRequests++; if (method === 'observe' || method === 'observe_with_screenshot') trace.data.observations++ }
    try { return await client.request(method, params, call.signal) }
    finally { trace?.stage(method, performance.now() - start) }
  }
  private startExecuting(binding: Binding): void {
    binding.inFlight++
    this.changed()
  }
  private finishExecuting(binding: Binding): void {
    binding.inFlight = Math.max(0, binding.inFlight - 1)
    if (this.bindings.has(binding.id)) this.changed()
  }
  private async execute(input: Exclude<ComputerOperation, BindInput> | ComputerBatchTargetClick, sessionId: string, lane: string, controls: ExecutionControls, batchStep?: { last: boolean; resolved?: ReturnType<typeof locateButton>; origin?: ComputerObservation }): Promise<ComputerResponse> {
    const { signal } = controls
    if (input.operation === 'status' || input.operation === 'list_apps') {
      const client = this.client(lane)
      try {
        const raw = await this.native(client, input.operation, input.operation === 'list_apps' ? { includeLaunchable: input.includeLaunchable } : {}, controls)
        if (input.operation === 'status') {
          const parsed = statusSchema.parse(raw)
          return ok({
            ...parsed,
            ready: parsed.accessibility,
            permissionSettings: {
              accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
              screenRecording: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
            },
          })
        }
        return ok(z.array(listedAppSchema).max(500).parse(raw))
      } finally { await this.close(client) }
    }
    const binding = this.bindings.get(input.appId)
    if (!binding?.approved || binding.sessionId !== sessionId || binding.lane !== lane) throw new ComputerError('SESSION_CLOSED', 'App binding is missing or belongs to another chat. Bind again.')
    if (!batchStep) binding.captureGeneration = Symbol()
    const trackExecution = !batchStep && input.operation !== 'release'
    if (trackExecution) this.startExecuting(binding)
    try {
      if (input.operation === 'batch') return await this.executeBatch(binding, input, controls)
      if (input.operation === 'release') {
        await this.drop(binding)
        return ok({ appId: binding.id, app: binding.app?.name, released: true })
      }
      if (restrictsCapture(input)) binding.captureRestricted = true
      if (input.operation === 'find' || input.operation === 'read_content')
        return await this.projectObservation(binding, input, controls)
      if (input.operation === 'read_page') return await this.readPage(binding, input, controls)
      if (input.operation === 'read_text') return await this.readText(binding, input, controls)
      if (input.operation === 'get_state' || input.operation === 'wait_for') {
        if (input.scope !== undefined && !computerObservationScopes.includes(input.scope))
          throw new ComputerError('INVALID_INPUT', 'Unknown AX scope.')
        if (input.operation === 'wait_for' && input.condition.kind === 'window' && isNarrowScope(input.scope))
          throw new ComputerError('INVALID_INPUT', 'Narrow scopes support element conditions only.')
      }
      if (input.operation === 'get_state') {
        if (input.includeScreenshot) return await this.readCapture(binding, input, controls)
        return ok(await this.observe(binding, input, controls, !batchStep))
      }
      if (input.operation === 'wait_for') {
        const read = input.condition.kind === 'window' ? async (): Promise<ObservationSample> => {
          binding.snapshot = undefined
          const previousWindow = binding.windowId
          await this.selectWindow(binding, input.windowId, controls)
          if (previousWindow !== binding.windowId) binding.previous = undefined
          return { windows: binding.app!.windows }
        } : () => this.sample(binding, {
          windowId: input.windowId, scope: input.scope, retainClickPath: batchStep?.origin ? true : undefined,
        }, controls)
        const start = performance.now()
        const result = await pollObservation(() => {
          assertObservationTime(controls)
          return read()
        }, sample => {
          // A window switch during polling invalidates the workflow even if
          // the original document returns before the condition matches.
          const origin = batchStep?.origin
          const current = sample.observation
          if (origin && (!current || current.windowId !== origin.windowId || !isDeepStrictEqual(current.windows, origin.windows) ||
              !isDeepStrictEqual(documentRoots(current), documentRoots(origin))))
            throw new ComputerError('TARGET_UNVERIFIED', 'The window or document changed during the wait.')
          return checkCondition(input.condition, sample)
        }, input.waitMs, signal)
        this.trace?.stage('condition_wait', performance.now() - start)
        return ok(this.publishPoll(binding, result, controls))
      }
      if (input.operation === 'screenshot') return await this.readCapture(binding, input, controls)
      // Consume references on every attempt, even a stale/unsupported action.
      const snapshot = binding.snapshot
      binding.snapshot = undefined
      const resolved = batchStep?.resolved
      if (!snapshot || ('target' in input ? !resolved : !snapshot.published))
        throw new ComputerError('STALE_SNAPSHOT', 'Read get_state or screenshot before acting.')
      if ('index' in input || 'keepSnapshot' in input || 'targetGuard' in input) throw new ComputerError('INVALID_INPUT', 'Use a published ref, not native action parameters.')
      if ((snapshot.projection || snapshot.scope !== 'window') && computerWindowInputOperations.has(input.operation)) throw new ComputerError('UNSUPPORTED', 'Physical input requires a window snapshot. Read get_state with window scope first.')
      const { operation, appId: _, ...fields } = input
      const params: Record<string, unknown> = resolved ? {
        index: resolved.button.index, revision: snapshot.revision,
        targetGuard: { anchorIndex: resolved.anchor.index, rowIndex: resolved.context && resolved.row?.index, contextIndex: resolved.context?.index },
      } : { ...fields, revision: snapshot.revision }
      if ('snapshotId' in input && input.snapshotId !== snapshot.id) throw new ComputerError('STALE_SNAPSHOT', 'Snapshot expired. Read the app again.')
      delete params.snapshotId
      if ((snapshot.projection || isNarrowScope(snapshot.scope)) && (!('ref' in input) || typeof input.ref !== 'string'))
        throw new ComputerError('STALE_SNAPSHOT', 'A published scoped ref is required.')
      if ('ref' in input && input.ref !== undefined) params.index = this.index(snapshot, input.ref)
      delete params.ref
      if (operation === 'click_at') { params.button ??= 'left'; params.clickCount ??= 1 }
      if (operation === 'scroll' && input.pages === undefined) params.amount ??= 400
      if (input.operation === 'type_text' && !input.foreground) {
        // Recheck after queueing and after any earlier batch steps. The helper
        // also checks this start window after native focus preparation.
        params.startWithinMs = textStartWindow(input, controls)
      }
      if (batchStep && !batchStep.last) params.keepSnapshot = true
      this.showPreviewAutomatically(binding)
      binding.needsTurnCleanup = true
      let delivery
      if (input.operation === 'drag' && !input.foreground && binding.electronDrag?.isAvailable) {
        await this.executeElectronDrag(binding.electronDrag, binding.client, input, snapshot.revision, controls)
        delivery = 'bg_chromium' as const
      } else {
        controls.markDispatched()
        const gridButton = operation === 'click' && !('target' in input) && typeof params.index === 'number' && useGridButtonReturn(snapshot, params.index)
        const action = actionSchema.parse(gridButton
          ? await this.native(binding.client, 'press_key', { ...params, key: 'Return', backgroundOnly: true }, controls)
          : await this.native(binding.client, operation, params, controls))
        delivery = action.delivery
      }
      if (this.trace) {
        this.trace.data.delivery = delivery
        this.trace.data.verified = false
      }
      controls.acknowledge()
      controls.assertCurrent()
      if (batchStep && !batchStep.last) {
        binding.snapshot = snapshot
        return ok({ performed: true })
      }
      try {
        const start = performance.now()
        // A retained batch baseline is not a before-sample for its last
        // step. Never infer the result of an earlier action from a later one.
        const route = input.operation === 'type_text'
          ? delivery === 'fg_physical' || delivery === 'bg_synthetic_focus' || delivery === 'bg_post_to_pid'
          : delivery === 'ax_semantic'
        const probe = !batchStep && !('target' in input) && route && snapshot.localSource && snapshot.localSource.windowId === binding.windowId &&
          typeof params.index === 'number' ? trackLocalAction(snapshot.localSource, params.index, input) : undefined
        let evidence: LocalEvidence | undefined
        let probeIndex = probe?.probeIndex
        const result = await pollObservation(() => {
          assertObservationTime(controls)
          const read = this.sample(binding, { operation: 'after_action', scope: snapshot.scope, onWindowList: probe?.windows, probeIndex }, controls)
          probeIndex = undefined
          return read
        }, (sample, quietMs) => {
          probe?.sample(sample)
          const status = stableObservation(sample, quietMs)
          if (status !== 'settled') return status
          const data = sample.observation
          const observed = data && binding.windowId === data.windowId ? probe?.finish(data) : undefined
          // A verified control can update after an initially quiet frame.
          // Give an actual mismatch a bounded grace period, never retry
          // input or wait speculatively for an unknown business outcome.
          if (quietMs < 500 && (observed?.effect.status === 'unchanged' || observed?.effect.status === 'different')) return
          evidence = observed
          return status
        }, 1000, signal, 2500, undefined, async data => {
          if (probe?.probeIndex === undefined || probe.finish(data)?.effect.status !== 'matched') return
          const same = await this.checkTarget(binding, data, probe.probeIndex, controls)
          if (!same) probe.invalidate()
          return same
        })
        this.trace?.stage('stability_wait', performance.now() - start)
        if (result.wait.status !== 'settled') evidence = undefined
        const published: Record<string, unknown> = this.publishPoll(binding, result, controls,
          snapshot.projection || snapshot.page ? evidence : undefined)
        const effect: ComputerActionEffect = evidence && (published.mode === 'local' || published.complete === true)
          ? evidence.effect : { status: 'unobservable' }
        return ok({ ...published, action: { performed: true, delivery: 'delivered_unverified', verified: effect.status === 'matched', effect } })
      } catch (error) {
        // Input has already happened. Never turn failed observation into a
        // retryable action, or lose the action receipt.
        throw new ComputerError((error as ComputerError).code ?? 'DRIVER_LOST', `Action delivered, but fresh observation failed: ${message(error)}`, 'delivered_unverified')
      }
    } catch (error) {
      const code = (error as ComputerError).code
      const keepsElectronBinding = input.operation === 'drag' && !input.foreground && code === 'USER_TAKEOVER' &&
        binding.electronDrag?.isAvailable && !binding.client.isBroken
      binding.snapshot = undefined
      if (!keepsElectronBinding) await this.handleBindingFailure(binding, signal, error)
      if (error instanceof z.ZodError) throw new ComputerError('DRIVER_LOST', 'Invalid computer helper response. Bind again.', 'unknown')
      throw error
    } finally {
      if (trackExecution) this.finishExecuting(binding)
    }
  }
  private async executeElectronDrag(drag: ElectronDrag, client: ComputerClient, input: Extract<ComputerOperation, { operation: 'drag' }>,
    revision: number, controls: ExecutionControls): Promise<void> {
    const viewport = electronDragViewportSchema.parse(await this.native(client, 'electron_drag_viewport', { revision }, controls))
    let watched = false
    try {
      await drag.drag(input, viewport, controls.signal, async live => {
        acknowledgementSchema.parse(await this.native(client, 'electron_drag_begin', {
          revision, fromX: input.fromX, fromY: input.fromY, toX: input.toX, toY: input.toY, durationMs: input.durationMs ?? 350,
        }, { signal: live, assertCurrent: controls.assertCurrent }))
        watched = true
        controls.assertCurrent()
        controls.markDispatched()
      }, controls.acknowledge)
    } finally {
      if (watched && !client.isBroken) {
        // If shutdown is already closing the helper, its event monitor leaves with it.
        await this.native(client, 'electron_drag_end', {}, { signal: AbortSignal.timeout(750) }).catch(() => {})
      }
    }
  }
  private async executeBatch(binding: Binding, input: Extract<ComputerOperation, { operation: 'batch' }>,
    controls: ExecutionControls): Promise<ComputerResponse> {
    const { signal } = controls
    if (!input.steps.length || input.steps.length > 8 || input.steps.some(s => s.appId !== binding.id ||
      ['status', 'list_apps', 'bind', 'release', 'launch', 'batch', 'read_page', 'read_text', 'find', 'read_content'].includes(s.operation))) throw new ComputerError('INVALID_INPUT', 'Expected 1–8 steps on the selected binding.')
    if ((input.windowId && !computerObservationOperations.has(input.steps[0]!.operation) && input.windowId !== binding.windowId) || (input.snapshotId && input.snapshotId !== binding.snapshot?.id))
      throw new ComputerError('STALE_SNAPSHOT', 'Batch window or snapshot expired.')
    const issue = computerBatchSnapshotIssue(input.steps, binding.snapshot?.id, input.windowId)
    if (issue) throw new ComputerError(issue.code, issue.message)
    const finalStep = input.steps.at(-1)!
    const origin = 'target' in finalStep ? binding.snapshot?.localSource : undefined
    const edits = new Map<string, string>()
    if ('target' in finalStep) {
      const wait = input.steps.at(-2)
      if (!binding.snapshot?.published || !binding.snapshot.canSeedDiff || !origin || !guardedWindow(origin) ||
          !origin.windowId || origin.windowId !== binding.windowId || (input.windowId && input.windowId !== origin.windowId) ||
          (wait?.operation === 'wait_for' && wait.windowId && wait.windowId !== origin.windowId))
        throw new ComputerError('TARGET_UNVERIFIED', 'Start with a complete snapshot of the same ready window.')
      if (hasButtonTarget(origin.nodes, finalStep.target))
        throw new ComputerError('TARGET_UNVERIFIED', 'The target already exists. Check the current state and use its ref.')
    }
    let restricted = binding.captureRestricted
    for (const step of input.steps) {
      if (restrictsCapture(step)) restricted = true
      if (step.operation === 'screenshot' || (step.operation === 'get_state' && step.includeScreenshot))
        checkCaptureRequest(step, restricted)
      if ('index' in step || 'keepSnapshot' in step || 'targetGuard' in step) throw new ComputerError('INVALID_INPUT', 'Use a published ref, not native action parameters.')
      if (binding.snapshot && !binding.snapshot.published && !computerObservationOperations.has(step.operation))
        throw new ComputerError('STALE_SNAPSHOT', 'Read a published snapshot before acting.')
      if (binding.snapshot && (binding.snapshot.projection || binding.snapshot.scope !== 'window') && computerWindowInputOperations.has(step.operation))
        throw new ComputerError('UNSUPPORTED', 'Physical input requires a window snapshot. Read get_state with window scope first.')
      const ref = 'ref' in step ? step.ref : 'rootRef' in step ? step.rootRef : undefined
      if (!binding.snapshot && (!computerObservationOperations.has(step.operation) || ref !== undefined))
        throw new ComputerError('STALE_SNAPSHOT', 'Read fresh state before submitting refs or input.')
      if ((binding.snapshot?.projection || isNarrowScope(binding.snapshot?.scope)) && !computerObservationOperations.has(step.operation) && typeof ref !== 'string')
        throw new ComputerError('STALE_SNAPSHOT', 'A published scoped ref is required.')
      if (ref !== undefined && binding.snapshot) {
        const index = this.index(binding.snapshot, ref, step.operation === 'get_state')
        if (origin && step.operation === 'set_value') edits.set(origin.nodes[index]!.identity, step.value)
      }
    }
    // Avoid completing an initial action when the text alone cannot fit.
    textStartWindow(input, controls)
    const steps: { index: number; operation: string; ok: boolean; wait?: unknown; imageIndex?: number }[] = []
    const stepImages: NonNullable<ComputerResponse['stepImages']> = []
    let delivered = false
    const stepControls = { ...controls, acknowledge: () => { delivered = true; controls.acknowledge() } }
    let last: ComputerResponse = ok({})
    // An error may refresh only the original live window. Never use an
    // absent snapshot or a pending scoped read to authorize a broader one.
    const recoveryWindowId = !binding.captureRestricted && binding.snapshot?.published && binding.snapshot.scope === 'window' && !binding.snapshot.projection && !isNarrowScope(binding.previousScope) &&
      !input.steps.some(step => 'scope' in step && step.scope !== undefined && step.scope !== 'window')
      ? binding.windowId : undefined
    for (const [index, step] of input.steps.entries()) {
      try {
        controls.assertCurrent()
        const final = index === input.steps.length - 1
        let resolved: ReturnType<typeof locateButton> | undefined
        if ('target' in step) {
          const previous = input.steps[index - 1]
          const wait = (last.envelope.data as { wait?: { status: string } }).wait
          const fresh = binding.snapshot
          const current = fresh?.localSource
          if (previous?.operation !== 'wait_for' || wait?.status !== 'matched' || !origin || !current || !fresh?.canSeedDiff || !fresh.rows ||
              current.revision <= origin.revision || binding.windowId !== origin.windowId)
            throw new ComputerError('TARGET_UNVERIFIED', 'Wait must match in the same complete window and document.')
          const editedIndices: number[] = []
          for (const [identity, value] of edits) {
            const field = current.nodes.find(node => node.identity === identity)
            if (!field?.exactState || field.value !== value)
              throw new ComputerError('TARGET_UNVERIFIED', 'The edited field does not confirm the requested value.')
            editedIndices.push(field.index)
          }
          resolved = locateButton(current, fresh.rows.visible, step.target, previous.condition, editedIndices)
          assertObservationTime(controls)
        }
        last = await this.execute(step, binding.sessionId, binding.lane, stepControls, { last: final, resolved, origin })
        const data = last.envelope.data as Record<string, unknown>
        if (last.image && !final) stepImages.push({ ...last.image, step: index })
        steps.push({ index, operation: step.operation, ok: true, ...(data.wait ? { wait: data.wait } : {}),
          ...(last.image ? { imageIndex: stepImages.length + (final ? 1 : 0) } : {}) })
        // An intermediate observation is never a published diff baseline.
        if (!final && computerObservationOperations.has(step.operation)) binding.previous = undefined
      } catch (error) {
        binding.snapshot = undefined
        const cause: unknown = this.isLockAbort(binding, signal) ? signal.reason : error
        const e = cause instanceof ComputerError ? cause : new ComputerError('DRIVER_LOST', message(cause), 'unknown')
        const delivery = delivered ? 'delivered_unverified' : e.delivery
        let live: Record<string, unknown> | undefined
        if (step.operation !== 'screenshot' && !(step.operation === 'get_state' && step.includeScreenshot) &&
            recoveryWindowId && recoveryWindowId === binding.windowId && e.code !== 'WINDOW_CHANGED' &&
            e.code !== 'USER_TAKEOVER' && !signal.aborted && controls.remainingMs() > 0 && this.bindings.has(binding.id) && !binding.client.isBroken) {
          try {
            const refreshed = await this.observe(binding, { windowId: recoveryWindowId, disableDiffing: true }, controls)
            if (refreshed.windowId === recoveryWindowId) {
              // A failed receipt is evidence only, never a live ref or
              // continuation grant. It will not be acknowledged.
              if (refreshed.nextCursor) delete refreshed.snapshotId
              delete refreshed.nextCursor
              delete refreshed.omittedRows
              refreshed.nextRead = 'Refresh get_state before using refs or reading omitted rows.'
              binding.snapshot = undefined
              live = refreshed
            }
          } catch (refreshError) {
            binding.previous = undefined
            await this.handleBindingFailure(binding, signal, refreshError)
          }
        }
        const failure = this.isLockAbort(binding, signal) ? signal.reason as ComputerError : e
        return { stepImages, envelope: { ok: false, error: { code: failure.code, message: failure.message, disposition: { delivery } },
          batch: { completedSteps: index, failedStepIndex: index, skippedSteps: input.steps.length - index - 1,
            steps: [...steps, { index, operation: step.operation, ok: false, delivery: e.delivery }] }, data: live } }
      }
    }
    return { ...last, stepImages, envelope: { ok: true, data: { ...last.envelope.data as object, batch: { totalSteps: steps.length, completedSteps: steps.length,
      steps, delivery: delivered ? 'delivered_unverified' : 'not_delivered', verified: false } } } }
  }
  private async readCapture(binding: Binding, input: CaptureRequest, controls: ExecutionControls): Promise<ComputerResponse> {
    binding.snapshot = undefined; binding.previous = undefined
    checkCaptureRequest(input, binding.captureRestricted)
    const client = binding.client
    const selected = input.windowId ?? binding.windowId
    if (!selected) throw new ComputerError('WINDOW_CHANGED', 'No window is selected. Choose a live windowId before capturing.')
    if (await this.selectWindow(binding, selected, controls) !== selected)
      throw new ComputerError('WINDOW_CHANGED', 'The requested window is no longer available. Use get_state to choose a live windowId before capturing.')
    const frame = captureFrame(binding.app!.windows, selected)
    const number = binding.windowNumber
    if (!number) throw new ComputerError('WINDOW_CHANGED', 'Cannot verify the capture window number. Bind the intended window again.')
    const combined = input.operation === 'get_state'
    const raw = await this.captureScreenshot(binding, combined ? 'observe_with_screenshot' : 'screenshot', selected, number, controls)
    assertObservationTime(controls)
    this.assertObservationOwner(binding, client)
    const { screenshot: shot, observation } = combined ? combinedCaptureSchema.parse(raw)
      : { screenshot: screenshotSchema.parse(raw), observation: undefined }
    this.checkPID(binding, shot.processId)
    if (observation) {
      this.checkPID(binding, observation.processId)
      if (!validCaptureBudget(observation, false)) throw new ComputerError('DRIVER_LOST', 'Unexpected expanded AX screenshot. Bind again.')
    }
    const image = captureImage(shot, selected, number, frame, observation)
    this.checkRevision(binding, shot.revision)
    assertObservationTime(controls)
    if (!observation) {
      const id = newSnapshotId()
      binding.snapshot = { id, revision: shot.revision, nodes: [], scope: 'window' }
      return { envelope: { ok: true, data: { ...this.describe(binding), ...image.sample, snapshotId: id,
        windowNumber: number, coordinateSpace: 'window-local-points', visual: { ax: 'not_requested' } } }, image }
    }
    this.checkRevision(binding, observation.revision)
    this.trace?.sample(observation)
    this.updateWindows(binding, observation.windows)
    const data = this.publish(binding, observation, controls, 'withImage')
    return { envelope: { ok: true, data: { ...data,
      screenshot: { revision: shot.revision, sampledAt: shot.sampledAt, windowId: selected, processId: shot.processId, windowNumber: number },
      atomic: false, imageSizeInPixels: image.sample.imageSizeInPixels } }, image }
  }
  private isAppApproved(sessionId: string, lane: string, bundleId: string): boolean {
    const entry = this.approvedApps.get(sessionId)
    return entry?.lane === lane && entry.bundles.has(bundleId)
  }
  private rememberAppApproval(sessionId: string, lane: string, bundleId: string): void {
    const existing = this.approvedApps.get(sessionId)
    if (existing && existing.lane === lane) {
      existing.bundles.add(bundleId)
      return
    }
    this.approvedApps.set(sessionId, { lane, bundles: new Set([bundleId]) })
  }
  private isLockAbort(binding: Binding, signal: AbortSignal): boolean {
    return binding.pausedReason === 'locked' && (signal.reason as ComputerError | undefined)?.code === 'DESKTOP_LOCKED_PAUSED'
  }
  private async handleBindingFailure(binding: Binding, signal: AbortSignal, error: unknown): Promise<void> {
    binding.snapshot = undefined
    const code = (error as ComputerError).code
    if (code === 'WINDOW_CHANGED' || code === 'ETIMEDOUT') binding.previous = undefined
    if (!this.isLockAbort(binding, signal) && (signal.aborted || binding.client.isBroken ||
      ['DRIVER_LOST', 'PROCESS_CHANGED', 'PERMISSION_REQUIRED'].includes(code) || error instanceof z.ZodError)) {
      await this.drop(binding)
    }
  }
  private bindingClient(lane: string, id: string): ComputerClient {
    // Unlock can replace the input helper while retaining the same appId.
    const currentBinding = (): Binding | undefined => {
      const binding = this.bindings.get(id)
      return binding?.approved && binding.client === client && !binding.pausedReason ? binding : undefined
    }
    const client = this.client(lane, event => {
      const binding = currentBinding()
      if (!binding) return
      switch (event.event) {
        case 'preview_cursor': {
          const target = this.previewTarget
          if (target?.binding === binding && target.windowId === event.windowId) {
            const { event: _, windowId: __, ...cursor } = event
            this.emitPreview({ ...cursor, type: 'computer-preview-cursor', appId: binding.id, streamId: target.streamId })
          }
          break
        }
        case 'electron_drag_takeover': this.takeOver(binding.sessionId); break
        // The native monitor already stops input to this target. Let its
        // in-flight RPC settle so a normal user activation keeps the binding.
        case 'synthetic_focus_takeover': this.takeOver(binding.sessionId, false); break
      }
    }, () => {
      // Idle EOF has no pending request to reject. Retire the stream and
      // notify display-activity subscribers without waiting for the next call.
      const binding = currentBinding()
      if (binding) void this.drop(binding)
    })
    return client
  }
  private publishPreview(binding: Binding, event: Extract<ComputerNativeEvent, { streamId: number }>): void {
    if (this.previewTarget?.binding !== binding || this.previewTarget.streamId !== event.streamId) return
    const identity = { appId: binding.id, streamId: event.streamId }
    let wire: WireComputerPreview
    switch (event.event) {
      case 'preview_closed':
        binding.previewError = event.message
        this.changed()
        return
      case 'preview_frame':
        wire = { ...identity, type: 'computer-preview-frame', width: event.width, height: event.height, jpeg: event.jpeg }
        break
      case 'preview_status':
        wire = { ...identity, type: 'computer-preview-status', minimized: event.minimized }
        break
    }
    this.emitPreview(wire)
  }
  private emitPreview(event: WireComputerPreview): void {
    for (const listener of this.previewListeners) listener(event)
  }

  private async bind(request: ComputerRequest, lane: string, input: BindInput, controls: ExecutionControls,
    consent?: PendingConsent): Promise<ComputerResponse | PendingConsent> {
    if (consent?.superseded) throw new ComputerError('TARGET_BUSY', 'Another binding acquired this app during approval. Bind again.')
    const { signal } = controls
    const { sessionId } = request
    if (this.bindings.size >= 32 || [...this.bindings.values()].filter(b => b.sessionId === sessionId).length >= 8) throw new ComputerError('TARGET_BUSY', 'Release unused app bindings before opening more.')
    const id = `app-${randomUUID()}`
    const client = this.bindingClient(lane, id)
    const binding: Binding = { id, sessionId, lane, client, inFlight: 0 }
    this.bindings.set(binding.id, binding)
    try {
      const target = input.operation === 'bind'
        ? bindTargetSchema.parse(await this.native(binding.client, 'bind', { app: input.app }, controls))
        : launchTargetSchema.parse(await this.native(binding.client, 'resolve_launch', { app: input.app }, controls))
      controls.assertCurrent()
      if (consent && !sameBindTarget(consent.target, target)) {
        throw new ComputerError('PROCESS_CHANGED', 'The approved application changed during approval. Bind again.')
      }
      binding.app = 'processId' in target ? target : undefined
      const launchTarget = 'appPath' in target ? target : undefined
      if (launchTarget && input.operation === 'bind' && input.launchIfNeeded === false) {
        throw new ComputerError('APP_NOT_RUNNING', 'The application is installed but not running.')
      }
      const { bundleId } = target
      const held = [...this.bindings.values()].find(b => b !== binding && b.app && (binding.app ? b.app.processId === binding.app.processId : b.app.bundleId === bundleId))
      if (held) {
        if (held.sessionId !== sessionId) throw new ComputerError('TARGET_BUSY', 'This app is controlled by another chat. Release it there first.')
        this.bindings.delete(binding.id); await this.close(binding.client)
        try { return await this.observeBinding(held, input.windowId, controls, input.operation === 'bind') }
        catch (error) {
          await this.handleBindingFailure(held, signal, error)
          throw error
        }
      }
      if (!consent && request.approveApp && !this.isAppApproved(sessionId, lane, bundleId)) {
        // Release the temporary, possibly pinned helper before yielding. Re-run
        // resolution in a fresh helper on re-entry, before any side effects.
        this.bindings.delete(binding.id)
        await this.close(binding.client)
        controls.assertCurrent()
        const pending = { target, ask: request.approveApp, superseded: false }
        this.pendingConsents.add(pending)
        return pending
      }
      controls.assertCurrent()
      if (this.bindings.get(binding.id) !== binding) throw new ComputerError('SESSION_CLOSED', 'The calling pane has closed.')
      if (launchTarget) {
        if (input.operation === 'launch' && input.backgroundDrag) {
          binding.app = await this.launchElectronDrag(binding, launchTarget, input.waitMs ?? 10000, controls)
        } else {
          controls.markDispatched()
          binding.app = helloSchema.parse(await this.native(binding.client, 'launch', { app: launchTarget.appPath, bundleId,
            ...(input.operation === 'launch' ? { activate: input.activate, waitMs: input.waitMs } : { activate: false }) }, controls))
          controls.acknowledge()
        }
        controls.assertCurrent()
        if (binding.app.bundleId !== bundleId) throw new ComputerError('PROCESS_CHANGED', 'Approved application changed.')
      }
      if (consent) this.rememberAppApproval(sessionId, lane, bundleId)
      for (const pending of this.pendingConsents) {
        if (pending !== consent && ('processId' in pending.target
          ? pending.target.processId === binding.app!.processId
          : pending.target.bundleId === bundleId)) pending.superseded = true
      }
      binding.approved = true
      return await this.observeBinding(binding, input.windowId, controls, input.operation === 'bind' && !launchTarget, true)
    } catch (error) {
      if (!this.isLockAbort(binding, signal)) {
        await this.drop(binding)
      }
      throw error
    }
  }
  private async launchElectronDrag(binding: Binding, target: z.infer<typeof launchTargetSchema>, waitMs: number, controls: ExecutionControls) {
    const { signal } = controls
    const status = statusSchema.parse(await this.native(binding.client, 'status', {}, controls))
    if (!status.accessibility) throw new ComputerError('PERMISSION_REQUIRED', 'Grant Accessibility to Hanekawa before launching Computer targets.')
    const ready = AbortSignal.any([AbortSignal.timeout(waitMs), signal])
    controls.assertCurrent()
    controls.markDispatched()
    const drag = new ElectronDrag(this.options.executable, target.appPath, target.bundleId)
    binding.electronDrag = drag
    try {
      const processId = await drag.ready(ready, controls.acknowledge)
      const call = { signal: ready, assertCurrent: controls.assertCurrent }
      let app: z.infer<typeof helloSchema>
      while (true) {
        try {
          app = helloSchema.parse(await this.native(binding.client, 'bind', { app: target.appPath, expectedProcessId: processId }, call))
          break
        } catch (error) {
          if ((error as ComputerError).code !== 'PROCESS_CHANGED') throw error
          await delay(50, undefined, { signal: ready })
        }
      }
      if (app.processId !== processId || app.bundleId !== target.bundleId) {
        throw new ComputerError('PROCESS_CHANGED', 'Electron launch returned a different application.')
      }
      while (!z.array(windowSchema).max(100).parse(await this.native(binding.client, 'list_windows', {}, call)).length) {
        await delay(50, undefined, { signal: ready })
      }
      return app
    } catch (error) {
      if (ready.aborted && !signal.aborted) throw new ComputerError('ETIMEDOUT', 'Electron did not expose a supported window before the launch deadline.', 'unknown')
      throw error
    }
  }
  private async observeBinding(binding: Binding, windowId: string | undefined, controls: ExecutionControls, reopenIfEmpty: boolean, initializeShield = false): Promise<ComputerResponse> {
    this.startExecuting(binding)
    try {
      const state = await this.observe(binding, { windowId, disableDiffing: true, onBind: { reopenIfEmpty } }, controls)
      if (initializeShield && !binding.windowId) await this.setTargetWindow(binding, undefined, controls)
      if (initializeShield && binding.background) this.showPreviewAutomatically(binding)
      if (!windowId && binding.app!.windows.length === 0) {
        const app = await this.observe(binding, { scope: 'application', disableDiffing: true }, controls)
        if (binding.app!.windows.length === 0) {
          app.text = 'No window is open. Use the application menu to open a window.\n' + app.text
        }
        return ok(app)
      }
      return ok(state)
    } catch (error) {
      if ((error as ComputerError).code !== 'WINDOW_CHANGED') throw error
      binding.snapshot = undefined
      binding.previous = undefined
      return ok({ ...this.describe(binding), complete: false, notice: 'WINDOW_CHANGED',
        text: 'The window changed during binding. Call get_state with this appId to refresh windows and refs.' })
    } finally { this.finishExecuting(binding) }
  }
  private describe(binding: Binding): Record<string, unknown> {
    return { appId: binding.id, app: binding.app?.name, bundleId: binding.app?.bundleId, processId: binding.app?.processId,
      windows: binding.app?.windows, ...(binding.windowId ? { windowId: binding.windowId } : {}),
      ...(binding.electronDrag ? { backgroundDrag: binding.electronDrag.isAvailable } : {}) }
  }
  private checkPID(binding: Binding, processId: number): void {
    if (binding.app?.processId !== processId) throw new ComputerError('PROCESS_CHANGED', 'Target process changed. Bind again.')
  }
  private checkRevision(binding: Binding, revision: number): void {
    if (binding.lastRevision !== undefined && revision <= binding.lastRevision) throw new ComputerError('DRIVER_LOST', 'Computer observation revision did not advance. Bind again.', 'unknown')
    binding.lastRevision = revision
  }
  private updateWindows(binding: Binding, windows: ComputerWindow[]): void {
    binding.app!.windows = windows
    binding.lastWindowId = Math.max(binding.lastWindowId ?? 0, ...windows.map(window => Number(window.id.slice(1))))
  }
  private async selectWindow(binding: Binding, explicit: string | undefined, controls: ExecutionControls, onBind?: { reopenIfEmpty: boolean }): Promise<string | undefined> {
    const schema = z.array(windowSchema).max(100)
    let windows = schema.parse(await this.native(binding.client, 'list_windows', {}, controls))
    if (onBind?.reopenIfEmpty && !explicit && windows.length === 0) {
      controls.assertCurrent()
      controls.markDispatched()
      const reopened = reopenWindowsSchema.parse(await this.native(binding.client, 'reopen_windows', {}, controls))
      controls.acknowledge(reopened.delivery)
      windows = reopened.windows
    }
    controls.assertCurrent()
    this.updateWindows(binding, windows)
    // Resolve focus only when binding. A focus change cannot redirect later input.
    const initial = onBind && (windows.length === 1 ? windows[0] : windows.find(window => window.current))
    const selected = explicit ?? binding.windowId ?? initial?.id
    const next = windows.find(window => window.id === selected)?.id
    if (next !== binding.windowId) await this.setTargetWindow(binding, next, controls)
    if (!next) binding.previous = undefined
    return next
  }
  private async setTargetWindow(binding: Binding, windowId: string | undefined, call: NativeCall): Promise<void> {
    if (binding.windowId !== windowId && binding.previewWanted) {
      binding.previewWanted = false
      binding.previewError = undefined
      this.changed()
    }
    const { windowNumber, background } = targetWindowSchema.parse(await this.native(binding.client, 'set_target_window',
      { enabled: true, ...(windowId ? { windowId } : {}) }, call))
    call.signal.throwIfAborted()
    call.assertCurrent?.()
    binding.windowId = windowId
    binding.windowNumber = windowNumber
    binding.background = background
    this.changed()
  }
  private index(snapshot: NonNullable<Binding['snapshot']>, ref: string, subtree = false): number {
    const prefix = `${snapshot.id}:e`
    const index = typeof ref === 'string' ? Number(ref.slice(prefix.length)) : NaN
    if (!Number.isInteger(index) || ref !== prefix + index || !snapshot.nodes.some(n => n.index === index))
      throw new ComputerError('STALE_SNAPSHOT', 'Element is not in the latest AX snapshot. Read get_state again.')
    const refs = snapshot.rows
    // A shifted number may now belong to a folded caption. Only the
    // current published projection grants refs, even on a small window.
    if (!snapshot.published || !refs || (!refs.visible.has(index) && !(subtree && refs.omittedRoots?.has(index))))
      throw new ComputerError('STALE_SNAPSHOT', 'Use a published row or expand the first omitted ref with rootRef.')
    return index
  }
  // A fresh, single-scope sample. Never submit the query to the helper,
  // select a different window, wake an app, or turn excerpts into a diff base.
  private async projectObservation(binding: Binding, input: Extract<ComputerOperation, { operation: 'find' | 'read_content' }>, controls: ExecutionControls) {
    const { operation, rootRef } = input
    const keys = ['operation', 'appId', 'scope', 'rootRef']
    if (operation === 'find') {
      const { query, role } = input
      if ((query === undefined && role === undefined) ||
          (query !== undefined && (typeof query !== 'string' || !validFindQuery(query))) ||
          (role !== undefined && (typeof role !== 'string' || !findRolePattern.test(role))))
        throw new ComputerError('INVALID_INPUT', 'Supply a visible keyword or exact AX role.')
      keys.push('query', 'role')
    }
    if (Object.keys(input).some(key => !keys.includes(key)) ||
        (input.scope !== undefined && !computerObservationScopes.includes(input.scope)))
      throw new ComputerError('INVALID_INPUT', 'Invalid observation option or AX scope.')
    const old = binding.snapshot
    if (!input.scope && (!old?.rows || (operation === 'read_content' && !old.published) || (old.subtree && rootRef === undefined)))
      throw new ComputerError('STALE_SNAPSHOT', 'Specify a scope or a current subtree rootRef for ' + operation + '.')
    const scope = input.scope ?? old!.scope
    if (scope !== 'application' && !binding.windowId)
      throw new ComputerError('WINDOW_CHANGED', 'Select a live window with get_state before ' + operation + '.')
    binding.previous = undefined
    const data = await this.readObservation(binding, { operation, scope, rootRef }, controls, true)
    if (!data) throw new ComputerError('WINDOW_CHANGED', 'No pinned window to observe.')
    controls.assertCurrent()
    this.assertObservationOwner(binding, binding.client)
    if (data.nodes.some((node, index) => node.index !== index))
      throw new ComputerError('DRIVER_LOST', 'Invalid AX addresses in observation. Bind again.')
    binding.previousScope = scope
    const header = { appId: binding.id, app: binding.app?.name, scope, windowId: data.windowId,
      sampledAt: data.sampledAt, revision: data.revision, baseRevision: null }
    // Unlike find, reading consumes the previous lease without issuing
    // a new one, even for a complete sample. No refs, cursor or diff base.
    if (operation === 'read_content') {
      const content = readContent(data, data.webRoot)
      assertObservationTime(controls)
      return ok({ ...header, mode: 'content', ...(rootRef === undefined ? {} : { subtree: true }), ...content })
    }
    const { result, visible, textIndices } = findElements(data, input.query, input.role, data.webRoot)
    assertObservationTime(controls)
    const id = newSnapshotId()
    if (visible) binding.snapshot = { id, revision: data.revision, nodes: data.nodes, scope, webRoot: data.webRoot,
      projection: 'find', localSource: rootRef === undefined && result.complete && data.localGuard ? data : undefined,
      subtree: rootRef !== undefined, rows: { visible }, textIndices }
    return ok({ ...header, mode: 'find',
      ...(visible?.size ? { snapshotId: id } : {}), ...result })
  }
  // A cursor selects only the next undisplayed rows of one projection.
  // The helper validates ownership/geometry, never receives a cursor,
  // samples fresh content or mutates the native snapshot.
  private async readPage(binding: Binding, input: Extract<ComputerOperation, { operation: 'read_page' }>, controls: ExecutionControls) {
    if (Object.keys(input).some(key => !['operation', 'appId', 'snapshotId', 'cursor'].includes(key)) ||
        typeof input.cursor !== 'string' || !pageCursorPattern.test(input.cursor))
      throw new ComputerError('INVALID_INPUT', 'Use only the published snapshotId and nextCursor.')
    const snapshot = binding.snapshot
    const page = snapshot?.page
    if (!snapshot?.published || !snapshot.rows || !page || page.cursor !== input.cursor || snapshot.id !== input.snapshotId ||
        binding.lastRevision !== snapshot.revision || (snapshot.scope !== 'application' && binding.windowId !== page.windowId))
      throw new ComputerError('STALE_SNAPSHOT', 'Use the latest nextCursor from the current AX snapshot.')
    const client = binding.client
    const lease = pageLeaseSchema.parse(await this.native(client, 'verify_page', { revision: snapshot.revision }, controls))
    controls.assertCurrent()
    this.assertObservationOwner(binding, client)
    this.checkPID(binding, lease.processId)
    if (binding.snapshot !== snapshot || lease.revision !== snapshot.revision || lease.scope !== snapshot.scope)
      throw new ComputerError('STALE_SNAPSHOT', 'AX snapshot changed. Read the same scope again.')
    if (lease.windowId !== page.windowId || lease.windows.length !== page.layout.size ||
        new Set(lease.windows.map(w => w.id)).size !== page.layout.size ||
        lease.windows.some(w => !page.layout.has(w.id) || !sameBounds(page.layout.get(w.id)!, w.bounds)))
      throw new ComputerError('WINDOW_CHANGED', 'Window layout changed. Refresh the same AX scope.')

    const { id, scope, revision } = snapshot
    const rendered = renderPage(id, revision, page.omitted, page.offset)
    if (!rendered) throw new ComputerError('UNSUPPORTED', 'AX row exceeds the display budget. Narrow get_state with rootRef.')
    const visible = new Set(snapshot.rows.visible)
    const textIndices = new Set(snapshot.textIndices)
    for (const { node } of rendered.rows) {
      visible.add(node.index)
      if (node.clipped) textIndices.add(node.index)
    }
    const offset = page.offset + rendered.rows.length
    const remainingRows = page.omitted.length - offset
    const nextCursor = remainingRows ? 'p' + randomUUID() : null
    assertObservationTime(controls)
    // A new publication generation, NOT a new AX snapshot. An earlier
    // callback cannot acknowledge this page even though the ID is unchanged.
    binding.snapshot = { ...snapshot, published: false, rows: { ...snapshot.rows, visible }, textIndices,
      page: { ...page, offset, cursor: nextCursor } }
    return ok({ appId: binding.id, app: binding.app?.name, snapshotId: id, scope, revision, windowId: page.windowId, sampledAt: page.sampledAt,
      mode: 'page', baseRevision: null, complete: false, truncated: true, truncationReasons: [...page.reasons],
      ...(page.readiness ? { readiness: { ...page.readiness } } : {}),
      returnedRows: rendered.rows.length, remainingRows, nextCursor, text: rendered.text,
      nextRead: nextCursor ? 'Use read_page with nextCursor for the remaining captured rows.'
        : 'No more output-budget omissions. Other limits still apply. Refresh the same scope for current evidence.' })
  }
  // A continuation projects one field of an already published snapshot.
  // It cannot observe a new scope, seed a diff, or address an omitted row.
  private async readText(binding: Binding, input: Extract<ComputerOperation, { operation: 'read_text' }>, controls: ExecutionControls) {
    const { ref, field, offset, length } = input
    if (typeof ref !== 'string' || !computerTextFields.includes(field) ||
        !Number.isInteger(offset) || offset < 0 || offset >= maxTextSource ||
        !Number.isInteger(length) || length < 1 || length > maxTextPage)
      throw new ComputerError('INVALID_INPUT', 'Expected a marked field and a bounded UTF-16 range.')
    const snapshot = binding.snapshot
    if (!snapshot?.published) throw new ComputerError('STALE_SNAPSHOT', 'Read get_state and use a published clipped field.')
    const index = this.index(snapshot, ref)
    const node = snapshot.nodes.find(node => node.index === index)!
    const clip = node.clipped?.[field]
    if (ref !== snapshot.id + ':e' + index || !snapshot.textIndices?.has(index) ||
        !node.enabled || node.secure || node.hostedBy || !clip?.readable)
      throw new ComputerError('UNSUPPORTED', 'Only enabled fields marked for continuation on published AX rows support read_text.')
    if (offset >= clip.total) throw new ComputerError('INVALID_INPUT', 'Use an offset before the end of the marked field.')
    const page = textPageSchema.parse(await this.native(binding.client, 'read_text', {
      revision: snapshot.revision, index, field, offset, length,
    }, controls))
    assertObservationTime(controls)
    this.checkPID(binding, page.processId)
    const preview = field === 'value' ? node.value : field === 'title'
      ? node.label.slice(0, clip.shown) : node.label.slice(node.label.length - clip.shown)
    const overlap = preview.slice(offset, offset + page.text.length)
    if (!page.text.startsWith(overlap) || binding.snapshot !== snapshot || page.revision !== snapshot.revision || page.index !== index ||
        page.field !== field || page.offset !== offset || page.total !== clip.total || page.text.length > length)
      throw new ComputerError('DRIVER_LOST', 'Inconsistent Computer text page. Bind again.')
    const end = offset + page.text.length
    return ok({ appId: binding.id, app: binding.app?.name, ref, scope: snapshot.scope, revision: snapshot.revision,
      field, offset, text: page.text, length: page.text.length, total: page.total, unit: 'utf16',
      nextOffset: end < page.total ? end : null, done: end === page.total })
  }
  private async observe(binding: Binding, input: ObservationInput, controls: ExecutionControls, adaptive = !!input.onBind): Promise<Record<string, unknown>> {
    const first = await this.readObservation(binding, input, controls, adaptive)
    const subtree = input.rootRef !== undefined
    const full = input.disableDiffing || subtree
    // A batch-failure refresh and a subtree read must not start a new
    // readiness loop. Only window/web reads opt in.
    if (!first?.windowId || (first.scope !== 'window' && first.scope !== 'web') || subtree || first.truncated || (!input.onBind && input.operation !== 'get_state'))
      return this.publish(binding, first, controls, full, subtree)
    const reason = webState(first)
    if (!reason || reason === 'ready' || reason === 'web_partial' || expandedCapture(first.nodes)) return this.publish(binding, first, controls, full)

    const start = performance.now()
    const windowId = first.windowId, client = binding.client
    try {
      const result = await sampleWebReadiness(first, reason, async (resampleMs, signal) => {
        controls.assertCurrent()
        this.assertObservationOwner(binding, client)
        if (binding.windowId !== windowId) throw new ComputerError('WINDOW_CHANGED', 'Window changed during AX readiness.')
        // No selectWindow, re-open, input or fallback to another window.
        // A failed native read consumes the old refs as usual.
        const next = await this.nativeObservation(binding, first.scope, windowId, { resampleMs }, { ...controls, signal })
        if (!first.bounds || !next.bounds || !sameBounds(first.bounds, next.bounds))
          throw new ComputerError('WINDOW_CHANGED', 'Window moved or resized during AX readiness.')
        return next
      }, controls.remainingMs, controls.signal)
      controls.assertCurrent()
      this.assertObservationOwner(binding, client)
      return this.publish(binding, result.data, controls, full, false, result.readiness)
    } finally { this.trace?.stage('web_readiness', performance.now() - start) }
  }
  private async sample(binding: Binding, input: ObservationInput, controls: ExecutionControls): Promise<ObservationSample> {
    const observation = await this.readObservation(binding, input, controls)
    return { ...(observation ? { observation } : {}), windows: binding.app!.windows }
  }
  private async readObservation(binding: Binding, input: ObservationInput, controls: ExecutionControls, adaptive = false): Promise<ScopedObservation | undefined> {
    const old = binding.snapshot
    binding.snapshot = undefined
    let rootIndex: number | undefined
    const projection = input.operation === 'find' || input.operation === 'read_content'
    let restrictedProjection = false
    if (input.rootRef !== undefined) {
      if (!old) throw new ComputerError('STALE_SNAPSHOT', 'rootRef requires a current AX snapshot.')
      rootIndex = this.index(old, input.rootRef, true)
      restrictedProjection = !!old.restrictedProjection || restrictedProjectionRoot(old.nodes, rootIndex)
      if (restrictedProjection && projection)
        throw new ComputerError('UNSUPPORTED', 'Cannot read this protected or busy subtree.')
    }
    const scope = input.scope ?? (input.rootRef ? old?.scope : undefined) ?? 'window'
    if (scope === 'application' && input.windowId !== undefined) throw new ComputerError('INVALID_INPUT', 'Application scope does not select a window.')
    if (rootIndex !== undefined && scope !== old!.scope) throw new ComputerError('STALE_SNAPSHOT', 'Cannot use rootRef with a different observation scope.')
    const previousWindow = binding.windowId
    const windowScoped = scope !== 'application'
    // A closed pin must not turn a retry into consent to observe the
    // remaining (possibly unrelated) sole window.
    if (isNarrowScope(scope) && !previousWindow && !input.windowId)
      throw new ComputerError('WINDOW_CHANGED', 'Choose a live windowId for this AX scope.')
    if (windowScoped && rootIndex !== undefined && input.windowId !== undefined && input.windowId !== previousWindow)
      throw new ComputerError('STALE_SNAPSHOT', 'Cannot use rootRef with a different window.')
    // Swift resolves the pin before walking AX and returns a fresh catalogue
    // after validating it. Local verification also needs the pre-walk list
    // to catch a transient sheet or focus change.
    const pinned = scope === 'window' && previousWindow && !input.onBind && !input.windowId &&
      !input.onWindowList && rootIndex === undefined && !projection &&
      binding.app!.windows.every(window => window.role === 'AXWindow')
    const selected = !windowScoped ? undefined : projection || pinned ? previousWindow
      : await this.selectWindow(binding, input.windowId, controls, input.onBind)
    input.onWindowList?.(binding.app!.windows)
    if ((windowScoped && previousWindow !== selected) || binding.previousScope !== scope) binding.previous = undefined
    if (windowScoped && !selected) {
      if (isNarrowScope(scope)) throw new ComputerError('WINDOW_CHANGED', 'Choose a live windowId for this AX scope.')
      return undefined
    }
    if (windowScoped && rootIndex !== undefined && selected !== previousWindow) throw new ComputerError('STALE_SNAPSHOT', 'Cannot use rootRef with a different window.')
    // The bounded window sample never requests AXManualAccessibility.
    // Subtrees and other scopes already skip that optional Chromium wake.
    const short = projection && scope === 'window' && rootIndex === undefined
    const options = rootIndex !== undefined ? { rootIndex, revision: old!.revision } : short ? { resampleMs: 1500 } : { probeIndex: input.probeIndex, retainClickPath: input.retainClickPath }
    // Reserve the full native window plus IPC/validation time. This is
    // permission to spend unused budget, not a model-controlled override.
    const grow = adaptive && controls.remainingMs() >= (short ? 1500 : 3000) + 750
    let data: ComputerObservation
    try {
      data = await this.nativeObservation(binding, scope, selected,
        grow ? { ...options, adaptive: true } : options, controls)
    } catch (error) {
      // Confirm closure in the same process. A surviving pin means a
      // sampling failure, never permission to retry AX or replay input.
      if (scope !== 'window' || !selected || (!pinned && input.operation !== 'after_action') ||
          (error as ComputerError).code !== 'WINDOW_CHANGED') throw error
      if (await this.selectWindow(binding, selected, controls)) throw error
      return undefined
    }
    // Application AX also returns a live window list. Retire the selection
    // through the same path as a window switch, without dismissing PiP for
    // the session or treating a hidden surface/failed capture as closure.
    if (scope === 'application' && binding.windowId && !data.windows.some(window => window.id === binding.windowId)) {
      await this.setTargetWindow(binding, undefined, controls)
    }
    if (input.operation === 'read_content' && rootIndex !== undefined && data.nodes.length) {
      const target = old!.nodes.find(n => n.index === rootIndex)!
      // Native re-rooting reassigns identities. Never accept extra roots,
      // changed window ownership or a different kind of element instead.
      if (data.nodes.some((node, i) => i && !node.depth) || data.nodes[0]!.role !== target.role ||
          data.nodes[0]!.windowId !== target.windowId || (target.windowId && data.nodes.some(n => n.windowId && n.windowId !== target.windowId)))
        throw new ComputerError('STALE_SNAPSHOT', 'Subtree or owner changed during reading.')
    }
    if (rootIndex !== undefined) return { ...data, restrictedProjection, webRoot: old!.webRoot || isWebSubtree(old!.nodes, rootIndex) }
    return data
  }
  private assertObservationOwner(binding: Binding, client: ComputerClient): void {
    // A reply can resolve just before another frame in the same chunk
    // poisons the channel and drops its binding, before await resumes.
    if (this.bindings.get(binding.id) !== binding || binding.client !== client || client.isBroken ||
        !binding.approved || binding.pausedReason || this.unavailable.size)
      throw new ComputerError('DRIVER_LOST', 'AX observation lost its binding. Bind again.')
  }
  private async checkTarget(binding: Binding, data: ComputerObservation, index: number, controls: ExecutionControls) {
    const client = binding.client
    const { revision, windowId } = data
    assertObservationTime(controls)
    const result = targetProbeSchema.parse(await this.native(client, 'probe_target', { revision, windowId, index }, controls))
    assertObservationTime(controls)
    this.assertObservationOwner(binding, client)
    if (!result.available) return false
    this.checkPID(binding, result.processId)
    if (result.revision !== revision || result.windowId !== windowId || result.index !== index)
      throw new ComputerError('DRIVER_LOST', 'Inconsistent AX target check. Bind again.')
    return isDeepStrictEqual(data.windows, result.windows)
  }
  private async nativeObservation(binding: Binding, scope: ComputerObservationScope, selected: string | undefined,
    options: { rootIndex?: number; revision?: number; resampleMs?: number; adaptive?: true; probeIndex?: number; retainClickPath?: true }, controls: ExecutionControls): Promise<ComputerObservation> {
    const client = binding.client
    assertObservationTime(controls)
    const raw = await this.native(client, 'observe', { scope, ...(selected ? { windowId: selected } : {}), ...options }, controls)
    assertObservationTime(controls)
    const data = observationSchema.parse(raw)
    assertObservationTime(controls)
    this.assertObservationOwner(binding, client)
    this.checkPID(binding, data.processId)
    if (data.scope !== scope || data.windowId !== selected) throw new ComputerError('WINDOW_CHANGED', 'Observed window changed.')
    if (!validCaptureBudget(data, !!options.adaptive, options.rootIndex !== undefined))
      throw new ComputerError('DRIVER_LOST', 'Unexpected AX collection budget. Bind again.')
    if (!!data.scopeSubtree !== (isNarrowScope(scope) && options.rootIndex !== undefined))
      throw new ComputerError('DRIVER_LOST', 'Unexpected scoped subtree. Bind again.')
    this.checkRevision(binding, data.revision)
    this.trace?.sample(data)
    this.updateWindows(binding, data.windows)
    return data
  }
  private publishPoll(binding: Binding, { sample, wait }: Awaited<ReturnType<typeof pollObservation>>, controls: ExecutionControls,
    local?: LocalEvidence) {
    const data = sample.observation
    if (local && wait.status === 'settled' && data && !sample.pendingWeb && binding.windowId === data.windowId) {
      const id = newSnapshotId()
      const result = local.render(id)
      if (result) {
        assertObservationTime(controls)
        this.assertObservationOwner(binding, binding.client)
        // Deliberately no diff seed, page lease, physical input or window
        // catalogue. Only the recorded row gains a fresh semantic ref.
        binding.previous = undefined
        binding.previousScope = data.scope
        binding.captureRestricted = true
        binding.snapshot = { id, revision: data.revision, nodes: data.nodes, scope: data.scope,
          projection: 'local', localSource: data, rows: { visible: new Set([result.index]) } }
        return { appId: binding.id, app: binding.app?.name, scope: data.scope, sampledAt: data.sampledAt, windowId: data.windowId,
          revision: data.revision, snapshotId: id, baseRevision: null, mode: 'local', complete: false, truncated: false,
          truncationReasons: [], local: result.local, text: result.text, wait,
          nextRead: 'Only this control has a semantic ref. Read get_state in the same scope for context or wait_for to check the outcome.' }
      }
    }
    const readiness: WebReadiness | undefined = sample.pendingWeb
      ? { status: wait.status === 'timed_out' ? 'timed_out' : 'pending', reason: sample.pendingWeb, resamples: 0 }
      : undefined
    const published = this.publish(binding, data, controls, false, false, readiness)
    if (binding.snapshot && (wait.status === 'timed_out' || wait.status === 'unsupported')) binding.snapshot.localSource = undefined
    return { ...published, wait }
  }
  private publish(binding: Binding, data: ScopedObservation | undefined, controls: ExecutionControls, full: boolean | 'withImage' = false, subtree = false, readiness?: WebReadiness): Record<string, unknown> {
    assertObservationTime(controls)
    this.assertObservationOwner(binding, binding.client)
    if (!data) return { ...this.describe(binding), complete: false, text: 'Choose a windowId from windows and call get_state. Use application scope only for app menus or popups.' }
    const id = newSnapshotId()
    const web = webState(data)
    if (!readiness && web && web !== 'ready') readiness = { status: 'pending', reason: web, resamples: 0 }
    const pending = !!readiness && readiness.status !== 'ready'
    const header = { ...this.describe(binding), scope: data.scope, sampledAt: data.sampledAt, windowId: data.windowId,
      revision: data.revision, ...(readiness ? { readiness } : {}),
      // Even titles and bounds of unrelated windows are outside the scope.
      ...(isNarrowScope(data.scope) ? { windows: [{ id: data.windowId }] } : {}) }
    if (data.scopeIssue || data.selectedText) {
      binding.previous = undefined
      binding.previousScope = data.scope
      const selection = data.selectedText
      return { ...header, mode: 'full', baseRevision: null, complete: !!selection && !pending, truncated: data.truncated,
        truncationReasons: data.nativeReasons ?? [], ...(selection
          ? { text: selection.text, selectedTextRange: { start: selection.start, length: selection.length }, unit: 'utf16' }
          : { scopeIssue: data.scopeIssue, text: 'No verified content for this AX scope. Do not infer element absence.' }) }
    }
    // A different focused control, selection or WebArea set is a different
    // root, even when its displayed labels and window haven't changed.
    const rootIds = (nodes: ComputerNode[]) => nodes.filter(node => !node.depth).map(node => node.identity).join(',')
    const previous = binding.previous
    const sameRoots = !isNarrowScope(data.scope) || !previous || rootIds(previous.nodes) === rootIds(data.nodes)
    const rendered = renderObservation(id, data.revision, data.nodes, full || !sameRoots ? undefined : previous, data.webRoot, data.truncated, pending)
    const truncated = data.truncated || rendered.truncated || rendered.fieldTruncated
    const complete = !pending && !truncated
    const details = truncationDetails(data, rendered, pending)
    const visual = full === 'withImage' ? visualContext(data, rendered.visibleIndices, complete) : undefined
    let page: PageState | undefined
    if (rendered.omittedRows?.length) {
      const layout = new Map(data.scope === 'application'
        ? data.windows.map(w => [w.id, { ...w.bounds }] as const)
        : [[data.windowId!, { ...data.bounds! }]])
      if ((data.scope === 'application' && layout.size !== data.windows.length) ||
          data.nodes.some((node, index) => node.index !== index || (node.windowId && !layout.has(node.windowId))))
        throw new ComputerError('DRIVER_LOST', 'Invalid AX addresses or ownership for pagination. Bind again.')
      page = { omitted: rendered.omittedRows, offset: 0, cursor: 'p' + randomUUID(), sampledAt: data.sampledAt,
        windowId: data.windowId, layout, readiness: readiness && { ...readiness }, reasons: [...details.truncationReasons] }
    }
    assertObservationTime(controls)
    binding.snapshot = { id, revision: data.revision, nodes: data.nodes, scope: data.scope, webRoot: data.webRoot, page,
      canSeedDiff: complete && !subtree, textIndices: rendered.textIndices,
      // Keep the same guarded native sample for a possible control check.
      // Full trees retain ordinary diff rendering, not a narrower grant.
      localSource: (complete || page) && !subtree && !pending && !data.truncated && !rendered.fieldTruncated && data.localGuard ? data : undefined,
      subtree, restrictedProjection: data.restrictedProjection, rows: { visible: rendered.visibleIndices, omittedRoots: rendered.omittedRoots } }
    binding.previousScope = data.scope
    // Rendering is not delivery. Only the final accepted result can commit.
    binding.previous = undefined
    return { ...header, snapshotId: id, baseRevision: rendered.baseRevision, mode: rendered.mode,
      ...(data.scope === 'window' ? { boundsInPoints: data.bounds, coordinateSpace: 'window-local-points' } : {}),
      complete, truncated, ...(visual ? { visual } : {}),
      ...details, ...(page ? { nextCursor: page.cursor, omittedRows: page.omitted.length } : {}),
      text: rendered.text }
  }
}

/** A later read may fail before its own dispatch, but it cannot undo an
 * acknowledged side effect. Mere dispatch must not override a native refusal. */
function requestFailure(error: unknown, receipt: Delivery | undefined): ComputerError {
  const failure = error instanceof ComputerError ? error : new ComputerError('DRIVER_LOST', message(error), 'unknown')
  if (receipt === 'delivered_unverified' || (receipt === 'unknown' && failure.delivery === 'not_delivered')) {
    return new ComputerError(failure.code, failure.message, receipt, failure.candidates)
  }
  return failure
}

async function askForConsent({ target, ask }: PendingConsent, signal: AbortSignal): Promise<void> {
  const { name, bundleId } = target
  const app: ComputerAppTarget = { name, bundleId, ...('processId' in target ? { processId: target.processId } : {}) }
  signal.throwIfAborted()
  if (!await abortable(ask(app, signal), signal)) {
    const label = name && name !== bundleId ? `${name} (${bundleId})` : bundleId
    throw new ComputerError('APP_ACCESS_DENIED', `Application access to ${label} was declined.`)
  }
}

function sameBindTarget(approved: BindTarget, actual: BindTarget): boolean {
  if (approved.bundleId !== actual.bundleId) return false
  if ('processId' in approved) {
    return 'processId' in actual && approved.processId === actual.processId && approved.launchTimeMs === actual.launchTimeMs
  }
  return 'appPath' in actual && approved.appPath === actual.appPath
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** Match Swift Character iteration. The helper sleeps 15 ms per background
 * key pair; allow another 10 ms for focus checks, dispatch and scheduling,
 * plus setup/settle time. This is admission control, not a delivery guarantee:
 * never extend the host deadline or replay on a slow target. */
function textStartWindow(input: Extract<ComputerOperation, { operation: 'type_text' | 'batch' }>, controls: ExecutionControls): number | undefined {
  let requiredMs = 0
  for (const step of input.operation === 'batch' ? input.steps : [input]) {
    if (step.operation !== 'type_text' || step.foreground) continue
    requiredMs += 500
    for (const _ of graphemes.segment(step.text)) requiredMs += 25
  }
  if (!requiredMs) return
  const remainingMs = controls.remainingMs()
  if (remainingMs <= requiredMs) throw new ComputerError('INPUT_BUDGET',
    `Background type_text needs more than ${requiredMs} ms with ${Math.max(0, remainingMs)} ms left. Increase timeoutMs or split the text. No keys sent for this step.`)
  return remainingMs - requiredMs
}
function desktopLocked(delivery: 'unknown' | 'not_delivered' = 'not_delivered'): ComputerError {
  return new ComputerError('DESKTOP_LOCKED_PAUSED', 'The screen is locked. Wait for the user to unlock it, then refresh the app state.', delivery)
}
function desktopSuspended(): ComputerError {
  return new ComputerError('DESKTOP_UNAVAILABLE', 'Desktop availability changed. Wake and unlock it, then bind again and observe before continuing.')
}
function ok(data: unknown): ComputerResponse { return { envelope: { ok: true, data } } }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error) }
function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason)
    if (signal.aborted) aborted()
    else signal.addEventListener('abort', aborted, { once: true })
    // Even an already-aborted caller must observe the work it started.
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted))
  })
}

function sameBounds(a: { x: number; y: number; width: number; height: number }, b: typeof a): boolean {
  return ['x', 'y', 'width', 'height'].every(key => Math.abs(a[key as keyof typeof a] - b[key as keyof typeof b]) < 1)
}
type CaptureRequest = Extract<ComputerOperation, { operation: 'get_state' | 'screenshot' }>

function documentRoots(data: ComputerObservation) {
  return data.nodes.filter(n => n.role === 'AXWindow' || n.role === 'AXWebArea' || n.role === 'AXDocument')
    .map(n => [n.role, n.identity, n.hints?.url])
}

function restrictsCapture(input: ComputerOperation | ComputerBatchTargetClick) {
  return input.operation === 'find' || input.operation === 'read_content' ||
    (input.operation === 'get_state' && input.rootRef !== undefined) ||
    ((input.operation === 'get_state' || input.operation === 'wait_for') && isNarrowScope(input.scope))
}

function checkCaptureRequest(input: CaptureRequest, restricted?: boolean) {
  const keys = ['operation', 'appId', 'windowId']
  if (input.operation === 'get_state') {
    if (input.includeScreenshot !== true || (input.scope !== undefined && input.scope !== 'window') || input.rootRef !== undefined)
      throw new ComputerError('INVALID_INPUT', 'Combined screenshots require a complete window read.')
    keys.push('scope', 'disableDiffing', 'includeScreenshot')
  }
  if (Object.keys(input).some(key => !keys.includes(key)))
    throw new ComputerError('INVALID_INPUT', 'Unexpected screenshot option.')
  if (restricted) throw new ComputerError('UNSUPPORTED', 'This scope cannot authorize a screenshot. Read a full window with get_state in a separate call first.')
}
