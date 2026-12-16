import type { ModelRequest } from '../../harness/types.js'

/**
 * How a Chat Completions endpoint takes the thinking switch and effort. Every
 * vendor spells it differently; `none` sends nothing either way.
 */
export const CHAT_THINKING_FORMATS = ['openai', 'deepseek', 'qwen', 'zai', 'openrouter', 'none'] as const
export type ChatThinkingFormat = typeof CHAT_THINKING_FORMATS[number]

export interface ChatCompat {
  /**
   * `api.openai.com`: the current request shape — `developer` role,
   * `max_completion_tokens`, `store: false`, `prompt_cache_key`. Compatible
   * servers keep the older shape, and some reject parameters they do not know.
   */
  official: boolean
  thinkingFormat: ChatThinkingFormat
  /** DeepSeek in thinking mode wants `reasoning_content` on every assistant message. */
  reasoningContentOnAssistant: boolean
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function detectThinkingFormat(host: string): ChatThinkingFormat {
  if (host === 'api.openai.com' || host.endsWith('.openai.azure.com')) return 'openai'
  if (host.endsWith('deepseek.com')) return 'deepseek'
  if (host.includes('dashscope')) return 'qwen'
  if (host === 'open.bigmodel.cn' || host === 'api.z.ai') return 'zai'
  if (host.endsWith('openrouter.ai')) return 'openrouter'
  if (host.startsWith('api.moonshot.')) return 'none'
  return 'openai'
}

/** `override` is the endpoint's hand-written `thinkingFormat`; anything unknown means auto. */
export function resolveChatCompat(baseUrl: string, override?: string): ChatCompat {
  const host = hostOf(baseUrl)
  const thinkingFormat = CHAT_THINKING_FORMATS.find((format) => format === override) ?? detectThinkingFormat(host)
  return {
    official: host === 'api.openai.com',
    thinkingFormat,
    reasoningContentOnAssistant: thinkingFormat === 'deepseek',
  }
}

/** Whether a request asks for thinking: the global switch, then the model's own. */
export function wantsThinking(request: Pick<ModelRequest, 'thinking'>, modelThinkingOff: boolean): boolean {
  return request.thinking?.type !== 'disabled' && !modelThinkingOff
}

/**
 * The thinking fields for one request. `on` sends the vendor's switch and the
 * effort level as-is; `off` sends an explicit off only where the vendor has
 * one, because elsewhere absence already means the model's default.
 */
export function chatThinkingParams(
  format: ChatThinkingFormat,
  on: boolean,
  effort: ModelRequest['effort'],
): Record<string, unknown> {
  switch (format) {
    case 'openai':
      return on && effort ? { reasoning_effort: effort } : {}
    case 'deepseek':
      return on
        ? { thinking: { type: 'enabled' }, ...(effort ? { reasoning_effort: effort } : {}) }
        : { thinking: { type: 'disabled' } }
    case 'qwen':
      return { enable_thinking: on }
    case 'zai':
      return { thinking: { type: on ? 'enabled' : 'disabled' } }
    case 'openrouter':
      return on && effort ? { reasoning: { effort } } : {}
    case 'none':
      return {}
  }
}

/**
 * Endpoint + model pairs that refused the thinking fields, or the cache key.
 * A compatible server cannot be asked which of its models reason, or which
 * know `prompt_cache_key`, so every model is sent them until it refuses; the refusal is remembered only once a request without
 * them succeeds, and only for this process.
 */
const rejectedThinking = new Set<string>()
const rejectedCacheKey = new Set<string>()

/** A 400/422, or a Responses stream that failed on an invalid parameter after a 200. */
function isRequestRejection(error: unknown): error is Error {
  if (!(error instanceof Error)) return false
  const { status, code } = error as Error & { status?: number; code?: unknown }
  return status === 400 || status === 422 || code === 'invalid_parameter' || code === 'invalid_request_error'
}

async function sendWithFallback<T>(
  rejected: Set<string>,
  key: string,
  isRejection: (error: Error) => boolean,
  label: string,
  request: Pick<ModelRequest, 'model' | 'retry'>,
  send: (withFields: boolean) => Promise<T>,
): Promise<T> {
  if (rejected.has(key)) return send(false)
  try {
    return await send(true)
  } catch (error) {
    if (request.retry?.signal?.aborted || !isRequestRejection(error) || !isRejection(error)) throw error
    const response = await send(false)
    rejected.add(key)
    if (process.env.HANEKAWA_DEBUG_PROVIDER === '1') {
      console.error(`[hanekawa][${label}] ${request.model} rejected ${label} fields; sending without them`)
    }
    return response
  }
}

/** `send(true)`, or `send(false)` once the endpoint has refused the thinking fields for this model. */
export function sendWithThinkingFallback<T>(
  key: string,
  sentFields: readonly string[],
  request: Pick<ModelRequest, 'model' | 'retry'>,
  send: (withThinking: boolean) => Promise<T>,
): Promise<T> {
  const isRejection = (error: Error) => {
    const message = error.message.toLowerCase()
    return sentFields.some((field) => message.includes(field))
  }
  return sendWithFallback(rejectedThinking, key, isRejection, 'thinking', request, send)
}

/** `send(true)`, or `send(false)` once the endpoint has refused `prompt_cache_key` for this model. */
export function sendWithCacheKeyFallback<T>(
  key: string,
  request: Pick<ModelRequest, 'model' | 'retry'>,
  send: (withCacheKey: boolean) => Promise<T>,
): Promise<T> {
  return sendWithFallback(rejectedCacheKey, key, (error) => error.message.includes('prompt_cache_key'), 'cache-key', request, send)
}

type ResponsesField = 'reasoning' | 'include' | 'cacheKey' | 'cacheBreakpoints'
const rejectedResponsesFields = new Map<string, Set<ResponsesField>>()

// An SDK error can name the parameter directly. Stream failures often have
// only prose; "input must include text" is not a refusal of the include field.
function rejectedResponsesField(error: Error): ResponsesField | undefined {
  const param = (error as { param?: unknown }).param
  const name = typeof param === 'string' && param ? param : (
    /\b(?:parameter|argument|field|property)(?: supplied)?[:\s]+['"`]?([\w.\[\]]+)/i.exec(error.message)?.[1]
    ?? /\b(include|reasoning(?:\.\w+)?|prompt_cache_\w+)\b['"`]?\s+(?:is\s+)?(?:not supported|unsupported|not allowed|unrecognized|unknown)/i.exec(error.message)?.[1]
    ?? /\b(?:unsupported|unknown|unrecognized)[:\s]+['"`]?([\w.\[\]]+)/i.exec(error.message)?.[1]
  )
  if (!name) return
  if (name.startsWith('input[') && name.endsWith('.prompt_cache_breakpoint')) return 'cacheBreakpoints'
  switch (name.toLowerCase().split(/[.\[]/, 1)[0]) {
    case 'reasoning': return 'reasoning'
    case 'include': return 'include'
    case 'prompt_cache_key': return 'cacheKey'
    case 'prompt_cache_options': case 'prompt_cache_breakpoint': return 'cacheBreakpoints'
    default: return undefined
  }
}

/** Retry monotonically: never reintroduce a field rejected earlier in this request. */
export async function sendWithResponsesFallback<T>(
  key: string,
  request: Pick<ModelRequest, 'retry'>,
  options: { codex: boolean; reasoning: boolean },
  send: (fields: Readonly<Record<ResponsesField, boolean>>) => Promise<T>,
): Promise<T> {
  const fields = {
    cacheKey: true, cacheBreakpoints: !options.codex, reasoning: options.reasoning, include: true,
  }
  for (const field of rejectedResponsesFields.get(key) ?? []) fields[field] = false
  const refused: ResponsesField[] = []
  for (;;) {
    try {
      // Ordinary endpoints only request encrypted output with reasoning.
      if (!options.codex && !fields.reasoning) fields.include = false
      const result = await send({ ...fields })
      if (refused.length) {
        const known = rejectedResponsesFields.get(key) ?? new Set<ResponsesField>()
        for (const field of refused) known.add(field)
        rejectedResponsesFields.set(key, known)
      }
      return result
    } catch (error) {
      if (request.retry?.signal?.aborted || !isRequestRejection(error)) throw error
      const field = rejectedResponsesField(error)
      if (!field || !fields[field]) throw error
      fields[field] = false
      refused.push(field)
    }
  }
}
