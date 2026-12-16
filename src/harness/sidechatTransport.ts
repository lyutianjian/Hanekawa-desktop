import { randomUUID } from 'node:crypto'
import { agentCacheSource, releaseCacheSource, type CacheBreakSource } from './cacheBreakDetection.js'
import type { SidechatSnapshot, SidechatSource } from './sidechatSnapshot.js'
import type { ModelRequest } from './types.js'

/**
 * One ephemeral transport per fork, never per attempt. Owns no provider,
 * credentials, foreground cancellation signal or history. The loop validates
 * the runtime before each question; providers check again after authorization.
 */
export class SidechatTransport {
  readonly id: string
  readonly parentId: string
  readonly cacheSource: CacheBreakSource
  readonly #source: SidechatSource
  readonly #lifetime = new AbortController()
  #turn?: { turnId: string; state: string; responseSource: string }

  constructor(snapshot: Pick<SidechatSnapshot, 'sessionId' | 'source'>, root?: string, id?: string) {
    this.id = id ?? randomUUID()
    this.parentId = snapshot.sessionId
    this.#source = { ...snapshot.source }
    this.cacheSource = agentCacheSource('sidechat:' + this.id, root)
  }

  get closed(): boolean { return this.#lifetime.signal.aborted }

  /** previousInputCount counts stable context items, not serialized messages.
   * Pass snapshot.stableInputCount on the first question, 0 after a rebuild.
   * Later replies naturally delimit the previous request. */
  bind(request: Omit<ModelRequest, 'cacheSource' | 'sidechat'>, previousInputCount?: number): ModelRequest {
    this.#lifetime.signal.throwIfAborted()
    const lifetime = this.#lifetime.signal
    const signal = request.retry?.signal ? AbortSignal.any([request.retry.signal, lifetime]) : lifetime
    return {
      ...request,
      // Ignore late stream output, but never swallow usage settlement.
      onTextDelta: delta => { if (!signal.aborted) request.onTextDelta?.(delta) },
      onStreamEvent: event => { if (!signal.aborted) request.onStreamEvent?.(event) },
      retry: { ...request.retry, signal }, cacheSource: this.cacheSource,
      promptCacheKey: this.id, sidechat: { transport: this, previousInputCount },
    }
  }

  check(request: ModelRequest, provider: string, replaySource?: string): void {
    this.#lifetime.signal.throwIfAborted()
    request.retry?.signal?.throwIfAborted()
    const expected = this.#source
    if (request.model !== expected.model || provider !== expected.providerName
      || request.cacheSource !== this.cacheSource || request.promptCacheKey !== this.id
      || (provider === 'openai-responses' && (!replaySource || replaySource !== expected.responseSource))
      || (provider === 'anthropic' && replaySource !== expected.thinkingSource)) {
      this.close()
      throw new Error('主会话来源已改变，请重新开启侧聊。')
    }
  }

  get turnState() { return this.#turn }

  rememberTurn(turnId: string, state: string, responseSource: string): void {
    if (!this.closed) this.#turn = { turnId, state, responseSource }
  }

  close(): void {
    if (this.closed) return
    this.#lifetime.abort()
    this.#turn = undefined
    releaseCacheSource(this.cacheSource)
  }
}
