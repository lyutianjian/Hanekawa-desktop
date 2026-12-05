import { randomUUID } from 'node:crypto'
import { z } from 'zod/v3'
import type { ComputerAppTarget, ComputerHost, ComputerRequest, ComputerResponse, ComputerOperation, ComputerObservationScope } from '../../runtime/protocol/computerHost.js'
import { ComputerClient } from './client.js'
import { ComputerTrace } from './diagnostics.js'
import type { WireComputerBinding } from '../shellProtocol.js'
import { ComputerOwnership } from './ownership.js'
import { ComputerError } from './errors.js'
import { listedAppSchema, launchTargetSchema, helloSchema, observationSchema, screenshotSchema, statusSchema, windowSchema, type ComputerNode, type ComputerObservation } from './nativeSchema.js'
import { renderObservation, type ObservationBaseline } from './observation.js'
import { checkCondition, pollObservation, stableObservation, type ObservationSample } from './wait.js'

interface Binding {
  id: string; sessionId: string; lane: string; client: ComputerClient
  app?: z.infer<typeof helloSchema>; windowId?: string
  lastRevision?: number
  snapshot?: { id: string; revision: number; nodes: ComputerNode[]; scope: ComputerObservationScope }
  approved?: boolean
  previousScope?: ComputerObservationScope
  previous?: ObservationBaseline
}
interface ExecutionControls {
  approvalSignal: AbortSignal
  pauseDeadline(): void
  armDeadline(): void
  markAbortedDuringApproval(): void
}
export interface DesktopComputerOptions {
  executable: string
  /** Absence rejects a caller after its pane has closed. Tests can omit this. */
  laneForSession?: (sessionId: string) => string | undefined
  platform?: string
}

/** One desktop queue, private persistent helpers and references per app/chat. */
export class DesktopComputerHost implements ComputerHost {
  private sessionLanes = new Map<string, string>()
  private ownership = new ComputerOwnership()
  private listeners = new Set<() => void>()
  async permissions() {
    const client = this.client('__permissions')
    try {
      const { accessibility, screenRecording, listenEvent } = statusSchema.parse(await client.request('status', {}, AbortSignal.timeout(5000)))
      return { accessibility, screenRecording, listenEvent }
    } finally { await this.close(client) }
  }
  listActiveBindings(): WireComputerBinding[] {
    return [...this.bindings.values()].flatMap(b => b.app && b.approved ? [{ appId: b.id, lane: b.lane, appName: b.app.name,
      bundleId: b.app.bundleId, takenOver: this.ownership.driver(b.sessionId) === 'user', active: this.ownership.driver(b.sessionId) === 'agent' }] : [])
  }
  onStateChange(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private changed() { for (const listener of this.listeners) listener() }
  turnEnded(sessionId: string) { this.ownership.turnEnded(sessionId); this.changed() }
  async releaseByUser(appId: string) {
    const binding = this.bindings.get(appId)
    if (!binding) return
    this.takeOver(binding.sessionId)
    this.drop(binding)
    await this.close(binding.client)
  }
  private takeOver(sessionId: string) {
    this.ownership.markTakenOver(sessionId)
    for (const binding of this.bindings.values()) if (binding.sessionId === sessionId) binding.snapshot = undefined
    this.changed()
  }
  private tail: Promise<unknown> = Promise.resolve()
  private lifetime = new AbortController()
  private desktop = new AbortController()
  private unavailable = new Set<'suspended' | 'locked'>()
  private bindings = new Map<string, Binding>()
  private approvedApps = new Map<string, { lane: string; bundles: Set<string> }>()
  private lanes = new Map<string, AbortController>()
  private clients = new Map<ComputerClient, string>()
  private closing = new Map<ComputerClient, Promise<void>>()
  private queued = 0
  private trace?: ComputerTrace
  constructor(private readonly options: DesktopComputerOptions) {}

  async run(request: ComputerRequest): Promise<ComputerResponse> {
    if (this.unavailable.size) throw new ComputerError('DESKTOP_UNAVAILABLE', 'The desktop is asleep or locked. Wake and unlock it, then bind again.')
    if (this.queued >= 64) throw new ComputerError('TARGET_BUSY', 'Too many queued desktop calls.')
    const trace = new ComputerTrace(request)
    const lane = this.lane(request.sessionId)
    this.sessionLanes.set(request.sessionId, lane)
    const release = request.input.operation === 'release'
    const turn = this.ownership.observeTurn(request.sessionId, request.turnId)
    const revision = turn.revision
    if (!release) this.ownership.assertAllowed(request.sessionId, revision)
    this.changed()
    const laneController = this.lanes.get(lane) ?? new AbortController()
    this.lanes.set(lane, laneController)
    const deadline = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const pauseDeadline = () => {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    }
    const armDeadline = () => {
      pauseDeadline()
      timer = setTimeout(() => deadline.abort(new ComputerError('ETIMEDOUT', 'Computer deadline expired. Bind again and observe before repeating input.', 'unknown')), request.timeoutMs)
    }
    armDeadline()
    const approvalSignal = AbortSignal.any([this.lifetime.signal, this.desktop.signal, laneController.signal, ...(release ? [] : [turn.controller.signal]), ...(request.signal ? [request.signal] : [])])
    const signal = AbortSignal.any([approvalSignal, deadline.signal])
    this.queued++
    let started = false
    let abortedDuringApproval = false
    let actionDelivered = false
    const controls: ExecutionControls = {
      approvalSignal,
      pauseDeadline,
      armDeadline,
      markAbortedDuringApproval: () => { abortedDuringApproval = true },
    }
    const pending = this.tail.then(async () => {
      signal.throwIfAborted()
      await this.reapClosedSessions()
      await Promise.all(this.closing.values())
      signal.throwIfAborted()
      if (this.lane(request.sessionId) !== lane) throw new ComputerError('SESSION_CLOSED', 'The calling pane has changed.')
      trace.data.queueMs = Math.round(performance.now() - trace.started)
      this.trace = trace
      started = true
      if ((this.options.platform ?? process.platform) !== 'darwin') throw new ComputerError('UNSUPPORTED', 'The native Computer backend currently supports macOS only. Browser remains available.')
      try {
        const response = await this.execute(request, lane, signal, controls, () => { actionDelivered = true })
        if ((response.envelope.error as ComputerError | undefined)?.code === 'USER_TAKEOVER') this.takeOver(request.sessionId)
        return response
      } catch (error) {
        if ((error as ComputerError).code === 'USER_TAKEOVER') this.takeOver(request.sessionId)
        throw error
      }
    }).finally(() => { this.queued--; if (this.trace === trace) this.trace = undefined })
    // The queue waits for process cleanup, even when a caller aborts promptly.
    this.tail = pending.catch(() => {})
    try {
      const response = await abortable(pending, signal)
      return { ...response, diagnostics: trace.finish(response) }
    }
    catch (error) {
      if (!started) trace.data.queueMs = Math.round(performance.now() - trace.started)
      if (started && signal.aborted && (request.input.operation === 'batch' || (signal.reason as ComputerError)?.code === 'USER_TAKEOVER')) {
        try {
          const response = await pending
          return { ...response, diagnostics: trace.finish(response) }
        } catch (nativeError) {
          if ((nativeError as ComputerError).code === 'USER_TAKEOVER') {
            const takeover = nativeError as ComputerError
            takeover.diagnostics = trace.finish(undefined, takeover)
            throw takeover
          }
        }
      }
      let failure = error
      if (signal.aborted) {
        const reason = signal.reason as { code?: string; message?: string }
        const delivery = actionDelivered ? 'delivered_unverified' : (!started || abortedDuringApproval) ? 'not_delivered' : 'unknown'
        failure = new ComputerError(typeof reason?.code === 'string' ? reason.code : 'ABORTED', reason?.message ?? 'Computer operation cancelled.', delivery)
      }
      const result = failure instanceof ComputerError ? failure : new ComputerError('DRIVER_LOST', message(failure), 'unknown')
      result.diagnostics = trace.finish(undefined, result)
      throw result
    } finally { pauseDeadline() }
  }
  async reapClosedSessions(): Promise<void> {
    const laneForSession = this.options.laneForSession
    if (laneForSession) {
      for (const [sessionId, lane] of this.sessionLanes) if (laneForSession(sessionId) !== lane) {
        this.ownership.forget(sessionId)
        this.sessionLanes.delete(sessionId)
      }
      for (const [sessionId, approved] of this.approvedApps) {
        if (laneForSession(sessionId) !== approved.lane) this.approvedApps.delete(sessionId)
      }
    }
    const stale = [...this.bindings.values()].filter(binding => binding.client.isBroken || (laneForSession && laneForSession(binding.sessionId) !== binding.lane))
    for (const binding of stale) { this.bindings.delete(binding.id); binding.snapshot = undefined }
    if (stale.length) this.changed()
    await Promise.all(stale.map(binding => this.close(binding.client)))
  }
  closeLane(lane: string): void {
    this.lanes.get(lane)?.abort(new ComputerError('SESSION_CLOSED', 'The calling pane has closed.', 'not_delivered'))
    this.lanes.delete(lane)
    for (const [sessionId, owner] of this.sessionLanes) if (owner === lane) {
      this.ownership.forget(sessionId)
      this.sessionLanes.delete(sessionId)
    }
    for (const [sessionId, approved] of this.approvedApps) {
      if (approved.lane === lane) this.approvedApps.delete(sessionId)
    }
    for (const binding of this.bindings.values()) if (binding.lane === lane) this.drop(binding)
    for (const [client, owner] of this.clients) if (owner === lane) void this.close(client)
  }
  /** Both edges invalidate queued work, including a resume whose suspend was missed. */
  setDesktopUnavailable(reason: 'suspended' | 'locked', unavailable: boolean): void {
    if (this.lifetime.signal.aborted) return
    if (unavailable) this.unavailable.add(reason)
    else this.unavailable.delete(reason)
    const old = this.desktop
    this.desktop = new AbortController()
    old.abort(new ComputerError('DESKTOP_UNAVAILABLE', 'Desktop availability changed. Wake and unlock it, then bind again and observe before continuing.', 'unknown'))
    this.approvedApps.clear()
    for (const binding of this.bindings.values()) this.drop(binding)
    for (const client of this.clients.keys()) void this.close(client)
  }
  async dispose(): Promise<void> {
    this.lifetime.abort(new ComputerError('ABORTED', 'Computer host has closed.', 'unknown'))
    const clients = [...this.clients.keys()]
    this.bindings.clear()
    this.approvedApps.clear()
    this.lanes.clear()
    this.sessionLanes.clear()
    this.listeners.clear()
    await Promise.all(clients.map(client => this.close(client)))
    await this.tail
  }
  private lane(sessionId: string): string {
    if (this.lifetime.signal.aborted) throw new ComputerError('SESSION_CLOSED', 'Computer host has closed.')
    const lane = this.options.laneForSession ? this.options.laneForSession(sessionId) : sessionId
    if (!lane) throw new ComputerError('SESSION_CLOSED', 'Computer caller has no live pane.')
    return lane
  }
  private client(lane: string): ComputerClient {
    const trace = this.trace
    const client = new ComputerClient(this.options.executable, ms => trace?.stage('helper_spawn', ms))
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
  private drop(binding: Binding): void {
    binding.snapshot = undefined
    this.bindings.delete(binding.id)
    void this.close(binding.client)
    this.changed()
  }
  private async native(client: ComputerClient, method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const trace = this.trace
    const start = performance.now()
    if (trace) { trace.data.nativeRequests++; if (method === 'observe' || method === 'observe_with_screenshot') trace.data.observations++ }
    try { return await client.request(method, params, signal) }
    finally { trace?.stage(method, performance.now() - start) }
  }
  private async execute(request: ComputerRequest, lane: string, signal: AbortSignal, controls: ExecutionControls, onActionDelivered: () => void, batchStep?: { last: boolean }): Promise<ComputerResponse> {
    const input = request.input
    if (input.operation === 'status' || input.operation === 'list_apps') {
      const client = this.client(lane)
      try {
        const raw = await this.native(client, input.operation, input.operation === 'list_apps' ? { includeLaunchable: input.includeLaunchable } : {}, signal)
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
    if (input.operation === 'bind' || input.operation === 'launch') return this.bind(request, lane, input, signal, controls)
    const binding = this.bindings.get(input.appId)
    if (!binding || binding.sessionId !== request.sessionId || binding.lane !== lane) throw new ComputerError('SESSION_CLOSED', 'App binding is missing or belongs to another chat. Bind again.')
    try {
      if (input.operation === 'batch') return await this.executeBatch(binding, request, input, lane, signal, controls, onActionDelivered)
      if (input.operation === 'release') {
        this.bindings.delete(binding.id)
        this.changed()
        await this.close(binding.client)
        return ok({ appId: binding.id, released: true })
      }
      if (input.operation === 'get_state') {
        if (input.includeScreenshot) return await this.observeWithScreenshot(binding, input, signal)
        return ok(await this.observe(binding, input, signal))
      }
      if (input.operation === 'wait_for') {
        const read = input.condition.kind === 'window' ? async (): Promise<ObservationSample> => {
          binding.snapshot = undefined
          const previousWindow = binding.windowId
          await this.selectWindow(binding, input.windowId, signal)
          if (previousWindow !== binding.windowId) binding.previous = undefined
          return { windows: binding.app!.windows }
        } : () => this.sample(binding, input.windowId, signal, input.scope)
        const start = performance.now()
        const result = await pollObservation(read, sample => checkCondition(input.condition, sample), input.waitMs, signal)
        this.trace?.stage('condition_wait', performance.now() - start)
        return ok({ ...this.publish(binding, result.sample.observation), wait: result.wait })
      }
      if (input.operation === 'screenshot') {
        binding.snapshot = undefined; binding.previous = undefined
        const selected = await this.selectWindow(binding, input.windowId, signal)
        if (!selected) return ok(this.describe(binding))
        const shot = screenshotSchema.parse(await this.native(binding.client, 'screenshot', { windowId: selected }, signal))
        this.checkPID(binding, shot.processId)
        if (shot.windowId !== selected) throw new ComputerError('TARGET_CHANGED', 'Captured window changed.')
        this.checkRevision(binding, shot.revision)
        const bytes = pngBytes(shot)
        const id = `s${randomUUID()}`
        binding.snapshot = { id, revision: shot.revision, nodes: [], scope: 'window' }
        return { envelope: { ok: true, data: { ...this.describe(binding), snapshotId: id, revision: shot.revision, sampledAt: shot.sampledAt, windowId: shot.windowId, windowNumber: shot.windowNumber, boundsInPoints: shot.bounds, imageSizeInPixels: { width: shot.width, height: shot.height }, coordinateSpace: 'window-local-points' } }, image: { bytes, name: 'computer-window.png' } }
      }
      // Consume references on every attempt, even a stale/unsupported action.
      const snapshot = binding.snapshot
      binding.snapshot = undefined
      if (!snapshot) throw new ComputerError('STALE_SNAPSHOT', 'Read get_state or screenshot before acting.')
      if (snapshot.scope === 'application' && ['click_at', 'drag', 'paste', 'press_key', 'type_text', 'scroll'].includes(input.operation)) throw new ComputerError('UNSUPPORTED', 'Physical input requires a window snapshot. Read get_state with window scope first.')
      const { operation, appId: _, ...fields } = input
      const params: Record<string, unknown> = { ...fields, revision: snapshot.revision }
      if ('snapshotId' in input && input.snapshotId !== snapshot.id) throw new ComputerError('STALE_SNAPSHOT', 'Snapshot expired. Read the app again.')
      delete params.snapshotId
      if ('ref' in input && input.ref !== undefined) params.index = this.index(snapshot, input.ref)
      delete params.ref
      if (operation === 'click_at') { params.button ??= 'left'; params.clickCount ??= 1 }
      if (operation === 'scroll' && input.pages === undefined) params.amount ??= 400
      if (batchStep && !batchStep.last) params.keepSnapshot = true
      z.object({ performed: z.literal(true), observeRequired: z.literal(true) }).strict().parse(await this.native(binding.client, operation, params, signal))
      onActionDelivered()
      if (batchStep && !batchStep.last) {
        binding.snapshot = snapshot
        return ok({ performed: true })
      }
      try {
        const start = performance.now()
        const result = await pollObservation(() => this.sampleAfterAction(binding, snapshot.scope, signal), stableObservation(), 1000, signal, 2500)
        this.trace?.stage('stability_wait', performance.now() - start)
        return ok({ ...this.publish(binding, result.sample.observation), wait: result.wait, action: { performed: true, delivery: 'delivered_unverified', verified: false } })
      } catch (error) {
        // Input has already happened. Never turn failed observation into a
        // retryable action, or lose the action receipt.
        throw new ComputerError((error as ComputerError).code ?? 'DRIVER_LOST', `Action delivered, but fresh observation failed: ${message(error)}`, 'delivered_unverified')
      }
    } catch (error) {
      binding.snapshot = undefined
      const code = (error as ComputerError).code
      if (signal.aborted || ['DRIVER_LOST', 'TARGET_CHANGED', 'PERMISSION_REQUIRED'].includes(code) || error instanceof z.ZodError) {
        this.bindings.delete(binding.id)
        this.changed()
        await this.close(binding.client)
      }
      if (error instanceof z.ZodError) throw new ComputerError('DRIVER_LOST', 'Invalid computer helper response. Bind again.', 'unknown')
      throw error
    }
  }
  private async executeBatch(binding: Binding, request: ComputerRequest, input: Extract<ComputerOperation, { operation: 'batch' }>,
    lane: string, signal: AbortSignal, controls: ExecutionControls, onActionDelivered: () => void): Promise<ComputerResponse> {
    if (!input.steps.length || input.steps.length > 8 || input.steps.some(s => s.appId !== binding.id ||
      ['status', 'list_apps', 'bind', 'release', 'launch', 'batch'].includes(s.operation))) throw new ComputerError('INVALID_INPUT', 'Expected 1–8 steps on the selected binding.')
    if ((input.windowId && !['get_state', 'screenshot', 'wait_for'].includes(input.steps[0]!.operation) && input.windowId !== binding.windowId) || (input.snapshotId && input.snapshotId !== binding.snapshot?.id))
      throw new ComputerError('STALE_SNAPSHOT', 'Batch window or snapshot expired.')
    const steps: { index: number; operation: string; ok: boolean; wait?: unknown; imageIndex?: number }[] = []
    const stepImages: NonNullable<ComputerResponse['stepImages']> = []
    let delivered = false
    let last: ComputerResponse = ok({})
    for (const [index, step] of input.steps.entries()) {
      try {
        signal.throwIfAborted()
        const final = index === input.steps.length - 1
        last = await this.execute({ ...request, input: step }, lane, signal, controls, () => { delivered = true; onActionDelivered() }, { last: final })
        const data = last.envelope.data as Record<string, unknown>
        if (last.image && !final) stepImages.push({ ...last.image, step: index })
        steps.push({ index, operation: step.operation, ok: true, ...(data.wait ? { wait: data.wait } : {}),
          ...(last.image ? { imageIndex: stepImages.length + (final ? 1 : 0) } : {}) })
        // An intermediate observation is never a published diff baseline.
        if (!final && ['get_state', 'wait_for', 'screenshot'].includes(step.operation)) binding.previous = undefined
      } catch (error) {
        binding.snapshot = undefined
        const e = error instanceof ComputerError ? error : new ComputerError('DRIVER_LOST', message(error), 'unknown')
        const delivery = delivered ? 'delivered_unverified' : e.delivery
        let live: Record<string, unknown> | undefined
        if (e.code !== 'USER_TAKEOVER' && !signal.aborted && this.bindings.has(binding.id) && !binding.client.isBroken) {
          try { live = await this.observe(binding, { disableDiffing: true }, signal) } catch { this.drop(binding) }
        }
        return { stepImages, envelope: { ok: false, error: { code: e.code, message: e.message, disposition: { delivery } },
          batch: { completedSteps: index, failedStepIndex: index, skippedSteps: input.steps.length - index - 1,
            ...(live?.snapshotId ? { liveSnapshotId: live.snapshotId } : {}), steps: [...steps, { index, operation: step.operation, ok: false }] }, data: live } }
      }
    }
    return { ...last, stepImages, envelope: { ok: true, data: { ...last.envelope.data as object, batch: { totalSteps: steps.length, completedSteps: steps.length,
      steps, delivery: delivered ? 'delivered_unverified' : 'not_delivered', verified: false } } } }
  }
  private async observeWithScreenshot(binding: Binding, input: Extract<ComputerOperation, { operation: 'get_state' }>, signal: AbortSignal): Promise<ComputerResponse> {
    binding.snapshot = undefined; binding.previous = undefined
    if (input.scope === 'application' || input.rootRef !== undefined) throw new ComputerError('INVALID_INPUT', 'Combined screenshots require a complete window read.')
    const selected = await this.selectWindow(binding, input.windowId, signal)
    if (!selected) return ok(this.describe(binding))
    const raw = z.object({ screenshot: screenshotSchema, observation: observationSchema }).strict().parse(
      await this.native(binding.client, 'observe_with_screenshot', { windowId: selected }, signal))
    const { screenshot: shot, observation: observation } = raw
    this.checkPID(binding, shot.processId); this.checkPID(binding, observation.processId)
    if (shot.windowId !== selected || observation.windowId !== selected || observation.scope !== 'window'
      || !observation.bounds || !sameBounds(shot.bounds, observation.bounds)) throw new ComputerError('TARGET_CHANGED', 'Window changed between screenshot and AX sampling.')
    this.checkRevision(binding, shot.revision); this.checkRevision(binding, observation.revision)
    const bytes = pngBytes(shot)
    binding.app!.windows = observation.windows
    return { envelope: { ok: true, data: { ...this.publish(binding, observation, true),
      screenshot: { revision: shot.revision, sampledAt: shot.sampledAt, windowId: shot.windowId, processId: shot.processId, windowNumber: shot.windowNumber },
      atomic: false, imageSizeInPixels: { width: shot.width, height: shot.height } } }, image: { bytes, name: 'computer-window.png' } }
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
  private async bind(request: ComputerRequest, lane: string, input: Extract<ComputerOperation, { operation: 'bind' | 'launch' }>, signal: AbortSignal, controls: ExecutionControls): Promise<ComputerResponse> {
    const { sessionId } = request
    if (this.bindings.size >= 32 || [...this.bindings.values()].filter(b => b.sessionId === sessionId).length >= 8) throw new ComputerError('TARGET_BUSY', 'Release unused app bindings before opening more.')
    const binding: Binding = { id: `app-${randomUUID()}`, sessionId, lane, client: this.client(lane) }
    this.bindings.set(binding.id, binding)
    try {
      let launchTarget: z.infer<typeof launchTargetSchema> | undefined
      if (input.operation === 'bind') {
        try { binding.app = helloSchema.parse(await this.native(binding.client, 'bind', { app: input.app }, signal)) }
        catch (error) { if (!input.launchIfNeeded || (error as ComputerError).code !== 'TARGET_CHANGED') throw error }
      }
      if (!binding.app) launchTarget = launchTargetSchema.parse(await this.native(binding.client, 'resolve_launch', { app: input.app }, signal))
      const target = binding.app ?? launchTarget!
      const { bundleId, name } = target
      const held = [...this.bindings.values()].find(b => b !== binding && b.app && (binding.app ? b.app.processId === binding.app.processId : b.app.bundleId === bundleId))
      if (held) {
        if (held.sessionId !== sessionId) throw new ComputerError('TARGET_BUSY', 'This app is controlled by another chat. Release it there first.')
        this.bindings.delete(binding.id); await this.close(binding.client)
        return ok(await this.observe(held, { windowId: input.windowId, disableDiffing: true }, signal))
      }
      if (request.approveApp && !this.isAppApproved(sessionId, lane, bundleId)) {
        const target: ComputerAppTarget = { name, bundleId, ...(binding.app ? { processId: binding.app.processId } : {}) }
        const approvalStart = performance.now()
        controls.pauseDeadline()
        let allowed = false
        try {
          allowed = await abortable(request.approveApp(target), controls.approvalSignal)
        } finally {
          if (controls.approvalSignal.aborted) controls.markAbortedDuringApproval()
          else controls.armDeadline()
          this.trace?.stage('app_approval', performance.now() - approvalStart)
        }
        signal.throwIfAborted()
        if (this.lane(sessionId) !== lane || !this.bindings.has(binding.id)) throw new ComputerError('SESSION_CLOSED', 'The calling pane has closed.')
        if (!allowed) {
          const label = name && name !== bundleId ? `${name} (${bundleId})` : bundleId
          throw new ComputerError('APP_ACCESS_DENIED', `Application access to ${label} was declined.`, 'not_delivered')
        }
        this.rememberAppApproval(sessionId, lane, bundleId)
      }
      signal.throwIfAborted()
      if (this.lane(sessionId) !== lane || !this.bindings.has(binding.id)) throw new ComputerError('SESSION_CLOSED', 'The calling pane has closed.')
      if (launchTarget) {
        binding.app = helloSchema.parse(await this.native(binding.client, 'launch', { app: launchTarget.appPath, bundleId,
          ...(input.operation === 'launch' ? { activate: input.activate, waitMs: input.waitMs } : {}) }, signal))
        if (binding.app.bundleId !== bundleId) throw new ComputerError('TARGET_CHANGED', 'Approved application changed.')
      }
      binding.approved = true
      this.changed()
      return ok(await this.observe(binding, { windowId: input.windowId, disableDiffing: true }, signal))
    } catch (error) {
      this.bindings.delete(binding.id)
      this.changed()
      await this.close(binding.client)
      throw error
    }
  }
  private describe(binding: Binding): Record<string, unknown> {
    return { appId: binding.id, app: binding.app?.name, bundleId: binding.app?.bundleId, processId: binding.app?.processId,
      windows: binding.app?.windows, ...(binding.windowId ? { windowId: binding.windowId } : {}) }
  }
  private checkPID(binding: Binding, processId: number): void {
    if (binding.app?.processId !== processId) throw new ComputerError('TARGET_CHANGED', 'Target process changed. Bind again.')
  }
  private checkRevision(binding: Binding, revision: number): void {
    if (binding.lastRevision !== undefined && revision <= binding.lastRevision) throw new ComputerError('DRIVER_LOST', 'Computer observation revision did not advance. Bind again.', 'unknown')
    binding.lastRevision = revision
  }
  private async selectWindow(binding: Binding, explicit: string | undefined, signal: AbortSignal): Promise<string | undefined> {
    const windows = z.array(windowSchema).max(100).parse(await this.native(binding.client, 'list_windows', {}, signal))
    binding.app!.windows = windows
    const selected = explicit ?? binding.windowId ?? (windows.length === 1 ? windows[0]!.id : undefined)
    if (selected && windows.some(w => w.id === selected)) { binding.windowId = selected; return selected }
    binding.windowId = undefined
    binding.previous = undefined
    return undefined
  }
  private index(snapshot: NonNullable<Binding['snapshot']>, ref: string): number {
    const prefix = `${snapshot.id}:e`
    const index = Number(ref.slice(prefix.length))
    if (!ref.startsWith(prefix) || !Number.isInteger(index) || !snapshot.nodes.some(n => n.index === index)) throw new ComputerError('STALE_SNAPSHOT', 'Element is not in the latest AX snapshot. Read get_state again.')
    return index
  }
  private async observe(binding: Binding, input: { windowId?: string; disableDiffing?: boolean; rootRef?: string; scope?: ComputerObservationScope }, signal: AbortSignal): Promise<Record<string, unknown>> {
    return this.publish(binding, await this.readObservation(binding, input, signal), input.disableDiffing || input.rootRef !== undefined, input.rootRef !== undefined)
  }
  private async sample(binding: Binding, windowId: string | undefined, signal: AbortSignal, scope?: ComputerObservationScope): Promise<ObservationSample> {
    const observation = await this.readObservation(binding, { windowId, scope }, signal)
    return { ...(observation ? { observation } : {}), windows: binding.app!.windows }
  }
  private async sampleAfterAction(binding: Binding, scope: ComputerObservationScope, signal: AbortSignal): Promise<ObservationSample> {
    const selected = binding.windowId
    try { return await this.sample(binding, undefined, signal, scope) }
    catch (error) {
      if (scope !== 'window' || !selected || (error as ComputerError).code !== 'TARGET_CHANGED') throw error
      // A submitted editor can disappear between list_windows and observe.
      // Confirm its closure in the pinned process without replaying the action.
      const windows = z.array(windowSchema).max(100).parse(await this.native(binding.client, 'list_windows', {}, signal))
      if (windows.some(window => window.id === selected)) throw error
      binding.app!.windows = windows
      binding.windowId = undefined
      binding.previous = undefined
      return { windows }
    }
  }
  private async readObservation(binding: Binding, input: { windowId?: string; rootRef?: string; scope?: ComputerObservationScope }, signal: AbortSignal): Promise<ComputerObservation | undefined> {
    const old = binding.snapshot
    binding.snapshot = undefined
    let rootIndex: number | undefined
    if (input.rootRef) {
      if (!old) throw new ComputerError('STALE_SNAPSHOT', 'rootRef requires a current AX snapshot.')
      rootIndex = this.index(old, input.rootRef)
    }
    const scope = input.scope ?? (input.rootRef ? old?.scope : undefined) ?? 'window'
    if (scope === 'application' && input.windowId !== undefined) throw new ComputerError('INVALID_INPUT', 'Application scope does not select a window.')
    if (rootIndex !== undefined && scope !== old!.scope) throw new ComputerError('STALE_SNAPSHOT', 'Cannot use rootRef with a different observation scope.')
    const previousWindow = binding.windowId
    const selected = scope === 'window' ? await this.selectWindow(binding, input.windowId, signal) : undefined
    if ((scope === 'window' && previousWindow !== selected) || binding.previousScope !== scope) binding.previous = undefined
    if (scope === 'window' && !selected) return undefined
    if (scope === 'window' && rootIndex !== undefined && selected !== previousWindow) throw new ComputerError('STALE_SNAPSHOT', 'Cannot use rootRef with a different window.')
    const data = observationSchema.parse(await this.native(binding.client, 'observe', { scope, ...(selected ? { windowId: selected } : {}), ...(rootIndex === undefined ? {} : { rootIndex, revision: old!.revision }) }, signal))
    this.checkPID(binding, data.processId)
    if (data.scope !== scope || data.windowId !== selected) throw new ComputerError('TARGET_CHANGED', 'Observed window changed.')
    this.checkRevision(binding, data.revision)
    binding.app!.windows = data.windows
    return data
  }
  private publish(binding: Binding, data: ComputerObservation | undefined, full = false, subtree = false): Record<string, unknown> {
    if (!data) return { ...this.describe(binding), complete: false, text: 'Select windowId from windows, open a window in the target application, or call get_state with scope:"application".' }
    const id = `s${randomUUID()}`
    const rendered = renderObservation(id, data.revision, data.nodes, full || data.truncated ? undefined : binding.previous)
    binding.snapshot = { id, revision: data.revision, nodes: data.nodes, scope: data.scope }
    binding.previousScope = data.scope
    // Only complete reads of the same scope can seed a diff.
    binding.previous = data.truncated || rendered.truncated || subtree ? undefined : { snapshotId: id, revision: data.revision, nodes: data.nodes }
    return { ...this.describe(binding), snapshotId: id, scope: data.scope, sampledAt: data.sampledAt, windowId: data.windowId, revision: data.revision, baseRevision: rendered.baseRevision, mode: rendered.mode, ...(data.scope === 'window' ? { boundsInPoints: data.bounds, coordinateSpace: 'window-local-points' } : {}),
      complete: !data.truncated && !rendered.truncated, truncated: data.truncated || rendered.truncated, text: rendered.text }
  }
}
function ok(data: unknown): ComputerResponse { return { envelope: { ok: true, data } } }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error) }
function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason)
    if (signal.aborted) { aborted(); return }
    signal.addEventListener('abort', aborted, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted))
  })
}

function sameBounds(a: { x: number; y: number; width: number; height: number }, b: typeof a): boolean {
  return ['x', 'y', 'width', 'height'].every(key => Math.abs(a[key as keyof typeof a] - b[key as keyof typeof b]) < 1)
}
function pngBytes(shot: z.infer<typeof screenshotSchema>): Buffer {
  const bytes = Buffer.from(shot.png, 'base64')
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || bytes.readUInt32BE(16) !== shot.width || bytes.readUInt32BE(20) !== shot.height)
    throw new ComputerError('DRIVER_LOST', 'Invalid native PNG.', 'unknown')
  return bytes
}
