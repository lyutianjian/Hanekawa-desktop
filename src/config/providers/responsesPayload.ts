import { projectToolSearch } from '../../utils/toolSearch.js'
import type OpenAI from 'openai'
import type { ModelRequest } from '../../harness/types.js'
import { toolToAPISchema } from '../../harness/toolApiSchema.js'
import { buildOpenAIPromptCacheKey, imageDataUrls } from './openaiPayload.js'

type InputItem = OpenAI.Responses.ResponseInputItem
type InputContent = OpenAI.Responses.ResponseInputText | OpenAI.Responses.ResponseInputImage

export interface ResponsesPayloadOptions {
  codex?: boolean
  /** OAuth can request encrypted output even without a reasoning effort. */
  include?: boolean
  thinking?: 'on' | 'off'
  /** `prompt_cache_key`; absent once the endpoint rejected it. */
  cacheKey?: boolean
  /** Explicit boundaries on durable input; absent once the endpoint rejected them. */
  cacheBreakpoints?: boolean
}

function withCacheBreakpoint(content: string | InputContent[], enabled: boolean): string | InputContent[] {
  if (!enabled) return content
  const blocks: InputContent[] = typeof content === 'string' ? [{ type: 'input_text', text: content }] : content
  return blocks.map((block, index) => index === blocks.length - 1
    ? { ...block, prompt_cache_breakpoint: { mode: 'explicit' } }
    : block)
}

function isFunctionCall(item: unknown): item is { type: 'function_call'; call_id: string } {
  return typeof item === 'object' && item !== null
    && (item as { type?: unknown }).type === 'function_call'
    && typeof (item as { call_id?: unknown }).call_id === 'string'
}

/**
 * The conversation as Responses input items.
 *
 * An assistant message that kept its `responseItems` goes back verbatim when
 * the same model and verified source read it — reasoning, text and calls together, since the API
 * checks that each reasoning item arrives with the items it produced. That
 * needs every call it made still present in the history; otherwise, and for
 * any other model, the message is rebuilt from its text and tool calls without
 * the reasoning.
 */
export function buildResponsesInput(request: ModelRequest, cacheBreakpoints = false): InputItem[] {
  const { contextItems } = projectToolSearch(request)
  const replayedCalls = new Set<string>()
  const input: InputItem[] = []
  const developerMessages = request.responsesDeveloperMessages ?? (request.system ? [request.system] : [])
  for (const text of developerMessages) {
    input.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })
  }

  for (const [index, item] of contextItems.entries()) {
    if (item.kind === 'message') {
      replayedCalls.clear()
      const { message } = item
      if (item.responsesPolicy) {
        input.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: message.content }] })
        continue
      }
      if (message.role === 'user') {
        const urls = imageDataUrls(message.images, request.imageBytes)
        input.push({
          role: 'user',
          content: withCacheBreakpoint(urls.length === 0
            ? message.content
            : [
                ...(message.content.trim() === '' ? [] : [{ type: 'input_text' as const, text: message.content }]),
                ...urls.map((url) => ({ type: 'input_image' as const, image_url: url, detail: 'auto' as const })),
              ], cacheBreakpoints && !message.transient),
        })
        continue
      }
      if (message.role !== 'assistant') continue
      if (message.images?.length) {
        throw new Error(
          `Assistant message ${message.id} carries image attachments, which Responses assistant input cannot hold; `
          + 'refusing to build a payload that would silently drop them.',
        )
      }
      const kept = message.model === request.model && request.responseSource && message.responseSource === request.responseSource
        ? message.responseItems ?? [] : []
      const calls = kept.filter(isFunctionCall)
      // Call IDs are local to a response. A previous or later turn cannot
      // supply a missing use for a repaired or malformed reasoning block.
      const toolUseIds = new Set<string>()
      for (let i = index + 1; calls.length > 0 && i < contextItems.length; i++) {
        const next = contextItems[i]!
        if (next.kind === 'message') break
        if (next.kind === 'tool_use') toolUseIds.add(next.id)
      }
      if (kept.length > 0 && calls.every(call => toolUseIds.delete(call.call_id))) {
        input.push(...(kept as InputItem[]))
        for (const call of calls) replayedCalls.add(call.call_id)
      } else if (message.content !== '') {
        input.push({ role: 'assistant', content: message.content })
      }
      continue
    }

    if (item.kind === 'tool_use') {
      if (replayedCalls.delete(item.id)) continue
      input.push({ type: 'function_call', call_id: item.id, name: item.tool, arguments: JSON.stringify(item.input ?? {}) })
      continue
    }

    const text = item.apiResultBlock
      ? (typeof item.apiResultBlock.content === 'string' ? item.apiResultBlock.content : item.content)
      : item.content
    // Unlike Chat Completions, a function output can carry images itself.
    const urls = item.apiResultBlock ? [] : imageDataUrls(item.images, request.imageBytes)
    input.push({
      type: 'function_call_output',
      call_id: item.toolUseId,
      output: withCacheBreakpoint(urls.length === 0
        ? text
        : [
            ...(text.trim() === '' ? [] : [{ type: 'input_text' as const, text }]),
            ...urls.map((url) => ({ type: 'input_image' as const, image_url: url, detail: 'auto' as const })),
          ], cacheBreakpoints),
    })
  }
  return input
}

/**
 * The conversation id Codex sends as `prompt_cache_key` and in its session
 * headers. A request outside any conversation (a title, a summary) gets one
 * taken from its static prompt prefix, UUID-shaped like Codex's own.
 */
export function responsesConversationId(request: ModelRequest): string {
  if (request.promptCacheKey) return request.promptCacheKey
  const hex = buildOpenAIPromptCacheKey(request).slice('hanekawa:'.length)
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-')
}

export function responsesCacheRoute(request: ModelRequest, codex = false): string {
  return codex && request.sidechat ? request.sidechat.transport.parentId : responsesConversationId(request)
}

export function buildResponsesPayload(request: ModelRequest, options: ResponsesPayloadOptions = {}) {
  const tools = (request.tools ?? []).map((tool) => ({
    type: 'function' as const,
    name: tool.name,
    description: tool.description,
    parameters: toolToAPISchema(tool) as Record<string, unknown>,
    // Omitted, Responses tries to coerce the schema into strict mode, which
    // our optional parameters do not survive.
    strict: false,
  }))
  // Only transport options vary by endpoint. The durable-item boundary is
  // applied while building input, before transient metadata is discarded.
  const explicit = !options.codex && options.cacheBreakpoints
  const input = buildResponsesInput(request, explicit && request.promptCaching !== false)
  const include = options.include ?? (options.codex || options.thinking === 'on')
  return {
    model: request.model,
    ...(options.codex ? { instructions: '', tool_choice: 'auto' as const, parallel_tool_calls: true } : {}),
    input,
    stream: true as const,
    store: false,
    ...(options.codex || tools.length > 0 ? { tools } : {}),
    ...(!options.codex && request.maxOutputTokens ? { max_output_tokens: request.maxOutputTokens } : {}),
    ...(options.cacheKey ? { prompt_cache_key: responsesCacheRoute(request, options.codex) } : {}),
    ...(explicit ? { prompt_cache_options: { mode: 'explicit' as const } } : {}),
    ...(!options.codex && request.promptCacheRetention ? { prompt_cache_retention: request.promptCacheRetention } : {}),
    // Off sends nothing: `effort: 'none'` is refused outright by models that lack it.
    ...(options.thinking === 'on'
      ? {
          reasoning: { ...(request.effort ? { effort: request.effort } : {}), summary: 'auto' as const },
        }
      : {}),
    ...(include ? { include: ['reasoning.encrypted_content' as const] } : {}),
  }
}
