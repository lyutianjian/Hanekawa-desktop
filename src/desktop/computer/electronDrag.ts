import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { homedir } from 'node:os'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod/v3'
import type { ComputerOperation } from '../../runtime/protocol/computerHost.js'
import { ComputerError } from './errors.js'
import { boundsSchema } from './nativeSchema.js'

const pidSchema = z.object({ processId: z.number().int().positive() }).strict()
const targetsSchema = z.object({
  targetInfos: z.array(z.object({ targetId: z.string(), type: z.string(), title: z.string() })),
})
const attachedSchema = z.object({ sessionId: z.string() })
const frameSchema = z.object({ frameTree: z.object({ frame: z.object({ id: z.string() }) }) })
const worldSchema = z.object({ executionContextId: z.number() })
const geometrySchema = z.object({ result: z.object({ value: boundsSchema }) })
const metricsSchema = z.object({
  cssVisualViewport: z.object({
    clientWidth: z.number().positive(), clientHeight: z.number().positive(),
    scale: z.literal(1), zoom: z.number().positive(),
  }),
})
export const electronDragViewportSchema = z.object({
  title: z.string(), window: boundsSchema, viewport: boundsSchema,
}).strict()

type Drag = Extract<ComputerOperation, { operation: 'drag' }>
type Viewport = z.infer<typeof electronDragViewportSchema>
type Point = { x: number; y: number }
type Pending = { resolve: (value: unknown) => void; reject: (reason: unknown) => void }
const MAX_FRAME_BYTES = 2 * 1024 * 1024

/** The only Chromium connection belongs to the app launched through our relay. */
export class ElectronDrag {
  private readonly relay: ChildProcessByStdio<Writable, Readable, null>
  private readonly life = new AbortController()
  private readonly identity = deferred<number>()
  private readonly pending = new Map<number, Pending>()
  private buffer: Buffer = Buffer.alloc(0)
  private nextId = 0
  private identified = false
  private watch?: { sessionId: string; controller: AbortController }
  private active?: Promise<void>
  private closing?: Promise<void>

  constructor(executable: string, appPath: string, bundleId: string) {
    this.relay = spawn(executable, ['--electron-drag-relay', appPath, bundleId], {
      detached: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME: homedir(), PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
    })
    // The relay and its application can remain open after the binding closes.
    this.relay.unref()
    // Before the PID, wait for close to distinguish a pre-spawn refusal
    // (exit 2) from a lost launch receipt. ready() bounds this wait.
    this.relay.once('error', () => this.disconnect(this.relay.pid === undefined))
    this.relay.once('close', code => this.disconnect(code === 2))
    this.relay.stdout.on('end', () => { if (this.identified) this.disconnect() })
    this.relay.stdout.on('error', () => this.disconnect())
    this.relay.stdin.on('error', () => this.disconnect())
    this.relay.stdout.on('data', (chunk: Buffer) => {
      try { this.receive(chunk) } catch { this.disconnect() }
    })
    void this.identity.promise.catch(() => {})
  }

  async ready(signal: AbortSignal, onLaunched: () => void): Promise<number> {
    const pid = await untilAbort(this.identity.promise, signal)
    // The relay sends a PID only after spawning the app. A later connection
    // failure says nothing about whether it is safe to launch the app again.
    onLaunched()
    await this.send('Browser.getVersion', {}, signal)
    return pid
  }

  get isAvailable(): boolean {
    return this.identified && !this.life.signal.aborted && !this.relay.stdin.destroyed && !this.relay.stdout.destroyed
  }

  drag(input: Drag, viewport: Viewport, signal: AbortSignal,
    onReady: (signal: AbortSignal) => Promise<void>, onPress: () => void): Promise<void> {
    const active = this.perform(input, viewport, AbortSignal.any([signal, this.life.signal]), onReady, onPress)
    this.active = active
    return active.finally(() => { this.active = undefined })
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.life.abort(new ComputerError('ABORTED', 'Electron drag binding closed.'))
      this.closing = (this.active?.catch(() => {}) ?? Promise.resolve()).finally(() => {
        this.relay.stdin.end()
        this.relay.stdout.destroy()
      })
    }
    return this.closing
  }

  private async perform(input: Drag, viewport: Viewport, signal: AbortSignal,
    onReady: (signal: AbortSignal) => Promise<void>, onPress: () => void): Promise<void> {
    const modifiers = cdpModifiers(input.holdKey)
    const { targetInfos } = targetsSchema.parse(await this.send('Target.getTargets', {}, signal))
    const pages = targetInfos.filter(target => target.type === 'page' && target.title === viewport.title)
    if (pages.length !== 1) throw unsupported('The selected Electron window needs a unique page title.')
    const { sessionId } = attachedSchema.parse(await this.send('Target.attachToTarget',
      { targetId: pages[0]!.targetId, flatten: true }, signal))
    let pressed = false
    let confirmed = false
    let last: Point | undefined
    const pointer = (type: string, point: Point, buttons: number, commandSignal: AbortSignal) =>
      this.send('Input.dispatchMouseEvent', {
        type, ...point, modifiers,
        button: type === 'mouseMoved' && buttons === 0 ? 'none' : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1,
      }, commandSignal, sessionId)
    try {
      await this.send('Page.enable', {}, signal, sessionId)
      const tree = frameSchema.parse(await this.send('Page.getFrameTree', {}, signal, sessionId))
      const frameId = tree.frameTree.frame.id
      const controller = new AbortController()
      this.watch = { sessionId, controller }
      const live = AbortSignal.any([signal, controller.signal])
      const { executionContextId } = worldSchema.parse(await this.send('Page.createIsolatedWorld',
        { frameId, worldName: 'hanekawa-drag' }, live, sessionId))
      const { result: { value: window } } = geometrySchema.parse(await this.send('Runtime.evaluate', {
        expression: '({x:screenX,y:screenY,width:outerWidth,height:outerHeight})',
        contextId: executionContextId, returnByValue: true,
      }, live, sessionId))
      const metrics = metricsSchema.safeParse(await this.send('Page.getLayoutMetrics', {}, live, sessionId))
      if (!metrics.success) throw unsupported('Unsupported Electron viewport scaling.')
      const { clientWidth, clientHeight, zoom } = metrics.data.cssVisualViewport
      const project = dragProjection(viewport, window, clientWidth, clientHeight, zoom)
      const from = project(input.fromX, input.fromY)
      const to = project(input.toX, input.toY)
      const duration = input.durationMs ?? 350
      const steps = Math.max(6, Math.min(60, Math.round(duration / 16)))
      await onReady(live)
      await pointer('mouseMoved', from, 0, live)
      live.throwIfAborted()
      last = from
      pressed = true
      await pointer('mousePressed', from, 1, live)
      confirmed = true
      onPress()
      const start = performance.now()
      for (let i = 1; i <= steps; i++) {
        await delay(Math.max(0, start + duration * i / steps - performance.now()), undefined, { signal: live })
        last = { x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps }
        await pointer('mouseMoved', last, 1, live)
      }
      live.throwIfAborted()
      pressed = false
      await pointer('mouseReleased', last, 0, AbortSignal.timeout(750))
    } catch (error) {
      const reason = this.watch?.controller.signal.reason ?? signal.reason ?? error
      if (!pressed && !confirmed && reason instanceof ComputerError) throw reason
      if (reason instanceof z.ZodError && !pressed) throw unsupported('Could not match Chromium content to the selected Electron window.')
      throw new ComputerError(reason instanceof ComputerError ? reason.code : 'DRIVER_LOST',
        reason instanceof ComputerError ? reason.message : 'The Electron drag connection failed.',
        confirmed ? 'delivered_unverified' : pressed ? 'unknown' : 'not_delivered')
    } finally {
      if (pressed && last) {
        await pointer('mouseReleased', last, 0, AbortSignal.timeout(750)).catch(() => {})
      }
      this.watch = undefined
      await this.send('Target.detachFromTarget', { sessionId }, AbortSignal.timeout(750)).catch(() => {})
    }
  }

  private async send(method: string, params: object, signal: AbortSignal, sessionId?: string): Promise<unknown> {
    signal.throwIfAborted()
    if (this.relay.stdin.destroyed || this.relay.stdout.destroyed) {
      throw new ComputerError('UNSUPPORTED', 'The app no longer has its private Electron drag connection.')
    }
    const id = ++this.nextId
    const reply = deferred<unknown>()
    this.pending.set(id, reply)
    this.relay.stdin.write(JSON.stringify({ id, method, params, sessionId }) + '\0', error => {
      if (error) this.disconnect()
    })
    return untilAbort(reply.promise, signal).finally(() => this.pending.delete(id))
  }

  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (this.buffer.length) {
      const end = this.buffer.indexOf(this.identified ? 0 : 10)
      if (end < 0) break
      if (end > MAX_FRAME_BYTES) throw new Error('Oversized Electron drag message.')
      const message = JSON.parse(this.buffer.subarray(0, end).toString('utf8'))
      this.buffer = this.buffer.subarray(end + 1)
      if (!this.identified) {
        this.identity.resolve(pidSchema.parse(message).processId)
        this.identified = true
        continue
      }
      const reply = this.pending.get(message.id)
      if (reply) {
        if (message.error) reply.reject(new ComputerError('UNSUPPORTED', 'Chromium refused the drag command.'))
        else reply.resolve(message.result)
      }
      const watch = this.watch
      if (watch && ((message.method === 'Page.frameNavigated' && message.sessionId === watch.sessionId &&
          !message.params?.frame?.parentId) ||
          (message.method === 'Target.detachedFromTarget' && message.params?.sessionId === watch.sessionId))) {
        watch.controller.abort(new ComputerError('WINDOW_CHANGED', 'The Electron page changed during the drag. Observe it again.'))
      }
    }
    if (this.buffer.length > MAX_FRAME_BYTES) throw new Error('Oversized Electron drag message.')
  }

  private disconnect(refused = false): void {
    if (!this.identified) {
      this.identity.reject(refused
        ? unsupported('The Electron relay declined to launch the app.')
        : new ComputerError('DRIVER_LOST', 'The Electron relay closed before reporting the application PID.', 'unknown'))
    }
    const error = unsupported('The private Electron drag connection closed. The app may already be running or may disable debugging pipes.')
    for (const reply of this.pending.values()) reply.reject(error)
    this.relay.stdin.destroy()
    this.relay.stdout.destroy()
  }
}

function dragProjection({ window, viewport }: Viewport, chromiumWindow: Viewport['window'],
  width: number, height: number, zoom: number): (x: number, y: number) => Point {
  const matches = (a: number, b: number) => Math.abs(a - b) <= 2
  if (!matches(window.x, chromiumWindow.x) || !matches(window.y, chromiumWindow.y) ||
      !matches(window.width, chromiumWindow.width) || !matches(window.height, chromiumWindow.height) ||
      !matches(viewport.width, width * zoom) || !matches(viewport.height, height * zoom)) {
    throw unsupported('Could not match Chromium content to the selected Electron window.')
  }
  return (x, y) => {
    const point = { x: (x + window.x - viewport.x) / zoom, y: (y + window.y - viewport.y) / zoom }
    if (point.x < 0 || point.y < 0 || point.x >= width || point.y >= height) {
      throw new ComputerError('INVALID_INPUT', 'Both drag endpoints must lie inside the Electron page.')
    }
    return point
  }
}

function cdpModifiers(holdKey?: string): number {
  if (!holdKey) return 0
  const flags: Record<string, number> = {
    alt: 1, option: 1, ctrl: 2, control: 2, cmd: 4, command: 4, meta: 4, shift: 8,
  }
  let modifiers = 0
  for (const key of holdKey.toLowerCase().split('+')) {
    const flag = flags[key.trim()]
    if (!flag || modifiers & flag) throw new ComputerError('INVALID_INPUT', 'Invalid or repeated drag modifier.')
    modifiers |= flag
  }
  return modifiers
}

function unsupported(message: string): ComputerError {
  return new ComputerError('UNSUPPORTED', message)
}

async function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const cancelled = deferred<never>()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try { return await Promise.race([promise, cancelled.promise]) }
  finally { signal.removeEventListener('abort', abort) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse })
  return { promise, resolve, reject }
}
