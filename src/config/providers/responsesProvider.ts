import { createHash, createHmac, randomUUID } from 'node:crypto'
import OpenAI from 'openai'
import { codexHeaders } from '../oauth/codex.js'
import {
  CHATGPT_OAUTH_API_BASE_URL,
  ChatGptOAuthError,
  isChatGptOAuthAuth,
  type ChatGptOAuthTokenProvider,
  type CodexAuthorization,
} from '../oauth/types.js'
import type { ModelConfig } from '../service.js'
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, TokenUsage } from '../../harness/types.js'
import {
  checkResponseForCacheBreak,
  recordPromptState,
  requireCacheSource,
} from '../../harness/cacheBreakDetection.js'
import { withRetry } from '../retry.js'
import { CODEX_ORIGINATOR, CODEX_USER_AGENT } from '../../utils/userAgent.js'
import { parseToolArguments } from './toolArguments.js'
import { debugProviderPayload, debugProviderResponse, debugProviderSummary } from './debug.js'
import { getOpenAICacheScope } from './openaiPayload.js'
import { sendWithResponsesFallback, wantsThinking } from './openaiCompat.js'
import { buildResponsesPayload, responsesCacheRoute, responsesConversationId, type ResponsesPayloadOptions } from './responsesPayload.js'
import { consumeWithIdleTimeout } from './streamIdle.js'
import {
  assertFinalImageRequestLimits,
  assertRequestImageCapability,
  resolveImageRequestGuardLimits,
} from './imageRequestGuard.js'
import { StreamTiming } from './streamTiming.js'
import { normalizeResponsesUsage, reportProviderUsage } from './usage.js'

const REPLAYED_ITEM_TYPES = new Set(['reasoning', 'message', 'function_call'])
/** A sticky-routing token a Codex backend hands out; sent back for the rest of that turn. */
const TURN_STATE_HEADER = 'x-codex-turn-state'

export interface ResponsesProviderOptions {
  oauthTokenProvider?: ChatGptOAuthTokenProvider
}

export class ResponsesProvider implements ModelProvider {
  name = 'openai-responses'
  private client: OpenAI
  private readonly oauthTokenProvider?: ChatGptOAuthTokenProvider
  private readonly oauthAccountId?: string
  private readonly replayScope: string
  private readonly isChatGptOAuth: boolean
  private readonly imageInputEnabled: boolean | undefined
  private readonly thinkingOff: boolean
  private readonly turnStates = new Map<string, { turnId: string; state: string; responseSource: string }>()

  constructor(config: ModelConfig, options?: ResponsesProviderOptions) {
    this.isChatGptOAuth = isChatGptOAuthAuth(config.auth)
    this.oauthAccountId = config.auth?.accountId
    this.oauthTokenProvider = options?.oauthTokenProvider
    this.client = new OpenAI({
      // OpenAI SDK requires a non-empty apiKey at construction; OAuth requests
      // inject the live Bearer token per call in `sendMessage`.
      apiKey: this.isChatGptOAuth ? 'chatgpt-oauth' : config.apiKey,
      baseURL: this.isChatGptOAuth ? CHATGPT_OAUTH_API_BASE_URL : config.baseUrl,
      // withRetry owns retries; SDK retries would multiply its budget.
      maxRetries: 0,
      ...(this.isChatGptOAuth
        ? { organization: null, project: null, fetchOptions: { redirect: 'error' } }
        : { defaultHeaders: { 'User-Agent': CODEX_USER_AGENT, originator: CODEX_ORIGINATOR } }),
    })
    // Never store credentials in history. A key rotation conservatively
    // loses opaque replay; OAuth token refresh keeps the same account.
    this.replayScope = this.isChatGptOAuth
      ? this.oauthAccountId ?? randomUUID()
      : createHmac('sha256', this.client.apiKey ?? randomUUID()).update('hanekawa:responses-replay').digest('hex')
    this.imageInputEnabled = config.supportsImageInput
    this.thinkingOff = config.thinking?.type === 'disabled'
  }

  readonly supportsClientToolSearch = true

  supportsDynamicToolSearch(): boolean {
    return false
  }

  async createMessage(request: ModelRequest): Promise<ModelResponse> {
    assertRequestImageCapability(request, this.imageInputEnabled)
    const reasoning = wantsThinking(request, this.thinkingOff)
    const codex = this.isChatGptOAuth
    const key = `${this.client.baseURL}\0${request.model}`
    // A field fallback or a transport retry still belongs to this request.
    const refresh = { used: false }
    return withRetry(
      (attempt) => sendWithResponsesFallback(key, request, { codex, reasoning }, (fields) => this.sendMessage(request, attempt, {
        codex,
        cacheKey: fields.cacheKey,
        cacheBreakpoints: fields.cacheBreakpoints,
        thinking: fields.reasoning ? 'on' : 'off',
        include: fields.include,
      }, refresh)),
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

  private async resolveAuthorization(forceRefresh: boolean, signal?: AbortSignal): Promise<CodexAuthorization | undefined> {
    if (!this.isChatGptOAuth) return undefined
    if (!this.oauthTokenProvider) {
      throw new ChatGptOAuthError('not_connected', '当前环境未初始化 ChatGPT OAuth 凭据服务，请重新登录。')
    }
    return this.oauthTokenProvider.getAuthorization({ accountId: this.oauthAccountId, forceRefresh, signal })
  }

  async replaySources(_model: string, signal?: AbortSignal) {
    const auth = await this.resolveAuthorization(false, signal)
    return { responseSource: this.responseSource(auth?.workspaceId) }
  }

  private responseSource(workspaceId?: string): string {
    return createHash('sha256').update(JSON.stringify([
      this.name, this.client.baseURL.replace(/\/+$/, ''), this.isChatGptOAuth, this.replayScope, workspaceId,
    ])).digest('hex')
  }

  private async sendMessage(
    request: ModelRequest,
    attempt: number,
    options: ResponsesPayloadOptions,
    refresh: { used: boolean },
    forceRefresh = false,
  ): Promise<ModelResponse> {
    request.retry?.signal?.throwIfAborted()
    const auth = await this.resolveAuthorization(forceRefresh, request.retry?.signal)
    const responseSource = this.responseSource(auth?.workspaceId)
    const branch = request.sidechat?.transport
    branch?.check(request, this.name, responseSource)
    request.onResponseSource?.(responseSource)
    const payload = buildResponsesPayload({ ...request, responseSource }, options)
    const conversationId = responsesConversationId(request)
    const turnState = branch ? branch.turnState : this.turnStates.get(conversationId)
    assertFinalImageRequestLimits(payload, request, resolveImageRequestGuardLimits(this))
    const cacheSource = requireCacheSource(request.cacheSource)
    recordPromptState({
      system: JSON.stringify(request.system ?? ''),
      toolsJson: JSON.stringify(payload.tools ?? []),
      model: payload.model,
      cacheScope: getOpenAICacheScope(request),
      firstMessage: request.messages[0]?.content,
      messages: payload.input,
    }, cacheSource)
    if (attempt > 1) debugProviderPayload('openai-responses-retry', payload, request)
    debugProviderSummary('openai-responses', request, payload)
    debugProviderPayload('openai-responses', payload, request)

    request.retry?.signal?.throwIfAborted()
    const timing = new StreamTiming(request.model)
    const collector = new ResponsesStreamCollector(request, timing.output)
    let failure: unknown
    let retryingAfter401 = false
    try {
      request.onStreamEvent?.({ type: 'request_start' })
      const { data: stream, response: httpResponse } = await this.client.responses.create(
        payload as OpenAI.Responses.ResponseCreateParamsStreaming,
        {
          headers: {
            ...(auth ? codexHeaders(auth) : {}),
            'x-client-request-id': branch ? randomUUID() : conversationId,
            'session-id': responsesCacheRoute(request, options.codex),
            'thread-id': conversationId,
            ...(turnState?.responseSource === responseSource && turnState.turnId === request.turnId ? { [TURN_STATE_HEADER]: turnState.state } : {}),
          },
          ...(request.retry?.signal ? { signal: request.retry.signal } : {}),
        },
      ).withResponse()
      if (auth) this.oauthTokenProvider?.observeQuota?.(auth.accessToken, httpResponse.headers)
      const nextTurnState = httpResponse.headers.get(TURN_STATE_HEADER)
      if (nextTurnState && request.turnId) {
        if (!branch) this.turnStates.set(conversationId, { turnId: request.turnId, state: nextTurnState, responseSource })
        else if (!request.retry?.signal?.aborted) branch.rememberTurn(request.turnId, nextTurnState, responseSource)
      }
      await consumeWithIdleTimeout(stream, (event) => collector.add(event), request.onStreamEvent)
      const response = collector.finish()
      if (request.sidechat) request.retry?.signal?.throwIfAborted()
      debugProviderResponse('openai-responses', response)

      const cacheBreak = response.usage
        ? checkResponseForCacheBreak(
            response.usage.cacheReadInputTokens,
            response.usage.inputTokens + (response.usage.cacheCreationInputTokens ?? 0),
            cacheSource,
            (stall) => { response.cacheStall = stall },
          )
        : null
      return { ...response, ...(response.responseItems?.length ? { responseSource } : {}), ...(cacheBreak ? { cacheBreak } : {}) }
    } catch (error) {
      const status = (error as { status?: unknown }).status
      if (this.isChatGptOAuth && !refresh.used && status === 401 && !request.retry?.signal?.aborted) {
        refresh.used = true
        retryingAfter401 = true
        return this.sendMessage(request, attempt, options, refresh, true)
      }
      if (auth && error instanceof OpenAI.APIError) {
        if (error.headers) this.oauthTokenProvider?.observeQuota?.(auth.accessToken, error.headers)
        if (error.type === 'usage_limit_reached') {
          failure = Object.assign(new Error(error.message, { cause: error }), { status: error.status, code: error.type })
          throw failure
        }
      }
      failure = error
      throw error
    } finally {
      if (!retryingAfter401) {
        reportProviderUsage(request, collector.getUsage(), failure, await timing.finish(!failure && collector.completed))
      }
    }
  }
}

/**
 * Folds a Responses event stream into one response. Deltas only drive the live
 * view; the answer is read off the terminal event's `response.output`, which
 * is the complete, authoritative item list.
 */
export class ResponsesStreamCollector {
  private started = false
  private final: OpenAI.Responses.Response | undefined
  private readonly toolNames = new Map<number, string>()

  constructor(
    private readonly request: Pick<ModelRequest, 'onStreamEvent' | 'onTextDelta'>,
    private readonly onOutput?: (text: string, tokens?: number) => void,
  ) {}

  private emit(event: ModelStreamEvent): void {
    this.request.onStreamEvent?.(event)
  }

  completed = false

  add(event: OpenAI.Responses.ResponseStreamEvent): void {
    if (!this.started) {
      this.started = true
      this.emit({ type: 'message_start' })
    }
    switch (event.type) {
      case 'response.output_item.added':
        if (event.item.type === 'reasoning') this.emit({ type: 'thinking_start', index: event.output_index, redacted: false })
        if (event.item.type === 'function_call') {
          this.toolNames.set(event.output_index, event.item.name)
          this.emit({ type: 'tool_input_start', index: event.output_index, name: event.item.name })
        }
        return
      case 'response.reasoning_summary_part.added':
        if (event.summary_index > 0) this.emit({ type: 'thinking_delta', index: event.output_index, thinking: '\n\n' })
        return
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        if (event.delta) {
          this.onOutput?.(event.delta)
          this.emit({ type: 'thinking_delta', index: event.output_index, thinking: event.delta })
        }
        return
      case 'response.output_item.done':
        if (event.item.type === 'reasoning') this.emit({ type: 'thinking_stop', index: event.output_index })
        return
      case 'response.output_text.done':
        this.emit({ type: 'text_stop', index: event.output_index })
        return
      case 'response.output_text.delta':
        if (!event.delta) return
        this.onOutput?.(event.delta, event.logprobs?.length)
        this.request.onTextDelta?.(event.delta)
        this.emit({ type: 'text_delta', index: event.output_index, text: event.delta })
        return
      case 'response.function_call_arguments.delta': {
        if (event.delta) this.onOutput?.(event.delta)
        const name = this.toolNames.get(event.output_index)
        this.emit({ type: 'tool_input_delta', index: event.output_index, ...(name ? { name } : {}), partialJson: event.delta })
        return
      }
      case 'response.completed':
      case 'response.incomplete':
        this.completed = event.type === 'response.completed' && event.response.status !== 'incomplete'
        this.final = event.response
        return
      case 'response.failed': {
        this.final = event.response
        const failure = event.response.error
        throw Object.assign(new Error(`Response failed${failure ? `: ${failure.code} ${failure.message}` : ''}`), { code: failure?.code, param: failure && 'param' in failure ? failure.param : undefined })
      }
      case 'error':
        throw Object.assign(new Error(event.message), { code: event.code, param: event.param })
      default:
        return
    }
  }

  getUsage(): TokenUsage | undefined {
    return this.final?.usage ? normalizeResponsesUsage(this.final.usage) : undefined
  }

  finish(): ModelResponse {
    const final = this.final
    // Read as transient by `classifyError`: a dropped connection, not an answer.
    if (!final) throw new Error('Stream ended without a completed response')
    const incomplete = final.status === 'incomplete' ? final.incomplete_details?.reason : undefined
    if (final.status === 'incomplete' && incomplete !== 'max_output_tokens') {
      throw new Error(`Response incomplete: ${incomplete ?? 'no reason given'}`)
    }
    this.emit({ type: 'message_stop' })

    const output = final.output ?? []
    const text = output
      .flatMap((item) => item.type === 'message' ? item.content : [])
      .map((part) => part.type === 'output_text' ? part.text : '')
      .join('')
    const toolCalls: ModelResponse['toolCalls'] = []
    const replay = output.filter((item) => REPLAYED_ITEM_TYPES.has(item.type)).map((item) => {
      if (item.type !== 'function_call') return item
      const args = parseToolArguments(item.arguments)
      toolCalls.push({ id: item.call_id, name: item.name, ...args })
      // Preserve valid wire arguments verbatim, including formatting and aliases.
      return args.inputError ? { ...item, arguments: '{}' } : item
    })
    const reasoning = output
      .flatMap((item) => item.type === 'reasoning'
        ? [...item.summary.map((part) => part.text), ...(item.content ?? []).map((part) => part.text)]
        : [])
      .filter((part) => part.trim() !== '')
      .join('\n\n')
    return {
      content: text,
      toolCalls,
      ...(final.usage ? { usage: normalizeResponsesUsage(final.usage) } : {}),
      requestId: final.id,
      stopReason: incomplete === 'max_output_tokens' ? 'max_tokens' : toolCalls.length > 0 ? 'tool_calls' : 'stop',
      ...(reasoning ? { reasoningContent: reasoning } : {}),
      ...(replay.length > 0 ? { responseItems: replay } : {}),
    }
  }
}
