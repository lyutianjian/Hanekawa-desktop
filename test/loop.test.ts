import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod/v3'
import { buildAnthropicPayload } from '../src/config/providers/anthropicPayload.js'
import { promptCacheTtlMs, resetCacheTTLEvaluation, type CacheRuntime } from '../src/harness/cacheControl.js'
import { buildResponsesPayload } from '../src/config/providers/responsesPayload.js'
import { SidechatBranch } from '../src/harness/sidechat.js'
import { composeMessage } from '../src/media/selectionQuotes.js'
import { MessageQueue, queuedMessageToInput } from '../src/runtime/messageQueue.js'
import { AgentLoop, ContextOverflowError } from '../src/harness/loop.js'
import { displayCacheSource } from '../src/harness/cacheBreakDetection.js'
import { ContextBuilder } from '../src/harness/contextBuilder.js'
import { PromptComposer } from '../src/prompts/composer.js'
import { SystemPromptSectionCache } from '../src/harness/sections.js'
import { PermissionGate, type PermissionMode } from '../src/harness/permissions.js'
import { PlanModeManager } from '../src/harness/planModeManager.js'
import { ToolRunner } from '../src/harness/toolRunner.js'
import { createAgentTool } from '../src/tools/AgentTool/AgentTool.js'
import { createBrowserTool } from '../src/tools/BrowserTool/BrowserTool.js'
import { exitPlanModeTool } from '../src/tools/ExitPlanModeTool/ExitPlanModeTool.js'
import { toolSearchTool } from '../src/tools/ToolSearchTool/ToolSearchTool.js'
import { createMemoryIndexWatch } from '../src/services/memory/memoryIndexWatch.js'
import { SessionStore } from '../src/sessions/service.js'
import { clearAllPlanSlugs, writePlan } from '../src/utils/plans.js'
import { getAutoCompactThreshold } from '../src/prompts/budget.js'
import { getCompactPrompt } from '../src/prompts/compactPrompt.js'
import type { SessionMetricInput } from '../src/harness/metrics.js'
import type { RecordStream } from '../src/harness/recordStream.js'
import type { ChatMessage, ModelProvider, ModelRequest, ModelStreamEvent, PersistedQueuedMessage, SessionRecord, TokenUsage, Tool } from '../src/harness/types.js'
import { wrapInSystemReminder } from '../src/utils/systemReminder.js'
import { TurnImageBlockError } from '../src/harness/turnImages.js'
import { FallbackTriggeredError } from '../src/config/retry.js'
import { resetAutoCompactFailureState } from '../src/harness/compact.js'
import { fixtureImagePath, loadFixtureBytes, makeImageAttachmentRef } from './helpers/imageFixtures.js'
import {
  checkResponseForCacheBreak,
  recordPromptState,
  resetCacheBreakDetection,
} from '../src/harness/cacheBreakDetection.js'

function recordStreamFor(
  records: SessionRecord[],
  metrics?: Array<Record<string, unknown>>,
  onLoad?: () => void,
): RecordStream {
  return {
    load: async () => {
      onLoad?.()
      return records
    },
    append: async (record) => { records.push(record) },
    update: async (recordId, update) => {
      const index = records.findIndex((record) => record.id === recordId)
      if (index < 0) return
      const record = records[index]
      if (!record) return
      records[index] = update(record)
    },
    ...(metrics
      ? { appendMetric: async (metric: SessionMetricInput) => { metrics.push(metric) } }
      : {}),
  }
}

function testTool(name: string, options: Partial<Tool> = {}): Tool {
  return {
    name,
    description: `${name} description`,
    inputSchema: z.object({ value: z.string().optional() }).strict(),
    riskLevel: 'safe',
    isReadOnly: true,
    isConcurrencySafe: true,
    execute: async () => ({ ok: true, content: `${name} result` }),
    ...options,
  }
}

test('Responses preserves the full input across resume and sends only changed context', async () => {
  const records: SessionRecord[] = []
  const inputs: unknown[][] = []
  const provider: ModelProvider = {
    name: 'openai-responses',
    supportsClientToolSearch: true,
    async createMessage(request) {
      inputs.push(buildResponsesPayload(request, { codex: true }).input)
      return { content: 'answer', toolCalls: [] }
    },
  }
  const open = (name: string, mode: PermissionMode) => {
    const tools = [toolSearchTool, testTool(name, { shouldDefer: true })]
    return new AgentLoop({
      provider, model: 'gpt-test', tools, permissionMode: () => mode,
      rolePrompt: 'runtime role', projectContext: 'project text',
      contextBuilder: new ContextBuilder(),
      toolRunner: new ToolRunner(tools, new PermissionGate(async () => true), { onRecord: async record => { records.push(record) } }),
      toolContext: { cwd: process.cwd(), sessionId: 'responses-context', readFiles: new Set() },
      recordStream: recordStreamFor(records),
    })
  }
  const loop = open('First', 'auto')
  await loop.run({ text: 'one' })
  await loop.run({ text: 'two' })
  await open('First', 'auto').run({ text: 'three' })
  await open('Second', 'default').run({ text: 'four' })
  for (let i = 1; i < inputs.length; i++) {
    const previous = inputs[i - 1]!
    assert.deepEqual(inputs[i]!.slice(0, previous.length), previous)
  }
  const opening = inputs[0]!.slice(0, 4) as { role: string; content: unknown }[]
  assert.deepEqual(opening.slice(0, 2).map(item => item.role), ['developer', 'developer'])
  assert.match(JSON.stringify(opening[1]), /runtime role/)
  assert.doesNotMatch(JSON.stringify(opening.slice(0, 2)), /Primary working directory|project text/)
  const updates = records.filter(record => record.type === 'responses_context')
  assert.equal(updates.length, 2)
  const userIds = records.flatMap(record => record.type === 'message' && record.role === 'user' ? [record.id] : [])
  assert.deepEqual(updates.map(update => update.userMessageId), [userIds[0], userIds[3]])
  assert.deepEqual(updates.map(update => update.permissionMode), ['auto', 'default'])
  assert.equal(opening[2]?.role, 'developer')
  assert.match(JSON.stringify(opening[2]), /ask when needed/)
  assert.match(JSON.stringify(opening[3]), /project text/)
  assert.deepEqual(inputs[0]!.at(-1), { role: 'user', content: 'one' })
  const last = inputs[3]!.slice(-3) as { role: string; content: unknown }[]
  assert.deepEqual(last.map(item => item.role), ['developer', 'user', 'user'])
  assert.match(JSON.stringify(last[0]), /No additional mode instructions/)
  assert.doesNotMatch(JSON.stringify(last[0]), /First|Second/)
  assert.match(JSON.stringify(last[1]), /Second/)
  assert.equal(last[2]?.content, 'four')
  assert.deepEqual(updates[0]?.addedTools, ['First'])
  assert.deepEqual(updates[1]?.removedTools, ['First'])
  assert.deepEqual(updates[1]?.addedTools, ['Second'])
  assert.equal(updates[1]?.permission, '')
  assert.equal(updates[1]?.date, undefined)
  assert.equal(JSON.stringify(inputs[2]).match(/# currentDate/g)?.length, 1)
  assert.equal(JSON.stringify(inputs[2]).match(/<available-deferred-tools>/g)?.length, 1)
})

test('Responses reuses the submitted prefix on retry, then appends policy after completed tools', async () => {
  const records: SessionRecord[] = []
  const inputs: unknown[][] = []
  let mode: PermissionMode = 'auto'
  const tools = [testTool('Inspect', { execute: async () => {
    mode = 'default'
    return { ok: true, content: 'inspection complete' }
  } })]
  const provider: ModelProvider = {
    name: 'openai-responses',
    async createMessage(request) {
      inputs.push(buildResponsesPayload(request, { codex: true }).input)
      if (inputs.length === 1) throw new Error('interrupted')
      return { content: 'ok', toolCalls: inputs.length === 2 ? [{ id: 'call', name: 'Inspect', input: {} }] : [] }
    },
  }
  const loop = new AgentLoop({
    provider, model: 'gpt-test', tools, permissionMode: () => mode, contextBuilder: new ContextBuilder(),
    toolRunner: new ToolRunner(tools, new PermissionGate(async () => true), { onRecord: async record => { records.push(record) } }),
    toolContext: { cwd: process.cwd(), sessionId: 'responses-retry', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })
  await assert.rejects(loop.run({ text: 'inspect' }, undefined, 'u'), /interrupted/)
  await loop.retry({ id: 'failed', userMessageId: 'u' })
  assert.equal(inputs.length, 3)
  assert.deepEqual(inputs[0], inputs[1])
  assert.deepEqual(inputs[2]!.slice(0, inputs[1]!.length), inputs[1])
  const updates = records.filter(record => record.type === 'responses_context')
  assert.deepEqual(updates.map(record => record.userMessageId), ['u', undefined])
  assert.match(JSON.stringify(inputs[2]), /function_call_output.*inspection complete.*No additional mode instructions/)
})

test('five simultaneous run and runTool calls reserve a serial tail even after rejection', async () => {
  const records: SessionRecord[] = []
  const order: number[] = []
  let active = 0
  let maximum = 0
  const work = async (id: number) => {
    order.push(id)
    maximum = Math.max(maximum, ++active)
    await new Promise((resolve) => setTimeout(resolve, 10))
    active--
    if (id === 1) throw new Error('first failed')
    return { content: String(id), toolCalls: [] }
  }
  const tools = [testTool('serial', { execute: async () => ({ ok: true, content: (await work(3)).content }) })]
  const loop = new AgentLoop({
    provider: { name: 'fake', createMessage: async (request) => work(Number([...request.messages].reverse().find((message) => /^[1245]$/.test(message.content))?.content)) },
    model: 'fake', tools, contextBuilder: new ContextBuilder(),
    toolRunner: new ToolRunner(tools, new PermissionGate(async () => true), { onRecord: async (record) => { records.push(record) } }),
    toolContext: { cwd: process.cwd(), sessionId: 'serial-regression', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })
  const results = await Promise.allSettled([
    loop.run({ text: '1' }), loop.run({ text: '2' }),
    loop.runTool({ id: 'serial-call', name: 'serial', input: {} }),
    loop.run({ text: '4' }), loop.run({ text: '5' }),
  ])
  assert.equal(results[0]?.status, 'rejected')
  assert.ok(results.slice(1).every((result) => result.status === 'fulfilled'))
  assert.equal(maximum, 1)
  assert.deepEqual(order, [1, 2, 3, 4, 5])
})

/**
 * A builder with no default prompt sections. The tests below size history
 * against synthetic windows a couple thousand tokens wide; compaction counts
 * what the request really carries — system prompt, instructions, tool schemas —
 * so the fixed parts have to be small for the window to say anything about them.
 */
function cheapContextBuilder(): ContextBuilder {
  return new ContextBuilder(new PromptComposer(), {}, new SystemPromptSectionCache(), [])
}

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key as keyof typeof process.env]
  } else {
    process.env[key] = value
  }
}

test('agent loop appends user and assistant messages', async () => {
  const records: SessionRecord[] = []
  const metrics: Array<Record<string, unknown>> = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      assert.ok(!('maxTokens' in request))
      assert.equal(displayCacheSource(request.cacheSource!), 'agent:s1')
      return {
        content: 'hello back',
        toolCalls: [],
        usage: {
          cacheReadInputTokens: 10,
          inputTokens: 20,
          outputTokens: 30,
        },
      }
    },
  }
  const tools: Tool[] = []
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records, metrics),
  })
  const response = await loop.run({ text: 'hello' })
  assert.equal(response.content, 'hello back')
  assert.deepEqual(response.usage, {
    cacheReadInputTokens: 10,
    inputTokens: 20,
    outputTokens: 30,
  })
  assert.deepEqual(response.statusUsage, {
    cacheReadInputTokens: 10,
    inputTokens: 20,
    outputTokens: 30,
  })
  assert.equal(records.filter((record) => record.type === 'message').length, 2)
  assert.equal(metrics.length, 2)
  assert.equal(metrics[0]?.event, 'request_usage')
  const turnMetric = metrics.find((metric) => metric.event === 'turn')
  assert.equal(turnMetric?.usageRecorded, true)
  assert.equal(turnMetric?.model, 'fake-model')
  assert.equal(turnMetric?.response_tokens, 30)
  assert.equal(turnMetric?.cache_read_tokens, 10)
  assert.equal(turnMetric?.tool_calls, 0)
})

test('the loop persists thinking provenance and the context builder carries it into replay', async () => {
  const records: SessionRecord[] = []
  const loop = new AgentLoop({
    provider: { name: 'fake', createMessage: async () => ({
      content: 'answer', toolCalls: [], thinkingSource: 'endpoint-identity',
      thinkingBlocks: [{ type: 'thinking', thinking: 'reasoning', signature: 'signature' }],
    }) }, model: 'fake-model', tools: [], contextBuilder: cheapContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async (record) => { records.push(record) } }),
    toolContext: { cwd: process.cwd(), sessionId: 'source-replay', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })
  await loop.run({ text: 'question' })
  const persisted = JSON.parse(JSON.stringify(records)) as SessionRecord[]
  const assistant = persisted.find((record) => record.type === 'message' && record.role === 'assistant')
  assert.equal(assistant?.type === 'message' ? assistant.thinkingSource : undefined, 'endpoint-identity')
  const built = await cheapContextBuilder().build({ records: persisted, tools: [], includeUserContext: false })
  assert.equal(built.messages.find((message) => message.id === assistant?.id)?.thinkingSource, 'endpoint-identity')
})

test('a retry runs the failed turn again on its own message instead of a new one', async () => {
  const records: SessionRecord[] = []
  const requests: ModelRequest[] = []
  let calls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      requests.push(request)
      calls += 1
      if (calls === 1) throw Object.assign(new Error('overloaded'), { status: 500 })
      return { content: 'hello back', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })
  await assert.rejects(loop.run({ text: 'hello' }, undefined, 'u1'), /overloaded/)

  const response = await loop.retry({ id: 'f1', userMessageId: 'u1' })
  assert.equal(response.content, 'hello back')
  assert.deepEqual(records.map((record) => record.type === 'message' ? `${record.role}` : record.type), ['user', 'turn_retry', 'assistant'])
  const retry = records[1]
  assert.equal(retry?.type === 'turn_retry' ? retry.failureId : undefined, 'f1')
  assert.equal(retry?.turnId, records[0]?.turnId, 'the retry carries on the failed turn')
  const sentUserMessages = requests[1]!.messages.filter((message) => message.role === 'user' && JSON.stringify(message.content).includes('hello'))
  assert.equal(sentUserMessages.length, 1, 'the message is sent once, not twice')

  await assert.rejects(loop.retry({ id: 'f2', userMessageId: 'gone' }), /no longer in this session/)
})

test('a UserInput with images persists the refs on the user message record', async () => {
  const records: SessionRecord[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      return {
        content: 'seen',
        toolCalls: [],
        usage: { inputTokens: 1, cacheReadInputTokens: 0, outputTokens: 1 },
      }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  const first = makeImageAttachmentRef({ id: 'img-a', ownerSessionId: 's1', name: 'first.png' })
  const second = makeImageAttachmentRef({ id: 'img-b', ownerSessionId: 's1', name: 'second.png' })
  await loop.run({ text: 'look at these', images: [first, second] })

  const user = records[0]
  assert.equal(user?.type, 'message')
  if (user?.type !== 'message') return
  assert.equal(user.role, 'user')
  assert.equal(user.content, 'look at these')
  assert.deepEqual(user.images, [first, second])

  // An empty images array is "no images" — old logs never carried the key.
  const recordsBefore = records.length
  await loop.run({ text: 'no images', images: [] })
  const nextUser = records[recordsBefore]
  assert.equal(nextUser?.type, 'message')
  if (nextUser?.type !== 'message') return
  assert.equal(nextUser.content, 'no images')
  assert.equal('images' in nextUser, false)
})

test('@-mentioned project images import at input preparation and bind to the user message', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-atloop-'))
  try {
    await copyFile(fixtureImagePath('transparent.png'), path.join(dir, 'shot.png'))
    const records: SessionRecord[] = []
    const provider: ModelProvider = {
      name: 'fake',
      async createMessage() {
        return {
          content: 'seen',
          toolCalls: [],
          usage: { inputTokens: 1, cacheReadInputTokens: 0, outputTokens: 1 },
        }
      },
    }
    const runner = new ToolRunner([], new PermissionGate(async () => true), {
      onRecord: async (record) => { records.push(record) },
    })
    const ref = makeImageAttachmentRef({ id: 'img-1', ownerSessionId: 's1', name: 'shot.png' })
    const loop = new AgentLoop({
      provider,
      model: 'fake-model',
      tools: [],
      contextBuilder: new ContextBuilder(),
      toolRunner: runner,
      toolContext: { cwd: dir, sessionId: 's1', readFiles: new Set() },
      recordStream: recordStreamFor(records),
      imageAttachments: {
        importImage: async (sessionId, bytes, name) => {
          assert.equal(sessionId, 's1')
          assert.equal(name, 'shot.png')
          assert.deepEqual(bytes, await loadFixtureBytes('transparent.png'))
          return { ok: true, value: { ref } }
        },
      },
    })

    await loop.run({ text: 'what is in @shot.png' })

    const user = records[0]
    assert.equal(user?.type, 'message')
    if (user?.type !== 'message') return
    assert.equal(user.role, 'user')
    assert.equal(user.content, 'what is in @shot.png')
    assert.deepEqual(user.images, [ref])
    // The image mention never becomes code-text context; that record stays absent.
    assert.equal(records.some((record) => record.type === 'at_mention_context'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed @-mentioned image blocks the turn before any record is written', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-atloop-'))
  try {
    const records: SessionRecord[] = []
    const provider: ModelProvider = {
      name: 'fake',
      async createMessage() {
        return {
          content: 'seen',
          toolCalls: [],
          usage: { inputTokens: 1, cacheReadInputTokens: 0, outputTokens: 1 },
        }
      },
    }
    const runner = new ToolRunner([], new PermissionGate(async () => true), {
      onRecord: async (record) => { records.push(record) },
    })
    const loop = new AgentLoop({
      provider,
      model: 'fake-model',
      tools: [],
      contextBuilder: new ContextBuilder(),
      toolRunner: runner,
      // Empty dir: the mention names a file that does not exist.
      toolContext: { cwd: dir, sessionId: 's1', readFiles: new Set() },
      recordStream: recordStreamFor(records),
      imageAttachments: {
        importImage: async () => {
          assert.fail('a failed mention must never reach the store')
        },
      },
    })

    await assert.rejects(
      loop.run({ text: 'see @gone.png' }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /was not sent because @-mentioned images/)
        // The reason's class, the collector's facts, and the exit (S24).
        assert.match(error.message, /- @gone\.png: 图片文件已丢失：no such file in this project\./)
        assert.match(error.message, /重新附加这张图片后再发送。/)
        return true
      },
    )
    // No user message, no at-mention record, nothing to rewind.
    assert.deepEqual(records, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('agent loop applies per-run allowed tools to model requests', async () => {
  const records: SessionRecord[] = []
  const tools = [testTool('AllowedTool'), testTool('BlockedTool')]
  let seenRequest: ModelRequest | undefined
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      seenRequest = request
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'hello' }, undefined, undefined, { allowedTools: ['AllowedTool'] })

  assert.deepEqual(seenRequest?.tools?.map((tool) => tool.name), ['AllowedTool'])
})

test('agent loop stores display input while sending real prompt to the model', async () => {
  const records: SessionRecord[] = []
  let seenRequest: ModelRequest | undefined
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      seenRequest = request
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'Expanded skill prompt' }, undefined, undefined, {
    displayInput: '/debug hello',
  })

  const userRecord = records.find((record) => record.type === 'message' && record.role === 'user')
  assert.equal(userRecord?.type, 'message')
  if (userRecord?.type === 'message') {
    assert.equal(userRecord.content, 'Expanded skill prompt')
    assert.equal(userRecord.displayContent, '/debug hello')
  }
  // The turn-varying user context trails the prompt now (spec §6.2), so the
  // prompt is the last *real* message rather than the last one.
  const sent = seenRequest?.messages.map((message) => message.content) ?? []
  assert.ok(sent.includes('Expanded skill prompt'))
  assert.match(String(sent.at(-1)), /# currentDate/)
})

test('agent loop rejects unknown per-run allowed tools before appending records', async () => {
  const records: SessionRecord[] = []
  const tools = [testTool('AllowedTool')]
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      throw new Error('provider should not run')
    },
  }
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await assert.rejects(
    () => loop.run({ text: 'hello' }, undefined, undefined, { allowedTools: ['MissingTool'] }),
    /Unknown allowed tool/,
  )
  assert.equal(records.length, 0)
})

test('agent loop applies per-run model and effort without changing later turns', async () => {
  const records: SessionRecord[] = []
  const seen: Array<{ provider: string; model: string; effort?: string }> = []
  const primaryProvider: ModelProvider = {
    name: 'primary',
    async createMessage(request) {
      seen.push({ provider: 'primary', model: request.model, effort: request.effort })
      return { content: 'primary done', toolCalls: [] }
    },
  }
  const overrideProvider: ModelProvider = {
    name: 'override',
    async createMessage(request) {
      seen.push({ provider: 'override', model: request.model, effort: request.effort })
      return { content: 'override done', toolCalls: [] }
    },
  }
  const tools: Tool[] = []
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider: primaryProvider,
    model: 'primary-model',
    modelKey: 'primary',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    effort: 'low',
  })

  await loop.run({ text: 'skill turn' }, undefined, undefined, {
    model: { provider: overrideProvider, model: 'override-model', modelKey: 'override', providerName: 'override' },
    effort: 'xhigh',
  })
  await loop.run({ text: 'normal turn' })

  assert.deepEqual(seen, [
    { provider: 'override', model: 'override-model', effort: 'xhigh' },
    { provider: 'primary', model: 'primary-model', effort: 'low' },
  ])
})

test('agent loop merges per-run hooks only for the active turn', async () => {
  const records: SessionRecord[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    hooks: {
      userPromptSubmit: [{
        command: `${JSON.stringify(process.execPath)} -e "console.log('global hook')"`,
      }],
    },
  })

  await loop.run({ text: 'skill turn' }, undefined, undefined, {
    skillName: 'debugging',
    skillArgs: 'args',
    displayInput: '/debugging args',
    hooks: {
      userPromptSubmit: [{
        command: `${JSON.stringify(process.execPath)} -e "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => { const data = JSON.parse(input); console.log('skill hook:' + data.skillName + ':' + data.skillArgs + ':' + data.prompt) })"`,
      }],
    },
  })
  await loop.run({ text: 'normal turn' })

  const hookMessages = records
    .filter((record) => record.type === 'message' && record.role === 'user' && record.content.includes('userPromptSubmit hook output'))
    .map((record) => record.type === 'message' ? record.content : '')
  assert.match(hookMessages[0] ?? '', /global hook/)
  assert.match(hookMessages[0] ?? '', /skill hook:debugging:args:skill turn/)
  assert.doesNotMatch(hookMessages[0] ?? '', /\/debugging args/)
  assert.match(hookMessages[1] ?? '', /global hook/)
  assert.doesNotMatch(hookMessages[1] ?? '', /skill hook/)
})

test('agent loop retains deferred tools found through native ToolSearch', async () => {
  const original = process.env.HANEKAWA_TOOL_SEARCH
  process.env.HANEKAWA_TOOL_SEARCH = 'true'
  const records: SessionRecord[] = [
    {
      id: 'ts-use',
      type: 'tool_use',
      tool: 'ToolSearch',
      input: { query: 'select:DeferredTool' },
      riskLevel: 'safe',
      createdAt: new Date().toISOString(),
    },
    {
      id: 'ts-result',
      type: 'tool_result',
      toolUseId: 'ts-use',
      tool: 'ToolSearch',
      ok: true,
      content: '{"matches":["DeferredTool"],"query":"select:DeferredTool","totalDeferredTools":1}',
      apiResultBlock: {
        type: 'tool_result',
        tool_use_id: 'ts-use',
        content: [{ type: 'tool_reference', tool_name: 'DeferredTool' }],
      },
      createdAt: new Date().toISOString(),
    },
  ]
  const active = testTool('ActiveTool')
  const deferred = testTool('DeferredTool', { shouldDefer: true })
  const alwaysLoad = testTool('AlwaysLoadTool', { shouldDefer: true, alwaysLoad: true })
  const tools = [active, deferred, alwaysLoad, toolSearchTool]
  let seenRequest: ModelRequest | undefined
  const provider: ModelProvider = {
    name: 'anthropic',
    supportsDynamicToolSearch: () => true,
    async createMessage(request) {
      seenRequest = request
      return { content: 'done', toolCalls: [] }
    },
  }
  try {
    const loop = new AgentLoop({
      provider,
      model: 'claude-sonnet-4',
      tools,
      contextBuilder: new ContextBuilder(),
      toolRunner: new ToolRunner(tools, new PermissionGate(async () => true), {
        onRecord: async (record) => { records.push(record) },
      }),
      toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
      recordStream: recordStreamFor(records),
    })

    await loop.run({ text: 'next' })

    assert.deepEqual(seenRequest?.tools?.map((tool) => tool.name).sort(), [
      'ActiveTool',
      'AlwaysLoadTool',
      'DeferredTool',
      'ToolSearch',
    ])
    assert.equal(seenRequest?.hasDeferredTools, true)
    assert.deepEqual([...(seenRequest?.allDeferredToolNames ?? new Set())], ['DeferredTool'])
  } finally {
    setEnv('HANEKAWA_TOOL_SEARCH', original)
  }
})

test('agent loop fully inlines tools when provider supports neither client nor native search', async () => {
  const original = process.env.HANEKAWA_TOOL_SEARCH
  process.env.HANEKAWA_TOOL_SEARCH = 'true'
  const records: SessionRecord[] = []
  const active = testTool('ActiveTool')
  const deferred = testTool('DeferredTool', { shouldDefer: true })
  const tools = [active, deferred, toolSearchTool]
  let seenRequest: ModelRequest | undefined
  const provider: ModelProvider = {
    name: 'openai',
    supportsDynamicToolSearch: () => false,
    async createMessage(request) {
      seenRequest = request
      return { content: 'done', toolCalls: [] }
    },
  }
  try {
    const loop = new AgentLoop({
      provider,
      model: 'gpt-test',
      tools,
      contextBuilder: new ContextBuilder(),
      toolRunner: new ToolRunner(tools, new PermissionGate(async () => true), {
        onRecord: async (record) => { records.push(record) },
      }),
      toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
      recordStream: recordStreamFor(records),
    })

    await loop.run({ text: 'next' })

    assert.deepEqual(seenRequest?.tools?.map((tool) => tool.name).sort(), [
      'ActiveTool',
      'DeferredTool',
    ])
    assert.equal(seenRequest?.hasDeferredTools, false)
    assert.equal(seenRequest?.allDeferredToolNames, undefined)
  } finally {
    setEnv('HANEKAWA_TOOL_SEARCH', original)
  }
})

test('plan mode text-only response ends turn normally as assistant message', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-loop-plan-'))
  clearAllPlanSlugs()
  try {
    const store = new SessionStore(cwd)
    await store.init()
    const session = await store.create()
    const records: SessionRecord[] = []
    const gate = new PermissionGate(async () => true, undefined, { cwd })
    gate.prepareContextForPlanMode()

    let loop: AgentLoop | undefined
    const manager = new PlanModeManager({
      cwd,
      sessionMeta: session,
      store,
      gate,
      appendRecord: async (record) => {
        records.push(record)
        loop?.noteRecordAppended(record)
      },
      loadRecords: async () => [...records],
    })
    gate.setPlanSlugProvider(() => manager.getSlug())
    manager.onEnterPlanMode()

    const provider: ModelProvider = {
      name: 'fake',
      async createMessage() {
        return {
          content: 'I need more information about the requirements.',
          toolCalls: [],
        }
      },
    }
    const runner = new ToolRunner([], gate, {
      onRecord: async (record) => { records.push(record) },
    })
    loop = new AgentLoop({
      provider,
      model: 'fake-model',
      tools: [],
      contextBuilder: new ContextBuilder(),
      toolRunner: runner,
      toolContext: {
        cwd,
        sessionId: session.id,
        readFiles: new Set(),
        getPermissionMode: () => gate.getMode(),
        planModeBridge: manager.buildBridge(),
      },
      permissionMode: () => gate.getMode(),
      planModeManager: manager,
      planModel: {
        provider,
        model: 'plan-model',
        modelKey: 'plan-key',
        providerName: 'fake',
      },
      recordStream: recordStreamFor(records),
    })

    const response = await loop.run({ text: 'plan this change' })

    // Text-only response in plan mode should end the turn normally
    assert.equal(response.content, 'I need more information about the requirements.')
    // Assistant message should be persisted as chat (not intercepted as plan)
    assert.equal(
      records.some((record) =>
        record.type === 'message'
        && record.role === 'assistant'
        && record.content.includes('I need more information')
      ),
      true,
      'assistant text should be persisted as a normal message',
    )
    // No plan_mode_request should be emitted
    assert.equal(
      records.some((record) => record.type === 'plan_mode_request'),
      false,
      'no plan_mode_request should be emitted for text-only response',
    )
  } finally {
    clearAllPlanSlugs()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('plan mode routes requests to the plan model while displaying the primary', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-loop-plan-image-'))
  clearAllPlanSlugs()
  try {
    const store = new SessionStore(cwd)
    await store.init()
    const session = await store.create()
    const records: SessionRecord[] = []
    const gate = new PermissionGate(async () => true, undefined, { cwd })
    gate.prepareContextForPlanMode()

    let loop: AgentLoop | undefined
    const manager = new PlanModeManager({
      cwd,
      sessionMeta: session,
      store,
      gate,
      appendRecord: async (record) => {
        records.push(record)
        loop?.noteRecordAppended(record)
      },
      loadRecords: async () => [...records],
    })
    gate.setPlanSlugProvider(() => manager.getSlug())
    manager.onEnterPlanMode()

    const seenModels: string[] = []
    const provider: ModelProvider = {
      name: 'fake',
      async createMessage(request) {
        seenModels.push(request.model)
        return { content: 'thinking about it', toolCalls: [] }
      },
    }
    loop = new AgentLoop({
      provider,
      model: 'fake-model',
      modelKey: 'main',
      tools: [],
      contextBuilder: new ContextBuilder(),
      toolRunner: new ToolRunner([], gate, {
        onRecord: async (record) => { records.push(record) },
      }),
      toolContext: {
        cwd,
        sessionId: session.id,
        readFiles: new Set(),
        getPermissionMode: () => gate.getMode(),
        planModeBridge: manager.buildBridge(),
      },
      permissionMode: () => gate.getMode(),
      planModeManager: manager,
      planModel: {
        provider,
        model: 'plan-model',
        modelKey: 'plan-key',
        providerName: 'fake',
      },
      recordStream: recordStreamFor(records),
    })

    await loop.run({ text: 'plan this change' })

    assert.equal(seenModels[0], 'plan-model')
    const active = loop.getActiveModel()
    // The *label* still names the primary — that display policy is unchanged.
    assert.equal(active.model, 'fake-model')
  } finally {
    clearAllPlanSlugs()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('plan routing passes new images to the selected provider', async () => {
  const records: SessionRecord[] = []
  let primaryCalls = 0
  let planCalls = 0
  const primaryProvider: ModelProvider = {
    name: 'primary',
    async createMessage() {
      primaryCalls += 1
      return { content: 'primary answered', toolCalls: [] }
    },
  }
  const planProvider: ModelProvider = {
    name: 'plan',
    async createMessage(request) {
      assert.deepEqual(request.messages.flatMap(message => message.images ?? []), [ref])
      planCalls += 1
      return { content: 'plan answered', toolCalls: [] }
    },
  }
  const mode: PermissionMode = 'plan'
  const loop = new AgentLoop({
    provider: primaryProvider,
    model: 'capable-primary',
    modelKey: 'primary',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), {
      onRecord: async (record) => { records.push(record) },
    }),
    toolContext: { cwd: process.cwd(), sessionId: 's21-plan', readFiles: new Set() },
    permissionMode: () => mode,
    planModel: {
      provider: planProvider,
      model: 'plan-model',
      modelKey: 'plan',
      providerName: 'plan',
    },
    recordStream: recordStreamFor(records),
  })

  const ref = makeImageAttachmentRef({ id: 'img-plan', ownerSessionId: 's21-plan', name: 'shot.png' })

  loop.assertImagesAllowedForSubmission({ text: 'look', images: [ref] })
  await loop.run({ text: 'look', images: [ref] })
  assert.equal(planCalls, 1)
  assert.equal(primaryCalls, 0)
})

test('a temporary override receives images for its run', async () => {
  const records: SessionRecord[] = []
  const capableProvider: ModelProvider = {
    name: 'capable',
    async createMessage() {
      return { content: 'ok', toolCalls: [] }
    },
  }
  const overrideProvider: ModelProvider = {
    name: 'override',
    async createMessage(request) {
      assert.deepEqual(request.messages.flatMap(message => message.images ?? []), [ref])
      return { content: 'override', toolCalls: [] }
    },
  }
  const loop = new AgentLoop({
    provider: capableProvider,
    model: 'capable-primary',
    modelKey: 'primary',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), {
      onRecord: async (record) => { records.push(record) },
    }),
    toolContext: { cwd: process.cwd(), sessionId: 's21-override', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  const ref = makeImageAttachmentRef({ id: 'img-ovr', ownerSessionId: 's21-override', name: 'shot.png' })
  const overrides = {
    model: {
      provider: overrideProvider,
      model: 'override-model',
      modelKey: 'override',
      providerName: 'override',
    },
  }

  const result = await loop.run({ text: 'look', images: [ref] }, undefined, undefined, overrides)
  assert.equal(result.content, 'override')
  assert.equal((await loop.run({ text: 'look', images: [ref] })).content, 'ok')
})

test('plan mode approval reminder is last context and ExitPlanMode is not summarized', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-loop-plan-exit-tool-'))
  clearAllPlanSlugs()
  try {
    const store = new SessionStore(cwd)
    await store.init()
    const session = await store.create()
    const records: SessionRecord[] = []
    const gate = new PermissionGate(async () => true, undefined, { cwd })
    gate.prepareContextForPlanMode()

    let loop: AgentLoop | undefined
    const manager = new PlanModeManager({
      cwd,
      sessionMeta: session,
      store,
      gate,
      appendRecord: async (record) => {
        records.push(record)
        loop?.noteRecordAppended(record)
      },
      loadRecords: async () => [...records],
      openExitDialog: async () => ({ kind: 'approve_auto_keep' }),
    })
    gate.setPlanSlugProvider(() => manager.getSlug())
    manager.onEnterPlanMode()
    // Write plan file to disk so ExitPlanMode validation passes.
    const planPath = manager.resolvePlanFilePathLazy()
    await writePlan(planPath, '# Final plan\n\n- Fix the approval handoff.')

    let calls = 0
    let summaryCalls = 0
    const seenModels: string[] = []
    const provider: ModelProvider = {
      name: 'fake',
      async createMessage(request) {
        seenModels.push(request.model)
        calls += 1
        if (calls === 1) {
          return {
            content: 'submitting plan',
            toolCalls: [{
              id: 'exit-plan',
              name: 'ExitPlanMode',
              input: {},
            }],
          }
        }

        const contextItems = request.contextItems ?? []
        assert.equal(
          contextItems.some(
            (item) => item.kind === 'message'
              && /Summary of recent tool use/.test(item.message.content)
              && /Plan submitted/.test(item.message.content),
          ),
          false,
        )
        const lastContextItem = contextItems.at(-1)
        assert.equal(lastContextItem?.kind, 'message')
        if (lastContextItem?.kind === 'message') {
          assert.match(lastContextItem.message.content, /Exited Plan Mode/)
          assert.match(lastContextItem.message.content, /User has approved your plan/)
        }
        return { content: 'implementation can now start', toolCalls: [] }
      },
    }
    const compactProvider: ModelProvider = {
      name: 'compact',
      async createMessage() {
        summaryCalls += 1
        return { content: 'Plan submitted for user approval, rejection, or editing.', toolCalls: [] }
      },
    }
    const runner = new ToolRunner([exitPlanModeTool], gate, {
      onRecord: async (record) => {
        records.push(record)
        loop?.noteRecordAppended(record)
      },
    })
    loop = new AgentLoop({
      provider,
      model: 'fake-model',
      tools: [exitPlanModeTool],
      contextBuilder: new ContextBuilder(),
      toolRunner: runner,
      toolContext: {
        cwd,
        sessionId: session.id,
        readFiles: new Set(),
        getPermissionMode: () => gate.getMode(),
        planModeBridge: manager.buildBridge(),
      },
      permissionMode: () => gate.getMode(),
      planModeManager: manager,
      planModel: {
        provider,
        model: 'plan-model',
        modelKey: 'plan-key',
        providerName: 'fake',
      },
      compactModel: {
        provider: compactProvider,
        model: 'cheap-model',
        modelKey: 'cheap',
        providerName: 'compact',
      },
      recordStream: recordStreamFor(records),
    })

    const response = await loop.run({ text: 'plan this change' })

    assert.equal(response.content, 'implementation can now start')
    assert.equal(summaryCalls, 0)
    assert.equal(seenModels[0], 'plan-model')
    assert.equal(seenModels[1], 'fake-model')
    assert.equal(records.some((record) => record.type === 'tool_use_summary'), false)
  } finally {
    clearAllPlanSlugs()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('agent loop persists max_tokens partial response before continuation reminder', async () => {
  const records: SessionRecord[] = []
  let calls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      calls += 1
      assert.equal(request.maxOutputTokens, 10)
      if (calls === 1) {
        return {
          content: 'partial answer',
          toolCalls: [],
          stopReason: 'max_tokens',
        }
      }

      assert.ok(request.contextItems?.some(
        (item) => item.kind === 'message'
          && item.message.role === 'assistant'
          && item.message.content === 'partial answer',
      ))
      assert.ok(request.contextItems?.some(
        (item) => item.kind === 'message'
          && item.message.role === 'user'
          && /Continue from the exact point where it stopped/.test(item.message.content),
      ))
      return { content: 'continued answer', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async () => {},
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    maxOutputTokens: 10,
  })

  const response = await loop.run({ text: 'hello' })

  assert.equal(response.content, 'partial answer\n\ncontinued answer')
  assert.deepEqual(response.segments, ['partial answer', 'continued answer'])
  assert.equal(calls, 2)
  const partialIndex = records.findIndex((record) =>
    record.type === 'message' && record.role === 'assistant' && record.content === 'partial answer')
  const reminderIndex = records.findIndex((record) =>
    record.type === 'message' && record.role === 'user' && /Continue from the exact point where it stopped/.test(record.content))
  assert.ok(partialIndex >= 0)
  assert.ok(reminderIndex > partialIndex)
})

test('agent loop aggregates multiple max_tokens continuations into the final result', async () => {
  const records: SessionRecord[] = []
  let calls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      calls += 1
      if (calls === 1) return { content: 'part one', toolCalls: [], stopReason: 'max_tokens' }
      if (calls === 2) return { content: 'part two', toolCalls: [], stopReason: 'max_tokens' }
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async () => {},
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    maxOutputTokens: 10,
  })

  const response = await loop.run({ text: 'hello' })

  assert.equal(response.content, 'part one\n\npart two\n\ndone')
  assert.deepEqual(response.segments, ['part one', 'part two', 'done'])
  assert.equal(response.truncated, undefined)
  assert.equal(calls, 3)
})

test('agent loop returns explicit truncation metadata when max_tokens recovery is exhausted', async () => {
  const records: SessionRecord[] = []
  let calls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      calls += 1
      return { content: `part ${calls}`, toolCalls: [], stopReason: 'max_tokens' }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async () => {},
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    maxOutputTokens: 10,
  })

  const response = await loop.run({ text: 'hello' })

  assert.equal(calls, 4)
  assert.equal(response.content, 'part 1\n\npart 2\n\npart 3\n\npart 4')
  assert.deepEqual(response.segments, ['part 1', 'part 2', 'part 3', 'part 4'])
  assert.equal(response.stopReason, 'max_tokens')
  assert.equal(response.truncated, true)
})

test('onRequestUsage reports every request of a turn, not just the last', async () => {
  const records: SessionRecord[] = []
  const reported: TokenUsage[] = []
  let calls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      calls += 1
      const usage = { inputTokens: calls * 1000, cacheReadInputTokens: calls * 10, outputTokens: calls }
      if (calls === 1) {
        return { content: 'working', toolCalls: [{ id: 'noop-1', name: 'noop', input: {} }], usage }
      }
      return { content: 'done', toolCalls: [], usage }
    },
  }
  const tools: Tool[] = [{
    name: 'noop',
    description: 'noop',
    inputSchema: z.object({}).strict(),
    riskLevel: 'safe',
    isReadOnly: true,
    isConcurrencySafe: true,
    async execute() {
      return { ok: true, content: 'ok' }
    },
  }]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    onRequestUsage: (usage) => { reported.push(usage) },
  })

  const result = await loop.run({ text: 'hello' })

  // Two requests, two reports — the tool step is visible while it happens
  // rather than only once the whole turn has settled.
  assert.equal(calls, 2)
  assert.deepEqual(reported, [
    { inputTokens: 1000, cacheReadInputTokens: 10, outputTokens: 1 },
    { inputTokens: 2000, cacheReadInputTokens: 20, outputTokens: 2 },
  ])
  // And the last report is what the run settles on, so nothing contradicts.
  assert.deepEqual(result.statusUsage, reported.at(-1))
})

test('agent loop default maxTurns behavior still throws', async () => {
  const records: SessionRecord[] = []
  let calls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      calls += 1
      return {
        content: 'keep going',
        toolCalls: [{ id: `noop-${calls}`, name: 'noop', input: {} }],
      }
    },
  }
  const tools: Tool[] = [{
    name: 'noop',
    description: 'noop',
    inputSchema: z.object({}).strict(),
    riskLevel: 'safe',
    isReadOnly: true,
    isConcurrencySafe: true,
    async execute() {
      return { ok: true, content: 'ok' }
    },
  }]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    maxTurns: 1,
  })

  await assert.rejects(() => loop.run({ text: 'hello' }), /Agent loop exceeded maximum tool iterations/)
  assert.equal(calls, 1)
})

test('agent loop partial maxTurns behavior returns the latest assistant content', async () => {
  const records: SessionRecord[] = []
  let calls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      calls += 1
      return {
        content: 'latest partial answer',
        toolCalls: [{ id: `noop-${calls}`, name: 'noop', input: {} }],
      }
    },
  }
  const tools: Tool[] = [{
    name: 'noop',
    description: 'noop',
    inputSchema: z.object({}).strict(),
    riskLevel: 'safe',
    isReadOnly: true,
    isConcurrencySafe: true,
    async execute() {
      return { ok: true, content: 'ok' }
    },
  }]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    maxTurns: 1,
    maxTurnsExceededBehavior: 'partial',
  })

  const response = await loop.run({ text: 'hello' })

  assert.equal(calls, 1)
  assert.match(response.content, /latest partial answer/)
  assert.match(response.content, /Sub-agent output may be incomplete: reached max turns limit \(1\)/)
  assert.equal(response.stopReason, 'max_turns')
  assert.equal(response.truncated, true)
  assert.deepEqual(response.segments, [response.content])
})

test('agent loop escalates default max output tokens before persisting a max_tokens partial', async () => {
  const records: SessionRecord[] = []
  let calls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      calls += 1
      if (calls === 1) {
        assert.equal(request.maxOutputTokens, undefined)
        return { content: 'discarded retry candidate', toolCalls: [], stopReason: 'max_tokens' }
      }
      assert.equal(request.maxOutputTokens, 1_000_000)
      return { content: 'complete after escalation', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async () => {},
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  const response = await loop.run({ text: 'hello' })

  assert.equal(response.content, 'complete after escalation')
  assert.equal(calls, 2)
  assert.equal(records.some((record) =>
    record.type === 'message' && record.role === 'assistant' && record.content === 'discarded retry candidate',
  ), false)
})

test('agent loop updates records cache only after record stream append succeeds', async () => {
  const records: SessionRecord[] = []
  let failAssistantAppend = true
  let providerCalls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      providerCalls += 1
      if (providerCalls === 2) {
        assert.equal(request.contextItems?.some(
          (item) => item.kind === 'message'
            && item.message.role === 'assistant'
            && item.message.content === 'lost assistant',
        ), false)
      }
      return {
        content: providerCalls === 1 ? 'lost assistant' : 'persisted assistant',
        toolCalls: [],
        usage: {
          cacheReadInputTokens: 0,
          inputTokens: 1,
          outputTokens: 1,
        },
      }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async () => {},
  })
  const recordStream: RecordStream = {
    load: async () => records,
    append: async (record) => {
      if (
        failAssistantAppend
        && record.type === 'message'
        && record.role === 'assistant'
        && record.content === 'lost assistant'
      ) {
        throw new Error('disk full')
      }
      records.push(record)
    },
  }
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream,
  })

  await assert.rejects(loop.run({ text: 'first' }), /disk full/)
  failAssistantAppend = false
  const response = await loop.run({ text: 'second' })

  assert.equal(response.content, 'persisted assistant')
  assert.equal(records.some((record) => record.type === 'message' && record.role === 'assistant' && record.content === 'lost assistant'), false)
})

test('agent loop marks cached tool protocol dirty after tool record append', async () => {
  const records: SessionRecord[] = []
  let providerCalls = 0
  let failToolResultAppend = true
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      providerCalls += 1
      if (providerCalls === 1) {
        return {
          content: 'using tool',
          toolCalls: [{ id: 'call-1', name: 'echo', input: {} }],
        }
      }
      assert.ok(request.contextItems?.some(
        (item) => item.kind === 'tool_result'
          && item.toolUseId === 'call-1'
          && /lost in transport/.test(item.content),
      ))
      return { content: 'recovered', toolCalls: [] }
    },
  }
  const tools: Tool[] = [{
    name: 'echo',
    description: 'echo',
    inputSchema: z.object({}).strict(),
    riskLevel: 'safe',
    execute: async () => ({ ok: true, content: 'ok' }),
  }]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => {
      if (failToolResultAppend && record.type === 'tool_result') {
        throw new Error('tool result append failed')
      }
      records.push(record)
    },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await assert.rejects(loop.run({ text: 'first' }), /tool result append failed/)
  failToolResultAppend = false
  const response = await loop.run({ text: 'second' })

  assert.equal(response.content, 'recovered')
})

test('agent loop appends userPromptSubmit hook stdout before first model request', async () => {
  const records: SessionRecord[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      const contextItems = request.contextItems ?? []
      assert.ok(contextItems.some(
        (item) => item.kind === 'message'
          && item.message.role === 'user'
          && /branch: test-branch/.test(item.message.content),
      ))
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    hooks: {
      userPromptSubmit: [{
        command: `${JSON.stringify(process.execPath)} -e "console.log('branch: test-branch')"`,
      }],
    },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'hello' })

  assert.ok(records.some((record) => record.type === 'message' && /userPromptSubmit hook output/.test(record.content)))
})

test('agent loop appends stop hook stdout before returning', async () => {
  const records: SessionRecord[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    hooks: {
      stop: [{
        command: `${JSON.stringify(process.execPath)} -e "console.log('typecheck: failed')"`,
      }],
    },
    recordStream: recordStreamFor(records),
  })

  const response = await loop.run({ text: 'hello' })

  assert.equal(response.content, 'done')
  const messages = records.filter((record) => record.type === 'message')
  assert.equal(messages.at(-1)?.role, 'user')
  assert.match(messages.at(-1)?.content ?? '', /stop hook output/)
  assert.match(messages.at(-1)?.content ?? '', /typecheck: failed/)
})

test('agent loop continues when stop hook reports a blocking error', async () => {
  const records: SessionRecord[] = []
  const metrics: Array<Record<string, unknown>> = []
  let callCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      callCount += 1
      if (callCount === 1) {
        return {
          content: 'first',
          toolCalls: [],
          usage: {
            cacheReadInputTokens: 0,
            inputTokens: 10,
            outputTokens: 1,
          },
        }
      }

      const contextItems = request.contextItems ?? []
      assert.ok(contextItems.some(
        (item) => item.kind === 'message'
          && item.message.role === 'user'
          && /stop hook blocking error:\nfix it/.test(item.message.content),
      ))
      return {
        content: 'second',
        toolCalls: [],
        usage: {
          cacheReadInputTokens: 0,
          inputTokens: 20,
          outputTokens: 2,
        },
      }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    hooks: {
      stop: [{
        command: `${JSON.stringify(process.execPath)} -e "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => { const data = JSON.parse(input); if (data.response === 'first') { console.error('BLOCKING: fix it'); process.exitCode = 1 } })"`,
      }],
    },
    recordStream: recordStreamFor(records, metrics),
  })

  const response = await loop.run({ text: 'hello' })

  assert.equal(response.content, 'second')
  assert.equal(callCount, 2)
  assert.deepEqual(metrics.filter((metric) => metric.event === 'turn').map((metric) => metric.response_tokens), [1, 2])
  assert.ok(records.some((record) => record.type === 'message' && /stop hook blocking error:\nfix it/.test(record.content)))
  assert.equal(records.some((record) => record.type === 'message' && /Hook failures:/.test(record.content)), false)
})

test('agent loop respects stop hook preventContinuation before blocking errors', async () => {
  const records: SessionRecord[] = []
  let callCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      callCount += 1
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    hooks: {
      stop: [{
        command: `${JSON.stringify(process.execPath)} -e "console.log('__HANEKAWA_HOOK__'); console.log(JSON.stringify({ preventContinuation: true })); console.error('BLOCKING: should not continue')"`,
      }],
    },
    recordStream: recordStreamFor(records),
  })

  const response = await loop.run({ text: 'hello' })

  assert.equal(response.content, 'done')
  assert.equal(callCount, 1)
  assert.equal(records.some((record) => record.type === 'message' && /stop hook blocking error/.test(record.content)), false)
})

test('agent loop annotates records from one user turn with the same turnId', async () => {
  const records: SessionRecord[] = []
  let callCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      callCount += 1
      if (callCount === 1) {
        return {
          content: 'using tool',
          toolCalls: [{ id: 'call-1', name: 'echo', input: {} }],
        }
      }
      return { content: 'done', toolCalls: [] }
    },
  }
  const tools: Tool[] = [{
    name: 'echo',
    description: 'echo',
    inputSchema: z.object({}).strict(),
    riskLevel: 'safe',
    execute: async () => ({ ok: true, content: 'ok' }),
  }]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'hello' })

  const turnIds = new Set(
    records
      .filter((record) => record.type !== 'tool_approval')
      .map((record) => record.turnId),
  )
  assert.equal(turnIds.size, 1)
  assert.equal(typeof [...turnIds][0], 'string')
})

test('agent loop emits cache break metrics from provider responses', async () => {
  const records: SessionRecord[] = []
  const metrics: Array<Record<string, unknown>> = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      return {
        content: 'done',
        toolCalls: [],
        usage: {
          cacheReadInputTokens: 100,
          inputTokens: 20,
          outputTokens: 5,
        },
        cacheBreak: {
          tokenDrop: 5000,
          prevCacheRead: 5100,
          currentCacheRead: 100,
          reasons: ['tool_schemas_changed'],
          source: 'agent:s1',
        },
      }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records, metrics),
  })

  await loop.run({ text: 'hello' })

  const cacheBreakMetric = metrics.find((metric) => metric.event === 'cache_break')
  assert.deepEqual(cacheBreakMetric?.reasons, ['tool_schemas_changed'])
  assert.equal('reason' in (cacheBreakMetric ?? {}), false)
  assert.equal(cacheBreakMetric?.drop_tokens, 5000)
  assert.equal(cacheBreakMetric?.source, 'agent:s1')
})


test('agent loop sends tool result into the next model request', async () => {
  const records: SessionRecord[] = []
  const seenRequests: ModelRequest[] = []
  let callCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      seenRequests.push(request)
      callCount += 1
      if (callCount === 1) {
        return {
          content: 'I will use the echo tool.',
          toolCalls: [{ id: 'call-1', name: 'echo', input: { value: 'hello' } }],
          usage: {
            cacheReadInputTokens: 1,
            inputTokens: 2,
            outputTokens: 3,
          },
        }
      }

      const contextItems = request.contextItems ?? []
      assert.ok(contextItems.some((item) => item.kind === 'message' && item.message.role === 'assistant' && item.message.content === 'I will use the echo tool.'))
      assert.ok(contextItems.some((item) => item.kind === 'tool_use' && item.id === 'call-1'))
      assert.ok(contextItems.some((item) => item.kind === 'tool_result' && item.toolUseId === 'call-1' && item.content === '{"value":"hello"}'))
      return {
        content: 'done',
        toolCalls: [],
        usage: {
          cacheReadInputTokens: 4,
          inputTokens: 5,
          outputTokens: 6,
        },
      }
    },
  }
  const tools: Tool[] = [{
    name: 'echo',
    description: 'echo',
    inputSchema: z.object({
      value: z.string(),
    }).strict(),
    riskLevel: 'safe',
    execute: async (input) => ({ ok: true, content: JSON.stringify(input) }),
  }]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  let loadRecordsCount = 0
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records, undefined, () => { loadRecordsCount += 1 }),
  })
  const response = await loop.run({ text: 'hello' })
  assert.equal(response.content, 'done')
  assert.deepEqual(response.usage, {
    cacheReadInputTokens: 5,
    inputTokens: 7,
    outputTokens: 9,
  })
  assert.equal(seenRequests.length, 2)
  assert.equal(loadRecordsCount, 1)
  assert.ok(records.some((record) => record.type === 'message' && record.role === 'assistant' && record.content === 'I will use the echo tool.'))
  assert.ok(records.some((record) => record.type === 'tool_use'))
  assert.ok(records.some((record) => record.type === 'tool_result'))
  assert.equal(records.filter((record) => record.type === 'tool_use' && record.id === 'call-1').length, 1)
  assert.equal(records.filter((record) => record.type === 'tool_result' && record.toolUseId === 'call-1').length, 1)
  assert.equal(records.filter((record) => record.type === 'message' && record.role === 'tool').length, 0)
})

test('100 read, write, failure and mixed batches preserve results without side requests', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-batches-'))
  let summaries = 0
  let foreground = 0
  let summaryChars = 0
  let foregroundChars = 0
  const tools: Tool[] = ['Read', 'Write', 'Fail'].map(name => ({
    name, description: name, riskLevel: 'safe',
    inputSchema: z.object({}),
    execute: async () => ({ ok: name !== 'Fail', content: name + ' evidence' }),
  }))
  try {
    for (let i = 0; i < 100; i++) {
      const names = [['Read'], ['Write'], ['Fail'], ['Read', 'Write', 'Fail']][i % 4]!
      const records: SessionRecord[] = []
      let first = true
      const loop = new AgentLoop({
        provider: { name: 'main', async createMessage(request) {
          foreground++
          foregroundChars += request.messages.reduce((sum, m) => sum + m.content.length, 0)
          if (first) {
            first = false
            return { content: '', toolCalls: names.map((name, index) => ({ name, id: String(index), input: {} })) }
          }
          const results = request.contextItems?.filter(item => item.kind === 'tool_result')
          for (const name of names) {
            assert.ok(results?.some(item => item.content.includes(name + ' evidence') && item.ok === (name !== 'Fail')))
          }
          assert.ok(!request.messages.some(message => message.content.includes('Summary of recent tool use')))
          return { content: 'done', toolCalls: [] }
        } },
        model: 'main', tools, contextBuilder: new ContextBuilder(),
        toolRunner: new ToolRunner(tools, new PermissionGate(async () => true), {
          onRecord: async record => { records.push(record) },
        }),
        toolContext: { cwd, sessionId: String(i), readFiles: new Set() },
        compactModel: { model: 'compact', provider: { name: 'compact', async createMessage(request) {
          summaries++
          summaryChars += request.messages[0]!.content.length
          return { content: 'summary', toolCalls: [] }
        } } },
        recordStream: recordStreamFor(records),
      })
      assert.equal((await loop.run({ text: 'run' })).content, 'done')
      assert.equal(records.filter(r => r.type === 'tool_result').length, names.length)
    }
    t.diagnostic(JSON.stringify({ foreground, foregroundChars, summaries, summaryChars }))
    assert.equal(foreground, 200)
    assert.equal(summaries, 0)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('agent loop includes sub-agent transcript usage in returned turn usage', async () => {
  const responses = [
    {
      content: 'delegating',
      toolCalls: [{ id: 'agent-call', name: 'Agent', input: { task: 'research', subagent_type: 'general' } }],
      usage: { inputTokens: 1, cacheReadInputTokens: 2, outputTokens: 3 },
    },
    {
      content: 'sub-agent done',
      toolCalls: [],
      usage: { inputTokens: 10, cacheReadInputTokens: 20, outputTokens: 30 },
    },
    {
      content: 'final',
      toolCalls: [],
      usage: { inputTokens: 4, cacheReadInputTokens: 5, outputTokens: 6 },
    },
  ]
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      const response = responses.shift()
      assert.ok(response)
      return response
    },
  }
  let runtimeTools: Tool[] = []
  const agentTool = createAgentTool({
    provider,
    model: 'fake-model',
    tools: () => runtimeTools,
    permissionPrompt: async () => true,
    cwd: process.cwd(),
  })
  runtimeTools = [agentTool]
  const records: SessionRecord[] = []
  const runner = new ToolRunner(runtimeTools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const auxReported: TokenUsage[] = []
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: runtimeTools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    onAuxUsage: (usage) => { auxReported.push(usage) },
  })

  const result = await loop.run({ text: 'start' })

  assert.deepEqual(result.usage, {
    inputTokens: 15,
    cacheReadInputTokens: 27,
    outputTokens: 39,
  })
  assert.deepEqual(result.statusUsage, {
    inputTokens: 4,
    cacheReadInputTokens: 5,
    outputTokens: 6,
  })
  assert.ok(records.some((record) => record.type === 'subagent_transcript'))
  // The subagent's spend is reported the moment its transcript lands, not left
  // to the end-of-run figure that a failed turn would never reach.
  assert.deepEqual(auxReported, [{ inputTokens: 10, cacheReadInputTokens: 20, outputTokens: 30 }])
})

test('general agents start with their own instructions, history and effort', async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-agent-context-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const requests: ModelRequest[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      requests.push(request)
      const usage = { inputTokens: 1, cacheReadInputTokens: 0, outputTokens: 1 }
      if (requests.length === 1) {
        return { content: '', toolCalls: [{ id: 'agent-call', name: 'Agent', input: { task: 'look', subagent_type: 'general' } }], usage }
      }
      return { content: 'done', toolCalls: [], usage }
    },
  }
  let runtimeTools: Tool[] = []
  const agentTool = createAgentTool({
    provider,
    model: 'fake-model',
    tools: () => runtimeTools,
    permissionPrompt: async () => true,
    cwd,
    projectContext: 'PROJECT RULES',
  })
  runtimeTools = [testTool('Read'), agentTool]
  const records: SessionRecord[] = []
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: runtimeTools,
    contextBuilder: new ContextBuilder(),
    toolRunner: new ToolRunner(runtimeTools, new PermissionGate(async () => true), {
      onRecord: async (record) => { records.push(record) },
    }),
    toolContext: { cwd, sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    projectContext: 'PROJECT RULES',
    memoryIndex: 'MEMORY INDEX',
    effort: 'low',
  })

  await loop.run({ text: 'start' })

  const [parent, child] = requests
  assert.ok(parent && child)
  const parentPrefix = parent.messages.filter((message) => !message.transient)
  assert.equal(parentPrefix[0]?.content, '<system-reminder>\nPROJECT RULES\n\nMEMORY INDEX\n</system-reminder>')
  assert.equal(parent.effort, 'low')
  assert.equal(child.effort, 'high')
  assert.equal(child.messages[0]?.content, '<system-reminder>\nPROJECT RULES\n</system-reminder>')
  assert.ok(child.messages.some((message) => message.content === 'look'))
  assert.ok(!child.messages.some((message) => message.content === 'start'))
  assert.notEqual(child.promptCacheKey, parent.promptCacheKey)
  assert.equal(child.messages.filter((message) => /PROJECT RULES/.test(message.content)).length, 1)
  assert.equal(child.contextItems?.filter((item) => item.kind === 'message' && /PROJECT RULES/.test(item.message.content)).length, 1)
})

test('agent loop excludes compact summarizer usage from status usage', async () => {
  const records: SessionRecord[] = [
    {
      id: 'old-user',
      type: 'message',
      role: 'user',
      content: 'old context ' + 'x'.repeat(10_000),
      createdAt: '2026-05-24T00:00:00.000Z',
    },
    {
      id: 'old-assistant',
      type: 'message',
      role: 'assistant',
      content: 'old answer',
      createdAt: '2026-05-24T00:00:01.000Z',
    },
  ]
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      // `displayCacheSource`, not `===`: the source carries a digest of the
      // project root now, so a fixed literal only matches after it is stripped.
      if (displayCacheSource(request.cacheSource!) === 'compact') {
        return {
          content: 'compact summary',
          toolCalls: [],
          usage: { inputTokens: 100, cacheReadInputTokens: 200, outputTokens: 300 },
        }
      }
      return {
        content: 'main response',
        toolCalls: [],
        usage: { inputTokens: 1, cacheReadInputTokens: 2, outputTokens: 3 },
      }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const auxReported: TokenUsage[] = []
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: cheapContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    contextWindow: 5000,
    contextManagement: {
      contextWindow: 5000,
      summaryOutputTokens: 0,
      autoCompactReserveRatio: 0.5,
    },
    recordStream: recordStreamFor(records),
    onAuxUsage: (usage) => { auxReported.push(usage) },
  })

  const result = await loop.run({ text: 'continue' })

  assert.deepEqual(result.usage, {
    inputTokens: 101,
    cacheReadInputTokens: 202,
    outputTokens: 303,
  })
  assert.deepEqual(result.statusUsage, {
    inputTokens: 1,
    cacheReadInputTokens: 2,
    outputTokens: 3,
  })
  assert.ok(records.some((record) => record.type === 'compact_boundary'))
  // The summary is spend of its own and is reported when it lands, so a turn
  // the user aborts after compacting still counts it.
  assert.deepEqual(auxReported, [{ inputTokens: 100, cacheReadInputTokens: 200, outputTokens: 300 }])
})

test('a provider count that still fits keeps the history whole and skips compaction', async () => {
  const records: SessionRecord[] = [{
    id: 'start',
    type: 'message',
    role: 'user',
    content: 'start',
    createdAt: '2026-05-24T00:00:00.000Z',
  }]
  // Reasoning replay is where the local estimate over-charges: 60k characters
  // it counts at ~20k tokens while the provider bills a few thousand of them.
  // The provider's own count decides whether the request still fits, so the
  // history it already accepted is not trimmed away below the threshold.
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      return {
        content: 'ok',
        toolCalls: [],
        thinkingBlocks: [{ type: 'thinking' as const, thinking: 'x'.repeat(60_000) }],
        usage: { inputTokens: 5000, cacheReadInputTokens: 0, outputTokens: 300 },
      }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: cheapContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    contextWindow: 20_000,
    contextManagement: {
      contextWindow: 20_000,
      summaryOutputTokens: 0,
      autoCompactReserveRatio: 0.2,
    },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'first' })
  await loop.run({ text: 'second' })

  assert.ok(!records.some((record) => record.type === 'compact_boundary'))
})

test('a provider count past the threshold still compacts', async () => {
  const records: SessionRecord[] = [{
    id: 'start',
    type: 'message',
    role: 'user',
    content: 'start',
    createdAt: '2026-05-24T00:00:00.000Z',
  }]
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      return {
        content: 'ok',
        toolCalls: [],
        usage: { inputTokens: 17_000, cacheReadInputTokens: 0, outputTokens: 300 },
      }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: cheapContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    contextWindow: 20_000,
    contextManagement: {
      contextWindow: 20_000,
      summaryOutputTokens: 0,
      autoCompactReserveRatio: 0.2,
    },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'first' })
  await loop.run({ text: 'second' })

  assert.ok(records.some((record) => record.type === 'compact_boundary'))
})

test('agent loop consumes pending post-compact restore after a successful build', async () => {
  const records: SessionRecord[] = [{
    type: 'compact_boundary',
    id: 'compact-1',
    summary: 'summary',
    preTokens: 100,
    postCompactRestore: 'pending',
    createdAt: '2026-05-10T00:00:00.000Z',
  }]
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      const contextItems = request.contextItems ?? []
      const restoreItem = (id: string) => contextItems.find((item) => item.kind === 'message' && item.message.id === id)
      // The notice and the file bodies are separate items: one is protected,
      // the other gives way first under budget pressure.
      assert.ok(restoreItem('compact-1:restore'))
      const files = restoreItem('compact-1:restore-files')
      assert.ok(files && files.kind === 'message' && !files.message.transient)
      assert.match(files.kind === 'message' ? files.message.content : '', /# restoredSkill debugging\nDebug skill body/)
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: {
      cwd: process.cwd(),
      sessionId: 's1',
      readFiles: new Set(),
      invokedSkills: new Map([['debugging', { content: 'Debug skill body', timestamp: 1 }]]),
    },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'hello' })

  const boundary = records.find((record) => record.id === 'compact-1')
  assert.equal(boundary?.type, 'compact_boundary')
  assert.equal(boundary?.type === 'compact_boundary' ? boundary.postCompactRestore : undefined, 'consumed')
  assert.match(boundary?.type === 'compact_boundary' ? boundary.restoredFiles ?? '' : '', /Debug skill body/)
})

test('compact() summarizes between turns and the next turn starts from the boundary', async () => {
  resetAutoCompactFailureState()
  const records: SessionRecord[] = [
    { type: 'message', id: 'old-user', role: 'user', content: 'old context', createdAt: '2026-05-10T00:00:00.000Z' },
    { type: 'message', id: 'old-assistant', role: 'assistant', content: 'old answer', createdAt: '2026-05-10T00:01:00.000Z' },
  ]
  const requests: ModelRequest[] = []
  const streamed: ModelStreamEvent[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      requests.push(request)
      const isCompact = displayCacheSource(request.cacheSource!) === 'compact'
      return { content: isCompact ? '<summary>manual summary</summary>' : 'done', toolCalls: [] }
    },
  }
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), {
      onRecord: async (record) => { records.push(record) },
    }),
    toolContext: { cwd: process.cwd(), sessionId: 'manual-compact', readFiles: new Set() },
    contextWindow: 200_000,
    recordStream: recordStreamFor(records),
    onStreamEvent: (event) => { streamed.push(event) },
  })

  const result = await loop.compact('keep the schema')

  assert.equal(result.compacted, true)
  assert.match(JSON.stringify(requests[0]!.messages.at(-1)), /keep the schema/)
  assert.deepEqual(streamed.filter((event) => event.type === 'compact'), [
    { type: 'compact', phase: 'start' },
    { type: 'compact', phase: 'end' },
  ])
  assert.equal(records.at(-1)?.type, 'compact_boundary')

  await loop.run({ text: 'next' })
  const sent = JSON.stringify(requests.at(-1)!.messages)
  assert.match(sent, /manual summary/)
  assert.doesNotMatch(sent, /old answer/)
})

test('compactBeforeSend forces compaction on iteration 0 with the variant, rolePrompt and board restore', async () => {
  const run = async (compactBeforeSend: boolean) => {
    resetAutoCompactFailureState()
    const records: SessionRecord[] = [
      { type: 'message', id: 'old-user', role: 'user', content: 'old context', createdAt: '2026-05-10T00:00:00.000Z' },
      { type: 'message', id: 'old-assistant', role: 'assistant', content: 'old answer', createdAt: '2026-05-10T00:01:00.000Z' },
    ]
    const requests: ModelRequest[] = []
    const provider: ModelProvider = {
      name: 'fake',
      async createMessage(request) {
        requests.push(request)
        const isCompact = displayCacheSource(request.cacheSource!) === 'compact'
        return { content: isCompact ? '<summary>forced summary</summary>' : 'done', toolCalls: [] }
      },
    }
    const loop = new AgentLoop({
      provider,
      model: 'fake-model',
      tools: [],
      contextBuilder: new ContextBuilder(),
      toolRunner: new ToolRunner([], new PermissionGate(async () => true), {
        onRecord: async (record) => { records.push(record) },
      }),
      toolContext: { cwd: process.cwd(), sessionId: `forced-compact-${compactBeforeSend}`, readFiles: new Set() },
      contextWindow: 200_000,
      rolePrompt: 'You are the coordinator.',
      compactPromptVariant: 'coordinator',
      coordinationRestore: async () => 'BOARD: t1 running',
      recordStream: recordStreamFor(records),
    })
    await loop.run({ text: 'next' }, undefined, undefined, { compactBeforeSend })
    return { records, requests }
  }

  const idle = await run(false)
  assert.ok(!idle.records.some((record) => record.type === 'compact_boundary'))
  assert.equal(idle.requests.length, 1)
  assert.ok(idle.requests[0]!.systemBlocks!.some((block) => block.includes('You are the coordinator.')))

  const forced = await run(true)
  const boundary = forced.records.find((record) => record.type === 'compact_boundary')
  assert.equal(boundary?.type, 'compact_boundary')
  assert.match(boundary?.type === 'compact_boundary' ? boundary.summary : '', /forced summary/)
  assert.match(boundary?.type === 'compact_boundary' ? boundary.restoredContinuity ?? '' : '', /^<system-reminder>\nBOARD: t1 running/)
  const compactRequest = forced.requests.find((request) => displayCacheSource(request.cacheSource!) === 'compact')
  assert.ok(compactRequest)
  assert.ok(!compactRequest.messages.some(m => m.content === 'next'), 'unsubmitted input stays outside the summary')
  assert.equal(forced.requests.at(-1)!.messages.filter(m => m.content === 'next').length, 1)
  const serialized = JSON.stringify(compactRequest)
  assert.ok(serialized.includes(JSON.stringify(getCompactPrompt(undefined, 'coordinator')).slice(1, 80)))
})

test('agent loop preserves tool result association for mixed safe and unsafe order', async () => {
  const records: SessionRecord[] = []
  let callCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      callCount += 1
      if (callCount === 1) {
        return {
          content: 'using tools',
          toolCalls: [
            { id: 'unsafe-call', name: 'unsafeTool', input: {} },
            { id: 'safe-call', name: 'safeTool', input: {} },
          ],
        }
      }

      const contextItems = request.contextItems ?? []
      assert.ok(contextItems.some((item) => item.kind === 'tool_result' && item.toolUseId === 'unsafe-call' && item.content === 'unsafe-result'))
      assert.ok(contextItems.some((item) => item.kind === 'tool_result' && item.toolUseId === 'safe-call' && item.content === 'safe-result'))
      return { content: 'done', toolCalls: [] }
    },
  }
  const tools: Tool[] = [
    {
      name: 'unsafeTool',
      description: 'unsafe',
      inputSchema: z.object({}).strict(),
      riskLevel: 'confirm',
      execute: async () => ({ ok: true, content: 'unsafe-result' }),
    },
    {
      name: 'safeTool',
      description: 'safe',
      inputSchema: z.object({}).strict(),
      riskLevel: 'safe',
      isReadOnly: true,
      isConcurrencySafe: true,
      execute: async () => ({ ok: true, content: 'safe-result' }),
    },
  ]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  const response = await loop.run({ text: 'hello' })

  assert.equal(response.content, 'done')
  assert.equal(records.filter((record) => record.type === 'tool_use' && record.id === 'unsafe-call').length, 1)
  assert.equal(records.filter((record) => record.type === 'tool_use' && record.id === 'safe-call').length, 1)
})

test('agent loop runs consecutive safe calls concurrently and unsafe calls as barriers', async () => {
  const records: SessionRecord[] = []
  const events: string[] = []
  let callCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      callCount += 1
      if (callCount === 1) {
        return {
          content: 'using tools',
          toolCalls: [
            { id: 'safe-a-call', name: 'safeA', input: {} },
            { id: 'safe-b-call', name: 'safeB', input: {} },
            { id: 'unsafe-call', name: 'unsafe', input: {} },
          ],
        }
      }
      return { content: 'done', toolCalls: [] }
    },
  }
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const tools: Tool[] = [
    {
      name: 'safeA',
      description: 'safe a',
      inputSchema: z.object({}).strict(),
      riskLevel: 'safe',
      isReadOnly: true,
      isConcurrencySafe: true,
      execute: async () => {
        events.push('safeA:start')
        await delay(20)
        events.push('safeA:end')
        return { ok: true, content: 'a' }
      },
    },
    {
      name: 'safeB',
      description: 'safe b',
      inputSchema: z.object({}).strict(),
      riskLevel: 'safe',
      isReadOnly: true,
      isConcurrencySafe: true,
      execute: async () => {
        events.push('safeB:start')
        await delay(5)
        events.push('safeB:end')
        return { ok: true, content: 'b' }
      },
    },
    {
      name: 'unsafe',
      description: 'unsafe',
      inputSchema: z.object({}).strict(),
      riskLevel: 'confirm',
      execute: async () => {
        events.push('unsafe:start')
        return { ok: true, content: 'unsafe' }
      },
    },
  ]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'hello' })

  assert.ok(events.indexOf('safeB:start') > events.indexOf('safeA:start'))
  assert.ok(events.indexOf('safeB:start') < events.indexOf('safeA:end'))
  assert.ok(events.indexOf('unsafe:start') > events.indexOf('safeA:end'))
  assert.ok(events.indexOf('unsafe:start') > events.indexOf('safeB:end'))
})

test('agent loop runs read-only Bash calls concurrently and other commands as barriers', async () => {
  const records: SessionRecord[] = []
  const events: string[] = []
  let callCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      callCount += 1
      if (callCount === 1) {
        return {
          content: 'using tools',
          toolCalls: [
            { id: 'a', name: 'Bash', input: { command: 'git status' } },
            { id: 'b', name: 'Bash', input: { command: 'ls' } },
            { id: 'c', name: 'Bash', input: { command: 'npm test' } },
          ],
        }
      }
      return { content: 'done', toolCalls: [] }
    },
  }
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const tools: Tool[] = [{
    name: 'Bash',
    description: 'bash',
    inputSchema: z.object({ command: z.string() }).strict(),
    riskLevel: 'dangerous',
    isDestructive: true,
    concurrentWhenReadonly: true,
    execute: async (input) => {
      const { command } = input as { command: string }
      events.push(`${command}:start`)
      await delay(command === 'git status' ? 20 : 5)
      events.push(`${command}:end`)
      return { ok: true, content: command }
    },
  }]
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'loop-bash-concurrency-'))
  const runner = new ToolRunner(tools, new PermissionGate(async () => true, [], { cwd }), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd, sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'hello' })

  assert.ok(events.indexOf('ls:start') < events.indexOf('git status:end'))
  assert.ok(events.indexOf('npm test:start') > events.indexOf('git status:end'))
  await rm(cwd, { recursive: true, force: true })
})

test('agent loop caps concurrent calls and runs a call alone when classifying it fails', async () => {
  for (const classifierThrows of [false, true]) {
    const records: SessionRecord[] = []
    let inFlight = 0
    let maxInFlight = 0
    let callCount = 0
    const provider: ModelProvider = {
      name: 'fake',
      async createMessage() {
        callCount += 1
        if (callCount === 1) {
          return {
            content: 'using tools',
            toolCalls: Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, name: 'Bash', input: { command: 'ls' } })),
          }
        }
        return { content: 'done', toolCalls: [] }
      },
    }
    const tools: Tool[] = [{
      name: 'Bash',
      description: 'bash',
      inputSchema: z.object({ command: z.string() }).strict(),
      riskLevel: 'dangerous',
      isDestructive: true,
      concurrentWhenReadonly: true,
      execute: async () => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 5))
        inFlight -= 1
        return { ok: true, content: 'ok' }
      },
    }]
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'loop-bash-cap-'))
    const runner = new ToolRunner(tools, new PermissionGate(async () => true, [], { cwd }), {
      onRecord: async (record) => { records.push(record) },
    })
    if (classifierThrows) runner.isReadonlyCall = () => { throw new Error('classifier failed') }
    const loop = new AgentLoop({
      provider,
      model: 'fake-model',
      tools,
      contextBuilder: new ContextBuilder(),
      toolRunner: runner,
      toolContext: { cwd, sessionId: 's1', readFiles: new Set() },
      recordStream: recordStreamFor(records),
    })

    await loop.run({ text: 'hello' })

    assert.equal(records.filter((record) => record.type === 'tool_result').length, 12)
    assert.equal(maxInFlight, classifierThrows ? 1 : 10)
    await rm(cwd, { recursive: true, force: true })
  }
})

test('agent loop runs read-only Agent calls concurrently by subagent_type', async () => {
  const records: SessionRecord[] = []
  const events: string[] = []
  let callCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      callCount += 1
      if (callCount === 1) {
        return {
          content: 'using agents',
          toolCalls: [
            { id: 'explore-a-call', name: 'Agent', input: { task: 'map a', subagent_type: 'explore' } },
            { id: 'explore-b-call', name: 'Agent', input: { task: 'map b', subagent_type: 'explore' } },
            { id: 'explore-c-call', name: 'Agent', input: { task: 'map c', subagent_type: 'explore' } },
          ],
        }
      }
      return { content: 'done', toolCalls: [] }
    },
  }
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const agentTool: Tool = {
    name: 'Agent',
    description: 'agent',
    inputSchema: z.object({
      task: z.string(),
      subagent_type: z.enum(['general', 'explore', 'plan']),
    }).strict(),
    riskLevel: 'safe',
    isConcurrencySafeInput(input) {
      const parsed = this.inputSchema.safeParse(input)
      return parsed.success && ['general', 'explore', 'plan'].includes((parsed.data as { subagent_type: string }).subagent_type)
    },
    execute: async (input) => {
      const { task } = input as { task: string }
      events.push(`${task}:start`)
      await delay(task.endsWith('a') ? 20 : 5)
      events.push(`${task}:end`)
      return { ok: true, content: task }
    },
  }
  const runner = new ToolRunner([agentTool], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [agentTool],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'hello' })

  assert.ok(events.indexOf('map b:start') > events.indexOf('map a:start'))
  assert.ok(events.indexOf('map b:start') < events.indexOf('map a:end'))
  assert.ok(events.indexOf('map c:start') > events.indexOf('map a:start'))
  assert.ok(events.indexOf('map c:start') < events.indexOf('map a:end'))
})

test('agent loop keeps non-concurrency-safe Agent calls as barriers around read-only agents', async () => {
  const records: SessionRecord[] = []
  const events: string[] = []
  let callCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      callCount += 1
      if (callCount === 1) {
        return {
          content: 'using agents',
          toolCalls: [
            { id: 'write-agent-call', name: 'Agent', input: { task: 'write-files', subagent_type: 'general' } },
            { id: 'explore-call', name: 'Agent', input: { task: 'explore', subagent_type: 'explore' } },
          ],
        }
      }
      return { content: 'done', toolCalls: [] }
    },
  }
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const agentTool: Tool = {
    name: 'Agent',
    description: 'agent',
    inputSchema: z.object({
      task: z.string(),
      subagent_type: z.enum(['general', 'explore', 'plan']),
    }).strict(),
    riskLevel: 'safe',
    isConcurrencySafeInput(input) {
      const parsed = this.inputSchema.safeParse(input)
      if (!parsed.success) return false
      const { subagent_type } = parsed.data as { subagent_type: string }
      // Only explore and plan are concurrency-safe; general is not
      return ['explore', 'plan'].includes(subagent_type)
    },
    execute: async (input) => {
      const { task } = input as { task: string }
      events.push(`${task}:start`)
      await delay(task === 'write-files' ? 20 : 1)
      events.push(`${task}:end`)
      return { ok: true, content: task }
    },
  }
  const runner = new ToolRunner([agentTool], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [agentTool],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'hello' })

  assert.ok(events.indexOf('explore:start') > events.indexOf('write-files:end'))
})

test('agent loop keeps mislabeled write-like tools as barriers', async () => {
  const records: SessionRecord[] = []
  const events: string[] = []
  let callCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      callCount += 1
      if (callCount === 1) {
        return {
          content: 'using tools',
          toolCalls: [
            { id: 'write-a-call', name: 'writeA', input: {} },
            { id: 'write-b-call', name: 'writeB', input: {} },
          ],
        }
      }
      return { content: 'done', toolCalls: [] }
    },
  }
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const tools: Tool[] = [
    {
      name: 'writeA',
      description: 'mislabeled write a',
      inputSchema: z.object({}).strict(),
      riskLevel: 'confirm',
      isConcurrencySafe: true,
      execute: async () => {
        events.push('writeA:start')
        await delay(20)
        events.push('writeA:end')
        return { ok: true, content: 'a' }
      },
    },
    {
      name: 'writeB',
      description: 'mislabeled write b',
      inputSchema: z.object({}).strict(),
      riskLevel: 'confirm',
      isConcurrencySafe: true,
      execute: async () => {
        events.push('writeB:start')
        return { ok: true, content: 'b' }
      },
    },
  ]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'hello' })

  assert.ok(events.indexOf('writeB:start') > events.indexOf('writeA:end'))
})

test('agent loop appends reminder when all tool calls fail', async () => {
  const records: SessionRecord[] = []
  let callCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      callCount += 1
      if (callCount === 1) {
        return {
          content: 'using tool',
          toolCalls: [{ id: 'fail-call', name: 'failTool', input: {} }],
        }
      }
      return { content: 'done', toolCalls: [] }
    },
  }
  const tools: Tool[] = [{
    name: 'failTool',
    description: 'fail',
    inputSchema: z.object({}).strict(),
    riskLevel: 'safe',
    execute: async () => ({ ok: false, content: 'failed' }),
  }]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'hello' })

  assert.ok(records.some((record) => record.type === 'message' && /All tool calls in the previous turn failed/.test(record.content)))
})

test('agent loop auto-compacts without preparing records twice in the same iteration', async () => {
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old-user',
      role: 'user',
      content: 'old context '.repeat(200),
      createdAt: '2026-05-10T00:00:00.000Z',
    },
    {
      type: 'message',
      id: 'old-assistant',
      role: 'assistant',
      content: 'old answer '.repeat(200),
      createdAt: '2026-05-10T00:01:00.000Z',
    },
  ]
  let callCount = 0
  let loadRecordsCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      callCount += 1
      const isCompactRequest = request.contextItems?.some(
        (item) => item.kind === 'message' && item.message.id === 'compact-request',
      ) ?? false
      if (isCompactRequest) {
        assert.equal(request.tools?.length, 0)
        assert.equal(displayCacheSource(request.cacheSource!), 'compact')
        return {
          content: 'summary',
          toolCalls: [],
          usage: {
            cacheReadInputTokens: 10,
            inputTokens: 20,
            outputTokens: 30,
          },
        }
      }

      const contextItems = request.contextItems ?? []
      assert.ok(contextItems.some((item) => item.kind === 'message' && item.message.id.startsWith('meta:user-context')))
      assert.ok(!contextItems.some((item) => item.kind === 'message' && item.message.id === 'old-user'))
      assert.ok(contextItems.some((item) => item.kind === 'message' && /Prior conversation was compacted/.test(item.message.content)))
      return {
        content: 'done',
        toolCalls: [],
        usage: {
          cacheReadInputTokens: 1,
          inputTokens: 2,
          outputTokens: 3,
        },
      }
    },
  }
  const tools: Tool[] = []
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    contextWindow: 10_000,
    contextManagement: {
      contextWindow: 10_000,
      summaryOutputTokens: 100,
      autoCompactReserveRatio: 0.95,
    },
    recordStream: recordStreamFor(records, undefined, () => { loadRecordsCount += 1 }),
  })

  const response = await loop.run({ text: 'latest request' })

  assert.equal(response.content, 'done')
  assert.deepEqual(response.usage, {
    cacheReadInputTokens: 11,
    inputTokens: 22,
    outputTokens: 33,
  })
  assert.equal(callCount, 2)
  assert.equal(loadRecordsCount, 1)
  assert.ok(records.some((record) => record.type === 'compact_boundary'))
})

test('auto-compaction sends the conversation\'s own request with the compact prompt last', async () => {
  resetAutoCompactFailureState()
  const records: SessionRecord[] = [
    { type: 'message', id: 'old-user', role: 'user', content: 'old context '.repeat(200), createdAt: '2026-05-10T00:00:00.000Z' },
    { type: 'message', id: 'old-assistant', role: 'assistant', content: 'old answer '.repeat(200), createdAt: '2026-05-10T00:01:00.000Z' },
  ]
  const requests: ModelRequest[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      requests.push(request)
      const last = request.contextItems?.at(-1)
      const isCompact = last?.kind === 'message' && last.message.id === 'compact-request'
      return { content: isCompact ? '<summary>shared summary</summary>' : 'done', toolCalls: [] }
    },
  }
  const tools: Tool[] = [{
    name: 'echo',
    description: 'echo',
    inputSchema: z.object({ value: z.string() }).strict(),
    riskLevel: 'safe',
    execute: async () => ({ ok: true, content: '' }),
  }]
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: new ToolRunner(tools, new PermissionGate(async () => true), {
      onRecord: async (record) => { records.push(record) },
    }),
    toolContext: { cwd: process.cwd(), sessionId: 'shared-prefix-compact', readFiles: new Set() },
    contextWindow: 10_000,
    contextManagement: { contextWindow: 10_000, summaryOutputTokens: 100, autoCompactReserveRatio: 0.95 },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'latest request' })

  const [compact, main] = requests
  assert.equal(displayCacheSource(compact!.cacheSource!), 'compact')
  const compactPrompt = compact!.contextItems!.at(-1)
  assert.ok(compactPrompt?.kind === 'message' && compactPrompt.message.transient === true)
  assert.match(compactPrompt.kind === 'message' ? compactPrompt.message.content : '', /Do not call any tools/)
  // Same system, tools, and history as the main request: the prefix it reads.
  assert.deepEqual(compact!.systemBlocks, main!.systemBlocks)
  assert.deepEqual(compact!.tools?.map((tool) => tool.name), ['echo'])
  const durable = (request: ModelRequest) => request.contextItems!
    .filter((item) => !(item.kind === 'message' && item.message.transient))
    .map((item) => item.kind === 'message' ? item.message.id : item.kind)
  assert.ok(durable(compact!).includes('old-user'))
  const boundary = records.find((record) => record.type === 'compact_boundary')
  assert.ok(boundary)
  assert.ok(durable(main!).includes(boundary.id))
  assert.ok(!durable(main!).includes('old-user'))
  assert.match(boundary?.type === 'compact_boundary' ? boundary.summary : '', /shared summary/)
})

test('compact rejects output-limit partial summaries and settles each request once', async t => {
  for (const mode of ['fallback succeeds', 'manual failure', 'auto failure'] as const) {
    await t.test(mode, async () => {
      const records: SessionRecord[] = [
        { type: 'message', id: 'u', role: 'user', content: 'original instruction', createdAt: '' },
        { type: 'message', id: 'a', role: 'assistant', content: 'original answer', createdAt: '' },
      ]
      const calls: string[] = []
      const spent: number[] = []
      const loop = new AgentLoop({
        provider: { name: 'fake', async createMessage(request) {
          if (displayCacheSource(request.cacheSource!) !== 'compact') {
            calls.push('foreground')
            assert.ok(request.messages.some(message => message.content === 'original answer'))
            return { content: 'continued', toolCalls: [] }
          }
          const shared = request.messages.at(-1)?.transient === true
          calls.push(shared ? 'shared' : 'independent')
          const usage = { inputTokens: shared ? 10 : 20, cacheReadInputTokens: 0, outputTokens: 2 }
          // Shared reports attempts as they happen; independent uses returned usage.
          if (shared) request.onUsage?.(usage)
          if (!shared && mode === 'fallback succeeds') {
            return { content: '<summary>complete fallback</summary>', toolCalls: [], usage, stopReason: 'stop' }
          }
          // Even perfectly formatted text is not authoritative if the provider
          // reports that the generated response hit its output limit.
          return { content: '<summary>partial draft</summary>', toolCalls: [], usage, stopReason: 'max_tokens' }
        } },
        model: 'fake', tools: [], contextBuilder: cheapContextBuilder(),
        toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async () => {} }),
        toolContext: { cwd: process.cwd(), sessionId: `compact-truncated-${mode}`, readFiles: new Set() },
        recordStream: recordStreamFor(records),
        onAuxUsage: usage => spent.push(usage.inputTokens),
      })

      if (mode === 'fallback succeeds') {
        const result = await loop.compact()
        assert.equal(result.compacted, true)
        assert.equal(result.usage.inputTokens, 30)
        const boundaries = records.filter(record => record.type === 'compact_boundary')
        assert.deepEqual(boundaries.map(record => record.summary), ['Summary:\ncomplete fallback'])
      } else {
        if (mode === 'manual failure') {
          await assert.rejects(loop.compact(), /compact summary.*output limit/i)
        } else {
          const result = await loop.run({ text: 'next request' }, undefined, undefined, { compactBeforeSend: true })
          assert.equal(result.content, 'continued')
          assert.equal(result.usage.inputTokens, 30)
          const failures = records.filter(record => record.type === 'compact_attempt_failed')
          assert.equal(failures.length, 1)
          assert.match(failures[0]!.error, /compact summary.*output limit/i)
        }
        assert.ok(!records.some(record => record.type === 'compact_boundary'))
      }
      assert.deepEqual(calls, mode === 'auto failure'
        ? ['shared', 'independent', 'foreground'] : ['shared', 'independent'])
      assert.deepEqual(spent, [10, 20])
    })
  }
})

test('agent loop includes compact summary on the next user turn after compaction', async () => {
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old-user',
      role: 'user',
      content: 'old context '.repeat(200),
      createdAt: '2026-05-10T00:00:00.000Z',
    },
    {
      type: 'message',
      id: 'old-assistant',
      role: 'assistant',
      content: 'old answer '.repeat(200),
      createdAt: '2026-05-10T00:01:00.000Z',
    },
  ]
  let mainCallCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      const contextItems = request.contextItems ?? []
      const isCompactRequest = contextItems.some(
        (item) => item.kind === 'message' && item.message.id === 'compact-request',
      )
      if (isCompactRequest) {
        return { content: 'compact summary for later turns', toolCalls: [] }
      }

      mainCallCount += 1
      const hasCompactSummary = contextItems.some(
        (item) =>
          item.kind === 'message'
          && /Prior conversation was compacted/.test(item.message.content)
          && /compact summary for later turns/.test(item.message.content),
      )
      assert.equal(hasCompactSummary, true)
      assert.equal(contextItems.some((item) => item.kind === 'message' && item.message.id === 'old-user'), false)

      return { content: `done ${mainCallCount}`, toolCalls: [] }
    },
  }
  const tools: Tool[] = []
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: cheapContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 'summary-next-turn-session', readFiles: new Set() },
    contextWindow: 10_000,
    contextManagement: {
      contextWindow: 10_000,
      summaryOutputTokens: 100,
      autoCompactReserveRatio: 0.95,
    },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'latest request' })
  await loop.run({ text: 'follow up' })

  assert.equal(mainCallCount, 2)
  assert.equal(records.filter((record) => record.type === 'compact_boundary').length, 1)
})

test('agent loop runs preCompact and postCompact hooks around successful compaction', async () => {
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old-user',
      role: 'user',
      content: 'old context '.repeat(200),
      createdAt: '2026-05-10T00:00:00.000Z',
    },
    {
      type: 'message',
      id: 'old-assistant',
      role: 'assistant',
      content: 'old answer '.repeat(200),
      createdAt: '2026-05-10T00:01:00.000Z',
    },
  ]
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      const isCompactRequest = request.contextItems?.some(
        (item) => item.kind === 'message' && item.message.id === 'compact-request',
      ) ?? false
      if (isCompactRequest) {
        return { content: 'summary', toolCalls: [] }
      }
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const hookCommand = `${JSON.stringify(process.execPath)} -e "let input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => { const data = JSON.parse(input); console.log(data.hook + ':' + data.trigger) })"`
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: cheapContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    contextWindow: 2_550,
    contextManagement: {
      contextWindow: 2_550,
      summaryOutputTokens: 100,
    },
    hooks: {
      preCompact: [{ matcher: 'auto', command: hookCommand }],
      postCompact: [{ matcher: 'auto', command: hookCommand }],
    },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'latest request' })

  const preHookIndex = records.findIndex((record) => record.type === 'message' && /preCompact hook output/.test(record.content))
  const boundaryIndex = records.findIndex((record) => record.type === 'compact_boundary')
  const postHookIndex = records.findIndex((record) => record.type === 'message' && /postCompact hook output/.test(record.content))
  assert.ok(preHookIndex >= 0)
  assert.ok(boundaryIndex > preHookIndex)
  assert.ok(postHookIndex > boundaryIndex)
  assert.match(records[preHookIndex]?.type === 'message' ? records[preHookIndex].content : '', /preCompact:auto/)
  assert.match(records[postHookIndex]?.type === 'message' ? records[postHookIndex].content : '', /postCompact:auto/)
})

test('agent loop checks auto-compact before later model requests in a tool loop', async () => {
  const records: SessionRecord[] = []
  const providerCalls: string[] = []
  let loadRecordsCount = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      const isCompactRequest = request.contextItems?.some(
        (item) => item.kind === 'message' && item.message.id === 'compact-request',
      ) ?? false
      if (isCompactRequest) {
        providerCalls.push('compact')
        assert.equal(displayCacheSource(request.cacheSource!), 'compact')
        return {
          content: 'second-iteration summary',
          toolCalls: [],
          usage: {
            cacheReadInputTokens: 10,
            inputTokens: 20,
            outputTokens: 30,
          },
        }
      }

      if (providerCalls.length === 0) {
        providerCalls.push('model-1')
        return {
          content: 'using tool',
          toolCalls: [{ id: 'call-1', name: 'echo', input: { value: 'hello' } }],
          usage: {
            cacheReadInputTokens: 0,
            inputTokens: 90,
            outputTokens: 0,
          },
        }
      }

      providerCalls.push('model-2')
      const contextItems = request.contextItems ?? []
      assert.ok(contextItems.some((item) => item.kind === 'message' && /Prior conversation was compacted/.test(item.message.content)))
      return {
        content: 'done',
        toolCalls: [],
        usage: {
          cacheReadInputTokens: 0,
          inputTokens: 1,
          outputTokens: 2,
        },
      }
    },
  }
  const tools: Tool[] = [{
    name: 'echo',
    description: 'echo',
    inputSchema: z.object({
      value: z.string(),
    }).strict(),
    riskLevel: 'safe',
    execute: async (input) => ({ ok: true, content: JSON.stringify(input) }),
  }]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: cheapContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    contextWindow: 2_150,
    contextManagement: {
      contextWindow: 2_150,
      summaryOutputTokens: 100,
    },
    tokenBudget: 200,
    tokenWarningThreshold: 0.4,
    recordStream: recordStreamFor(records, undefined, () => { loadRecordsCount += 1 }),
  })

  const response = await loop.run({ text: 'hello' })

  assert.equal(response.content, 'done')
  assert.deepEqual(response.usage, {
    cacheReadInputTokens: 10,
    inputTokens: 111,
    outputTokens: 32,
  })
  assert.deepEqual(providerCalls, ['model-1', 'compact', 'model-2'])
  assert.equal(loadRecordsCount, 1)
  assert.equal(records.filter((record) => record.type === 'compact_boundary').length, 1)
})

test('agent loop counts pending records against the prepared request baseline after compaction', async () => {
  const records: SessionRecord[] = []
  for (let index = 0; index < 8; index++) {
    records.push({
      type: 'message',
      id: `pre-compact-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `pre compact ${index}`,
      createdAt: `2026-05-10T00:${String(index).padStart(2, '0')}:00.000Z`,
    })
  }
  records.push(
    {
      type: 'compact_boundary',
      id: 'compact-existing',
      summary: 'prior summary',
      preTokens: 500,
      postCompactRestore: 'consumed',
      createdAt: '2026-05-10T00:08:00.000Z',
    },
    {
      type: 'message',
      id: 'previous-user',
      role: 'user',
      content: 'previous user',
      createdAt: '2026-05-10T00:09:00.000Z',
    },
    {
      type: 'message',
      id: 'previous-assistant',
      role: 'assistant',
      content: 'previous assistant',
      createdAt: '2026-05-10T00:10:00.000Z',
    },
  )

  const providerCalls: string[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      const isCompactRequest = request.contextItems?.some(
        (item) => item.kind === 'message' && item.message.id === 'compact-request',
      ) ?? false
      if (isCompactRequest) {
        providerCalls.push('compact')
        return { content: 'new summary', toolCalls: [] }
      }

      if (providerCalls.length === 0) {
        providerCalls.push('model-1')
        return {
          content: 'using tool',
          toolCalls: [{ id: 'call-1', name: 'echo', input: { value: 'hello' } }],
          usage: {
            cacheReadInputTokens: 0,
            inputTokens: 70,
            outputTokens: 0,
          },
        }
      }

      providerCalls.push('model-2')
      return {
        content: 'done',
        toolCalls: [],
        usage: {
          cacheReadInputTokens: 0,
          inputTokens: 1,
          outputTokens: 1,
        },
      }
    },
  }
  const tools: Tool[] = [{
    name: 'echo',
    description: 'echo',
    inputSchema: z.object({
      value: z.string(),
    }).strict(),
    riskLevel: 'safe',
    execute: async () => ({ ok: true, content: 'pending tool output '.repeat(200) }),
  }]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: cheapContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 'prepared-baseline-session', readFiles: new Set() },
    contextWindow: 3_000,
    contextManagement: {
      contextWindow: 3_000,
      // The reserve is what the fixed request parts leave room for: with a
      // summary reserve this window's threshold sits under the system prompt and
      // tool schema cost, and the very first iteration would compact before the
      // baseline this test is about could exist.
      summaryOutputTokens: 0,
    },
    recordStream: recordStreamFor(records),
  })

  const response = await loop.run({ text: 'latest request' })

  assert.equal(response.content, 'done')
  assert.deepEqual(providerCalls, ['model-1', 'compact', 'model-2'])
  assert.equal(records.filter((record) => record.type === 'compact_boundary').length, 2)
})

test('auto-compact counts the instruction files the request carries', async () => {
  resetAutoCompactFailureState()
  const instructions = '# AGENTS.md\n' + 'Run the tests before claiming done. '.repeat(400)
  const history: SessionRecord[] = [
    // ~16k tokens: inside the 18k threshold on its own.
    { type: 'message', id: 'old-user', role: 'user', content: 'old context '.repeat(4_000), createdAt: '2026-05-10T00:00:00.000Z' },
    { type: 'message', id: 'old-assistant', role: 'assistant', content: 'old answer', createdAt: '2026-05-10T00:01:00.000Z' },
  ]
  const run = async (projectContext: string | undefined) => {
    const records = history.map((record) => ({ ...record }))
    const providerCalls: string[] = []
    const provider: ModelProvider = {
      name: 'fake',
      async createMessage(request) {
        const isCompactRequest = request.contextItems?.some(
          (item) => item.kind === 'message' && item.message.id === 'compact-request',
        ) ?? false
        providerCalls.push(isCompactRequest ? 'compact' : 'model')
        return { content: isCompactRequest ? 'summary' : 'done', toolCalls: [] }
      },
    }
    const loop = new AgentLoop({
      provider,
      model: 'fake-model',
      tools: [],
      contextBuilder: cheapContextBuilder(),
      toolRunner: new ToolRunner([], new PermissionGate(async () => true), {
        onRecord: async (record) => { records.push(record) },
      }),
      toolContext: { cwd: process.cwd(), sessionId: 'instructions-overhead', readFiles: new Set() },
      contextWindow: 20_000,
      contextManagement: { contextWindow: 20_000, summaryOutputTokens: 0 },
      recordStream: recordStreamFor(records),
      ...(projectContext ? { projectContext } : {}),
    })
    await loop.run({ text: 'carry on' })
    return providerCalls
  }

  // The same history fits the window on its own: no compaction.
  assert.deepEqual(await run(undefined), ['model'])
  // The instruction files ride in front of it, and together they no longer fit
  // the threshold the check reads.
  assert.deepEqual(await run(instructions), ['compact', 'model'])
})

test('auto-compact counts transient context before the actual request can lose history', async () => {
  const sessionId = 'full-request-transient'
  resetAutoCompactFailureState(sessionId)
  const records: SessionRecord[] = [
    { type: 'message', id: 'own-old-user', role: 'user', content: 'own history '.repeat(3000), createdAt: '2026-05-10T00:00:00.000Z' },
    { type: 'message', id: 'own-old-assistant', role: 'assistant', content: 'ack', createdAt: '2026-05-10T00:01:00.000Z' },
  ]
  const parent: ChatMessage = { id: 'parent-history', role: 'user', content: 'parent context '.repeat(2400), createdAt: '2026-05-09T00:00:00.000Z' }
  const requests: ModelRequest[] = []
  const loop = new AgentLoop({
    provider: { name: 'fake', createMessage: async (request) => {
      requests.push(request)
      return { content: displayCacheSource(request.cacheSource) === 'compact' ? 'full request summary' : 'done', toolCalls: [] }
    } },
    model: 'fake-model', tools: [], contextBuilder: cheapContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async (record) => { records.push(record) } }),
    toolContext: { cwd: process.cwd(), sessionId, readFiles: new Set() }, recordStream: recordStreamFor(records),
    contextWindow: 20_000, contextManagement: { contextWindow: 20_000, summaryOutputTokens: 0 },
    planModeManager: { beforeTurn: async () => {}, getActivePlanAttachment: () => parent.content } as unknown as PlanModeManager,
  })
  await loop.run({ text: 'continue' })
  const summary = requests.find((request) => request.contextItems?.some((item) => item.kind === 'message' && item.message.id === 'compact-request'))
  assert.ok(summary, 'the full request must trigger a summary call before sending')
  const boundary = records.find((record) => record.type === 'compact_boundary')
  assert.ok(boundary)
  const sentIds = requests.at(-1)!.contextItems!.map((item) => item.kind === 'message' ? item.message.id : item.kind)
  assert.ok(sentIds.includes(boundary.id), 'the actual request carries the compacted own history')
  assert.ok(!sentIds.includes('own-old-user'))
  assert.ok(requests.at(-1)!.messages.some((message) => message.content === parent.content))
})

test('failed compaction reports any history trimmed from the actual request', async () => {
  resetAutoCompactFailureState('history-trim-notice')
  const records: SessionRecord[] = [
    { type: 'message', id: 'own-old-user', role: 'user', content: 'own history '.repeat(6000), createdAt: '2026-05-10T00:00:00.000Z' },
    { type: 'message', id: 'own-old-assistant', role: 'assistant', content: 'ack', createdAt: '2026-05-10T00:01:00.000Z' },
  ]
  const events: ModelStreamEvent[] = []
  const requests: ModelRequest[] = []
  const loop = new AgentLoop({
    provider: { name: 'fake', createMessage: async (request) => {
      requests.push(request)
      if (displayCacheSource(request.cacheSource) === 'compact') throw new Error('summary failed')
      return { content: 'done', toolCalls: [] }
    } }, model: 'fake-model', tools: [], contextBuilder: cheapContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async (record) => { records.push(record) } }),
    toolContext: { cwd: process.cwd(), sessionId: 'history-trim-notice', readFiles: new Set() }, recordStream: recordStreamFor(records),
    contextWindow: 20_000, contextManagement: { contextWindow: 20_000, summaryOutputTokens: 0 },
    onStreamEvent: (event) => events.push(event),
  })
  await loop.run({ text: 'continue' })
  assert.equal(records.filter((record) => record.type === 'compact_attempt_failed').length, 1)
  assert.ok(events.some((event) => event.type === 'context_trim_notice'))
  assert.ok(!requests.at(-1)!.messages.some((message) => message.id === 'own-old-user'))
})

test('instruction files that alone exhaust the window stop the turn before it is sent', async () => {
  resetAutoCompactFailureState()
  let called = 0
  const loop = new AgentLoop({
    provider: {
      name: 'fake',
      async createMessage() {
        called += 1
        return { content: 'should not be reached', toolCalls: [] }
      },
    },
    model: 'fake-model',
    tools: [],
    contextBuilder: cheapContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async () => {} }),
    toolContext: { cwd: process.cwd(), sessionId: 'overhead-capacity', readFiles: new Set() },
    contextWindow: 4_000,
    contextManagement: { contextWindow: 4_000, summaryOutputTokens: 0 },
    projectContext: '# AGENTS.md\n' + 'Rewrite the whole project. '.repeat(4_000),
    recordStream: recordStreamFor([]),
  })

  await assert.rejects(loop.run({ text: 'hello' }), (error: Error & { code?: string }) => {
    assert.equal(error.code, 'context_overflow')
    assert.match(error.message, /system prompt, instruction files and tool schemas/)
    return true
  })
  assert.equal(called, 0)
})

test('agent loop continues the turn when auto-compact summary fails', async () => {
  resetAutoCompactFailureState()
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old-user',
      role: 'user',
      content: 'old context '.repeat(200),
      createdAt: '2026-05-10T00:00:00.000Z',
    },
    {
      type: 'message',
      id: 'old-assistant',
      role: 'assistant',
      content: 'old answer '.repeat(200),
      createdAt: '2026-05-10T00:01:00.000Z',
    },
  ]
  const providerCalls: string[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      const isCompactRequest = displayCacheSource(request.cacheSource!) === 'compact'
      if (isCompactRequest) {
        providerCalls.push('compact')
        throw new Error('compact summarizer failed')
      }

      providerCalls.push('main')
      return {
        content: 'main response',
        toolCalls: [],
        usage: {
          cacheReadInputTokens: 0,
          inputTokens: 10,
          outputTokens: 5,
        },
      }
    },
  }
  const tools: Tool[] = []
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: cheapContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 'compact-failure-session', readFiles: new Set() },
    contextWindow: 2_550,
    contextManagement: {
      contextWindow: 2_550,
      summaryOutputTokens: 100,
    },
    recordStream: recordStreamFor(records),
  })

  const response = await loop.run({ text: 'latest request' })

  assert.equal(response.content, 'main response')
  // A shared-prefix request would trim history, so only the complete text fallback is sent.
  assert.deepEqual(providerCalls, ['compact', 'main'])
  assert.equal(records.filter((record) => record.type === 'compact_attempt_failed').length, 1)
  assert.equal(records.some((record) => record.type === 'compact_boundary'), false)
})

test('agent loop switches to fallback model after overload fallback trigger', async () => {
  resetCacheBreakDetection()
  const records: SessionRecord[] = [{
    type: 'message',
    id: 'previous-assistant',
    role: 'assistant',
    content: 'previous response',
    thinkingBlocks: [{
      type: 'thinking',
      thinking: 'previous thinking',
      signature: 'primary-signature',
    }],
    createdAt: '2026-05-10T00:00:00.000Z',
  }]
  const source = 'agent:s1'
  recordPromptState({ system: 'system', toolsJson: '[]', model: 'primary-model' }, source)
  checkResponseForCacheBreak(10_000, 10_000, source)

  const primaryProvider: ModelProvider = {
    name: 'primary',
    async createMessage() {
      throw new FallbackTriggeredError(new Error('529 overloaded'), 3)
    },
  }
  const fallbackProvider: ModelProvider = {
    name: 'fallback',
    async createMessage(request) {
      assert.equal(request.model, 'fallback-model')
      // Source gating lives in the payload builder, not request prep: the block
      // stays in history, so switching back to the primary model can replay it.
      assert.equal(request.contextItems?.some(
        (item) => item.kind === 'message' && item.message.thinkingBlocks && item.message.thinkingBlocks.length > 0,
      ), true)
      recordPromptState({ system: 'system', toolsJson: '[]', model: request.model }, request.cacheSource)
      assert.equal(checkResponseForCacheBreak(0, 10_000, request.cacheSource), null)
      return {
        content: 'fallback response',
        toolCalls: [],
        usage: {
          cacheReadInputTokens: 0,
          inputTokens: 10,
          outputTokens: 5,
        },
      }
    },
  }
  const tools: Tool[] = []
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider: primaryProvider,
    model: 'primary-model',
    modelKey: 'primary',
    fallbackModel: {
      provider: fallbackProvider,
      model: 'fallback-model',
      modelKey: 'fallback',
      providerName: 'fallback',
    },
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  const response = await loop.run({ text: 'hello' })
  assert.equal(response.content, 'fallback response')
  assert.equal(loop.getActiveModel().modelKey, 'fallback')
  assert.ok(records.some((record) => record.type === 'message' && record.role === 'assistant' && record.model === 'fallback-model'))
})

test('the context budget follows the active model, and reserves what autocompact needs', async () => {
  resetCacheBreakDetection()
  const records: SessionRecord[] = []
  const primaryProvider: ModelProvider = {
    name: 'primary',
    async createMessage() {
      throw new FallbackTriggeredError(new Error('529 overloaded'), 3)
    },
  }
  const fallbackProvider: ModelProvider = {
    name: 'fallback',
    async createMessage() {
      return {
        content: 'fallback response',
        toolCalls: [],
        usage: { cacheReadInputTokens: 0, inputTokens: 10, outputTokens: 5 },
      }
    },
  }
  const tools: Tool[] = []
  const loop = new AgentLoop({
    provider: primaryProvider,
    model: 'primary-model',
    modelKey: 'primary',
    contextWindow: 200_000,
    fallbackModel: {
      provider: fallbackProvider,
      model: 'fallback-model',
      modelKey: 'fallback',
      contextWindow: 1_000_000,
      providerName: 'fallback',
    },
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: new ToolRunner(tools, new PermissionGate(async () => true), {
      onRecord: async (record) => { records.push(record) },
    }),
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  // The usable half is `getAutoCompactThreshold`, which is what the loop itself
  // thresholds on — a display dividing by the raw window would promise room no
  // turn is ever allowed to use.
  assert.deepEqual(loop.getContextBudget(), {
    contextWindow: 200_000,
    usableContextWindow: getAutoCompactThreshold({ contextWindow: 200_000 }),
  })

  await loop.run({ text: 'hello' })
  assert.equal(loop.getActiveModel().modelKey, 'fallback')
  // Read off the *active* model: after a fallback the runtime snapshot must not
  // still be reporting the window the loop was built with.
  assert.deepEqual(loop.getContextBudget(), {
    contextWindow: 1_000_000,
    usableContextWindow: getAutoCompactThreshold({ contextWindow: 1_000_000 }),
  })
})

test('agent loop retries primary model after fallback cooldown', async () => {
  resetCacheBreakDetection()
  const originalNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const records: SessionRecord[] = []
    const cacheClears: Array<string | undefined> = []
    const contextBuilder = new class extends ContextBuilder {
      override clearCachedSections(key?: string): void {
        cacheClears.push(key)
        super.clearCachedSections(key)
      }
    }()
    let primaryCalls = 0
    let fallbackCalls = 0

    const primaryProvider: ModelProvider = {
      name: 'primary',
      async createMessage(request) {
        primaryCalls += 1
        assert.equal(request.model, 'primary-model')
        if (primaryCalls === 1) {
          throw new FallbackTriggeredError(new Error('529 overloaded'), 3)
        }
        recordPromptState({ system: 'system', toolsJson: '[]', model: request.model }, request.cacheSource)
        assert.equal(checkResponseForCacheBreak(0, 10_000, request.cacheSource), null)
        return {
          content: 'primary response',
          toolCalls: [],
          usage: {
            cacheReadInputTokens: 0,
            inputTokens: 10,
            outputTokens: 5,
          },
        }
      },
    }
    const fallbackProvider: ModelProvider = {
      name: 'fallback',
      async createMessage(request) {
        fallbackCalls += 1
        assert.equal(request.model, 'fallback-model')
        recordPromptState({ system: 'system', toolsJson: '[]', model: request.model }, request.cacheSource)
        assert.equal(checkResponseForCacheBreak(0, 10_000, request.cacheSource), null)
        return {
          content: 'fallback response',
          toolCalls: [],
          usage: {
            cacheReadInputTokens: 0,
            inputTokens: 10,
            outputTokens: 5,
          },
        }
      },
    }
    const runner = new ToolRunner([], new PermissionGate(async () => true), {
      onRecord: async (record) => { records.push(record) },
    })
    const loop = new AgentLoop({
      provider: primaryProvider,
      model: 'primary-model',
      modelKey: 'primary',
      fallbackModel: {
        provider: fallbackProvider,
        model: 'fallback-model',
        modelKey: 'fallback',
        providerName: 'fallback',
      },
      tools: [],
      contextBuilder,
      toolRunner: runner,
      toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
      recordStream: recordStreamFor(records),
    })

    const first = await loop.run({ text: 'hello' })
    assert.equal(first.content, 'fallback response')
    assert.equal(loop.getActiveModel().modelKey, 'fallback')

    now += (5 * 60 * 1000) - 1
    const second = await loop.run({ text: 'still there?' })
    assert.equal(second.content, 'fallback response')
    assert.equal(loop.getActiveModel().modelKey, 'fallback')

    now += 1
    const third = await loop.run({ text: 'try again' })
    assert.equal(third.content, 'primary response')
    assert.equal(loop.getActiveModel().modelKey, 'primary')
    assert.equal(primaryCalls, 2)
    assert.equal(fallbackCalls, 2)
    assert.ok(cacheClears.length >= 2)
    assert.ok(records.some((record) => record.type === 'message' && record.role === 'assistant' && record.model === 'primary-model'))
  } finally {
    Date.now = originalNow
  }
})

test('agent loop returns to fallback when primary cooldown retry is still overloaded', async () => {
  const originalNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const records: SessionRecord[] = []
    const calls: string[] = []
    const primaryProvider: ModelProvider = {
      name: 'primary',
      async createMessage() {
        calls.push('primary')
        throw new FallbackTriggeredError(new Error('529 overloaded'), 3)
      },
    }
    const fallbackProvider: ModelProvider = {
      name: 'fallback',
      async createMessage() {
        calls.push('fallback')
        return {
          content: 'fallback response',
          toolCalls: [],
          usage: {
            cacheReadInputTokens: 0,
            inputTokens: 10,
            outputTokens: 5,
          },
        }
      },
    }
    const runner = new ToolRunner([], new PermissionGate(async () => true), {
      onRecord: async (record) => { records.push(record) },
    })
    const loop = new AgentLoop({
      provider: primaryProvider,
      model: 'primary-model',
      modelKey: 'primary',
      fallbackModel: {
        provider: fallbackProvider,
        model: 'fallback-model',
        modelKey: 'fallback',
        providerName: 'fallback',
      },
      tools: [],
      contextBuilder: new ContextBuilder(),
      toolRunner: runner,
      toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
      recordStream: recordStreamFor(records),
    })

    await loop.run({ text: 'hello' })
    now += 5 * 60 * 1000
    const response = await loop.run({ text: 'try primary' })

    assert.equal(response.content, 'fallback response')
    assert.deepEqual(calls, ['primary', 'fallback', 'primary', 'fallback'])
    assert.equal(loop.getActiveModel().modelKey, 'fallback')
  } finally {
    Date.now = originalNow
  }
})

test('agent loop uses last response usage, not cumulative usage, for auto-compact checks', async () => {
  const records: SessionRecord[] = []
  const providerCalls: string[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      const isCompactRequest = request.contextItems?.some(
        (item) => item.kind === 'message' && item.message.id === 'compact-request',
      ) ?? false
      assert.equal(isCompactRequest, false)

      if (providerCalls.length === 0) {
        // The source carries a digest of the project root so two projects never
        // share a cache-break baseline; the logical part is still `agent:<id>`.
        assert.equal(displayCacheSource(request.cacheSource!), 'agent:s1')
        providerCalls.push('model-1')
        return {
          content: 'using tool',
          toolCalls: [{ id: 'call-1', name: 'echo', input: { value: 'hello' } }],
          usage: {
            cacheReadInputTokens: 0,
            inputTokens: 80,
            outputTokens: 30,
          },
        }
      }

      providerCalls.push('model-2')
      assert.equal(displayCacheSource(request.cacheSource!), 'agent:s1')
      return {
        content: 'done',
        toolCalls: [],
        usage: {
          cacheReadInputTokens: 0,
          inputTokens: 10,
          outputTokens: 5,
        },
      }
    },
  }
  const tools: Tool[] = [{
    name: 'echo',
    description: 'echo',
    inputSchema: z.object({
      value: z.string(),
    }).strict(),
    riskLevel: 'safe',
    execute: async (input) => ({ ok: true, content: JSON.stringify(input) }),
  }]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: cheapContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    contextWindow: 2_180,
    contextManagement: {
      contextWindow: 2_180,
      summaryOutputTokens: 100,
    },
    recordStream: recordStreamFor(records),
  })

  const response = await loop.run({ text: 'hello' })

  assert.equal(response.content, 'done')
  assert.deepEqual(providerCalls, ['model-1', 'model-2'])
  assert.equal(records.filter((record) => record.type === 'compact_boundary').length, 0)
})

test('the next turn checks auto-compact against the last response usage, not a re-estimate', async () => {
  resetAutoCompactFailureState()
  const records: SessionRecord[] = []
  const providerCalls: string[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      const isCompactRequest = request.contextItems?.some(
        (item) => item.kind === 'message' && item.message.id === 'compact-request',
      ) ?? false
      providerCalls.push(isCompactRequest ? 'compact' : 'model')
      // Estimated near 1000 tokens, reported as 10: only the estimate crosses the threshold.
      return {
        content: 'long answer '.repeat(250),
        toolCalls: [],
        usage: { cacheReadInputTokens: 0, inputTokens: 10, outputTokens: 10 },
      }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: cheapContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 'cross-turn-baseline', readFiles: new Set() },
    contextWindow: 4_000,
    contextManagement: { contextWindow: 4_000, summaryOutputTokens: 100, autoCompactReserveRatio: 0.875 },
    recordStream: recordStreamFor(records),
  })

  await loop.run({ text: 'first' })
  await loop.run({ text: 'second' })

  assert.deepEqual(providerCalls, ['model', 'model'])
  assert.equal(records.filter((record) => record.type === 'compact_boundary').length, 0)
})


// --- turn image rules (S15, design §9) --------------------------------------

test('a current input whose cached files are gone is blocked before any record', async () => {
  const records: SessionRecord[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      throw new Error('provider must not be called')
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'capable-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    attachmentFacts: {
      resolveAttachmentFacts: async () => ({ ok: false }),
    },
  })

  const ref = makeImageAttachmentRef({ id: 'img-gone', ownerSessionId: 's1', name: 'gone.png' })
  await assert.rejects(
    loop.run({ text: 'look at this', images: [ref] }),
    (error: unknown) =>
      error instanceof TurnImageBlockError
      && error.imageInputBlock === 'file-missing'
      && error.images.length === 1,
  )
  assert.equal(records.length, 0)
})

test('automatic fallback keeps both historical and current images', async () => {
  const oldImage = makeImageAttachmentRef({ id: 'img-hist', ownerSessionId: 's1', name: 'old.png' })
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old-user',
      role: 'user',
      content: 'first shot',
      images: [oldImage],
      turnId: 'turn-old',
      createdAt: '2026-09-09T00:00:00.000Z',
    },
  ]
  let primaryCalls = 0
  const primaryProvider: ModelProvider = {
    name: 'primary',
    async createMessage() {
      primaryCalls += 1
      throw new FallbackTriggeredError(new Error('529 overloaded'), 3)
    },
  }
  const fallbackRequests: ModelRequest[] = []
  const fallbackProvider: ModelProvider = {
    name: 'fallback',
    async createMessage(request) {
      fallbackRequests.push(request)
      return { content: 'compared', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider: primaryProvider,
    model: 'capable-model',
    modelKey: 'primary',
    fallbackModel: {
      provider: fallbackProvider,
      model: 'fallback-model',
      modelKey: 'fallback',
      providerName: 'fallback',
    },
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  const current = makeImageAttachmentRef({ id: 'img-current', ownerSessionId: 's1', name: 'new.png' })
  const result = await loop.run({ text: 'compare', images: [current] })

  assert.equal(result.content, 'compared')
  assert.equal(primaryCalls, 1)
  assert.equal(fallbackRequests.length, 1)
  assert.deepEqual(fallbackRequests[0]!.messages.flatMap(message => message.images ?? []), [oldImage, current])
})


// --- media-count cap and image-token budgets (S16, design §8, §11) -----------

test('an adapter limit below the local cap omits the oldest history and notifies once', async () => {
  const oldImage = makeImageAttachmentRef({ id: 'img-old', ownerSessionId: 's1', name: 'old.png' })
  const midImage = makeImageAttachmentRef({ id: 'img-mid', ownerSessionId: 's1', name: 'mid.png' })
  const currentImage = makeImageAttachmentRef({ id: 'img-cur', ownerSessionId: 's1', name: 'cur.png' })
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old-user',
      role: 'user',
      content: 'first shot',
      images: [oldImage],
      turnId: 'turn-old',
      createdAt: '2026-09-08T00:00:00.000Z',
    },
    {
      type: 'message',
      id: 'mid-user',
      role: 'user',
      content: 'second shot',
      images: [midImage],
      turnId: 'turn-mid',
      createdAt: '2026-09-08T00:01:00.000Z',
    },
  ]
  const requests: ModelRequest[] = []
  let providerCalls = 0
  const provider: ModelProvider = {
    name: 'fake',
    // A lower adapter limit wins over the local default of 100.
    maxImagesPerRequest: () => 2,
    async createMessage(request) {
      providerCalls += 1
      requests.push(request)
      if (providerCalls === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'call-1', name: 'Probe', input: {} }],
          usage: { inputTokens: 1, cacheReadInputTokens: 0, outputTokens: 1 },
        }
      }
      return {
        content: 'done',
        toolCalls: [],
        usage: { inputTokens: 1, cacheReadInputTokens: 0, outputTokens: 1 },
      }
    },
  }
  const tools: Tool[] = [testTool('Probe')]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const streamEvents: ModelStreamEvent[] = []
  const loop = new AgentLoop({
    provider,
    model: 'capable-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's16-adapter-cap', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    onStreamEvent: (event) => { streamEvents.push(event) },
  })

  const response = await loop.run({ text: 'look at these', images: [currentImage] })
  assert.equal(response.content, 'done')
  assert.equal(requests.length, 2)

  // 3 images, adapter cap 2: the oldest history leaves the request; the
  // current input's image never does — across the tool round-trip too.
  // (Messages and context items both carry the records, so ids dedupe them.)
  for (const request of requests) {
    const seen = new Set<string>()
    for (const message of request.messages) {
      for (const image of message.images ?? []) seen.add(`${message.id}:${image.id}`)
    }
    for (const item of request.contextItems ?? []) {
      if (item.kind === 'message') {
        for (const image of item.message.images ?? []) seen.add(`${item.message.id}:${image.id}`)
      }
      if (item.kind === 'tool_result') {
        for (const image of item.images ?? []) seen.add(`${item.toolUseId}:${image.id}`)
      }
    }
    assert.deepEqual(
      [...seen].map((entry) => entry.split(':').at(-1)).sort(),
      ['img-cur', 'img-mid'],
    )
    const firstShot = request.messages.find((message) => message.content.includes('first shot'))
    assert.match(
      firstShot?.content ?? '',
      /\[Historical image omitted to stay within the 2-image request limit: old\.png/,
    )
  }

  // The strip is a request projection: JSONL keeps every image and its text.
  const persistedOld = records.find((record) => record.id === 'old-user')
  assert.equal(persistedOld?.type === 'message' ? persistedOld.content : undefined, 'first shot')
  assert.deepEqual(persistedOld?.type === 'message' ? persistedOld.images : undefined, [oldImage])

  // The notice fires once for this (cap, kept set) state, not per tool step.
  const notices = streamEvents.filter((event) => event.type === 'media_limit_notice')
  assert.equal(notices.length, 1)
  if (notices[0]?.type === 'media_limit_notice') {
    assert.equal(notices[0].omittedImageCount, 1)
    assert.equal(notices[0].maxImages, 2)
    assert.match(notices[0].message, /limit of 2 images/)
  }
})

test('the local 100-image cap applies when no adapter limit is declared', async () => {
  const records: SessionRecord[] = []
  for (let index = 0; index < 101; index++) {
    records.push({
      type: 'message',
      id: `hist-user-${index}`,
      role: 'user',
      content: `history ${index}`,
      images: [makeImageAttachmentRef({ id: `img-${index}`, ownerSessionId: 's1' })],
      turnId: `turn-${index}`,
      createdAt: '2026-09-08T00:00:00.000Z',
    })
  }
  const requests: ModelRequest[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      requests.push(request)
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const streamEvents: ModelStreamEvent[] = []
  const loop = new AgentLoop({
    provider,
    model: 'capable-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's16-local-cap', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    onStreamEvent: (event) => { streamEvents.push(event) },
  })

  // 101 history images + 1 current = 102, cap 100: the two oldest go.
  await loop.run({
    text: 'one more',
    images: [makeImageAttachmentRef({ id: 'img-current', ownerSessionId: 's1' })],
  })
  assert.equal(requests.length, 1)
  const seen = new Set<string>()
  for (const message of requests[0]!.messages) {
    for (const image of message.images ?? []) seen.add(image.id)
  }
  for (const item of requests[0]!.contextItems ?? []) {
    if (item.kind === 'message') for (const image of item.message.images ?? []) seen.add(image.id)
    if (item.kind === 'tool_result') for (const image of item.images ?? []) seen.add(image.id)
  }
  assert.equal(seen.size, 100)
  assert.equal(seen.has('img-0'), false)
  assert.equal(seen.has('img-1'), false)
  assert.equal(seen.has('img-100'), true)
  assert.equal(seen.has('img-current'), true)
  const notices = streamEvents.filter((event) => event.type === 'media_limit_notice')
  assert.equal(notices.length, 1)
})

test('submission is blocked when the input alone exceeds the model request cap', async () => {
  const provider: ModelProvider = {
    name: 'fake',
    maxImagesPerRequest: () => 2,
    async createMessage() {
      throw new Error('provider must not be called')
    },
  }
  const records: SessionRecord[] = []
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'capable-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's16-submit-cap', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  // Within the cap: allowed.
  loop.assertImagesAllowedForSubmission({
    text: 'fine',
    images: [
      makeImageAttachmentRef({ id: 'img-1', ownerSessionId: 's1' }),
      makeImageAttachmentRef({ id: 'img-2', ownerSessionId: 's1' }),
    ],
  })
  // Over the cap: blocked before any record is written, with the count and
  // the way out in the message.
  assert.throws(
    () => loop.assertImagesAllowedForSubmission({
      text: 'too many',
      images: [
        makeImageAttachmentRef({ id: 'img-1', ownerSessionId: 's1' }),
        makeImageAttachmentRef({ id: 'img-2', ownerSessionId: 's1' }),
        makeImageAttachmentRef({ id: 'img-3', ownerSessionId: 's1' }),
      ],
    }),
    (error: unknown) =>
      error instanceof TurnImageBlockError
        && error.imageInputBlock === 'too-many-images'
        && /3 images/.test(error.message)
        && /at most 2 per request/.test(error.message),
  )
  assert.equal(records.length, 0)
})

test('a mid-run model switch drops the usage baseline and re-estimates with image tokens', async () => {
  resetAutoCompactFailureState()
  const historyImage = makeImageAttachmentRef({
    id: 'img-big',
    ownerSessionId: 's1',
    width: 2000,
    height: 2000,
  })
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old-user',
      role: 'user',
      content: 'what is this',
      images: [historyImage],
      turnId: 'turn-old',
      createdAt: '2026-09-08T00:00:00.000Z',
    },
    {
      type: 'message',
      id: 'old-assistant',
      role: 'assistant',
      content: 'an earlier answer',
      turnId: 'turn-old',
      createdAt: '2026-09-08T00:00:01.000Z',
    },
  ]
  let primaryCalls = 0
  const primaryProvider: ModelProvider = {
    name: 'primary',
    async createMessage() {
      primaryCalls += 1
      if (primaryCalls === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'call-1', name: 'Probe', input: {} }],
          // Tiny reported usage: the baseline reuse path would keep the next
          // estimate far below the compact threshold.
          usage: { inputTokens: 50, cacheReadInputTokens: 0, outputTokens: 1 },
        }
      }
      throw new FallbackTriggeredError(new Error('529 overloaded'), 3)
    },
  }
  let fallbackCalls = 0
  const fallbackProvider: ModelProvider = {
    name: 'fallback',
    async createMessage(request) {
      fallbackCalls += 1
      const isCompactRequest = (request.contextItems ?? []).some(
        (item) => item.kind === 'message' && item.message.id === 'compact-request',
      )
      if (isCompactRequest) return { content: 'compact summary', toolCalls: [] }
      return { content: 'done after fallback', toolCalls: [] }
    },
  }
  const tools: Tool[] = [testTool('Probe')]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider: primaryProvider,
    model: 'primary-model',
    modelKey: 'primary',
    contextWindow: 150_000,
    fallbackModel: {
      provider: fallbackProvider,
      model: 'capable-fallback',
      modelKey: 'fallback',
      providerName: 'fallback',
      contextWindow: 35_000,
    },
    tools,
    contextBuilder: cheapContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's16-baseline', readFiles: new Set() },
    // The primary has room for the image, the smaller fallback needs compaction.
    contextManagement: { contextWindow: 150_000, autoCompactReserveRatio: 0.9428 },
    recordStream: recordStreamFor(records),
  })

  const response = await loop.run({ text: 'look again' })
  assert.equal(response.content, 'done after fallback')
  assert.equal(primaryCalls, 2)
  assert.equal(fallbackCalls, 2, 'compact summary plus the final request')

  // The re-estimate crossed the threshold, so the turn compacted — with the
  // stale baseline the estimate would have stayed near 51 tokens.
  assert.ok(
    records.some((record) => record.type === 'compact_boundary'),
    'the model switch forced a full re-count that crossed the compact threshold',
  )
  // The projection never touches what was persisted.
  const persistedOld = records.find((record) => record.id === 'old-user')
  assert.deepEqual(persistedOld?.type === 'message' ? persistedOld.images : undefined, [historyImage])
  resetAutoCompactFailureState()
})


// --- Final-send byte loading (S17, design §11.1 step 5) ---

test('final-send image bytes load once per request build and ride the ModelRequest', async () => {
  const historyImage = makeImageAttachmentRef({ id: 'img-hist-load', ownerSessionId: 's17-load', name: 'hist.png' })
  const currentImage = makeImageAttachmentRef({ id: 'img-cur-load', ownerSessionId: 's17-load', name: 'cur.png' })
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old-user',
      role: 'user',
      content: 'what is this',
      images: [historyImage],
      turnId: 'turn-old',
      createdAt: '2026-09-08T00:00:00.000Z',
    },
  ]
  const requests: ModelRequest[] = []
  let loadCalls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      requests.push(request)
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'capable-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's17-load', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    attachmentBytes: {
      readSendBytes: async (ref) => {
        loadCalls += 1
        return { ok: true, value: { bytes: new TextEncoder().encode(ref.id), mimeType: 'image/png' } }
      },
    },
  })

  await loop.run({ text: 'look at this', images: [currentImage] })

  // One load per unique ref for the one request built — history and current.
  assert.equal(loadCalls, 2)
  const imageBytes = requests[0]?.imageBytes
  assert.ok(imageBytes, 'the request carries the loaded byte map')
  assert.equal(imageBytes.size, 2)
  assert.deepEqual(imageBytes.get('img-hist-load'), {
    bytes: new TextEncoder().encode('img-hist-load'),
    mimeType: 'image/png',
  })
  assert.deepEqual(imageBytes.get('img-cur-load'), {
    bytes: new TextEncoder().encode('img-cur-load'),
    mimeType: 'image/png',
  })

  // A later request builds a fresh map of its own — the earlier turn's images
  // are history now, still loaded, but never a map carried over by identity.
  await loop.run({ text: 'plain text now' })
  assert.notEqual(requests[1]?.imageBytes, requests[0]?.imageBytes)
  assert.equal(requests[1]?.imageBytes?.size, 2)
  assert.equal(loadCalls, 4, 'each request build loads its own bytes')

  // Nothing was rewritten into the records the projections read from.
  const persistedOld = records.find((record) => record.id === 'old-user')
  assert.equal(persistedOld?.type === 'message' ? persistedOld.content : undefined, 'what is this')
  assert.deepEqual(persistedOld?.type === 'message' ? persistedOld.images : undefined, [historyImage])
})

test('an unloadable historical image degrades to a file-missing placeholder while current images still send', async () => {
  const historyImage = makeImageAttachmentRef({ id: 'img-hist-gone', ownerSessionId: 's17-gone', name: 'hist.png' })
  const currentImage = makeImageAttachmentRef({ id: 'img-cur-ok', ownerSessionId: 's17-gone', name: 'cur.png' })
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old-user',
      role: 'user',
      content: 'what is this',
      images: [historyImage],
      turnId: 'turn-old',
      createdAt: '2026-09-08T00:00:00.000Z',
    },
  ]
  const requests: ModelRequest[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      requests.push(request)
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'capable-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's17-gone', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    attachmentBytes: {
      readSendBytes: async (ref) => ref.id === 'img-hist-gone'
        ? { ok: false, reason: 'file-missing', message: 'cached files are gone' }
        : { ok: true, value: { bytes: new TextEncoder().encode(ref.id), mimeType: 'image/png' } },
    },
  })

  await loop.run({ text: 'look at this', images: [currentImage] })

  const request = requests[0]
  assert.ok(request)
  // The historical occurrence kept its slot as an honest placeholder and no
  // longer rides the request as an image ref.
  const historyItem = request.contextItems?.find(
    (item) => item.kind === 'message' && item.message.id === 'old-user',
  )
  assert.ok(historyItem && historyItem.kind === 'message')
  assert.match(historyItem.message.content, /\[Historical image missing: hist\.png/)
  assert.equal(historyItem.message.images, undefined)
  // The current turn's image still sends, with its bytes.
  const currentItem = request.contextItems?.find(
    (item) => item.kind === 'message' && item.message.content === 'look at this',
  )
  assert.ok(currentItem && currentItem.kind === 'message')
  assert.deepEqual(currentItem.message.images, [currentImage])
  assert.deepEqual(request.imageBytes?.get('img-cur-ok'), {
    bytes: new TextEncoder().encode('img-cur-ok'),
    mimeType: 'image/png',
  })
  assert.equal(request.imageBytes?.has('img-hist-gone'), false)

  // The projection never touched the persisted record.
  const persistedOld = records.find((record) => record.id === 'old-user')
  assert.equal(persistedOld?.type === 'message' ? persistedOld.content : undefined, 'what is this')
  assert.deepEqual(persistedOld?.type === 'message' ? persistedOld.images : undefined, [historyImage])
})

test('an unloadable current-turn image stops the request instead of dropping it silently', async () => {
  const currentImage = makeImageAttachmentRef({ id: 'img-cur-block', ownerSessionId: 's17-block', name: 'cur.png' })
  const records: SessionRecord[] = []
  let providerCalls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      providerCalls += 1
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'capable-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    // No attachmentFacts: the submission-time availability check passes, so
    // the load-time failure is what stops the request.
    toolContext: { cwd: process.cwd(), sessionId: 's17-block', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    attachmentBytes: {
      readSendBytes: async () => ({ ok: false, reason: 'file-missing', message: 'cached files are gone' }),
    },
  })

  await assert.rejects(
    loop.run({ text: 'look at this', images: [currentImage] }),
    (error: unknown) =>
      error instanceof TurnImageBlockError
      && error.imageInputBlock === 'file-missing'
      && error.images.length === 1
      && error.images[0]?.id === 'img-cur-block',
  )
  assert.equal(providerCalls, 0, 'no request was sent')
  // The user message was recorded (the submission itself was accepted); the
  // failure belongs to the request build, after the record exists.
  assert.ok(records.some((record) => record.type === 'message' && record.role === 'user'))
})


// --- Request-size budget and final validation (S19, design §11.1) -------------

test('the request-size budget omits the oldest historical images before bytes load', async () => {
  const historyImage = makeImageAttachmentRef({
    id: 'img-hist-bytes', ownerSessionId: 's19-budget', name: 'hist.png', byteLength: 3000,
  })
  const currentImage = makeImageAttachmentRef({
    id: 'img-cur-bytes', ownerSessionId: 's19-budget', name: 'cur.png', byteLength: 3000,
  })
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old-user',
      role: 'user',
      content: 'what is this',
      images: [historyImage],
      turnId: 'turn-old',
      createdAt: '2026-09-08T00:00:00.000Z',
    },
  ]
  const requests: ModelRequest[] = []
  const events: ModelStreamEvent[] = []
  const loadedIds: string[] = []
  // Budget after the text estimate (~540 bytes for two short messages): fits
  // exactly one 4,128-byte image occurrence, so the oldest history leaves.
  const provider: ModelProvider = {
    name: 'fake',
    maxRequestBodyBytes: () => 5000,
    async createMessage(request) {
      requests.push(request)
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'capable-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's19-budget', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    onStreamEvent: (event) => { events.push(event) },
    attachmentBytes: {
      readSendBytes: async (ref) => {
        loadedIds.push(ref.id)
        return { ok: true, value: { bytes: new TextEncoder().encode(ref.id), mimeType: 'image/png' } }
      },
    },
  })

  await loop.run({ text: 'look at this', images: [currentImage] })

  const request = requests[0]
  assert.ok(request)
  const historyItem = request.contextItems?.find(
    (item) => item.kind === 'message' && item.message.id === 'old-user',
  )
  assert.ok(historyItem && historyItem.kind === 'message')
  assert.match(
    historyItem.message.content,
    /\[Historical image omitted to keep this request within its [\d,]+-byte size limit: hist\.png \(attachment img-hist-bytes\)\. The pixels are not present in this request\.\]/,
  )
  assert.equal(historyItem.message.images, undefined)
  const currentItem = request.contextItems?.find(
    (item) => item.kind === 'message' && item.message.content === 'look at this',
  )
  assert.ok(currentItem && currentItem.kind === 'message')
  assert.deepEqual(currentItem.message.images, [currentImage])

  // Only what survived the budget was loaded — omission runs before loading.
  assert.deepEqual(loadedIds, ['img-cur-bytes'])
  assert.equal(request.imageBytes?.has('img-hist-bytes'), false)
  assert.deepEqual(request.imageBytes?.get('img-cur-bytes'), {
    bytes: new TextEncoder().encode('img-cur-bytes'),
    mimeType: 'image/png',
  })

  const notices = events.filter((event) => event.type === 'request_size_notice')
  assert.equal(notices.length, 1)
  assert.equal(notices[0]?.type === 'request_size_notice' ? notices[0].omittedImageCount : undefined, 1)
  assert.match(
    notices[0]?.type === 'request_size_notice' ? notices[0].message : '',
    /replaced with file placeholders/,
  )

  // The projection never touched the persisted record.
  const persistedOld = records.find((record) => record.id === 'old-user')
  assert.equal(persistedOld?.type === 'message' ? persistedOld.content : undefined, 'what is this')
  assert.deepEqual(persistedOld?.type === 'message' ? persistedOld.images : undefined, [historyImage])
})

test('an input whose images alone exceed the request-body limit is rejected before any record', async () => {
  const first = makeImageAttachmentRef({
    id: 'img-in-1', ownerSessionId: 's19-input', name: 'first.png', byteLength: 3000,
  })
  const second = makeImageAttachmentRef({
    id: 'img-in-2', ownerSessionId: 's19-input', name: 'second.png', byteLength: 3000,
  })
  const records: SessionRecord[] = []
  let providerCalls = 0
  const provider: ModelProvider = {
    name: 'fake',
    maxRequestBodyBytes: () => 4000,
    async createMessage() {
      providerCalls += 1
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  const loop = new AgentLoop({
    provider,
    model: 'capable-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's19-input', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await assert.rejects(
    loop.run({ text: 'look at this', images: [first, second] }),
    (error: unknown) =>
      error instanceof TurnImageBlockError
        && error.imageInputBlock === 'request-too-large'
        && error.images.length === 2
        && /first\.png, second\.png/.test(error.message)
        && /crop\/downscale/.test(error.message),
  )
  assert.equal(providerCalls, 0, 'no request was sent')
  assert.equal(records.length, 0, 'the blocked input never became a record')
})

test('a request-size rejection after tool results leaves every tool call settled', async () => {
  const records: SessionRecord[] = []
  let providerCalls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      providerCalls += 1
      if (providerCalls === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'call-1', name: 'Echo', input: { value: 'x' } }],
        }
      }
      throw new TurnImageBlockError(
        'request-too-large',
        [],
        'The serialized request body is 30,000,000 bytes, over the 25,000,000-byte request limit.',
      )
    },
  }
  const runner = new ToolRunner(
    [testTool('Echo')],
    new PermissionGate(async () => true),
    { onRecord: async (record) => { records.push(record) } },
  )
  const loop = new AgentLoop({
    provider,
    model: 'capable-model',
    tools: [testTool('Echo')],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's19-settled', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  await assert.rejects(
    loop.run({ text: 'run the tool' }),
    (error: unknown) =>
      error instanceof TurnImageBlockError && error.imageInputBlock === 'request-too-large',
  )
  assert.equal(providerCalls, 2, 'the second request build failed the final check')

  // Every tool_use the assistant emitted has its settled tool_result — the
  // failure left no dangling calls behind (design §11.1).
  const toolUseIds = records.filter((record) => record.type === 'tool_use').map((record) => record.id)
  const resultIds = new Set(
    records.filter((record) => record.type === 'tool_result').map((record) => record.toolUseId),
  )
  assert.deepEqual(toolUseIds, ['call-1'])
  for (const id of toolUseIds) {
    assert.ok(resultIds.has(id), `tool_use ${id} is settled`)
  }
})

test('userPromptSubmit hooks receive attachment metadata beside the verbatim prompt', async () => {
  const records: SessionRecord[] = []
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      return { content: 'done', toolCalls: [] }
    },
  }
  const runner = new ToolRunner([], new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  // Reads the hook's stdin JSON and echoes the prompt and the image metadata
  // it received, so the test can pin both halves of the contract.
  const hookScript = 'let d="";process.stdin.on("data",c=>{d+=c});process.stdin.on("end",()=>{'
    + 'const j=JSON.parse(d);console.log("hook-prompt:"+j.prompt);'
    + 'console.log("hook-images:"+(j.images||[]).map(i=>i.id+":"+i.width+"x"+i.height).join(","));})'
  const loop = new AgentLoop({
    provider,
    model: 'capable-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's19-hooks', readFiles: new Set() },
    hooks: {
      userPromptSubmit: [{ command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(hookScript)}` }],
    },
    recordStream: recordStreamFor(records),
  })

  const image = makeImageAttachmentRef({
    id: 'img-meta-1', ownerSessionId: 's19-hooks', name: 'meta.png', width: 64, height: 48,
  })
  await loop.run({ text: 'analyze this', images: [image] })

  const hookOutput = records.find(
    (record) => record.type === 'message' && /userPromptSubmit hook output/.test(record.content),
  )
  assert.ok(hookOutput && hookOutput.type === 'message')
  assert.match(hookOutput.content, /hook-prompt:analyze this/, 'the prompt arrived verbatim, no placeholder written back')
  assert.match(hookOutput.content, /hook-images:img-meta-1:64x48/, 'attachment metadata rode along')
})

test('costs ride on the turn metric, and a subagent run gets a usage metric of its own', async () => {
  const records: SessionRecord[] = []
  const metrics: Array<Record<string, unknown>> = []
  const provider: ModelProvider = {
    name: 'fake',
    createMessage: async () => ({
      content: 'done',
      toolCalls: [],
      usage: { inputTokens: 10, cacheReadInputTokens: 0, outputTokens: 1, cost: { amounts: { USD: 0.5 } } },
    }),
  }
  const loop = new AgentLoop({
    provider,
    model: 'fake-model',
    tools: [],
    contextBuilder: new ContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async (record) => { records.push(record) } }),
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records, metrics),
  })

  const result = await loop.run({ text: 'hello' })
  assert.deepEqual(result.usage.cost, { amounts: { USD: 0.5 } })
  assert.deepEqual(metrics.find((metric) => metric.event === 'turn')?.cost, { amounts: { USD: 0.5 } })

  loop.noteRecordAppended({
    id: 'sub-1',
    type: 'subagent_transcript',
    agentId: 'a1',
    subagentType: 'Explore',
    model: 'helper',
    usage: { inputTokens: 4, cacheReadInputTokens: 6, outputTokens: 2, cost: { amounts: { CNY: 1 } } },
    createdAt: new Date().toISOString(),
  } as SessionRecord)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(metrics.find((metric) => metric.event === 'subagent_usage'), {
    event: 'subagent_usage',
    model: 'helper',
    usage: { input_tokens: 4, cache_read_tokens: 6, response_tokens: 2, cost: { amounts: { CNY: 1 } } },
  })
})

test('a mixed skill batch pairs unknown, disabled and malformed calls before continuing with normalized Browser reads', async () => {
  const records: SessionRecord[] = []
  const canonical = { operation: 'page.elements.snapshot', tabId: 't1' }
  const inputs: unknown[] = []
  const classified: boolean[] = []
  const browser = createBrowserTool({} as Parameters<typeof createBrowserTool>[0])
  const classify = browser.isConcurrencySafeInput!
  browser.isConcurrencySafeInput = input => {
    const safe = classify(input)
    classified.push(safe)
    return safe
  }
  browser.execute = async input => {
    inputs.push(input)
    return { ok: true, content: 'snapshot' }
  }
  let unexpected = 0
  const blocked = ['Blocked', 'Bash', 'Edit', 'Write', 'mcp__Case'].map(name => testTool(name, {
    isMcp: name.startsWith('mcp__'),
    inputSchema: z.any(),
    execute: async () => { unexpected++; return { ok: true, content: 'unexpected' } },
  }))
  const tools = [browser, ...blocked]
  const unknown = ['exec_command', 'edit_file', 'write_file', 'mcp__case']
  let requests = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage(request) {
      if (requests++ === 0) return {
        content: '', toolCalls: [
          ...unknown.map(name => ({ id: name, name, input: {} })),
          { id: 'disabled', name: 'Blocked', input: {} },
          { id: 'invalid', name: 'mcp__Case', input: {}, inputError: 'invalid_json' as const },
          { id: 'alias', name: 'Browser', input: { action: canonical.operation, tab_id: 't1' } },
          { id: 'normal', name: 'Browser', input: canonical },
        ],
      }
      assert.equal(request.contextItems?.filter(item => item.kind === 'tool_result').length, 8)
      return { content: 'done', toolCalls: [] }
    },
  }
  const loop = new AgentLoop({
    provider, model: 'fake', tools, contextBuilder: new ContextBuilder(),
    toolRunner: new ToolRunner(tools, new PermissionGate(async () => true), {
      onRecord: async record => { records.push(record) },
    }),
    toolContext: { cwd: process.cwd(), sessionId: 'mixed', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })
  await loop.run({ text: 'test' }, undefined, undefined, { allowedTools: tools.map(tool => tool.name).filter(name => name !== 'Blocked') })
  assert.equal(requests, 2)
  assert.equal(unexpected, 0)
  assert.deepEqual(classified, [true, true])
  assert.deepEqual(inputs, [canonical, canonical])
  const uses = records.filter(record => record.type === 'tool_use')
  const results = records.filter(record => record.type === 'tool_result')
  const ids = [...unknown, 'disabled', 'invalid', 'alias', 'normal']
  assert.deepEqual(uses.map(record => record.id), ids)
  assert.deepEqual(uses.slice(-2).map(record => record.input), inputs)
  assert.deepEqual(results.map(record => record.toolUseId).sort(), ids.sort())
  assert.deepEqual(results.map(record => record.errorCode), [
    ...unknown.map(() => 'invalid_input'), 'permission_denied', 'invalid_input', undefined, undefined,
  ])
  assert.match(results[0]!.content, /Browser/)
  assert.doesNotMatch(results[0]!.content, /Blocked/)
  assert.match(results[5]!.content, /Invalid JSON/)
  assert.equal(records.filter(record => record.type === 'tool_approval').length, 2)
  await assert.rejects(loop.runTool({ id: 'direct', name: 'exec_command', input: {} }), /Unknown tool/)
})

test('compaction does not mistake a foreground pairing repair for a settled tool call', async () => {
  const records: SessionRecord[] = [
    { type: 'message', id: 'u', role: 'user', content: 'my instruction', createdAt: '' },
    { type: 'tool_use', id: 'read', tool: 'Read', input: {}, riskLevel: 'safe', createdAt: '' },
  ]
  const initialRecords = [...records]
  const requests: ModelRequest[] = []
  const loop = new AgentLoop({
    provider: { name: 'fake', async createMessage(request) {
      requests.push(request)
      return { content: 'summary or answer', toolCalls: [] }
    } },
    model: 'fake', tools: [], contextBuilder: cheapContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async () => {} }),
    toolContext: { cwd: process.cwd(), sessionId: 'compact-unsettled-tool', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  // Both /compact and a forced automatic check must defer, not summarize
  // the repaired projection. Ordinary foreground requests still need pairing.
  assert.equal((await loop.compact()).compacted, false)
  assert.deepEqual(records, initialRecords)
  assert.equal(requests.length, 0)
  await loop.run({ text: 'continue' }, undefined, undefined, { compactBeforeSend: true })
  assert.deepEqual(requests.map(req => displayCacheSource(req.cacheSource!)), ['agent:compact-unsettled-tool'])
  assert.equal(records.some(r => r.type === 'compact_boundary' || r.type === 'tool_result'), false)
  assert.match(JSON.stringify(requests[0]!.contextItems), /Tool result was lost in transport/)

  // A persisted error is a real settlement. The same loop should now compact
  // and the summary request should carry that error, not the synthetic one.
  const settled: SessionRecord = {
    type: 'tool_result', id: 'read-result', toolUseId: 'read', tool: 'Read',
    ok: false, content: 'actual read failure', createdAt: '',
  }
  records.push(settled)
  loop.noteRecordAppended(settled)
  assert.equal((await loop.compact()).compacted, true)
  assert.deepEqual(requests.map(req => displayCacheSource(req.cacheSource!)), ['agent:compact-unsettled-tool', 'compact'])
  assert.match(JSON.stringify(requests[1]!.contextItems), /actual read failure/)
  assert.doesNotMatch(JSON.stringify(requests[1]!.contextItems), /Tool result was lost in transport/)
  assert.equal(records.filter(r => r.type === 'compact_boundary').length, 1)
})

for (const providerName of ['openai-responses', 'anthropic'] as const) {
  for (const oversized of [false, true]) {
    test(`${providerName} protects the whole pending input group after compaction (oversized=${oversized})`, async () => {
      const records: SessionRecord[] = [
        { type: 'message', id: 'old', role: 'user', content: 'previous task', createdAt: '' },
      ]
      const sent: ModelRequest[] = []
      let summaries = 0
      const steerInputs: PersistedQueuedMessage[] = [
        { id: 's1', content: 'first steer hanekawa://session/22222222-2222-4222-8222-222222222222', priority: 'next', createdAt: '' },
        { id: 's2', content: 'second steer', priority: 'next', createdAt: '' },
      ]
      let notified = false
      const loop = new AgentLoop({
        provider: { name: providerName, async createMessage(request) {
          if (displayCacheSource(request.cacheSource!) === 'compact') {
            summaries++
            assert.doesNotMatch(JSON.stringify(request.messages), /current task|first steer|background notification/)
            return { content: 'previous progress', toolCalls: [] }
          }
          sent.push(request)
          return { content: 'done', toolCalls: [] }
        } },
        model: 'fake', tools: [], contextBuilder: cheapContextBuilder(),
        toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async () => {} }),
        toolContext: { cwd: process.cwd(), sessionId: `compact-pending-${providerName}-${oversized}`, readFiles: new Set() },
        contextWindow: 20_000,
        contextManagement: { contextWindow: 20_000, summaryOutputTokens: 1_000 },
        recordStream: recordStreamFor(records),
        consumePendingUserMessages: () => {
          if (notified) return []
          notified = true
          return [wrapInSystemReminder('background notification')]
        },
        steer: {
          pending: () => [...steerInputs],
          consume: async (id) => { steerInputs.splice(steerInputs.findIndex(item => item.id === id), 1) },
        },
      })
      const text = 'current task hanekawa://session/11111111-1111-4111-8111-111111111111'
        + (oversized ? ' x'.repeat(30_000) : '')
      // Large reproduction has no steering: a later role:user background
      // reminder used to displace the oversized primary input entirely.
      if (oversized) steerInputs.length = 0
      const run = loop.run({ text }, undefined, 'current', { compactBeforeSend: true })
      if (oversized) {
        await assert.rejects(run, ContextOverflowError)
        assert.equal(sent.length, 0)
      } else {
        await run
        assert.equal(sent.length, 1)
        const items = sent[0]!.contextItems!.flatMap(item => item.kind === 'message' ? [item] : [])
        const pending = records.flatMap(record => record.type === 'session_reference_context'
          || (record.type === 'message' && (record.id === 'current' || record.sourceQueuedMessageId))
          ? [record.id] : [])
        assert.equal(pending.length, 5)
        assert.deepEqual(items.filter(item => pending.includes(item.message.id)).map(item => item.message.id), pending)
        assert.ok(items.filter(item => pending.includes(item.message.id)).every(item => item.pinned))
        assert.equal(items.find(item => item.message.content.includes('background notification'))?.pinned, undefined)
      }
      assert.equal(summaries, 1)
      const boundary = records.find(record => record.type === 'compact_boundary')
      assert.ok(boundary?.pendingInputIds?.includes('current'))
    })
  }
}

test('manual compact retains literal user text rather than historical image placeholders', async () => {
  const instruction = 'Keep this literal: [Historical image omitted by the user.]'
  const photos = {
    type: 'message', id: 'photos', role: 'user', content: '', createdAt: '',
    images: [makeImageAttachmentRef(), makeImageAttachmentRef({ id: 'second' })],
  } as const
  const records: SessionRecord[] = [
    { type: 'message', id: 'expired', role: 'user', content: 'outside the active window', createdAt: '' },
    { type: 'compact_boundary', id: 'old-boundary', summary: 'earlier progress', preTokens: 123,
      earlierInstructions: [], postCompactRestore: 'pending', createdAt: '' },
    { type: 'message', id: 'u', role: 'user', content: instruction, createdAt: '' },
    { ...photos, images: [...photos.images] },
  ]
  const compactRequests: ModelRequest[] = []
  const loop = new AgentLoop({
    provider: { name: 'fake', maxImagesPerRequest: () => 1, async createMessage(request) {
      compactRequests.push(request)
      return { content: 'summary', toolCalls: [] }
    } },
    model: 'fake', tools: [], contextBuilder: cheapContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async () => {} }),
    toolContext: { cwd: process.cwd(), sessionId: 'compact-image-projection', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })

  assert.equal((await loop.compact()).compacted, true)
  assert.equal(compactRequests.length, 1)
  assert.match(compactRequests[0]!.messages.find(message => message.id === photos.id)?.content ?? '', /Historical image omitted/)
  const firstBoundary = records.at(-1)
  assert.ok(firstBoundary?.type === 'compact_boundary')
  assert.deepEqual(firstBoundary.continuation?.lastInstruction, { recordId: 'u', text: instruction })
  assert.deepEqual(firstBoundary.earlierInstructions, [])
  assert.deepEqual(records.find(record => record.id === photos.id), photos)
})

test('manual compact respects the selected provider even when model names match', async () => {
  const records: SessionRecord[] = [{ type: 'message', id: 'u', role: 'user', content: 'my instruction', createdAt: '' }]
  const routes: string[] = []
  const endpoint = (name: string): ModelProvider => ({
    name: 'openai-responses',
    async createMessage(request) {
      routes.push(name)
      assert.equal(request.promptCaching, false)
      assert.match(request.messages[0]!.content, /my instruction/)
      return { content: 'summary', toolCalls: [] }
    },
  })
  const loop = new AgentLoop({
    provider: endpoint('main'), model: 'shared-name', compactModel: { provider: endpoint('compact'), model: 'shared-name' },
    tools: [], contextBuilder: cheapContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async () => {} }),
    toolContext: { cwd: process.cwd(), sessionId: 'compact-cross-endpoint', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })
  await loop.compact()
  assert.deepEqual(routes, ['compact'])
})

test('manual compact enforces the same next-input limit with and without a reopened loop', async () => {
  for (const reopen of [false, true]) {
    const records: SessionRecord[] = []
    const foregroundRequests: ModelRequest[] = []
    const open = () => new AgentLoop({
      provider: { name: 'fake', async createMessage(request) {
        if (displayCacheSource(request.cacheSource!) === 'compact') {
          return { content: 'summary', toolCalls: [] }
        }
        foregroundRequests.push(request)
        return { content: 'x'.repeat(19_500), toolCalls: [],
          usage: { inputTokens: 1750, cacheReadInputTokens: 0, outputTokens: 1000 } }
      } },
      model: 'fake', tools: [], contextBuilder: new ContextBuilder(),
      toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async () => {} }),
      toolContext: { cwd: process.cwd(), sessionId: 'manual-compact-baseline', readFiles: new Set() },
      contextWindow: 20_000,
      contextManagement: { contextWindow: 20_000, summaryOutputTokens: 1000, autoCompactReserveRatio: 0.2 },
      recordStream: recordStreamFor(records),
    })
    const existing = open()
    await existing.run({ text: 'first' })
    assert.equal((await existing.compact()).compacted, true)
    const next = reopen ? open() : existing
    // The prior response's estimate understated the old window. That drift
    // must not make the newly installed window appear large enough to send.
    await assert.rejects(next.run({ text: 'Y'.repeat(58_000) }), ContextOverflowError,
      reopen ? 'reopened loop must reject' : 'warm loop must reject')
    assert.equal(foregroundRequests.length, 1)
  }
})

test('a rebuilt request establishes its own baseline rather than paying to compact again', async () => {
  const records: SessionRecord[] = [
    { type: 'message', role: 'user', id: 'old', content: 'initial task', createdAt: new Date().toISOString() },
  ]
  let summaries = 0
  const loop = new AgentLoop({
    provider: { name: 'fake', async createMessage(request) {
      if (displayCacheSource(request.cacheSource!) === 'compact') {
        summaries++
        return { content: 'done so far', toolCalls: [] }
      }
      return { content: 'ok', toolCalls: [], thinkingBlocks: [{ type: 'thinking', thinking: 'x'.repeat(60000) }],
        usage: { inputTokens: 5000, cacheReadInputTokens: 0, outputTokens: 300 } }
    } },
    model: 'fake-model', tools: [], contextBuilder: cheapContextBuilder(),
    toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async record => { records.push(record) } }),
    toolContext: { cwd: process.cwd(), sessionId: 'rebuilt-baseline', readFiles: new Set() },
    contextWindow: 20000, contextManagement: { contextWindow: 20000, summaryOutputTokens: 0, autoCompactReserveRatio: 0.2 },
    recordStream: recordStreamFor(records),
  })
  await loop.run({ text: 'first' }, undefined, undefined, { compactBeforeSend: true })
  assert.equal(summaries, 1)
  await loop.run({ text: 'second' })
  assert.equal(summaries, 1)
})

test('cold cross-protocol recovery retries a failed restore without another summary or duplicate spend', async () => {
  const records: SessionRecord[] = []
  const metrics: Array<Record<string, unknown>> = []
  const sent: ModelRequest[] = []
  const open = (name: string, failRestore = false) => {
    const stream = recordStreamFor(records, metrics)
    if (failRestore) stream.update = async () => { throw new Error('disk unavailable') }
    return new AgentLoop({
      provider: { name, async createMessage(request) {
        const compact = displayCacheSource(request.cacheSource!) === 'compact'
        if (!compact) sent.push(request)
        return {
          content: compact ? '<summary>progress marker</summary>' : 'done', toolCalls: [],
          usage: { inputTokens: compact ? 9000 : 1200, outputTokens: 10, cacheReadInputTokens: 0 },
        }
      } },
      model: 'same-label', tools: [], contextBuilder: new ContextBuilder(),
      toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async record => { records.push(record) } }),
      toolContext: { cwd: process.cwd(), sessionId: 'cross-protocol-restore', readFiles: new Set() },
      coordinationRestore: async () => 'BOARD: running task',
      recordStream: stream,
    })
  }
  const responses = open('openai-responses')
  await responses.run({ text: 'only backend' })
  await responses.run({ text: 'settings allowed; leave DB alone' })
  assert.equal((await responses.compact()).compacted, true)
  assert.equal((await responses.compact()).compacted, false)
  const boundary = () => records.find(record => record.type === 'compact_boundary')
  await open('anthropic', true).run({ text: 'resume messages' })
  assert.equal(boundary()?.postCompactRestore, 'pending')
  assert.equal(sent.at(-1)?.contextItems?.some(item => item.kind === 'message' && item.responsesPolicy), false)
  await open('openai-responses').run({ text: 'resume responses' })
  assert.equal(boundary()?.postCompactRestore, 'consumed')
  for (const request of sent.slice(2)) {
    const text = request.messages.map(message => message.content).join('\n')
    assert.match(text, /only backend[\s\S]*settings allowed; leave DB alone[\s\S]*progress marker/)
    assert.equal(text.match(/settings allowed; leave DB alone/g)?.length, 1)
    assert.equal(text.match(/BOARD: running task/g)?.length, 1)
  }
  assert.deepEqual(metrics.filter(m => m.event === 'request_usage').map(m => m.source),
    ['foreground', 'foreground', 'compact', 'foreground', 'foreground'])
  assert.equal(metrics.filter(m => m.event === 'compact').length, 1)
})

for (const name of ['anthropic', 'openai-responses']) {
  test(`${name} fallback retains pending media, mentions and memory once through compaction`, async t => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'pending-fallback-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))
    const records: SessionRecord[] = [
      { type: 'message', id: 'prior', role: 'user', content: 'old', createdAt: '' },
      { type: 'message', id: 'reply', role: 'assistant', content: 'x'.repeat(24000), createdAt: '' },
    ]
    const memoryIndexWatch = createMemoryIndexWatch(cwd, '')
    await writeFile(path.join(cwd, 'MEMORY.md'), 'earlier-change')
    memoryIndexWatch.peek()!.ack()
    await writeFile(path.join(cwd, 'MEMORY.md'), 'earlier-change\nlatest-change')
    await writeFile(path.join(cwd, 'note.txt'), 'mention-content')
    const image = makeImageAttachmentRef({ id: 'img', ownerSessionId: name })
    const requests: ModelRequest[] = []
    const fallback: ModelProvider = { name, async createMessage(request) {
      requests.push(request)
      return { content: 'progress', toolCalls: [] }
    } }
    const stream = recordStreamFor(records)
    const persist = stream.update!
    let writes = 0
    stream.update = async (id, update) => {
      if (++writes === 1) throw new Error('temporary write failure')
      await persist(id, update)
    }
    const loop = new AgentLoop({
      provider: { name: 'primary', async createMessage() {
        await writeFile(path.join(cwd, 'MEMORY.md'), 'earlier-change\nlatest-change\nfallback-change')
        throw new FallbackTriggeredError(new Error('529 overloaded'), 3)
      } },
      fallbackModel: { provider: fallback, model: 'secondary', providerName: name, contextWindow: 10000 },
      model: 'primary', tools: [], contextBuilder: cheapContextBuilder(), memoryIndexWatch,
      contextManagement: { contextWindow: 120000, summaryOutputTokens: 1000 },
      permissionMode: () => 'auto', projectContext: 'project-text',
      toolContext: { cwd, sessionId: name, readFiles: new Set(), readFileState: new Map() },
      toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async () => {} }),
      recordStream: stream,
      attachmentBytes: { readSendBytes: async () => ({
        ok: true, value: { bytes: await loadFixtureBytes('transparent.png'), mimeType: 'image/png' },
      }) },
    })
    await loop.run({ text: 'question @note.txt', images: [image] }, undefined, 'current')
    assert.equal(requests.length, 2)
    assert.equal(displayCacheSource(requests[0]!.cacheSource!), 'compact')
    const messages = requests[1]!.messages
    assert.deepEqual(messages.find(message => message.id === 'current')?.images, [image])
    assert.equal(records.filter(record => record.type === 'memory_update').length, 2)
    await writeFile(path.join(cwd, 'MEMORY.md'), 'earlier-change\nlatest-change\nfallback-change\nretry-change')
    await loop.run({ text: 'continue' })
    assert.equal(writes, 2)
    const boundary = records.find(record => record.type === 'compact_boundary')
    assert.match(boundary?.restoredContinuity ?? '', /earlier-change/)
    assert.doesNotMatch(boundary?.restoredContinuity ?? '', /latest-change|fallback-change|retry-change/)
    assert.equal(requests.at(-1)!.messages.filter(message => message.content.includes('retry-change')).length, 1)
    for (const marker of ['earlier-change', 'latest-change', 'fallback-change', 'mention-content']) {
      assert.equal(messages.filter(message => message.content.includes(marker)).length, 1, marker)
    }
    if (name === 'openai-responses') {
      const pos = (marker: string) => messages.findIndex(message => message.content.includes(marker))
      const policy = pos('Replace previous permission')
      assert.ok(policy >= 0 && policy < pos('project-text') && pos('project-text') < pos('question'))
    }
  })
}

function sidechatFixture(provider: ModelProvider, tools: Tool[] = [], fallback?: ModelProvider, cacheRuntime?: CacheRuntime) {
  const records: SessionRecord[] = []
  const loop = new AgentLoop({
    provider, model: 'primary', modelKey: 'model-a', tools, cacheRuntime, permissionMode: () => 'auto',
    fallbackModel: fallback && { provider: fallback, model: 'fallback', modelKey: 'model-b' },
    contextBuilder: new ContextBuilder(), projectContext: 'local instructions',
    toolRunner: new ToolRunner(tools, new PermissionGate(async () => true), {
      onRecord: async record => { records.push(record) },
    }),
    toolContext: { cwd: process.cwd(), sessionId: 'sidechat-parent', readFiles: new Set() },
    recordStream: recordStreamFor(records),
  })
  return { loop, records }
}

test('sidechat: streaming input is detached, excludes transient tails, and advances only by committed IDs', async () => {
  let workspace = 'workspace-a'
  const tool = testTool('Local', { apiInputSchema: { type: 'object' }, isMcp: true, alwaysLoad: true })
  let pending!: Awaited<ReturnType<AgentLoop['sidechatSnapshot']>>
  const { loop, records } = sidechatFixture({
    name: 'fake',
    async replaySources() { return { responseSource: workspace } },
    async createMessage(request) {
      request.onResponseSource?.(workspace)
      request.onTextDelta?.('half-finished')
      pending = await loop.sidechatSnapshot()
      assert.equal(pending.state, 'pending')
      assert.deepEqual(pending.contextItems, request.contextItems!.filter(item => item.kind !== 'message' || !item.message.transient))
      assert.equal(pending.lastRecordId, records.at(-1)!.id)
      assert.equal(pending.stableInputCount, pending.contextItems.length)
      assert.match(JSON.stringify(pending), /local instructions/)
      assert.doesNotMatch(JSON.stringify(pending), /half-finished|meta:user-context|ask when needed/)
      assert.deepEqual(structuredClone(pending), pending)
      assert.equal('retry' in pending || 'cacheRuntime' in pending || 'execute' in pending.tools[0]!, false)
      assert.equal(pending.tools[0]!.isMcp, true)
      assert.ok(Object.isFrozen(pending.tools[0]!.apiInputSchema))
      tool.apiInputSchema!.type = 'array'
      return { content: 'final answer', toolCalls: [] }
    },
  }, [tool])
  await loop.run({ text: 'question' })
  const confirmed = await loop.sidechatSnapshot()
  assert.equal(confirmed.state, 'confirmed')
  assert.equal(confirmed.tools[0]!.apiInputSchema.type, 'object')
  assert.equal(confirmed.generation, pending.generation)
  assert.equal(confirmed.requestRecordId, pending.lastRecordId)
  assert.equal(confirmed.lastRecordId, records.at(-1)!.id)
  assert.equal(confirmed.contextItems.length, pending.stableInputCount + 1)
  assert.doesNotMatch(JSON.stringify(pending), /final answer/)
  const correction: SessionRecord = { type: 'message', role: 'user', id: 'correction', content: 'now blue', createdAt: 'now' }
  records.push(correction)
  loop.noteRecordAppended(correction)
  const fork = await loop.sidechatSnapshot()
  assert.equal(fork.lastRecordId, 'correction')
  assert.match(JSON.stringify(fork.contextItems.at(-1)), /now blue/)
  assert.equal(fork.stableInputCount, pending.stableInputCount)
  workspace = 'workspace-b'
  await assert.rejects(loop.resolveSidechatModel(fork.source), /来源/)
  await assert.rejects(loop.sidechatSnapshot(), /来源/)
})

test('sidechat: failures discard the view, fallback captures a fresh source, compaction and clear cannot resurrect it', async () => {
  let attempts = 0
  const { loop, records } = sidechatFixture({
    name: 'primary',
    async createMessage() {
      if (!attempts++) throw new Error('temporary failure')
      throw new FallbackTriggeredError(new Error('529 overloaded'), 3)
    },
  }, [], {
    name: 'backup', async createMessage() { return { content: 'backup answer', toolCalls: [] } },
  })
  await assert.rejects(loop.run({ text: 'old question' }), /temporary failure/)
  const cold = await loop.sidechatSnapshot()
  assert.equal(cold.state, 'rebuilt')
  assert.match(JSON.stringify(cold), /old question/)
  await loop.run({ text: 'retry' })
  const fallback = await loop.sidechatSnapshot()
  assert.equal(fallback.state, 'confirmed')
  assert.equal(fallback.source.modelKey, 'model-b')
  assert.ok(fallback.generation > cold.generation)
  await assert.rejects(loop.resolveSidechatModel(cold.source), /来源/)
  const next: SessionRecord = { type: 'message', id: 'next', role: 'user', content: 'updated requirement', createdAt: 'now' }
  loop.noteRecordAppended(next)
  loop.noteRecordAppended({ type: 'compact_boundary', id: 'cut', summary: 'keep summary', preTokens: 10,
    pendingInputIds: ['next'], createdAt: 'now' })
  const compacted = await loop.sidechatSnapshot()
  assert.equal(compacted.boundaryId, 'cut')
  assert.equal(compacted.state, 'rebuilt')
  assert.equal(compacted.lastRecordId, 'next')
  assert.match(JSON.stringify(compacted), /keep summary/)
  assert.equal(JSON.stringify(compacted).match(/updated requirement/g)?.length, 1)
  assert.doesNotMatch(JSON.stringify(compacted), /old question|backup answer/)
  records.length = 0
  loop.invalidateRecordsCache()
  await assert.rejects(loop.resolveSidechatModel(fallback.source), /来源/)
  const fresh = await loop.sidechatSnapshot()
  assert.equal(fresh.lastRecordId, undefined)
  assert.doesNotMatch(JSON.stringify(fresh), /old question|updated requirement|backup answer/)
})

test('sidechat: interrupted parallel tools and their opaque assistant replay remain indivisible', async () => {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  let first!: () => void
  const started = new Promise<void>(resolve => { first = resolve })
  const slow = testTool('Slow', { execute: async () => { first(); await wait; return { ok: true, content: 'second result' } } })
  let step = 0
  const { loop, records } = sidechatFixture({
    name: 'fake', async createMessage() {
      if (++step > 1) return { content: 'done', toolCalls: [] }
      return { content: 'both calls', reasoningDetails: [{ data: 'opaque' }],
        toolCalls: [{ name: 'Fast', input: {}, id: 'fast' }, { name: 'Slow', input: {}, id: 'slow' }] }
    },
  }, [testTool('Fast'), slow])
  const turn = loop.run({ text: 'keep me' })
  try {
    await started
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(records.filter(record => record.type === 'tool_result').length, 1)
    const partial = await loop.sidechatSnapshot()
    assert.equal(partial.lastRecordId, records[0]!.id)
    assert.match(JSON.stringify(partial), /keep me/)
    assert.doesNotMatch(JSON.stringify(partial.contextItems), /both calls|opaque|Fast result|lost in transport/)
  } finally {
    release()
    await turn
  }
  const complete = await loop.sidechatSnapshot()
  assert.match(JSON.stringify(complete.contextItems), /both calls/)
  assert.deepEqual(complete.contextItems.flatMap(item => item.kind === 'tool_result' ? [item.content] : []), ['Fast result', 'second result'])
})

test('sidechat branch: single corrected fork, isolated follow-up and no tool execution or replay', async () => {
  const requests: ModelRequest[] = []
  let executions = 0
  let workspace = 'first'
  const { loop, records } = sidechatFixture({
    name: 'fake',
    async replaySources() { return { responseSource: workspace } },
    async createMessage(req) {
      req.onResponseSource?.(workspace)
      if (!req.sidechat) return { content: 'original answer', toolCalls: [] }
      requests.push(req)
      if (requests.length === 2) {
        req.onTextDelta?.('visible partial')
        return { content: '', toolCalls: [{ id: 'forbidden', name: 'Write', input: {} }],
          reasoningContent: 'hidden-reason', responseItems: [{ id: 'opaque' }] }
      }
      return { content: 'answer ' + requests.length, toolCalls: [] }
    },
  }, [testTool('Write', { execute: async () => { executions++; return { ok: true, content: 'executed' } } })])
  await loop.run({ text: 'first choice' })
  const correction: SessionRecord = { type: 'message', role: 'user', id: 'new', content: 'use blue', createdAt: 'now' }
  records.push(correction)
  loop.noteRecordAppended(correction)
  const original = structuredClone(records)
  const snapshot = await loop.sidechatSnapshot()
  const branch = await SidechatBranch.open(loop)
  assert.equal((await branch.ask(loop, { text: 'which color?' })).content, 'answer 1')
  const first = requests[0]!
  assert.equal(first.sidechat!.previousInputCount, snapshot.stableInputCount)
  assert.deepEqual(first.contextItems!.slice(0, -3), snapshot.contextItems)
  assert.match(JSON.stringify(first.contextItems!.at(-4)), /use blue/)
  assert.equal(first.tools![0]!.name, 'Write')
  assert.equal('execute' in first.tools![0]!, false)
  const policy = buildResponsesPayload(first).input.at(-3)!
  assert.ok('role' in policy && policy.role === 'developer')
  const blocked = await branch.ask(loop, { text: 'run forbidden request' })
  assert.equal(blocked.content, 'visible partial')
  assert.match(blocked.toolNotice!, /主对话/)
  assert.equal(requests.length, 2)
  assert.equal(executions, 0)
  assert.deepEqual(records, original)
  await loop.run({ text: 'subsequent parent edit' })
  await branch.ask(loop, { text: 'explain', quotes: [{ source: { kind: 'file', path: 'src/a.ts', startLine: 1, endLine: 1 }, text: 'unsaved' }] })
  const last = requests.at(-1)!
  assert.equal(last.promptCacheKey, first.promptCacheKey)
  assert.notEqual(last.turnId, first.turnId)
  assert.deepEqual(last.contextItems!.slice(0, -2), first.contextItems)
  assert.match(JSON.stringify(last.contextItems), /answer 1.*unsaved.*explain/)
  assert.doesNotMatch(JSON.stringify(last.contextItems), /forbidden|visible partial|opaque|hidden-reason|subsequent parent edit/)
  workspace = 'changed'
  await assert.rejects(branch.ask(loop, { text: 'not sent' }), /来源/)
  assert.equal(branch.closed, true)
  assert.equal(requests.length, 3)
})

test('sidechat branch: parent and child cancellation are independent, late output is not committed', async () => {
  function gate() {
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    return { promise, resolve }
  }
  const started = gate()
  const release = gate()
  const asking = gate()
  const finish = gate()
  const main = new AbortController()
  const deltas: string[] = []
  let parentSignal!: AbortSignal
  let childSignal!: AbortSignal
  const { loop } = sidechatFixture({
    name: 'fake',
    async createMessage(req) {
      if (!req.sidechat) {
        parentSignal = req.retry!.signal!
        started.resolve()
        await release.promise
      } else if (!childSignal) {
        childSignal = req.retry!.signal!
        req.onTextDelta?.('partial')
        asking.resolve()
        await finish.promise
        req.onTextDelta?.('late')
      } else {
        assert.doesNotMatch(JSON.stringify(req.messages), /cancel this|partial|late reply/)
        assert.equal(req.retry!.signal!.aborted, false)
      }
      return { content: 'late reply', toolCalls: [] }
    },
  })
  const running = loop.run({ text: 'parent' }, main.signal)
  await started.promise
  const branch = await SidechatBranch.open(loop)
  const pending = branch.ask(loop, { text: 'cancel this' }, { onTextDelta: delta => deltas.push(delta) })
  await asking.promise
  await assert.rejects(branch.ask(loop, { text: 'overlap' }), /等待/)
  branch.cancel()
  assert.equal(parentSignal.aborted, false)
  assert.equal(childSignal.aborted, true)
  finish.resolve()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(deltas, ['partial'])
  main.abort()
  release.resolve()
  await running.catch(error => assert.equal(error.name, 'AbortError'))
  await branch.ask(loop, { text: 'try again' })
  branch.close()
  await assert.rejects(branch.ask(loop, { text: 'closed' }), /关闭/)
})

for (const entry of ['submit', 'queue replay', 'steer'] as const) {
  test('quote material does not activate references through ' + entry, async t => {
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('No network in quote regression') })
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'quoted-refs-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))
    const records: SessionRecord[] = []
    const requests: unknown[][] = []
    const imported: string[] = []
    const quotedSession = '11111111-1111-4111-8111-111111111111'
    const intendedSession = '22222222-2222-4222-8222-222222222222'
    await writeFile(path.join(cwd, 'other.txt'), 'UNSELECTED_FIXTURE_TEXT')
    await writeFile(path.join(cwd, 'explicit.txt'), 'EXPLICIT_FIXTURE_TEXT')
    await copyFile(fixtureImagePath('transparent.png'), path.join(cwd, 'quoted.png'))
    await copyFile(fixtureImagePath('transparent.png'), path.join(cwd, 'explicit.png'))
    const excerpt = 'ANSWER_FROM_SIDE @other.txt @quoted.png hanekawa://session/' + quotedSession
    const raw = composeMessage('KEEP_DRAFT @explicit.txt @explicit.png hanekawa://session/' + intendedSession, [], [
      { text: excerpt, source: { kind: 'sidechat', sessionId: 's', messageId: 'm' } },
      { text: 'From the file preview: @quoted.png', source: { kind: 'file', path: 'code.ts', startLine: 3, endLine: 3 } },
    ])
    const queueRecords: SessionRecord[] = []
    const persist = async (_: string, record: SessionRecord) => { queueRecords.push(record) }
    const queue = new MessageQueue('s', [], persist)
    const queued = await queue.enqueue({ text: raw })
    const reopened = new MessageQueue('s', queueRecords, persist)
    const loop = new AgentLoop({
      provider: { name: 'offline-fake', async createMessage(request) {
        requests.push(buildResponsesPayload(request, { codex: true }).input)
        return { content: 'ok', toolCalls: [] }
      } },
      model: 'fake-model', tools: [], contextBuilder: new ContextBuilder(),
      toolRunner: new ToolRunner([], new PermissionGate(async () => true), { onRecord: async () => {} }),
      toolContext: { cwd, sessionId: 's', readFiles: new Set() },
      recordStream: recordStreamFor(records),
      imageAttachments: { importImage: async (_, _bytes, name) => {
        imported.push(name)
        return { ok: true, value: { ref: makeImageAttachmentRef({ id: name, ownerSessionId: 's', name }) } }
      } },
      attachmentBytes: { readSendBytes: async () => ({
        ok: true, value: { bytes: await loadFixtureBytes('transparent.png'), mimeType: 'image/png' },
      }) },
      ...(entry === 'steer' ? { steer: { pending: () => reopened.pending(), consume: async id => { await reopened.consume(id) } } } : {}),
    })
    if (entry === 'steer') await loop.run({ text: 'thread in flight' })
    else if (entry === 'queue replay') await loop.run(queuedMessageToInput(reopened.peek()!), undefined, 'replay', { sourceQueuedMessageId: queued.id })
    else await loop.run({ text: raw })

    const payload = JSON.stringify(requests.at(-1))
    assert.equal(payload.split(excerpt).length, 2, 'quote preserved once in actual payload')
    assert.match(payload, /KEEP_DRAFT/)
    assert.match(payload, /EXPLICIT_FIXTURE_TEXT/)
    assert.doesNotMatch(payload, /UNSELECTED_FIXTURE_TEXT/)
    assert.deepEqual(imported, ['explicit.png'])
    const message = records.find(r => r.type === 'message' && r.role === 'user' && r.content === raw)
    assert.ok(message?.type === 'message')
    if (entry !== 'submit') assert.equal(message.sourceQueuedMessageId, queued.id)
    const refs = records.filter(r => r.type === 'session_reference_context').flatMap(r => r.references.map(ref => ref.sessionId))
    assert.deepEqual(refs, [intendedSession])
    if (entry === 'steer') assert.deepEqual(reopened.pending(), [])
  })
}

test('sidechat branch: Anthropic cold fork respects cache settings without latching parent TTL', async t => {
  t.after(resetCacheTTLEvaluation)
  const previous = process.env.HANEKAWA_DISABLE_PROMPT_CACHING
  delete process.env.HANEKAWA_DISABLE_PROMPT_CACHING
  t.after(() => {
    if (previous === undefined) delete process.env.HANEKAWA_DISABLE_PROMPT_CACHING
    else process.env.HANEKAWA_DISABLE_PROMPT_CACHING = previous
  })
  const short = { settings: { cache: { ttl1h: false } }, env: { HANEKAWA_PROMPT_CACHE_1H: '1' } }
  const long = { settings: { cache: { ttl1h: true } } }
  const wire: { side: boolean; markers: string[] }[] = []
  const { loop } = sidechatFixture({
    name: 'anthropic',
    async createMessage(request) {
      const payload = buildAnthropicPayload(request)
      wire.push({ side: Boolean(request.sidechat),
        markers: JSON.stringify(payload).match(/"cache_control":\{[^}]+\}/g) ?? [] })
      return { content: 'done', toolCalls: [] }
    },
  }, [testTool('Read')], undefined, short)

  resetCacheTTLEvaluation()
  const branch = await SidechatBranch.open(loop)
  try {
    await branch.ask(loop, { text: 'cold branch' })
    assert.ok(wire[0]!.markers.length >= 3, 'tool, system and message breakpoints exist')
    assert.ok(wire[0]!.markers.every(marker => !marker.includes('1h')))
    assert.equal(promptCacheTtlMs(long), 3_600_000, 'only a main request may latch its config')
    await loop.run({ text: 'parent after branch' })
    assert.equal(promptCacheTtlMs(long), 300_000)
    await branch.ask(loop, { text: 'branch follow-up' })
    assert.deepEqual(wire.map(entry => entry.side), [true, false, true])
    assert.ok(wire.every(entry => entry.markers.length >= 3 && entry.markers.every(marker => !marker.includes('1h'))))
  } finally {
    branch.close()
  }
})
