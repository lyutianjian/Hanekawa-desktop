import { SidechatTransport } from '../src/harness/sidechatTransport.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { buildAnthropicPayload } from '../src/config/providers.js'
import { buildOpenAIPayload } from '../src/config/providers/openaiPayload.js'
import { buildResponsesPayload } from '../src/config/providers/responsesPayload.js'
import type { ModelRequest } from '../src/harness/types.js'
import { sidechatFixture } from './helpers/sidechatFixture.js'

function firstDifference(a: readonly unknown[], b: readonly unknown[]) {
  const shared = Math.min(a.length, b.length)
  for (let i = 0; i < shared; i++) if (!isDeepStrictEqual(a[i], b[i])) return i
  return a.length === b.length ? -1 : shared
}

const codex = (request: ModelRequest) => buildResponsesPayload(request, { codex: true, cacheKey: true })
const notice = 'Available on request: Search'
const chat = (request: ModelRequest) => buildOpenAIPayload({
  ...request, hasDeferredTools: true, deferredAnnouncement: notice,
}, { cacheKey: true })

function anthropic(request: ModelRequest) {
  const { messages, tools, system } = buildAnthropicPayload(request)
  const anchors: number[] = []
  const content = messages.map((message, index) => ({
    ...message,
    content: typeof message.content === 'string' ? message.content : message.content.map(block => {
      if (!('cache_control' in block)) return block
      const { cache_control, ...rest } = block
      assert.deepEqual(cache_control, { type: 'ephemeral' })
      anchors.push(index)
      return rest
    }),
  }))
  return { messages, tools, system, anchors, content }
}

for (const state of ['streaming', 'completed'] as const) {
  const completed = state === 'completed'
  const end = completed ? 8 : 7 // system + 3 inputs + optional answer + rule, boundary, question

  test('Codex ' + state + ': ordinary requests without a transport route by conversation', () => {
    const { parent, fork, followUp, answer, rule } = sidechatFixture(state)
    const [p, f, q] = [parent, fork, followUp].map(codex)
    assert.equal(firstDifference(p.input, f.input), 4)
    assert.equal(firstDifference(f.input, q.input), end)
    assert.deepEqual(q.input.slice(end), [
      { role: 'assistant', content: 'Lower latency.' }, { role: 'user', content: 'And A?' },
    ])
    if (completed) assert.deepEqual(f.input[4], { role: 'assistant', content: answer })
    assert.deepEqual(f.input[completed ? 5 : 4], {
      type: 'message', role: 'developer', content: [{ type: 'input_text', text: rule }],
    })
    assert.deepEqual(p.tools?.map(t => t.name), ['Read', 'List'])
    assert.deepEqual(f.tools, p.tools)
    assert.deepEqual(q.tools, p.tools)
    assert.deepEqual([p, f, q].map(r => r.prompt_cache_key), ['parent', 'branch', 'branch'])
  })

  test('Chat ' + state + ': only the deferred announcement moves behind each new tail', () => {
    const { parent, fork, followUp, answer, rule } = sidechatFixture(state)
    const branch = new SidechatTransport({
      sessionId: 'parent', source: { model: parent.model, providerName: 'openai', runtimeId: 'test' },
    })
    const [p, f, q] = [parent, branch.bind(fork, 3), branch.bind(followUp)].map(chat)
    branch.close()
    assert.equal(firstDifference(p.messages, f.messages), 4)
    assert.equal(firstDifference(f.messages, q.messages), end)
    if (completed) assert.equal(f.messages[4].content, answer)
    assert.equal(f.messages[completed ? 5 : 4].content, rule)
    assert.deepEqual(q.messages.slice(end, -1).map(m => m.role), ['assistant', 'user'])
    assert.ok(p.prompt_cache_key)
    for (const payload of [p, f, q]) {
      assert.equal(payload.messages.filter(m => m.content === notice).length, 1)
      assert.equal(payload.messages.at(-1)?.content, notice)
      assert.deepEqual(payload.tools, p.tools)
      assert.equal(payload.prompt_cache_key, p.prompt_cache_key)
    }
    assert.deepEqual(p.tools?.map((t: { function: { name: string } }) => t.function.name), ['Read', 'List'])
  })

  test('Anthropic ' + state + ': distinguish raw marker changes from message changes', () => {
    const { parent, fork, followUp, answer, rule } = sidechatFixture(state)
    const branch = new SidechatTransport({
      sessionId: 'parent', source: { model: parent.model, providerName: 'anthropic', runtimeId: 'test' },
    })
    const [p, f, q] = [parent, branch.bind(fork, 3), branch.bind(followUp)].map(anthropic)
    branch.close()
    assert.equal(firstDifference(p.content, f.content), 3)
    assert.deepEqual(f.content[3].content, [{ type: 'text', text: completed ? answer : rule }])
    assert.equal(firstDifference(f.content, q.content), end - 1)
    assert.deepEqual([p.anchors, f.anchors, q.anchors], [[0, 2], [2, end - 2], [end - 2, end]])
    assert.equal(firstDifference(p.messages, f.messages), 0)
    assert.equal(firstDifference(f.messages, q.messages), 2)
    assert.deepEqual(p.tools.map((t: { name: string }) => t.name), ['Read', 'List'])
    for (const payload of [f, q]) {
      assert.deepEqual(payload.system, p.system)
      assert.deepEqual(payload.tools, p.tools)
    }
  })
}

test('A shared Codex key alone cannot detect a dropped tool or a changed declaration order', () => {
  const { parent, fork } = sidechatFixture('streaming')
  const p = codex(parent)
  for (const tools of [[], [...fork.tools!].reverse()]) {
    const changed = { ...fork, promptCacheKey: parent.promptCacheKey, tools }
    const f = codex(changed)
    assert.equal(f.prompt_cache_key, p.prompt_cache_key)
    assert.equal(firstDifference(p.input, f.input), 4)
    assert.notDeepEqual(f.tools, p.tools)
    assert.notEqual(chat(changed).prompt_cache_key, chat(parent).prompt_cache_key)
  }
})

test('Anthropic fork counts a parallel tool group as one result anchor and never marks transient announcements', () => {
  const { fork } = sidechatFixture('streaming')
  const branch = new SidechatTransport({
    sessionId: 'parent', source: { model: fork.model, providerName: 'anthropic', runtimeId: 'test' },
  })
  const req = branch.bind({
    ...fork, hasDeferredTools: true, deferredAnnouncement: notice,
    contextItems: [
      ...fork.contextItems!.slice(0, 3),
      { kind: 'tool_use', id: 'x', tool: 'Read', input: {} },
      { kind: 'tool_use', id: 'y', tool: 'List', input: {} },
      { kind: 'tool_result', toolUseId: 'x', tool: 'Read', content: 'a', ok: true },
      { kind: 'tool_result', toolUseId: 'y', tool: 'List', content: 'b', ok: true },
      ...fork.contextItems!.slice(3),
    ],
  }, 7)
  const wire = anthropic(req)
  assert.deepEqual(wire.anchors, [4, 7])
  assert.equal(wire.messages.length, 9)
  assert.doesNotMatch(JSON.stringify(buildAnthropicPayload(req, undefined, { promptCaching: false })), /cache_control/)
  branch.close()
})
