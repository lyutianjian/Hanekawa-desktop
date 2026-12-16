import Anthropic from '@anthropic-ai/sdk'
import { parseToolArguments } from './toolArguments.js'
import { createHash, createHmac } from 'node:crypto'
import type { ModelConfig } from '../service.js'
import type { PromptCachingMode } from '../routing.js'
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ThinkingBlock } from '../../harness/types.js'
import {
  checkResponseForCacheBreak,
  recordPromptState,
  requireCacheSource,
} from '../../harness/cacheBreakDetection.js'
import { withRetry } from '../retry.js'
import { anthropicOutputTokens, buildAnthropicPayload, getAnthropicBetaHeaders, getAnthropicCacheScope } from './anthropicPayload.js'
import {
  assertFinalImageRequestLimits,
  assertRequestImageCapability,
  resolveImageRequestGuardLimits,
} from './imageRequestGuard.js'
import { debugProviderPayload, debugProviderResponse, debugProviderSummary } from './debug.js'
import { StreamTiming } from './streamTiming.js'
import { normalizeAnthropicUsage, reportProviderUsage } from './usage.js'
import { isExperimentalToolSearchBetaDisabled } from '../../utils/toolSearch.js'
import { getPromptCachingEnabled } from '../../harness/cacheControl.js'
import { USER_AGENT } from '../../utils/userAgent.js'
import { STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_WARNING_MS } from './streamIdle.js'

function isUnsupportedPromptCachingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const status = (error as Error & { status?: number }).status
  if (status !== 400 && status !== 422) return false

  return /\bcache_control\b|\bprompt[ _-]cach(?:e|ing)\b/i.test(error.message)
    && /not supported|unsupported|unrecognized|unknown (?:field|parameter|key)|unexpected (?:field|parameter|key|keyword)|extra inputs are not permitted|extra_forbidden|not permitted|not allowed/i.test(error.message)
}

/**
 * Successful uncached fallbacks record endpoint/model rejections for this process.
 * Later sessions, subagents, and routed runtimes reuse those results instead of
 * probing again. Concurrent initial requests may still probe independently until
 * a successful fallback records the rejection.
 */
const rejectedPromptCaching = new Set<string>()

function rejectionKey(endpoint: string, model: string): string {
  return `${endpoint}\u0000${model}`
}

/** Test seam, mirroring `resetCacheBreakDetection`. */
export function resetRejectedPromptCaching(): void {
  rejectedPromptCaching.clear()
}

/** A misconfigured `baseUrl` must not throw out of provider construction. */
function isOfficialAnthropicEndpoint(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === 'api.anthropic.com'
  } catch {
    return false
  }
}

export class AnthropicProvider implements ModelProvider {
  name = 'anthropic'
  private client: Anthropic
  /** Captured up front: tests replace `client` with a stub that has no `baseURL`. */
  private readonly endpoint: string
  private readonly replayScope: string | undefined
  private maxOutputTokens: number | undefined
  private readonly nativeToolSearch: boolean
  private readonly promptCaching: PromptCachingMode
  private readonly imageInputEnabled: boolean | undefined
  /** The model's own thinking switch, ANDed with the session's. */
  private readonly thinkingOff: boolean

  constructor(config: ModelConfig) {
    this.client = new Anthropic({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      // withRetry owns retries; SDK retries would multiply its budget.
      maxRetries: 0,
      defaultHeaders: { 'User-Agent': USER_AGENT },
    })
    this.endpoint = this.client.baseURL
    // Include the SDK's resolved static credentials, including environment
    // defaults. If it discovers credentials later, their identity is unknown
    // here and signed replay stays disabled. Never persist the credentials.
    const { apiKey, authToken } = this.client
    this.replayScope = apiKey || authToken
      ? createHmac('sha256', JSON.stringify([apiKey, authToken])).update('hanekawa:anthropic-thinking-replay').digest('hex')
      : undefined
    this.maxOutputTokens = config.maxOutputTokens
    this.nativeToolSearch = isOfficialAnthropicEndpoint(this.endpoint)
    this.promptCaching = config.promptCaching ?? 'auto'
    this.imageInputEnabled = config.supportsImageInput
    this.thinkingOff = config.thinking?.type === 'disabled'
  }

  readonly supportsClientToolSearch = true

  resolveOutputTokens(request: Pick<ModelRequest, 'maxOutputTokens' | 'thinking'>): number {
    return anthropicOutputTokens(this.maxOutputTokens ?? request.maxOutputTokens, this.thinkingOff ? undefined : request.thinking)
  }

  supportsDynamicToolSearch(): boolean {
    return this.nativeToolSearch && !isExperimentalToolSearchBetaDisabled()
  }

  async createMessage(request: ModelRequest): Promise<ModelResponse> {
    assertRequestImageCapability(request, this.imageInputEnabled)
    if (this.thinkingOff) request = { ...request, thinking: { type: 'disabled' } }
    return withRetry(
      async (attempt) => {
        const key = rejectionKey(this.endpoint, request.model)
        const enableCaching = this.promptCaching !== 'off'
          && request.promptCaching !== false
          && getPromptCachingEnabled()
          && (this.promptCaching === 'on' || !rejectedPromptCaching.has(key))

        try {
          return await this.sendMessage(request, attempt, enableCaching)
        } catch (error) {
          if (!enableCaching || this.promptCaching !== 'auto' || !isUnsupportedPromptCachingError(error)) {
            throw error
          }
          if (request.retry?.signal?.aborted) throw error

          // Only an uncached request that actually succeeds proves the rejection
          // was about caching. Proxies echo the request body into error messages,
          // so an unrelated 400 can mention `cache_control` by accident.
          const response = await this.sendMessage(request, attempt, false)
          rejectedPromptCaching.add(key)
          if (process.env.HANEKAWA_DEBUG_PROVIDER === '1') {
            console.error(`[hanekawa][prompt-cache] ${request.model} rejected prompt caching; retrying without cache_control`)
          }
          return response
        }
      },
      {
        maxRetries: request.retry?.maxRetries,
        callerKind: request.retry?.callerKind ?? 'interactive',
        persistent: request.retry?.persistent,
        signal: request.retry?.signal,
        onRetry: ({ attempt, category, delayMs }) =>
          request.onStreamEvent?.({ type: 'retry', attempt, reason: category, delayMs }),
      },
    )
  }

  async replaySources(model: string) {
    return { thinkingSource: this.thinkingSource(model) }
  }

  private thinkingSource(model: string) {
    return this.replayScope
      ? createHash('sha256').update(JSON.stringify([
          this.name, this.endpoint.replace(/\/+$/, ''), model, this.replayScope,
        ])).digest('hex')
      : undefined
  }

  private async sendMessage(request: ModelRequest, attempt: number, enableCaching: boolean): Promise<ModelResponse> {
    const thinkingSource = this.thinkingSource(request.model)
    request.sidechat?.transport.check(request, this.name, thinkingSource)
    request = { ...request, thinkingSource }
    const dynamicToolSearch = this.supportsDynamicToolSearch()
    const payload = buildAnthropicPayload(request, this.maxOutputTokens, {
      promptCaching: enableCaching,
      dynamicToolSearch,
    })
    // The final pre-send check (design §11.1 step 5): per-image bytes, image
    // count, and the whole serialized body, against the stricter of the local
    // policy and this adapter's declared limits. Throws before any debug log
    // or network call; retry classification treats it as non-retryable.
    assertFinalImageRequestLimits(payload, request, resolveImageRequestGuardLimits(this))
    const cacheSource = requireCacheSource(request.cacheSource)
    // Hash the exact beta headers and cache policy sent on every attempt,
    // including the request rebuilt after a compatibility fallback.
    const betas = getAnthropicBetaHeaders(request, { dynamicToolSearch })
    recordPromptState({
      system: JSON.stringify(payload.system ?? ''),
      toolsJson: JSON.stringify(payload.tools ?? []),
      model: request.model,
      betas,
      cacheScope: getAnthropicCacheScope(request, enableCaching),
      firstMessage: request.messages[0]?.content,
      messages: payload.messages,
    }, cacheSource)
    if (attempt > 1) {
      debugProviderPayload('anthropic-retry', payload, request)
    }
    debugProviderSummary('anthropic', request, payload, betas)
    debugProviderPayload('anthropic', payload, request)

    request.retry?.signal?.throwIfAborted()
    const timing = new StreamTiming(request.model)
    request.onStreamEvent?.({ type: 'request_start' })
    const stream = this.client.messages.stream(
      payload as unknown as Anthropic.Messages.MessageStreamParams,
      betas.length > 0
        ? { headers: { 'anthropic-beta': betas.join(',') } as Record<string, string> }
        : undefined,
    )
    let reported: unknown
    let complete = false
    let stopReason: Anthropic.Messages.Message['stop_reason'] = null
    let failure: unknown
    try {
      const response = await streamWithTimeout(
        stream,
        request.retry?.signal,
        STREAM_IDLE_TIMEOUT_MS,
        request.onTextDelta,
        request.onStreamEvent,
        STREAM_IDLE_WARNING_MS,
        (usage) => { reported = usage },
        timing.output,
      )
      reported = response.usage
      stopReason = response.stop_reason
      complete = true

      if (request.sidechat) request.retry?.signal?.throwIfAborted()
      debugProviderResponse('anthropic', response)
      const parsed = this.parseResponse(response)
      const cacheReadTokens = response.usage?.cache_read_input_tokens
      // Compatible endpoints may omit cache usage. Missing data must not be
      // committed as a zero hit or classified as an eviction.
      const cacheBreak = typeof cacheReadTokens === 'number' && Number.isFinite(cacheReadTokens)
        ? checkResponseForCacheBreak(cacheReadTokens, parsed.usage?.inputTokens ?? 0, cacheSource)
        : null
      return {
        ...parsed,
        ...(parsed.thinkingBlocks?.length && thinkingSource ? { thinkingSource } : {}),
        ...(cacheBreak ? { cacheBreak } : {}),
      }
    } catch (error) {
      failure = error
      throw error
    } finally {
      const usage = reported ? normalizeAnthropicUsage(reported) : undefined
      reportProviderUsage(
        request,
        usage && !complete
          ? { ...usage, cost: { amounts: {}, incomplete: true } }
          : usage,
        failure,
        await timing.finish(!failure && (stopReason === 'end_turn' || stopReason === 'tool_use' || stopReason === 'stop_sequence')),
      )
    }
  }

  private parseResponse(response: Anthropic.Messages.Message): ModelResponse {
    // Concatenate ALL text blocks — the API can return multiple text blocks
    // (e.g., text before and after tool use in the same message).
    const textBlocks = response.content.filter((c) => c.type === 'text')
    const toolUses = response.content.filter((c) => c.type === 'tool_use')
    const thinkingBlocks: ThinkingBlock[] = response.content
      .filter((c) => c.type === 'thinking' || c.type === 'redacted_thinking')
      .map((c) => {
        if (c.type === 'thinking') {
          return {
            type: 'thinking' as const,
            thinking: (c as { thinking?: string }).thinking ?? '',
            signature: (c as { signature?: string }).signature ?? '',
          }
        }
        return {
          type: 'redacted_thinking' as const,
          data: (c as { data?: string }).data ?? '',
        }
      })

    let textContent = textBlocks.map((c) => c.type === 'text' ? c.text : '').join('')

    if (toolUses.length > 0 && textContent.trim() === '') {
      textContent = ''
    }

    return {
      content: textContent,
      toolCalls: toolUses.map((c) => {
        if (c.type !== 'tool_use') throw new Error('Unexpected content type')
        const args = typeof c.input === 'string' ? parseToolArguments(c.input) : { input: c.input }
        return { id: c.id, name: c.name, ...args }
      }),
      usage: normalizeAnthropicUsage(response.usage),
      requestId: response.id,
      stopReason: response.stop_reason ?? undefined,
      ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
    }
  }

}

type AnthropicMessageStream = {
  finalMessage: () => Promise<Anthropic.Messages.Message>
  abort: () => void
  on: (event: 'streamEvent', listener: (...args: unknown[]) => void) => unknown
  off: (event: 'streamEvent', listener: (...args: unknown[]) => void) => unknown
}

export async function streamWithTimeout(
  stream: AnthropicMessageStream,
  signal?: AbortSignal,
  idleTimeoutMs = STREAM_IDLE_TIMEOUT_MS,
  onTextDelta?: (delta: string) => void,
  onStreamEvent?: (event: ModelStreamEvent) => void,
  idleWarningMs = STREAM_IDLE_WARNING_MS,
  onUsage?: (usage: Record<string, unknown>) => void,
  onOutput?: (text: string) => void,
): Promise<Anthropic.Messages.Message> {
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let warningTimer: ReturnType<typeof setTimeout> | undefined
  const resetTimer = () => {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
    if (warningTimer !== undefined) clearTimeout(warningTimer)
    if (idleWarningMs > 0 && idleWarningMs < idleTimeoutMs) {
      warningTimer = setTimeout(() => {
        onStreamEvent?.({ type: 'idle_warning', idleMs: idleWarningMs })
      }, idleWarningMs)
    }
    timeoutTimer = setTimeout(() => {
      stream.abort()
      rejectTimeout(new Error('Stream idle timeout'))
    }, idleTimeoutMs)
  }
  let rejectTimeout: (error: Error) => void = () => {}
  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectTimeout = reject
  })
  const blockTypes = new Map<number, string>()
  const toolNames = new Map<number, string>()
  let partialUsage: Record<string, unknown> = {}
  const handleStreamEvent = (event: unknown) => {
    resetTimer()
    const typed = event as { type?: string; message?: { usage?: Record<string, unknown> }; usage?: Record<string, unknown> }
    const usage = typed?.type === 'message_start' ? typed.message?.usage : typed?.type === 'message_delta' ? typed.usage : undefined
    if (usage) {
      partialUsage = { ...partialUsage, ...usage }
      onUsage?.(partialUsage)
    }
    for (const modelEvent of extractModelStreamEvents(event, blockTypes, toolNames)) {
      if (modelEvent.type === 'text_delta') onOutput?.(modelEvent.text)
      if (modelEvent.type === 'thinking_delta') onOutput?.(modelEvent.thinking)
      if (modelEvent.type === 'tool_input_delta') onOutput?.(modelEvent.partialJson)
      if (modelEvent.type === 'text_delta') onTextDelta?.(modelEvent.text)
      onStreamEventCallback?.(modelEvent)
    }
  }
  const onStreamEventCallback = onStreamEvent
  stream.on('streamEvent', handleStreamEvent)
  resetTimer()

  let onAbort: (() => void) | undefined
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        if (signal.aborted) {
          stream.abort()
          reject(new DOMException('The operation was aborted.', 'AbortError'))
          return
        }
        onAbort = () => {
          stream.abort()
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
    : null

  try {
    const racers: Promise<Anthropic.Messages.Message>[] = [stream.finalMessage(), timeoutPromise]
    if (abortPromise) racers.push(abortPromise)
    return await Promise.race(racers)
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
    if (warningTimer !== undefined) clearTimeout(warningTimer)
    stream.off('streamEvent', handleStreamEvent)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

function extractModelStreamEvents(
  event: unknown,
  blockTypes: Map<number, string>,
  toolNames: Map<number, string>,
): ModelStreamEvent[] {
  if (!event || typeof event !== 'object') return []
  const events: ModelStreamEvent[] = []
  const typed = event as {
    type?: unknown
    index?: unknown
    content_block?: {
      type?: unknown
      name?: unknown
    }
    delta?: {
      type?: unknown
      text?: unknown
      thinking?: unknown
      signature?: unknown
      partial_json?: unknown
    }
  }
  const index = typeof typed.index === 'number' ? typed.index : undefined

  if (typed.type === 'message_start') {
    return [{ type: 'message_start' }]
  }
  if (typed.type === 'message_stop') {
    return [{ type: 'message_stop' }]
  }

  if (typed.type === 'content_block_start') {
    const blockType = typeof typed.content_block?.type === 'string'
      ? typed.content_block.type
      : undefined
    if (index !== undefined && blockType) blockTypes.set(index, blockType)
    if (index !== undefined && blockType === 'tool_use' && typeof typed.content_block?.name === 'string') {
      toolNames.set(index, typed.content_block.name)
      events.push({ type: 'tool_input_start', index, name: typed.content_block.name })
    }
    if (blockType === 'thinking') {
      events.push({ type: 'thinking_start', index, redacted: false })
    } else if (blockType === 'redacted_thinking') {
      events.push({ type: 'thinking_start', index, redacted: true })
      events.push({ type: 'redacted_thinking', index })
    }
    return events
  }

  if (typed.type === 'content_block_delta') {
    if (typed.delta?.type === 'text_delta' && typeof typed.delta.text === 'string' && typed.delta.text.length > 0) {
      events.push({ type: 'text_delta', index, text: typed.delta.text })
    } else if (typed.delta?.type === 'thinking_delta' && typeof typed.delta.thinking === 'string' && typed.delta.thinking.length > 0) {
      events.push({ type: 'thinking_delta', index, thinking: typed.delta.thinking })
    } else if (typed.delta?.type === 'signature_delta' && typeof typed.delta.signature === 'string') {
      events.push({ type: 'thinking_signature', index, signature: typed.delta.signature })
    } else if (typed.delta?.type === 'input_json_delta' && typeof typed.delta.partial_json === 'string' && typed.delta.partial_json.length > 0) {
      const name = index === undefined ? undefined : toolNames.get(index)
      events.push({ type: 'tool_input_delta', index, ...(name === undefined ? {} : { name }), partialJson: typed.delta.partial_json })
    }
    return events
  }

  if (typed.type === 'content_block_stop') {
    const blockType = index === undefined ? undefined : blockTypes.get(index)
    if (index !== undefined) {
      blockTypes.delete(index)
      toolNames.delete(index)
    }
    if (blockType === 'text') events.push({ type: 'text_stop', index })
    if (blockType === 'thinking' || blockType === 'redacted_thinking') {
      events.push({ type: 'thinking_stop', index })
    }
    return events
  }

  return events
}
