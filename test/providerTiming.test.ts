import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { streamWithTimeout } from '../src/config/providers/anthropicProvider.js'
import { ChatStreamCollector } from '../src/config/providers/openaiProvider.js'
import { ResponsesStreamCollector } from '../src/config/providers/responsesProvider.js'
import { StreamTiming } from '../src/config/providers/streamTiming.js'
import { toRequestMetricMeta } from '../src/harness/metrics.js'
import { withPricing } from '../src/runtime/createRuntime.js'
import { agentCacheSource } from '../src/harness/cacheBreakDetection.js'
import type { ModelProvider, RequestUsageMeta, TokenUsage } from '../src/harness/types.js'

test('Anthropic streamWithTimeout fires onFirstToken on real output deltas, never on message_start', async () => {
  const emitter = new EventEmitter()
  let resolveFinal!: (value: unknown) => void
  const finalPromise = new Promise((resolve) => { resolveFinal = resolve })
  const stream = {
    finalMessage: () => finalPromise as never,
    abort: () => {},
    on: (event: 'streamEvent', listener: (...args: unknown[]) => void) => emitter.on(event, listener),
    off: (event: 'streamEvent', listener: (...args: unknown[]) => void) => emitter.off(event, listener),
  }

  let firstTokenCalls = 0
  const running = streamWithTimeout(stream, undefined, 5000, undefined, undefined, 0, undefined, () => {
    firstTokenCalls += 1
  })

  // Metadata and empty content block starts must not trigger TTFT.
  emitter.emit('streamEvent', { type: 'message_start', message: { usage: { input_tokens: 10 } } })
  emitter.emit('streamEvent', { type: 'content_block_start', index: 0, content_block: { type: 'text' } })
  emitter.emit('streamEvent', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } })
  assert.equal(firstTokenCalls, 0)

  // First non-empty text delta triggers TTFT.
  emitter.emit('streamEvent', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } })
  assert.equal(firstTokenCalls, 1)

  resolveFinal({ id: 'msg_1', content: [{ type: 'text', text: 'Hi' }], usage: { input_tokens: 10, output_tokens: 1 } })
  await running
})

test('OpenAI ChatStreamCollector skips role-only chunks and fires onFirstToken on first content or reasoning', () => {
  let firstTokenCount = 0
  const collector = new ChatStreamCollector({}, () => { firstTokenCount += 1 })

  collector.add({ id: 'c1', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] } as never)
  assert.equal(firstTokenCount, 0)

  collector.add({ id: 'c1', choices: [{ index: 0, delta: { reasoning_content: 'think' }, finish_reason: null }] } as never)
  assert.equal(firstTokenCount, 1)
})

test('OpenAI ResponsesStreamCollector skips item-added events and fires onFirstToken on output delta', () => {
  let firstTokenCount = 0
  const collector = new ResponsesStreamCollector({}, () => { firstTokenCount += 1 })

  collector.add({ type: 'response.created', response: {} } as never)
  collector.add({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } } as never)
  assert.equal(firstTokenCount, 0)

  collector.add({ type: 'response.output_text.delta', output_index: 0, delta: 'hello' } as never)
  assert.equal(firstTokenCount, 1)
})

test('Responses measures only streamed content after the first chunk, excluding usage delay and hidden reasoning', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const timing = new StreamTiming('gpt-6.3')
  const collector = new ResponsesStreamCollector({}, timing.output)
  now = 8400
  collector.add({ type: 'response.reasoning_summary_text.delta', delta: ' first'.repeat(90) } as never)
  now += 500
  collector.add({ type: 'response.output_text.delta', delta: ' hello'.repeat(25) } as never)
  now += 500
  collector.add({ type: 'response.function_call_arguments.delta', delta: ' world'.repeat(25) } as never)
  now += 2000
  collector.add({ type: 'response.completed', response: {
    status: 'completed', usage: { output_tokens: 900, output_tokens_details: { reasoning_tokens: 700 } },
  } } as never)
  assert.equal(collector.getUsage()?.outputTokens, 900)
  assert.deepEqual(toRequestMetricMeta(await timing.finish(collector.completed)), {
    duration_ms: 11400, first_token_ms: 8400,
    stream_speed: { tokens: 50, durationMs: 1000, chunks: 3, source: 'local' },
  })
})

test('Chat counts one chunk per delta, prefers token details, and skips unreliable samples', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const timing = new StreamTiming('gpt-5')
  const chat = new ChatStreamCollector({}, timing.output)
  now = 8400
  chat.add({ choices: [{ delta: { tool_calls: [{ function: { name: 'Read' } }] } }] } as never)
  chat.add({ choices: [{ delta: { content: 'start', reasoning: 'think' } }] } as never)
  const chunk = (n: number) => chat.add({ choices: [{ delta: { content: 'x' }, logprobs: { content: Array(n) } }] } as never)
  now += 100
  chunk(100)
  now += 166
  chunk(136)
  assert.equal((await timing.finish(true)).streamSpeed, undefined)
  now += 734
  chunk(1)
  assert.equal((await timing.finish(false)).streamSpeed, undefined)
  assert.deepEqual((await timing.finish(true)).streamSpeed, { tokens: 237, durationMs: 1000, chunks: 4, source: 'api' })
  const unknown = new StreamTiming('unknown')
  unknown.output('start')
  now += 1200
  unknown.output(' hello'.repeat(100), 100)
  assert.equal((await unknown.finish(true)).streamSpeed, undefined)
  unknown.output('end')
  assert.equal((await unknown.finish(true)).streamSpeed, undefined)
  const short = new StreamTiming('gpt-5')
  short.output('first')
  now += 500
  short.output(' hello'.repeat(25))
  now += 500
  short.output(' world'.repeat(24))
  assert.equal((await short.finish(true)).streamSpeed, undefined)
})

test('withPricing merges endpoint and modelKey identity with provider timing metadata', async () => {
  const stub: ModelProvider = {
    name: 'anthropic',
    async createMessage(request) {
      const usage: TokenUsage = { inputTokens: 1_000_000, cacheReadInputTokens: 0, outputTokens: 0 }
      request.onUsage?.(usage, { durationMs: 2500, firstTokenMs: 420 })
      return { content: 'ok', toolCalls: [], usage }
    },
  }

  const wrapped = withPricing(stub, { inputPerMillionTokens: 3, outputPerMillionTokens: 15, currency: 'USD' }, {
    endpoint: 'Anthropic',
    modelKey: 'sonnet',
  })

  let capturedUsage: TokenUsage | undefined
  let capturedMeta: RequestUsageMeta | undefined
  await wrapped.createMessage({
    model: 'claude-sonnet-4-6',
    messages: [],
    cacheSource: agentCacheSource('test'),
    onUsage: (usage, meta) => {
      capturedUsage = usage
      capturedMeta = meta
    },
  })

  assert.equal(capturedUsage?.cost?.amounts.USD, 3)
  assert.deepEqual(capturedMeta, {
    endpoint: 'Anthropic',
    modelKey: 'sonnet',
    durationMs: 2500,
    firstTokenMs: 420,
  })
})

test('Anthropic tool block stop does not commit an interrupted message', async () => {
  let rejectFinal!: (error: Error) => void
  const final = new Promise<never>((_, reject) => { rejectFinal = reject })
  const stream = Object.assign(new EventEmitter(), { finalMessage: () => final, abort: () => {} })
  const events: string[] = []
  const pending = streamWithTimeout(stream, undefined, 5000, undefined, event => events.push(event.type))
  stream.emit('streamEvent', {
    type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'a', name: 'Read', input: {} },
  })
  stream.emit('streamEvent', {
    type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"filePath":"a"}' },
  })
  stream.emit('streamEvent', { type: 'content_block_stop', index: 0 })
  rejectFinal(new Error('connection dropped'))
  await assert.rejects(pending, /connection dropped/)
  assert.deepEqual(events, ['tool_input_start', 'tool_input_delta'])
  assert.equal(stream.listenerCount('streamEvent'), 0)
})

test('Chat waits for finish_reason even with interleaved calls and parseable arguments', () => {
  const collector = new ChatStreamCollector({})
  function fragment(index: number, args: string, id?: string) {
    const call = { index, id, function: { name: id ? 'Read' : undefined, arguments: args } }
    collector.add({ choices: [{ delta: { tool_calls: [call] }, finish_reason: null }] } as never)
  }
  fragment(0, '{"filePath":', 'a')
  fragment(1, '{"filePath":"b"}', 'b')
  fragment(0, '"a"}')
  assert.throws(() => collector.finish(), /without finish_reason/)
  fragment(1, ' ')
  collector.add({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] } as never)
  assert.deepEqual(collector.finish().toolCalls, ['a', 'b'].map(id => ({ id, name: 'Read', input: { filePath: id } })))
})

test('Chat leaves duplicate IDs on distinct indices visible to the dispatch guard', () => {
  const collector = new ChatStreamCollector({})
  for (const index of [0, 1]) {
    const call = { index, id: 'same', function: { name: 'Read', arguments: JSON.stringify({ filePath: String(index) }) } }
    collector.add({ choices: [{ delta: { tool_calls: [call] } }] } as never)
  }
  collector.add({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] } as never)
  assert.deepEqual(collector.finish().toolCalls, ['0', '1'].map(filePath => ({ id: 'same', name: 'Read', input: { filePath } })))
})
