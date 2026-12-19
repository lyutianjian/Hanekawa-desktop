import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { z } from 'zod/v3'
import { ComputerError } from './errors.js'
import { deliverySchema, listedAppSchema, nativeEventSchema, type ComputerNativeEvent } from './nativeSchema.js'

const LIMIT = 24 * 1024 * 1024
const errorSchema = z.object({
  code: z.enum(['PERMISSION_REQUIRED', 'PROCESS_CHANGED', 'WINDOW_CHANGED', 'APP_NOT_FOUND', 'AMBIGUOUS_APP', 'STALE_SNAPSHOT', 'TARGET_UNVERIFIED', 'UNSUPPORTED', 'INVALID_INPUT', 'INPUT_BUDGET', 'OUTPUT_BUDGET', 'NATIVE_ERROR', 'USER_TAKEOVER']),
  message: z.string().max(2000), delivery: deliverySchema,
  candidates: z.array(listedAppSchema).max(5).optional(),
}).strict()
const envelopeSchema = z.union([
  z.object({ id: z.number().int().positive(), result: z.unknown() }).strict().refine(v => Object.hasOwn(v, 'result')),
  z.object({ id: z.number().int().positive(), error: errorSchema }).strict(),
])

interface PendingRequest { resolve(value: unknown): void; reject(error: unknown): void; detach(): void }

/** Private stdio with independent input and preview slots. Cancellation poisons the channel. */
export class ComputerClient {
  private child: ChildProcessWithoutNullStreams
  private exited: Promise<void>
  private closing?: Promise<void>
  private killTimer?: ReturnType<typeof setTimeout>
  private broken = false
  private fragments: Buffer[] = []
  private frameBytes = 0
  private nextId = 1
  private pending = new Map<number, PendingRequest>()
  private requests = new Map<"input" | "preview", number>()

  get isBroken(): boolean { return this.broken }

  constructor(executable: string, onSpawn?: (elapsedMs: number) => void,
    private readonly onEvent?: (event: ComputerNativeEvent) => void,
    private readonly onDisconnect?: () => void) {
    const start = performance.now()
    this.child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' } })
    this.child.once('spawn', () => onSpawn?.(performance.now() - start))
    this.exited = new Promise(resolve => {
      // close follows both exit and stdio shutdown; a killed helper cannot race
      // the next physical desktop operation on the global host queue.
      this.child.once('close', () => {
        clearTimeout(this.killTimer)
        this.fail(new ComputerError('DRIVER_LOST', 'Native computer helper exited. Bind the app again.', 'unknown'))
        resolve()
      })
    })
    this.child.on('error', () => this.fail(new ComputerError('DRIVER_LOST', 'Cannot start computer helper. Run npm run build:desktop.')))
    this.child.stdout.on('data', (chunk: Buffer) => {
      try { this.receive(chunk) } catch { this.fail(new ComputerError('DRIVER_LOST', 'Invalid response from computer helper.', 'unknown')) }
    })
    this.child.stdout.on('end', () => this.fail(new ComputerError('DRIVER_LOST', 'Computer helper output closed.', 'unknown')))
    this.child.stdin.on('error', () => this.fail(new ComputerError('DRIVER_LOST', 'Computer helper input closed.', 'unknown')))
    this.child.stderr.on('data', () => {})
  }
  request(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    if (this.broken) return Promise.reject(new ComputerError('DRIVER_LOST', 'Computer binding has closed. Bind the app again.'))
    const slot = method === 'set_preview' || method === 'preview_activity' ? 'preview' : 'input'
    if (this.requests.has(slot)) return Promise.reject(new ComputerError('TARGET_BUSY', 'Native requests must be serialized.'))
    const id = this.nextId++
    const bytes = Buffer.from(JSON.stringify({ ...params, id, method }) + '\n')
    if (bytes.length > 512 * 1024) return Promise.reject(new ComputerError('INVALID_INPUT', 'Computer request is too large.'))
    return new Promise((resolve, reject) => {
      const aborted = () => this.fail(signal.reason)
      this.requests.set(slot, id)
      this.pending.set(id, { resolve, reject, detach: () => {
        this.requests.delete(slot)
        signal.removeEventListener('abort', aborted)
      } })
      signal.addEventListener('abort', aborted, { once: true })
      this.child.stdin.write(bytes, error => { if (error) this.fail(new ComputerError('DRIVER_LOST', 'Native write failed.', 'unknown')) })
    })
  }
  private receive(chunk: Buffer): void {
    if (this.broken) return
    // Account per line (including LF), not per pipe read: a max-size
    // screenshot and a following event can share a chunk. Reassemble once,
    // without quadratic copying or splitting UTF-8 across reads.
    while (!this.broken && chunk.length) {
      const newline = chunk.indexOf(10)
      const fragment = newline === -1 ? chunk : chunk.subarray(0, newline)
      this.frameBytes += fragment.length
      if (this.frameBytes >= LIMIT) throw new Error('Oversized response')
      this.fragments.push(fragment)
      if (newline === -1) return
      const line = this.fragments.length === 1 ? fragment : Buffer.concat(this.fragments, this.frameBytes)
      this.fragments = []
      this.frameBytes = 0
      chunk = chunk.subarray(newline + 1)
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line))
      if (parsed && typeof parsed === 'object' && 'event' in parsed && !('id' in parsed)) {
        const event = nativeEventSchema.safeParse(parsed)
        if (event.success) {
          try { this.onEvent?.(event.data) }
          catch (error) { console.error('[hanekawa] 桌面控制事件处理失败', error) }
        }
        continue
      }
      const message = envelopeSchema.parse(parsed)
      const pending = this.pending.get(message.id)
      if (!pending) throw new Error('Unexpected response id')
      this.pending.delete(message.id)
      pending.detach()
      if ('error' in message) pending.reject(new ComputerError(message.error.code, message.error.message, message.error.delivery, message.error.candidates))
      else pending.resolve(message.result)
    }
  }
  private fail(error: unknown, notify = true): void {
    if (this.broken) return
    this.broken = true
    this.fragments = []
    this.frameBytes = 0
    for (const pending of this.pending.values()) {
      pending.detach()
      pending.reject(error)
    }
    this.pending.clear()
    this.child.kill('SIGTERM')
    // Escalation also covers protocol corruption without an explicit close().
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.killTimer = setTimeout(() => this.child.kill('SIGKILL'), 750)
      this.killTimer.unref()
    }
    // A capture can be idle after its last frame, with no request to reject.
    // Notify exactly once on channel failure, never on an intentional close.
    if (notify) {
      try { this.onDisconnect?.() }
      catch (cause) { console.error('[hanekawa] 桌面控制断开处理失败', cause) }
    }
  }
  close(): Promise<void> {
    if (!this.closing) {
      this.fail(new ComputerError('ABORTED', 'Computer binding released.', 'unknown'), false)
      this.closing = this.exited
    }
    return this.closing
  }
}
