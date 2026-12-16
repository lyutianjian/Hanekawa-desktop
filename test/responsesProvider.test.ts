import { SidechatTransport } from '../src/harness/sidechatTransport.js'
import { sidechatFixture } from './helpers/sidechatFixture.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod/v3'
import { ResponsesProvider } from '../src/config/providers/responsesProvider.js'
import { buildResponsesPayload } from '../src/config/providers/responsesPayload.js'
import { createProvider } from '../src/config/providers/registry.js'
import { classifyError } from '../src/config/retry.js'
import { resetCacheBreakDetection } from '../src/harness/cacheBreakDetection.js'
import type { ModelContextItem, ModelRequest, Tool } from '../src/harness/types.js'
import type { ImageAttachmentRef } from '../src/media/types.js'

// The SDK captures fetch at construction. Never let a late-installed
// mock (or an unmocked provider) escape this process with a network call.
const networkFetch = globalThis.fetch
test.before(() => {
  globalThis.fetch = async () => { throw new Error('Unmocked Responses network request') }
})
test.after(() => { globalThis.fetch = networkFetch })

const at = '2026-10-16T00:00:00.000Z'
const SOURCE = 'agent:responses-test'

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    cacheSource: SOURCE,
    model: 'gpt-x',
    system: 'be brief',
    messages: [{ id: 'u1', role: 'user', content: 'hello', createdAt: at }],
    retry: { maxRetries: 0 },
    ...overrides,
  }
}

const readTool: Tool = {
  name: 'Read',
  description: 'read a file',
  inputSchema: z.object({ file_path: z.string(), limit: z.number().optional() }),
  riskLevel: 'safe',
  execute: async () => ({ ok: true, content: '' }),
}

function imageRef(id: string): ImageAttachmentRef {
  return { id, name: `${id}.png`, mimeType: 'image/png', width: 1, height: 1, byteSize: 1, sha256: id, source: 'paste' } as unknown as ImageAttachmentRef
}

interface FinalShape {
  status?: 'completed' | 'incomplete'
  reason?: string
  output: unknown[]
  usage?: Record<string, unknown>
}

function finalResponse(shape: FinalShape): Record<string, unknown> {
  return {
    id: 'resp_1',
    status: shape.status ?? 'completed',
    incomplete_details: shape.reason ? { reason: shape.reason } : null,
    output: shape.output,
    usage: shape.usage ?? { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2 },
  }
}

function install(
  provider: ResponsesProvider,
  respond: (payload: Record<string, unknown>) => unknown[],
  baseURL = 'https://api.openai.com/v1',
  responseHeaders: Record<string, string> = {},
): Array<Record<string, unknown>> {
  const payloads: Array<Record<string, unknown>> = []
  ;(provider as unknown as { client: unknown }).client = {
    baseURL,
    responses: {
      create: (payload: Record<string, unknown>, options?: { headers?: Record<string, string> }) => ({
        withResponse: async () => {
          payloads.push({ ...payload, headers: options?.headers })
          const events = respond(payload)
          return {
            data: {
              controller: new AbortController(),
              async *[Symbol.asyncIterator]() {
                yield* events
              },
            },
            response: new Response(null, { headers: responseHeaders }),
          }
        },
      }),
    },
  }
  return payloads
}

const developer = { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'be brief' }] }
const reasoningItem = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }], encrypted_content: 'enc' }
const messageItem = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Reading.', annotations: [] }] }
const callItem = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'Read', arguments: '{"file_path":"a.ts"}' }

function oauthProvider(model: string): ResponsesProvider {
  return new ResponsesProvider({
    provider: 'openai-responses', model, supportsImageInput: true, auth: { type: 'chatgpt-oauth', accountId: 'fixture' },
  }, {
    oauthTokenProvider: {
      getAuthorization: async () => ({ accessToken: 'fixture-token', workspaceId: 'fixture-workspace' }),
      getActiveSecrets: () => [],
    },
  })
}

test('API key and OAuth serialize one ordered Responses input and tool contract through the SDK', async (t) => {
  const sent: Array<ReturnType<typeof buildResponsesPayload>> = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)))
    const event = { type: 'response.completed', response: finalResponse({ output: [messageItem] }) }
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const api = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'fixture-key', supportsImageInput: true })
  const oauth = oauthProvider('gpt-x')
  const bytes = { bytes: new Uint8Array([1]), mimeType: 'image/png' as const }
  const contextItems: ModelContextItem[] = [
    { kind: 'message', message: { id: 'u', role: 'user', content: '', images: [imageRef('pic')], createdAt: at } },
    { kind: 'message', message: { id: 'a', role: 'assistant', content: 'Reading.', createdAt: at, model: 'gpt-x', responseItems: [reasoningItem, messageItem, callItem] } },
    { kind: 'tool_use', id: 'call_1', tool: 'Read', input: { file_path: 'a.ts' } },
    { kind: 'tool_result', toolUseId: 'call_1', tool: 'Read', ok: true, content: 'file', images: [imageRef('shot')] },
    { kind: 'message', message: { id: 'tail', role: 'user', content: 'once', transient: true, createdAt: at } },
  ]
  const original = structuredClone(contextItems)
  for (const req of [
    request({ contextItems, tools: [readTool], imageBytes: new Map([['pic', bytes], ['shot', bytes]]),
      systemBlocks: ['not a second prompt'], promptCacheKey: 'session', promptCacheRetention: '24h' }),
    request({ system: '', tools: [] }),
    request({ system: 'title', maxOutputTokens: 24, thinking: { type: 'disabled' } }),
    request({ system: 'summarize', maxOutputTokens: 1024, promptCaching: false }),
  ]) {
    await api.createMessage(req)
    await oauth.createMessage(req)
    const ordinary = sent.at(-2)!
    const codex = sent.at(-1)!
    assert.equal('instructions' in ordinary, false)
    assert.equal(codex.instructions, '')
    assert.equal(codex.tool_choice, 'auto')
    assert.equal(codex.parallel_tool_calls, true)
    assert.equal(ordinary.tool_choice, undefined)
    assert.equal(ordinary.parallel_tool_calls, undefined)
    assert.equal(ordinary.max_output_tokens, req.maxOutputTokens)
    assert.equal(ordinary.prompt_cache_retention, req.promptCacheRetention)
    assert.equal(codex.max_output_tokens, undefined)
    assert.equal(codex.prompt_cache_retention, undefined)
    assert.equal(ordinary.prompt_cache_key, codex.prompt_cache_key)
    assert.deepEqual(ordinary.prompt_cache_options, { mode: 'explicit' })
    assert.equal(codex.prompt_cache_options, undefined)
    assert.equal(ordinary.tools === undefined, !req.tools?.length)
    assert.deepEqual(ordinary.tools ?? [], codex.tools)
    assert.deepEqual(ordinary.reasoning, codex.reasoning)
    assert.deepEqual(ordinary.include, req.thinking?.type === 'disabled' ? undefined : codex.include)
    assert.deepEqual(codex.include, ['reasoning.encrypted_content'])
    const prefix = req.system ? [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: req.system }] }] : []
    if (req.contextItems) {
      const image = { type: 'input_image', image_url: 'data:image/png;base64,AQ==', detail: 'auto' }
      // History without a verifiable source retains text and safe calls only.
      const expected = (last: object) => [...prefix, { role: 'user', content: [last] }, { role: 'assistant', content: 'Reading.' },
        { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: callItem.arguments },
        { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'file' }, last] },
        { role: 'user', content: 'once' }]
      assert.deepEqual(ordinary.input, expected({ ...image, prompt_cache_breakpoint: { mode: 'explicit' } }))
      assert.deepEqual(codex.input, expected(image))
    } else {
      assert.deepEqual(codex.input, [...prefix, { role: 'user', content: 'hello' }])
      assert.deepEqual(ordinary.input, [...prefix, { role: 'user', content: req.promptCaching === false ? 'hello'
        : [{ type: 'input_text', text: 'hello', prompt_cache_breakpoint: { mode: 'explicit' } }] }])
    }
  }
  assert.deepEqual(contextItems, original)
  resetCacheBreakDetection(SOURCE)
})

for (const field of ['include', 'reasoning', 'include-disabled'] as const) {
  test(`OAuth retries only the rejected field: ${field}`, async () => {
    const model = `oauth-${field}`
    const provider = oauthProvider(model)
    const refused = field === 'reasoning' ? 'reasoning' : 'include'
    const payloads = install(provider, (payload) => {
      if (refused in payload) throw Object.assign(new Error(`Unsupported parameter: '${refused}'`), { status: 400 })
      return [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }]
    })
    const spends: unknown[] = []
    const req = request({ model, thinking: field === 'include-disabled' ? { type: 'disabled' } : undefined,
      onUsage: usage => spends.push(usage) })
    await provider.createMessage(req)
    await provider.createMessage(req)
    assert.equal(spends.length, 2)
    assert.deepEqual(payloads.map(p => [!!p.reasoning, !!p.include]), [
      [field !== 'include-disabled', true], [field === 'include', field === 'reasoning'], [field === 'include', field === 'reasoning'],
    ])
    for (const payload of payloads) assert.deepEqual(payload.input, payloads[0]!.input)
    resetCacheBreakDetection(SOURCE)
  })
}

test('an unrelated 400 or failed fallback does not disable Responses fields', async () => {
  const model = 'unrelated-400'
  const provider = oauthProvider(model)
  const errors = ['input must include text', 'Unsupported parameter: include', 'malformed input']
  const payloads = install(provider, () => {
    if (errors.length) throw Object.assign(new Error(errors.shift()), { status: 400 })
    return [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }]
  })
  await assert.rejects(provider.createMessage(request({ model })), /must include text/)
  await assert.rejects(provider.createMessage(request({ model })), /malformed input/)
  await provider.createMessage(request({ model }))
  assert.deepEqual(payloads.map(p => !!p.include), [true, true, false, true])
  resetCacheBreakDetection(SOURCE)
})

test('successive refusals remove only named options and keep the conversation and spend intact', async () => {
  const model = 'multiple-refusals'
  const provider = new ResponsesProvider({ provider: 'openai-responses', model, apiKey: 'fixture' })
  const payloads = install(provider, payload => {
    if (payload.include) throw Object.assign(new Error('Unsupported value'), { status: 422, param: 'include[0]' })
    if (payload.prompt_cache_options) throw Object.assign(new Error('Unknown parameter'), {
      status: 400, param: 'input[1].content[0].prompt_cache_breakpoint',
    })
    if (payload.prompt_cache_key) return [{ type: 'response.failed', response: {
      error: { code: 'invalid_parameter', message: 'prompt_cache_key is not supported' },
      usage: { input_tokens: 5, output_tokens: 0 },
    } }]
    return [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }]
  })
  const spends: number[] = []
  const req = request({ model, promptCacheKey: 'stable', onUsage: usage => spends.push(usage.inputTokens) })
  await provider.createMessage(req)
  await provider.createMessage(req)
  assert.deepEqual(spends, [5, 10, 10])
  assert.deepEqual(payloads.map(p => [!!p.include, !!p.prompt_cache_options, !!p.prompt_cache_key]), [
    [true, true, true], [false, true, true], [false, false, true], [false, false, false], [false, false, false],
  ])
  for (const payload of payloads) {
    assert.deepEqual(payload.reasoning, { summary: 'auto' })
    assert.equal((payload.headers as Record<string, string>)['session-id'], 'stable')
    assert.deepEqual(payload.input, payload.prompt_cache_options ? payloads[0]!.input : [developer, { role: 'user', content: 'hello' }])
  }
  resetCacheBreakDetection(SOURCE)
})

test('aborting a field rejection stops the fallback and leaves the next request intact', async () => {
  const model = 'cancel-refusal'
  const provider = oauthProvider(model)
  const controller = new AbortController()
  const payloads = install(provider, () => {
    if (!controller.signal.aborted) {
      controller.abort()
      throw Object.assign(new Error('Unsupported parameter: include'), { status: 400 })
    }
    return [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }]
  })
  await assert.rejects(provider.createMessage(request({ model, retry: { maxRetries: 0, signal: controller.signal } })))
  await provider.createMessage(request({ model }))
  assert.deepEqual(payloads.map(p => !!p.include), [true, true])
  resetCacheBreakDetection(SOURCE)
})

test('Codex keeps instructions at the front across turns and uses implicit caching', () => {
  const first = request({
    model: 'gpt-6.3-astra', promptCacheKey: 'session', maxOutputTokens: 1000, promptCacheRetention: '24h',
  })
  const options = { codex: true, cacheKey: true }
  const payload = buildResponsesPayload(first, options)
  const next = buildResponsesPayload({ ...first, messages: [
    ...first.messages, { id: 'u2', role: 'user', content: 'continue', createdAt: at },
  ] }, options)
  assert.deepEqual(payload.input[0], { type: 'message', role: 'developer', content: [{ type: 'input_text', text: first.system }] })
  assert.equal(payload.instructions, '')
  assert.deepEqual(next.input.slice(0, payload.input.length), payload.input)
  assert.equal(next.prompt_cache_key, 'session')
  assert.deepEqual(payload.tools, [])
  assert.deepEqual(payload.include, ['reasoning.encrypted_content'])
  assert.equal(payload.prompt_cache_options, undefined)
  assert.equal(payload.prompt_cache_retention, undefined)
  assert.equal(payload.max_output_tokens, undefined)
  assert.equal(JSON.stringify(payload).includes('prompt_cache_breakpoint'), false)
})

test('the payload uses developer input, non-strict tools, store: false and reasoning only when on', () => {
  const on = buildResponsesPayload(request({ tools: [readTool], maxOutputTokens: 500, effort: 'xhigh' }), { thinking: 'on', cacheKey: true })
  assert.equal('instructions' in on, false)
  assert.deepEqual(on.input, [developer, { role: 'user', content: 'hello' }])
  assert.equal(on.stream, true)
  assert.equal(on.store, false)
  assert.equal(on.max_output_tokens, 500)
  assert.equal(on.tools?.[0]?.strict, false)
  assert.equal(on.tools?.[0]?.name, 'Read')
  assert.deepEqual(on.reasoning, { effort: 'xhigh', summary: 'auto' })
  assert.deepEqual(on.include, ['reasoning.encrypted_content'])
  assert.match(String(on.prompt_cache_key), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

  for (const thinking of ['off', undefined] as const) {
    const payload = buildResponsesPayload(request(), { thinking }) as Record<string, unknown>
    assert.equal('reasoning' in payload, false)
    assert.equal('include' in payload, false)
    assert.equal(JSON.stringify(payload).includes('prompt_cache'), false, 'no cache key once refused')
  }
})

test('history maps to input items; tool images ride inside the function output', () => {
  const ref = imageRef('shot')
  const contextItems: ModelContextItem[] = [
    { kind: 'message', message: { id: 'u1', role: 'user', content: 'look', images: [imageRef('pic')], createdAt: at } },
    { kind: 'message', message: { id: 'a1', role: 'assistant', content: '', createdAt: at } },
    { kind: 'tool_use', id: 'call_1', tool: 'Screenshot', input: {} },
    { kind: 'tool_result', toolUseId: 'call_1', tool: 'Screenshot', ok: true, content: 'taken', images: [ref] },
    { kind: 'message', message: { id: 'a2', role: 'assistant', content: 'Done.', createdAt: at } },
  ]
  const bytes = { bytes: new Uint8Array([1]), mimeType: 'image/png' as const }
  const payload = buildResponsesPayload(request({
    contextItems,
    imageBytes: new Map([['pic', bytes], ['shot', bytes]]),
  }))
  assert.deepEqual(payload.input, [
    developer,
    { role: 'user', content: [{ type: 'input_text', text: 'look' }, { type: 'input_image', image_url: 'data:image/png;base64,AQ==', detail: 'auto' }] },
    { type: 'function_call', call_id: 'call_1', name: 'Screenshot', arguments: '{}' },
    {
      type: 'function_call_output',
      call_id: 'call_1',
      output: [{ type: 'input_text', text: 'taken' }, { type: 'input_image', image_url: 'data:image/png;base64,AQ==', detail: 'auto' }],
    },
    { role: 'assistant', content: 'Done.' },
  ])
})

test('explicit caching ends at durable history, before rebuilt reminders', () => {
  const user: ModelContextItem = { kind: 'message', message: { id: 'u1', role: 'user', content: 'read', createdAt: at } }
  const reminder = (content: string): ModelContextItem => ({
    kind: 'message', message: { id: 'meta:context', role: 'user', content, createdAt: at, transient: true },
  })
  const first = buildResponsesPayload(request({ contextItems: [user, reminder('today')] }), { cacheBreakpoints: true })
  const next = buildResponsesPayload(request({ contextItems: [
    user,
    { kind: 'tool_use', id: 'call_1', tool: 'Read', input: {} },
    { kind: 'tool_result', toolUseId: 'call_1', tool: 'Read', ok: true, content: 'file' },
    reminder('tomorrow'),
  ] }), { cacheBreakpoints: true })

  assert.deepEqual(first.prompt_cache_options, { mode: 'explicit' })
  assert.deepEqual(first.input[1], { role: 'user', content: [{ type: 'input_text', text: 'read', prompt_cache_breakpoint: { mode: 'explicit' } }] })
  assert.deepEqual(next.input.slice(0, 2), first.input.slice(0, 2), 'the previous cache endpoint stays in the next request')
  assert.deepEqual(next.input[3], {
    type: 'function_call_output', call_id: 'call_1',
    output: [{ type: 'input_text', text: 'file', prompt_cache_breakpoint: { mode: 'explicit' } }],
  })
  assert.deepEqual(first.input.at(-1), { role: 'user', content: 'today' })
  assert.deepEqual(next.input.at(-1), { role: 'user', content: 'tomorrow' })
})

test('one-shot requests disable implicit cache writes, and image boundaries keep all content', () => {
  const bytes = { bytes: new Uint8Array([1]), mimeType: 'image/png' as const }
  const input = request({
    messages: [{ id: 'u1', role: 'user', content: 'look', images: [imageRef('pic')], createdAt: at }],
    imageBytes: new Map([['pic', bytes]]),
  })
  const cached = buildResponsesPayload(input, { cacheBreakpoints: true })
  assert.deepEqual(cached.input[1], { role: 'user', content: [
    { type: 'input_text', text: 'look' },
    { type: 'input_image', image_url: 'data:image/png;base64,AQ==', detail: 'auto', prompt_cache_breakpoint: { mode: 'explicit' } },
  ] })
  const oneShot = buildResponsesPayload({ ...input, promptCaching: false }, { cacheBreakpoints: true })
  assert.deepEqual(oneShot.prompt_cache_options, { mode: 'explicit' })
  assert.deepEqual(oneShot.input, buildResponsesPayload(input).input)
})

test('kept output items go back verbatim to the same model only, and only with all their calls present', () => {
  const history = (model: string, withToolUse = true): ModelRequest => request({
    model, responseSource: 'same-source',
    contextItems: [
      { kind: 'message', message: { id: 'u1', role: 'user', content: 'q', createdAt: at } },
      {
        kind: 'message',
        message: { id: 'a1', role: 'assistant', content: 'Reading.', createdAt: at, model: 'gpt-x', responseSource: 'same-source', responseItems: [reasoningItem, messageItem, callItem] },
      },
      ...(withToolUse
        ? [
            { kind: 'tool_use', id: 'call_1', tool: 'Read', input: { file_path: 'a.ts' } },
            { kind: 'tool_result', toolUseId: 'call_1', tool: 'Read', ok: true, content: 'x' },
          ] as ModelContextItem[]
        : []),
    ],
  })

  assert.deepEqual(buildResponsesPayload(history('gpt-x')).input.slice(2), [
    reasoningItem, messageItem, callItem,
    { type: 'function_call_output', call_id: 'call_1', output: 'x' },
  ])
  const rebuilt = [
    { role: 'assistant', content: 'Reading.' },
    { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: '{"file_path":"a.ts"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'x' },
  ]
  assert.deepEqual(buildResponsesPayload(history('gpt-y')).input.slice(2), rebuilt)
  // A call the history no longer holds (repaired away) cannot be replayed without its output.
  assert.deepEqual(buildResponsesPayload(history('gpt-x', false)).input.slice(2), [{ role: 'assistant', content: 'Reading.' }])
})

test('a streamed reply emits live events and is read off the terminal response', async () => {
  resetCacheBreakDetection(SOURCE)
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'k' })
  install(provider, () => [
    { type: 'response.created', response: {} },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } },
    { type: 'response.reasoning_summary_part.added', output_index: 0, summary_index: 0 },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'plan' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning' } },
    { type: 'response.output_text.delta', output_index: 1, delta: 'Reading.' },
    { type: 'response.output_text.done', output_index: 1, text: 'Reading.' },
    { type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', name: 'Read' } },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"file_path":"a.ts"}' },
    {
      type: 'response.completed',
      response: finalResponse({
        output: [reasoningItem, messageItem, callItem],
        usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 }, output_tokens: 20 },
      }),
    },
  ])
  const events: string[] = []
  const response = await provider.createMessage(request({ onStreamEvent: (event) => events.push(event.type) }))
  resetCacheBreakDetection(SOURCE)

  assert.deepEqual(events, [
    'request_start', 'message_start', 'thinking_start', 'thinking_delta', 'thinking_stop', 'text_delta', 'text_stop',
    'tool_input_start', 'tool_input_delta', 'message_stop',
  ])
  assert.equal(response.content, 'Reading.')
  assert.deepEqual(response.toolCalls, [{ id: 'call_1', name: 'Read', input: { file_path: 'a.ts' } }])
  assert.equal(response.reasoningContent, 'plan')
  assert.deepEqual(response.responseItems, [reasoningItem, messageItem, callItem])
  assert.equal(response.stopReason, 'tool_calls')
  assert.deepEqual(response.usage, { inputTokens: 300, cacheCreationInputTokens: 100, cacheReadInputTokens: 600, outputTokens: 20 })
})

test('a reply without reasoning preserves its original output items', async () => {
  resetCacheBreakDetection(SOURCE)
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'k' })
  const answer = { ...messageItem, phase: 'final_answer' }
  install(provider, () => [{ type: 'response.completed', response: finalResponse({ output: [answer] }) }])
  const response = await provider.createMessage(request())
  resetCacheBreakDetection(SOURCE)
  assert.deepEqual(response.responseItems, [answer])
  const replay = buildResponsesPayload(request({ responseSource: response.responseSource, messages: [{
    id: 'a1', role: 'assistant', createdAt: at, content: response.content, model: 'gpt-x',
    responseSource: response.responseSource, responseItems: response.responseItems,
  }] }))
  assert.deepEqual(replay.input, [developer, answer])
  assert.equal(response.stopReason, 'stop')
})

test('Responses stall diagnostics include cache writes in total growth and never request a TTL by default', async () => {
  resetCacheBreakDetection(SOURCE)
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'k' })
  let writes = 0
  const payloads = install(provider, () => [{
    type: 'response.completed',
    response: finalResponse({
      output: [messageItem],
      usage: { input_tokens: 12000 + writes, input_tokens_details: { cached_tokens: 11904, cache_write_tokens: writes } },
    }),
  }])
  for (writes of [0, 200, 400, 600]) {
    const response = await provider.createMessage(request())
    assert.equal(response.cacheStall?.input_growth, writes === 600 ? 600 : undefined)
    assert.equal(response.cacheBreak, undefined)
  }
  assert.deepEqual(payloads[0]?.prompt_cache_options, { mode: 'explicit' })
  assert.equal(payloads[0]?.prompt_cache_retention, undefined)
  resetCacheBreakDetection(SOURCE)
})

test('the conversation id is the cache key and the Codex session headers', async () => {
  resetCacheBreakDetection(SOURCE)
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'k' })
  const payloads = install(provider, () => [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }], 'https://relay.example/v1')
  await provider.createMessage(request({ promptCacheKey: 'session-1' }))
  await provider.createMessage(request())
  await provider.createMessage(request())
  resetCacheBreakDetection(SOURCE)
  const [own, first, second] = payloads
  assert.equal(own?.prompt_cache_key, 'session-1')
  assert.deepEqual(own?.headers, { 'session-id': 'session-1', 'thread-id': 'session-1', 'x-client-request-id': 'session-1' })
  // Outside a conversation the id comes from the prompt prefix, so it holds.
  assert.match(String(first?.prompt_cache_key), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(second?.prompt_cache_key, first?.prompt_cache_key)
})

test('the sticky-routing token goes back for the rest of its turn only', async () => {
  resetCacheBreakDetection(SOURCE)
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'k' })
  const payloads = install(provider, () => [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }], 'https://relay.example/v1', { 'x-codex-turn-state': 'tok' })
  await provider.createMessage(request({ promptCacheKey: 's', turnId: 't1' }))
  await provider.createMessage(request({ promptCacheKey: 's', turnId: 't1' }))
  await provider.createMessage(request({ promptCacheKey: 's', turnId: 't2' }))
  await provider.createMessage(request({ promptCacheKey: 'other', turnId: 't2' }))
  resetCacheBreakDetection(SOURCE)
  const tokens = payloads.map((payload) => (payload.headers as Record<string, string>)['x-codex-turn-state'])
  assert.deepEqual(tokens, [undefined, 'tok', undefined, undefined])
})

test('terminal states: truncation is max_tokens, everything else that is not complete is an error', async () => {
  const run = async (events: unknown[]) => {
    resetCacheBreakDetection(SOURCE)
    const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'k' })
    install(provider, () => events)
    try {
      return await provider.createMessage(request())
    } finally {
      resetCacheBreakDetection(SOURCE)
    }
  }
  const truncated = await run([{ type: 'response.incomplete', response: finalResponse({ status: 'incomplete', reason: 'max_output_tokens', output: [] }) }])
  assert.equal(truncated.stopReason, 'max_tokens')

  await assert.rejects(
    run([{ type: 'response.incomplete', response: finalResponse({ status: 'incomplete', reason: 'content_filter', output: [] }) }]),
    /Response incomplete: content_filter/,
  )
  await assert.rejects(
    run([{ type: 'response.failed', response: { error: { code: 'server_error', message: 'boom' } } }]),
    /Response failed: server_error boom/,
  )
  await assert.rejects(run([{ type: 'response.created', response: {} }]), (error: Error) =>
    /Stream ended/.test(error.message) && classifyError(error) === 'transient')
})

test('a failed terminal response keeps its reported usage', async () => {
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'test-key' })
  const spends: unknown[] = []
  install(provider, () => [{ type: 'response.failed', response: { ...finalResponse({ output: [] }), status: 'failed', error: { code: 'failed', message: 'failed response' } } }])
  await assert.rejects(provider.createMessage(request({ onUsage: (usage) => spends.push(usage) })), /failed response/)
  assert.deepEqual(spends, [{ inputTokens: 10, cacheReadInputTokens: 0, outputTokens: 2 }])
})

test('a stream that fails on prompt_cache_key is sent again without it', async () => {
  resetCacheBreakDetection(SOURCE)
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-key-test', apiKey: 'k' })
  const payloads = install(provider, (payload) => 'prompt_cache_key' in payload
    ? [{ type: 'response.failed', response: { error: { code: 'invalid_parameter', message: 'prompt_cache_key is not supported on this model' } } }]
    : [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }], 'https://relay.example/v1')
  await provider.createMessage(request({ model: 'gpt-key-test' }))
  resetCacheBreakDetection(SOURCE)
  assert.deepEqual(payloads.map((payload) => 'prompt_cache_key' in payload), [true, false])
  assert.ok(payloads[1]?.headers, 'the session headers stay')
})

for (const field of ['prompt_cache_options', 'prompt_cache_breakpoint']) {
  test(`a server that rejects ${field} falls back without changing the conversation or reasoning`, async () => {
    resetCacheBreakDetection(SOURCE)
    const provider = new ResponsesProvider({ provider: 'openai-responses', model: `cache-${field}`, apiKey: 'k' })
    const payloads = install(provider, (payload) => 'prompt_cache_options' in payload
      ? [{ type: 'response.failed', response: { error: { code: 'invalid_parameter', message: `${field} is not supported` } } }]
      : [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }], 'https://reject-caching.example/v1')
    const input = request({ model: `cache-${field}`, promptCacheKey: 'session-caching', effort: 'high' })
    await provider.createMessage(input)
    await provider.createMessage(input)
    resetCacheBreakDetection(SOURCE)
    assert.deepEqual(payloads.map((payload) => 'prompt_cache_options' in payload), [true, false, false])
    assert.equal(JSON.stringify(payloads[1]?.input).includes('prompt_cache_breakpoint'), false)
    for (const payload of payloads) {
      assert.equal(payload.prompt_cache_key, 'session-caching')
      assert.deepEqual(payload.reasoning, { effort: 'high', summary: 'auto' })
    }
  })
}

test('a model that rejects reasoning is sent again without reasoning or include, and remembered', async () => {
  resetCacheBreakDetection(SOURCE)
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-4.1', apiKey: 'k' })
  const rejected = Object.assign(new Error("400 Unsupported parameter: 'reasoning.effort' is not supported with this model."), { status: 400 })
  const payloads = install(provider, (payload) => {
    if ('reasoning' in payload) throw rejected
    return [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }]
  }, 'https://reject-reasoning.example/v1')
  await provider.createMessage(request({ model: 'gpt-4.1', effort: 'high' }))
  await provider.createMessage(request({ model: 'gpt-4.1', effort: 'high' }))
  resetCacheBreakDetection(SOURCE)
  assert.deepEqual(payloads.map((payload) => ['reasoning' in payload, 'include' in payload]), [[true, true], [false, false], [false, false]])
})

test('the model thinking switch sends no reasoning at all', async () => {
  resetCacheBreakDetection(SOURCE)
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'k', thinking: { type: 'disabled' } })
  const payloads = install(provider, () => [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }])
  await provider.createMessage(request({ effort: 'high' }))
  resetCacheBreakDetection(SOURCE)
  assert.equal('reasoning' in payloads[0]!, false)
})

test('the registry builds the Responses adapter', () => {
  assert.ok(createProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'k' }) instanceof ResponsesProvider)
})

test('an explicit image opt-out blocks a tool screenshot before sending a Responses request', async () => {
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'k', supportsImageInput: false })
  const payloads = install(provider, () => [])
  await assert.rejects(provider.createMessage(request({
    contextItems: [
      { kind: 'tool_use', id: 'call_1', tool: 'Computer', input: {} },
      { kind: 'tool_result', toolUseId: 'call_1', tool: 'Computer', ok: true, content: 'taken', images: [imageRef('shot')] },
    ],
  })), { imageInputBlock: 'model-not-capable' })
  assert.equal(payloads.length, 0)
})

test('input_image parts count against the per-request image cap', async () => {
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'k' })
  ;(provider as unknown as { maxImagesPerRequest: () => number }).maxImagesPerRequest = () => 1
  const payloads = install(provider, () => [])
  const bytes = { bytes: new Uint8Array([1]), mimeType: 'image/png' as const }
  await assert.rejects(provider.createMessage(request({
    messages: [{ id: 'u1', role: 'user', content: 'two', images: [imageRef('a'), imageRef('b')], createdAt: at }],
    imageBytes: new Map([['a', bytes], ['b', bytes]]),
  })), (error: Error & { imageInputBlock?: string }) => error.imageInputBlock === 'too-many-images')
  assert.equal(payloads.length, 0)
})

test('Responses replaces only invalid arguments in reasoning replay, retaining call IDs and valid wire text', async () => {
  const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'k' })
  const bad = { ...callItem, arguments: '{"secret":' }
  const good = { ...callItem, id: 'fc_2', call_id: 'call_2', arguments: ' { "file_path": "a.ts" } ' }
  install(provider, () => [{ type: 'response.completed', response: finalResponse({ output: [reasoningItem, bad, good] }) }])
  const result = await provider.createMessage(request())
  assert.deepEqual(result.toolCalls, [
    { id: 'call_1', name: 'Read', input: {}, inputError: 'invalid_json' },
    { id: 'call_2', name: 'Read', input: { file_path: 'a.ts' } },
  ])
  assert.deepEqual(result.responseItems, [reasoningItem, { ...bad, arguments: '{}' }, good])
  resetCacheBreakDetection(SOURCE)
})

test('reasoning replay never borrows a reused ID from another response or suppresses a later use', () => {
  const assistant = (id: string, responseItems: unknown[]): ModelContextItem => ({
    kind: 'message', message: { id, role: 'assistant', content: '', model: 'gpt-x', createdAt: at, responseSource: 'fixture', responseItems },
  })
  const pair: ModelContextItem[] = [
    { kind: 'tool_use', id: 'call_1', tool: 'Read', input: { file_path: 'a.ts' } },
    { kind: 'tool_result', toolUseId: 'call_1', tool: 'Read', ok: true, content: 'x' },
  ]
  const output = { type: 'function_call_output', call_id: 'call_1', output: 'x' }
  const rebuilt = { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: callItem.arguments }
  const result = buildResponsesPayload(request({ responseSource: 'fixture', contextItems: [
    assistant('valid', [reasoningItem, callItem]), ...pair,
    assistant('orphan', [reasoningItem, callItem]),
    assistant('duplicate', [reasoningItem, callItem, { ...callItem, id: 'fc_other' }]), ...pair,
    assistant('plain', []), ...pair,
  ] }))
  assert.deepEqual(result.input, [developer, reasoningItem, callItem, output, rebuilt, output, rebuilt, output])
})

test('Responses native replay is bound to endpoint and credential, preserving readable history elsewhere', async () => {
  const endpoint = (url: string, apiKey: string) => {
    const provider = new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', baseUrl: url, apiKey })
    const sent = install(provider, () => [{ type: 'response.completed', response: finalResponse({ output: [reasoningItem, messageItem, callItem] }) }], url)
    return { provider, sent }
  }
  const a = endpoint('https://one.invalid', 'fixture-key')
  const answer = await a.provider.createMessage(request())
  const contextItems: ModelContextItem[] = [
    { kind: 'message', message: { ...answer, id: 'a', role: 'assistant', createdAt: at, model: 'gpt-x' } },
    { kind: 'tool_use', id: 'call_1', tool: 'Read', input: { file_path: 'a.ts' } },
    { kind: 'tool_result', toolUseId: 'call_1', tool: 'Read', ok: true, content: 'file' },
  ]
  for (const [url, key, same] of [
    ['https://one.invalid', 'fixture-key', true],
    ['https://two.invalid', 'fixture-key', false],
    ['https://one.invalid', 'different-key', false],
  ] as const) {
    const { provider, sent } = endpoint(url, key)
    await provider.createMessage(request({ contextItems }))
    const input = JSON.stringify(sent[0]!.input)
    assert.equal(input.includes('encrypted_content'), same)
    assert.match(input, /Reading\./)
    assert.match(input, /function_call_output/)
    assert.doesNotMatch(input, /fixture-key|different-key/)
  }
})

test('AgentLoop shared summary preserves the serialized Responses prefix and the durable cache boundary', async (t) => {
  const { AgentLoop } = await import('../src/harness/loop.js')
  const { ContextBuilder } = await import('../src/harness/contextBuilder.js')
  const { MemoryRecordStream } = await import('../src/harness/recordStream.js')
  const { ToolRunner } = await import('../src/harness/toolRunner.js')
  const { PermissionGate } = await import('../src/harness/permissions.js')
  const sent: Array<ReturnType<typeof buildResponsesPayload>> = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)))
    const event = { type: 'response.completed', response: finalResponse({ output: [reasoningItem, messageItem] }) }
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  })
  for (const provider of [new ResponsesProvider({ provider: 'openai-responses', model: 'gpt-x', apiKey: 'fixture-key' }), oauthProvider('gpt-x')]) {
    const recordStream = new MemoryRecordStream()
    const loop = new AgentLoop({
      provider, model: 'gpt-x', tools: [readTool], contextBuilder: new ContextBuilder(), recordStream,
      toolRunner: new ToolRunner([readTool], new PermissionGate(async () => true), { onRecord: r => recordStream.append(r) }),
      toolContext: { cwd: process.cwd(), sessionId: 'compact-sdk-' + sent.length, readFiles: new Set() },
    })
    await loop.run({ text: 'my instruction' })
    const main = sent.at(-1)!
    await loop.compact('keep the result')
    const compact = sent.at(-1)!
    assert.deepEqual(compact.input.slice(0, -3), main.input)
    assert.deepEqual(compact.input.slice(-3, -1), [reasoningItem, messageItem])
    assert.deepEqual(compact.tools, main.tools)
    assert.equal(compact.prompt_cache_key, main.prompt_cache_key)
    assert.match(JSON.stringify(compact.input.at(-1)), /keep the result/)
    assert.doesNotMatch(JSON.stringify(compact.input.at(-1)), /prompt_cache_breakpoint/)
    assert.equal(JSON.stringify(main.input).includes('prompt_cache_breakpoint'), main.instructions === undefined)
  }
})

test('OAuth workspace switches drop both native replay and sticky turn state', async () => {
  let workspaceId = 'before'
  const provider = new ResponsesProvider({
    provider: 'openai-responses', model: 'gpt-x', auth: { type: 'chatgpt-oauth', accountId: 'fixture' },
  }, { oauthTokenProvider: {
    getAuthorization: async () => ({ accessToken: 'fixture-token', workspaceId }),
    getActiveSecrets: () => [],
  } })
  const sent = install(provider, () => [{ type: 'response.completed', response: finalResponse({ output: [reasoningItem, messageItem] }) }],
    'https://fixture.invalid', { 'x-codex-turn-state': 'one-turn' })
  const answer = await provider.createMessage(request({ turnId: 'same', promptCacheKey: 'session' }))
  workspaceId = 'after'
  await provider.createMessage(request({
    turnId: 'same', promptCacheKey: 'session',
    messages: [{ ...answer, id: 'm', model: 'gpt-x', role: 'assistant', createdAt: at }],
  }))
  assert.deepEqual(sent[1]!.input, [developer, { role: 'assistant', content: 'Reading.' }])
  assert.equal((sent[1]!.headers as Record<string, string>)['x-codex-turn-state'], undefined)
})

test('stream errors naming only param disable that field after success', async () => {
  const model = 'stream-param'
  const provider = new ResponsesProvider({ provider: 'openai-responses', model, apiKey: 'fixture' })
  const payloads = install(provider, body => body.include
    ? [{ type: 'error', code: 'invalid_parameter', param: 'include', message: 'Unsupported parameter' }]
    : [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }])
  for (let i = 0; i < 2; i++) await provider.createMessage(request({ model }))
  assert.deepEqual(payloads.map(body => [!!body.include, !!body.reasoning]), [[true, true], [false, true], [false, true]])
})

async function forkTransport(provider: ResponsesProvider, model: string) {
  return new SidechatTransport({
    sessionId: 'parent',
    source: { runtimeId: 'test-runtime', providerName: provider.name, model, ...await provider.replaySources(model) },
  })
}

test('sidechat: real SDK keeps the OAuth prefix and route while interleaved turns stay independent', async t => {
  const { parent, fork, followUp } = sidechatFixture('streaming')
  const calls: Array<{ body: ReturnType<typeof buildResponsesPayload>; headers: Headers }> = []
  let notify!: () => void
  let release!: () => void
  const entered = new Promise<void>(resolve => { notify = resolve })
  const resume = new Promise<void>(resolve => { release = resolve })
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    const thread = headers.get('thread-id')!
    calls.push({ body: JSON.parse(String(init.body)), headers })
    if (calls.length === 1) { notify(); await resume }
    const event = { type: 'response.completed', response: finalResponse({ output: [messageItem] }) }
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { 'Content-Type': 'text/event-stream', 'x-codex-turn-state': 'sticky:' + thread },
    })
  })
  const provider = oauthProvider(parent.model)
  const branch = await forkTransport(provider, parent.model)
  t.after(() => { branch.close(); resetCacheBreakDetection(parent.cacheSource) })
  const main = { ...parent, turnId: 'same' }
  const first = branch.bind({ ...fork, turnId: 'same' }, 3)
  assert.notEqual(first.cacheSource, main.cacheSource)
  const pending = provider.createMessage(main)
  await Promise.race([entered, pending])
  try { await provider.createMessage(first) } finally { release() }
  await pending
  await provider.createMessage(first)
  await provider.createMessage(main)
  await provider.createMessage(branch.bind({ ...followUp, turnId: 'next' }))
  assert.deepEqual(calls.map(c => c.headers.get('x-codex-turn-state')), [null, null, 'sticky:' + branch.id, 'sticky:parent', null])
  assert.deepEqual(calls.map(c => c.headers.get('thread-id')), ['parent', branch.id, branch.id, 'parent', branch.id])
  for (const { body, headers } of calls) {
    assert.equal(headers.get('session-id'), 'parent')
    assert.equal(body.prompt_cache_key, 'parent')
    assert.deepEqual(body.tools, calls[0]!.body.tools)
    assert.deepEqual(body.input.slice(0, 4), calls[0]!.body.input)
    assert.equal('sidechat' in body, false)
  }
  const ids = calls.filter(c => c.headers.get('thread-id') === branch.id).map(c => c.headers.get('x-client-request-id'))
  assert.equal(new Set(ids).size, 3)
  assert.ok(ids.every(id => id && id !== 'parent' && id !== branch.id))
  branch.close()
  assert.equal(branch.turnState, undefined)
  assert.equal(first.retry?.signal?.aborted, true)
})

test('sidechat: non-OAuth key rejection drops only the key and rotates attempt ID', async t => {
  const model = 'sidechat-fallback'
  const provider = new ResponsesProvider({ provider: 'openai-responses', model, apiKey: 'fixture' })
  const sent = install(provider, payload => {
    if (payload.prompt_cache_key) throw Object.assign(new Error("Unsupported parameter: 'prompt_cache_key'"), { status: 400 })
    return [{ type: 'response.completed', response: finalResponse({ output: [messageItem] }) }]
  }, 'https://relay.invalid/v1')
  const branch = await forkTransport(provider, model)
  t.after(() => branch.close())
  await provider.createMessage(branch.bind(request({ model })))
  assert.deepEqual(sent.map(p => p.prompt_cache_key), [branch.id, undefined])
  const headers = sent.map(p => p.headers as Record<string, string>)
  assert.ok(headers.every(h => h['thread-id'] === branch.id && h['session-id'] === branch.id))
  assert.notEqual(headers[0]!['x-client-request-id'], headers[1]!['x-client-request-id'])
  assert.deepEqual(sent[0]!.input, sent[1]!.input)
})

test('sidechat: renewed OAuth authorization cannot deliver old history to a different workspace', async () => {
  const model = 'sidechat-renew'
  const provider = new ResponsesProvider({
    provider: 'openai-responses', model, auth: { type: 'chatgpt-oauth', accountId: 'test' },
  }, { oauthTokenProvider: {
    getAuthorization: async opts => ({ accessToken: 'fixture', workspaceId: opts?.forceRefresh ? 'new' : 'old' }),
    getActiveSecrets: () => [],
  } })
  const sent = install(provider, () => { throw Object.assign(new Error('expired'), { status: 401 }) })
  const branch = await forkTransport(provider, model)
  await assert.rejects(provider.createMessage(branch.bind(request({ model }))), /来源/)
  assert.equal(sent.length, 1)
  assert.equal(branch.closed, true)
  assert.throws(() => branch.bind(request({ model })), { name: 'AbortError' })
  const changed = await forkTransport(provider, model)
  await assert.rejects(provider.createMessage(changed.bind(request({ model: 'other' }))), /来源/)
  assert.equal(sent.length, 1)
})

test('sidechat: close before headers discards late output and sticky state, but settles original usage', async () => {
  const model = 'sidechat-close'
  const provider = oauthProvider(model)
  let branch: SidechatTransport
  install(provider, () => {
    branch.close()
    return [
      { type: 'response.output_text.delta', delta: 'late' },
      { type: 'response.completed', response: finalResponse({ output: [messageItem] }) },
    ]
  }, 'https://fixture.invalid', { 'x-codex-turn-state': 'late' })
  branch = await forkTransport(provider, model)
  const amounts: number[] = []
  const text: string[] = []
  const req = branch.bind(request({ model, turnId: 't', onTextDelta: s => text.push(s), onUsage: u => amounts.push(u.inputTokens) }))
  await assert.rejects(provider.createMessage(req), { name: 'AbortError' })
  assert.deepEqual(amounts, [10])
  assert.deepEqual(text, [])
  assert.equal(branch.turnState, undefined)
  const replacement = await forkTransport(provider, model)
  assert.notEqual(replacement.cacheSource, branch.cacheSource)
  replacement.close()
})
