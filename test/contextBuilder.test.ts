import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod/v3'
import { buildResponsesInput } from '../src/config/providers/responsesPayload.js'
import { appendLine, readTail } from '../src/sessions/transcript.js'
import { ContextBuilder, INSTRUCTIONS_MESSAGE_ID, type BuildContextInput } from '../src/harness/contextBuilder.js'
import {
  countTextTokens,
  countSessionRecordTokens,
  getAvailableTokensForOverhead,
  requestOverhead,
} from '../src/prompts/budget.js'
import type { ReadFileState, SessionRecord, Tool } from '../src/harness/types.js'
import { makeImageAttachmentRef } from './helpers/imageFixtures.js'

const contextWindow = (contextWindow: number) => ({ contextWindow, summaryOutputTokens: 0 })

const tool: Tool = {
  name: 'Read',
  description: 'Read a file from disk',
  inputSchema: z.object({}).strict(),
  riskLevel: 'safe',
  execute: async () => ({ ok: true, content: '' }),
}

test('ContextBuilder injects layered system and user context', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(8000))
  const records: SessionRecord[] = [{
    type: 'message',
    id: 'u1',
    role: 'user',
    content: 'hello',
    createdAt: '2026-05-10T00:00:00.000Z',
  }]

  const built = await builder.build({
    records,
    tools: [tool],
    system: 'custom system',
    now: new Date('2026-05-10T12:00:00.000Z'),
  })

  assert.match(built.system ?? '', /custom system/)
  assert.match(built.system ?? '', /You are Hanekawa/)
  assert.match(built.system ?? '', /lyutianjian/)
  assert.ok(built.system?.includes('[source](src/app.ts#L42)'))
  assert.match(built.system ?? '', /# Doing tasks/)
  assert.match(built.system ?? '', /# Using your tools/)
  assert.match(built.system ?? '', /Prefer dedicated tools over Bash/)
  assert.deepEqual(built.systemBlocks?.map((block) => block.slice(0, 40)), [
    'You are Hanekawa, an interactive coding ',
    '# System\n - All text you output outside ',
    '# Doing tasks\n - The user will request s',
    '# Executing actions with care\n\nConsider ',
    '# Using your tools\n - Prefer dedicated t',
    '# Tone and style\n - Only use emojis if t',
    '# Text output (does not apply to tool ca',
    '__HANEKAWA_SYSTEM_PROMPT_DYNAMIC_BOUNDAR',
    'custom system',
  ])
  // The turn-varying block sits at the tail, behind the history it must not
  // invalidate (spec §6.2).
  const last = built.contextItems[built.contextItems.length - 1]
  assert.equal(last?.kind, 'message')
  assert.equal(last.message.id, 'meta:user-context')
  assert.match(last.message.content, /Today's date is 2026\/05\/10/)
  assert.doesNotMatch(last.message.content, /Read: Read a file from disk/)
  assert.doesNotMatch(built.system ?? '', /Read: Read a file from disk/)
})

test('a provider baseline keeps the history the local estimate over-counts', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(8000))
  const records: SessionRecord[] = [
    { type: 'message', id: 'old', role: 'user', content: 'old '.repeat(6000), createdAt: '2026-05-10T00:00:00.000Z' },
    { type: 'message', id: 'new', role: 'user', content: 'read file', createdAt: '2026-05-10T00:00:01.000Z' },
  ]
  const estimateOnly = await builder.build({ records, tools: [] })
  assert.ok(estimateOnly.selection.trimmed.count > 0, 'the estimate alone trims the history')

  const measured = await builder.build({
    records,
    tools: [],
    usageBaseline: { tokens: 6900, localEstimate: estimateOnly.inputTokens },
  })
  assert.equal(measured.selection.trimmed.count, 0)
  assert.ok(measured.contextItems.some((item) => item.kind === 'message' && item.message.id === 'old'))
})

test('ContextBuilder excludes message queue records from model context', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(8000))
  const records: SessionRecord[] = [{
    id: 'queue-event-1',
    type: 'message_queue',
    operation: 'enqueue',
    message: {
      id: 'queued-1',
      content: 'not submitted yet',
      priority: 'next',
      createdAt: '2026-07-14T00:00:00.000Z',
    },
    createdAt: '2026-07-14T00:00:00.000Z',
  }]

  const built = await builder.build({ records, tools: [], system: 'system' })
  assert.doesNotMatch(JSON.stringify(built.contextItems), /not submitted yet/)
})

test('the trailing user context never splits a tool_use from its tool_result', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(50_000))
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'u1',
      role: 'user',
      content: 'read it',
      createdAt: '2026-05-10T00:00:00.000Z',
    },
    {
      type: 'tool_use',
      id: 'call-1',
      tool: 'Read',
      input: {},
      riskLevel: 'safe',
      createdAt: '2026-05-10T00:00:01.000Z',
    },
    {
      type: 'tool_result',
      id: 'result-1',
      toolUseId: 'call-1',
      tool: 'Read',
      ok: true,
      content: 'file body',
      createdAt: '2026-05-10T00:00:02.000Z',
    },
  ]

  const built = await builder.build({ records, tools: [], system: 'system' })
  const ids = built.contextItems.map((item) => {
    if (item.kind === 'message') return item.message.id
    return item.kind === 'tool_use' ? item.id : `result:${item.toolUseId}`
  })

  assert.ok(ids.indexOf('call-1') < ids.indexOf('result:call-1'))
  assert.equal(ids.at(-1), 'meta:user-context', 'the varying block belongs after the pair, not inside it')
})

test('ContextBuilder can build a reduced system prompt from enabled sections', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000), undefined, ['intro', 'doing-tasks'])

  const built = await builder.build({
    records: [],
    tools: [],
    includeUserContext: false,
  })

  assert.match(built.system ?? '', /You are Hanekawa/)
  assert.match(built.system ?? '', /# Doing tasks/)
  assert.doesNotMatch(built.system ?? '', /# Using your tools/)
  assert.doesNotMatch(built.system ?? '', /# Tone and style/)
  assert.deepEqual(built.systemBlocks?.map((block) => block.slice(0, 40)), [
    'You are Hanekawa, an interactive coding ',
    '# Doing tasks\n - The user will request s',
  ])
})

test('ContextBuilder carries image refs onto message and tool_result context items', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(50_000))
  const userImage = makeImageAttachmentRef({ id: 'img-u1', name: 'prompt.png' })
  const resultImage = makeImageAttachmentRef({ id: 'img-t1', name: 'screenshot.png' })
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'u1',
      role: 'user',
      content: 'look at this',
      createdAt: '2026-09-08T00:00:00.000Z',
      images: [userImage],
    },
    {
      type: 'at_mention_context',
      id: 'at1',
      userMessageId: 'u1',
      turnId: 't1',
      createdAt: '2026-09-08T00:00:01.000Z',
      files: [],
      content: '<system-reminder>code text only</system-reminder>',
    },
    {
      id: 't1',
      type: 'tool_use',
      tool: 'Read',
      input: { filePath: 'screenshot.png' },
      riskLevel: 'safe',
      createdAt: '2026-09-08T00:00:02.000Z',
      turnId: 't1',
    },
    {
      id: 'r1',
      type: 'tool_result',
      toolUseId: 't1',
      tool: 'Read',
      ok: true,
      content: '[Image 1: screenshot.png; …]',
      createdAt: '2026-09-08T00:00:03.000Z',
      turnId: 't1',
      images: [resultImage],
    },
  ]

  const built = await builder.build({
    records,
    tools: [],
    includeUserContext: false,
  })

  const userItem = built.contextItems.find((item) => item.kind === 'message' && item.message.id === 'u1')
  assert.ok(userItem?.kind === 'message')
  assert.deepEqual(userItem.message.images, [userImage])

  const resultItem = built.contextItems.find((item) => item.kind === 'tool_result' && item.toolUseId === 't1')
  assert.ok(resultItem?.kind === 'tool_result')
  assert.deepEqual(resultItem.images, [resultImage])

  // The at-mention record stays code-text-only: images belong to the user
  // message, never to the mention expansion (design doc §5.1).
  const mentionItem = built.contextItems.find((item) => item.kind === 'message' && item.message.id === 'at1')
  assert.ok(mentionItem?.kind === 'message')
  assert.equal('images' in mentionItem.message, false)

  // The message projection preserves the refs too — providers read both shapes.
  assert.deepEqual(built.messages.find((message) => message.id === 'u1')?.images, [userImage])
})

test('ContextBuilder injects at-mention context records as hidden user context', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000))
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'u1',
      role: 'user',
      content: 'explain @src/a.py',
      createdAt: '2026-06-02T00:00:00.000Z',
    },
    {
      type: 'at_mention_context',
      id: 'at1',
      userMessageId: 'u1',
      turnId: 't1',
      createdAt: '2026-06-02T00:00:01.000Z',
      files: [{
        path: '/repo/src/a.py',
        displayPath: 'src/a.py',
        lineStart: 1,
        lineEnd: 1,
        truncated: false,
      }],
      content: '<system-reminder>\n<file path="src/a.py" lines="1-1">\nprint(1)\n</file>\n</system-reminder>',
    },
  ]

  const built = await builder.build({
    records,
    tools: [],
    includeUserContext: false,
  })

  const context = built.contextItems.filter((item) => item.kind === 'message').map((item) => item.message.content).join('\n')
  assert.match(context, /<file path="src\/a.py" lines="1-1">/)
  assert.match(context, /print\(1\)/)
})

test('ContextBuilder build input can override enabled system sections', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000), undefined, ['intro', 'system'])

  const built = await builder.build({
    records: [],
    tools: [],
    includeUserContext: false,
    enabledSections: ['using-tools'],
  })

  assert.doesNotMatch(built.system ?? '', /You are Hanekawa/)
  assert.doesNotMatch(built.system ?? '', /# System/)
  assert.match(built.system ?? '', /# Using your tools/)
})

test('ContextBuilder puts the permission mode reminder on the tail, not in the system prompt', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000))
  const build = (permissionMode: 'plan' | 'auto' | 'default') => builder.build({
    records: [{ type: 'message', id: 'u1', role: 'user', content: 'hi', createdAt: '2026-05-10T00:00:00.000Z' }],
    tools: [],
    includeUserContext: false,
    permissionMode,
  })

  const plan = await build('plan')
  const tail = plan.contextItems.at(-1)
  assert.equal(tail?.kind === 'message' ? tail.message.transient : undefined, true)
  const reminder = tail?.kind === 'message' ? tail.message.content : ''
  assert.match(reminder, /Plan mode is active/)
  assert.match(reminder, /AskUserQuestion for unresolved requirements/)
  assert.match(reminder, /always use ExitPlanMode/)
  assert.doesNotMatch(plan.system ?? '', /Plan mode/)

  const auto = await build('auto')
  const normal = await build('default')
  assert.equal(auto.system, plan.system)
  assert.equal(normal.system, plan.system)
  assert.equal(normal.contextItems.length, 1)
})

test('ContextBuilder injects available skills as system reminder', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000))

  const built = await builder.build({
    records: [],
    tools: [{
      ...tool,
      name: 'Skill',
      description: 'Execute a skill within the main conversation',
    }],
    skills: [
      { name: 'debugging', description: 'Use when diagnosing bugs', content: 'Debug content' },
      { name: 'tdd', description: 'Test-driven development', content: 'TDD content' },
    ],
    now: new Date('2026-05-10T12:00:00.000Z'),
  })

  const first = built.contextItems[0]
  assert.equal(first?.kind, 'message')
  assert.doesNotMatch(first.message.content, /The following skills are available for use with the Skill tool/)
  assert.match(built.system ?? '', /The following skills are available for use with the Skill tool/)
  assert.match(built.system ?? '', /- debugging: Use when diagnosing bugs/)
  assert.match(built.system ?? '', /- tdd: Test-driven development/)
  assert.doesNotMatch(built.system ?? '', /Skill: Execute a skill within the main conversation/)
  assert.doesNotMatch(built.system ?? '', /skill_debugging/)
})

test('ContextBuilder invalidates cached skills section when skills change', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000))

  const first = await builder.build({
    records: [],
    tools: [],
    skills: [
      { name: 'debugging', description: 'Use when diagnosing bugs', content: 'Debug content' },
    ],
    includeUserContext: false,
  })
  const second = await builder.build({
    records: [],
    tools: [],
    skills: [
      { name: 'review', description: 'Use when reviewing code', content: 'Review content' },
    ],
    includeUserContext: false,
  })

  assert.match(first.system ?? '', /- debugging: Use when diagnosing bugs/)
  assert.match(second.system ?? '', /- review: Use when reviewing code/)
  assert.doesNotMatch(second.system ?? '', /debugging/)
})

test('ContextBuilder activates file-matched skills from read files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-context-'))
  const builder = new ContextBuilder(undefined, contextWindow(5000))
  try {
    const file = path.join(dir, 'src', 'App.tsx')
    const toolContext = {
      cwd: dir,
      sessionId: 's1',
      readFiles: new Set<string>([file]),
      invokedSkills: new Map<string, { content: string; timestamp: number }>(),
    }

    const built = await builder.build({
      records: [],
      tools: [],
      skills: [
        {
          name: 'react',
          description: 'React guidance',
          content: 'Prefer small components.',
          inclusion: 'fileMatch',
          paths: ['src/**/*.tsx'],
        },
        {
          name: 'sql',
          description: 'SQL guidance',
          content: 'Use parameterized queries.',
          inclusion: 'fileMatch',
          paths: ['src/**/*.sql'],
        },
      ],
      toolContext,
      now: new Date('2026-05-10T12:00:00.000Z'),
    })

    const userContext = built.contextItems[0]
    assert.equal(userContext?.kind, 'message')
    assert.match(userContext.message.content, /# activeSkills/)
    assert.match(userContext.message.content, /## react/)
    assert.match(userContext.message.content, /Prefer small components\./)
    assert.doesNotMatch(userContext.message.content, /Use parameterized queries/)
    assert.doesNotMatch(built.system ?? '', /react: React guidance/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ContextBuilder keeps always and invoked skills out of the uncached tail', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000))
  const built = await builder.build({
    records: [],
    tools: [],
    skills: [{ name: 'house-style', description: 'House style', content: 'Always use tabs.', inclusion: 'always' }],
    toolContext: {
      cwd: process.cwd(),
      sessionId: 's1',
      readFiles: new Set(),
      invokedSkills: new Map([['debugging', { content: 'Debug skill body', timestamp: 1 }]]),
    },
  })

  assert.match(built.system ?? '', /## house-style\nAlways use tabs\./)
  const tail = built.contextItems.at(-1)
  assert.equal(tail?.kind === 'message' ? tail.message.id : undefined, 'meta:user-context')
  assert.doesNotMatch(tail?.kind === 'message' ? tail.message.content : '', /Always use tabs|Debug skill body|activeSkills/)
})
test('ContextBuilder budgets messages and tool records together', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(7000))
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old',
      role: 'user',
      content: 'old '.repeat(8000),
      createdAt: '2026-05-10T00:00:00.000Z',
    },
    {
      type: 'message',
      id: 'new',
      role: 'user',
      content: 'read it',
      createdAt: '2026-05-10T00:01:00.000Z',
    },
    {
      type: 'tool_use',
      id: 'call-1',
      tool: 'Read',
      input: { filePath: 'a.txt' },
      riskLevel: 'safe',
      createdAt: '2026-05-10T00:02:00.000Z',
    },
    {
      type: 'tool_result',
      id: 'result-1',
      toolUseId: 'call-1',
      tool: 'Read',
      ok: true,
      content: 'file body',
      createdAt: '2026-05-10T00:03:00.000Z',
    },
  ]

  const built = await builder.build({
    records,
    tools: [],
    includeUserContext: false,
  })

  assert.ok(!built.contextItems.some((item) => item.kind === 'message' && item.message.id === 'old'))
  assert.ok(built.contextItems.some((item) => item.kind === 'message' && item.message.id === 'new'))
  assert.ok(built.contextItems.some((item) => item.kind === 'tool_use' && item.id === 'call-1'))
  assert.ok(built.contextItems.some((item) => item.kind === 'tool_result' && item.toolUseId === 'call-1'))
})

test('the build reports the fixed cost it handed the budget', async () => {
  // The system prompt, the instruction files folded into it and the declared
  // tool schemas are what the request carries before any history; the budget
  // and the compaction check both read this one number.
  const apiInputSchema = {
    type: 'object',
    properties: { path: { type: 'string' }, body: { type: 'string', description: 'b'.repeat(900) } },
    required: ['path'],
  }
  const wideTool: Tool = {
    name: 'Write',
    description: 'Write a file',
    inputSchema: z.object({ path: z.string() }),
    apiInputSchema,
    riskLevel: 'confirm',
    execute: async () => ({ ok: true, content: '' }),
  }
  const builder = new ContextBuilder(undefined, contextWindow(9000))
  const instructions = '# AGENTS.md\n' + 'Always run the tests. '.repeat(100)

  const built = await builder.build({
    records: [{ type: 'message', id: 'u1', role: 'user', content: 'hi', createdAt: '2026-05-10T00:00:00.000Z' }],
    tools: [wideTool],
    projectContext: instructions,
    includeUserContext: false,
  })

  const instructionsMessage = built.messages.find((message) => message.id === INSTRUCTIONS_MESSAGE_ID)
  assert.ok(instructionsMessage)
  assert.equal(
    built.overhead.systemTokens,
    countTextTokens(`${built.system}\n\n${instructionsMessage.content}`),
  )
  // Measured from the schema the payload builder sends, not from the zod input.
  assert.equal(
    built.overhead.toolSchemaTokens,
    countTextTokens(`${wideTool.name}\n${wideTool.description}\n${JSON.stringify(apiInputSchema)}`),
  )
  assert.equal(built.overhead.total, built.overhead.systemTokens + built.overhead.toolSchemaTokens)
  // And the history this build selected was sized against exactly that:
  assert.equal(
    built.selection.availableTokens,
    getAvailableTokensForOverhead(contextWindow(9000), built.overhead.total),
  )
})

test('a long instruction file and a wide tool schema take budget from the oldest history', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(9000))
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old',
      role: 'user',
      content: 'old '.repeat(2_500),
      createdAt: '2026-05-10T00:00:00.000Z',
    },
    {
      type: 'message',
      id: 'new',
      role: 'user',
      content: 'now',
      createdAt: '2026-05-10T00:01:00.000Z',
    },
  ]

  const plain = await builder.build({ records, tools: [], includeUserContext: false })
  assert.ok(!plain.selection.trimmed.ids.includes('message:user:old'))

  const loaded = await builder.build({
    records,
    tools: [{
      name: 'Write',
      description: 'Write a file',
      inputSchema: z.object({ path: z.string() }),
      apiInputSchema: { type: 'object', properties: { body: { type: 'string', description: 'b'.repeat(4_000) } } },
      riskLevel: 'confirm',
      execute: async () => ({ ok: true, content: '' }),
    }],
    projectContext: '# AGENTS.md\n' + 'Always run the tests. '.repeat(300),
    includeUserContext: false,
  })

  assert.ok(loaded.selection.trimmed.ids.includes('message:user:old'))
  // The difference the record sees is exactly the difference in fixed cost.
  assert.equal(
    plain.selection.availableTokens - loaded.selection.availableTokens,
    loaded.overhead.total - plain.overhead.total,
  )
})

test('two builds of the same conversation measure the same fixed cost', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(9000))
  const input: BuildContextInput = {
    records: [{ type: 'message', id: 'u1', role: 'user', content: 'hi', createdAt: '2026-05-10T00:00:00.000Z' }],
    tools: [tool],
    includeUserContext: false,
  }

  const first = await builder.build(input)
  const second = await builder.build(input)

  assert.deepEqual(second.overhead, first.overhead)
  assert.equal(second.system, first.system)
  assert.equal(second.selection.availableTokens, first.selection.availableTokens)
})

test('full request estimates use the serving model image strategy for history', async () => {
  const image = makeImageAttachmentRef({ width: 2000, height: 1125 })
  const history = { type: 'message' as const, id: 'history', role: 'user' as const, content: 'history', createdAt: '', images: [image, { ...image, id: 'second-image' }] }
  const input: BuildContextInput = {
    records: [history, { type: 'message', id: 'latest', role: 'user', content: 'continue', createdAt: '' }],
    tools: [], includeUserContext: false, enabledSections: [],
  }
  const builder = new ContextBuilder(undefined, contextWindow(5000))
  const text = await builder.build({ ...input, imageTokenStrategy: 'none' })
  const anthropic = await builder.build({ ...input, imageTokenStrategy: 'anthropic' })
  const openai = await builder.build({ ...input, imageTokenStrategy: 'openai' })
  assert.equal(anthropic.inputTokens - text.inputTokens, 6000, 'both images cost 3000 tokens before trimming')
  assert.equal(openai.inputTokens - text.inputTokens, 2210, 'both images cost 1105 tokens for OpenAI')
  assert.ok(anthropic.selection.trimmed.ids.includes('message:user:history'))
  assert.equal(openai.selection.trimmed.count, 0)
  assert.deepEqual(anthropic.messages.map((message) => message.id), ['latest'])
})

test('an oversized latest instruction stays pinned instead of being replaced by older history', async () => {
  const built = await new ContextBuilder(undefined, contextWindow(4000)).build({
    system: 's'.repeat(10_500),
    records: [
      { type: 'message', id: 'old', role: 'user', content: 'old', createdAt: '' },
      { type: 'message', id: 'latest', role: 'user', content: 'latest instruction '.repeat(2000), createdAt: '' },
    ],
    transientUserContext: ['transient reminder'], tools: [], includeUserContext: false,
  })
  assert.ok(built.messages.some((message) => message.id === 'latest'))
  assert.ok(built.selection.overflowTokens > 0, 'an exhausted history budget must still report pinned overflow')
})

test('ContextBuilder uses latest compact boundary as prior context summary', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(8000))
  const records: SessionRecord[] = [
    {
      type: 'message',
      id: 'old',
      role: 'user',
      content: 'old detail',
      createdAt: '2026-05-10T00:00:00.000Z',
    },
    {
      type: 'compact_boundary',
      id: 'compact-1',
      summary: 'summary of old detail',
      preTokens: 1234,
      createdAt: '2026-05-10T00:01:00.000Z',
    },
    {
      type: 'message',
      id: 'new',
      role: 'user',
      content: 'new detail',
      createdAt: '2026-05-10T00:02:00.000Z',
    },
  ]

  const built = await builder.build({
    records,
    tools: [],
    includeUserContext: false,
  })

  assert.ok(!built.contextItems.some((item) => item.kind === 'message' && item.message.id === 'old'))
  assert.ok(built.contextItems.some((item) => item.kind === 'message' && item.message.id === 'compact-1' && /summary of old detail/.test(item.message.content)))
  assert.ok(built.contextItems.some((item) => item.kind === 'message' && item.message.id === 'new'))
})

test('ContextBuilder builds the post-compact restore from recent files and skills', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-context-'))
  const builder = new ContextBuilder(undefined, contextWindow(50_000))
  try {
    const file = path.join(dir, 'a.ts')
    await writeFile(file, 'export const a = 2', 'utf8')
    const toolContext = {
      cwd: dir,
      sessionId: 's1',
      readFiles: new Set<string>(),
      readFileState: new Map<string, ReadFileState>([
        [file, { content: 'export const a = 1', timestamp: 10, mtimeMs: 10, size: 18 }],
      ]),
      invokedSkills: new Map([
        ['debugging', { content: 'Debug skill body', timestamp: 20 }],
      ]),
    }
    const restore = await builder.buildPostCompactRestore(toolContext)
    assert.ok(restore.files)
    assert.ok(restore.files.includes(`# restoredFile ${file}`))
    assert.match(restore.files, /export const a = 2/)
    assert.doesNotMatch(restore.files, /export const a = 1/)
    assert.equal(toolContext.readFileState.get(file)?.content, 'export const a = 2')
    assert.match(restore.files, /restoredSkill debugging/)
    assert.match(restore.files, /Debug skill body/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ContextBuilder renders a boundary\'s stored restore without rebuilding it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-context-'))
  const builder = new ContextBuilder(undefined, contextWindow(50_000))
  try {
    const file = path.join(dir, 'a.ts')
    await writeFile(file, 'export const a = 2', 'utf8')
    const toolContext = {
      cwd: dir,
      sessionId: 's1',
      readFiles: new Set<string>(),
      readFileState: new Map<string, ReadFileState>([
        [file, { content: 'export const a = 1', timestamp: 10, mtimeMs: 10, size: 18 }],
      ]),
    }

    const built = await builder.build({
      records: [{
        type: 'compact_boundary',
        id: 'compact-1',
        summary: 'summary',
        preTokens: 1234,
        postCompactRestore: 'consumed',
        restoredContext: 'stored restore',
        createdAt: '2026-05-10T00:01:00.000Z',
      }],
      tools: [],
      includeUserContext: false,
      toolContext,
    })

    const restore = built.contextItems.find((item) => item.kind === 'message' && item.message.id === 'compact-1:restore')
    assert.equal(restore?.kind === 'message' ? restore.message.content : undefined, 'stored restore')
    assert.equal(restore?.kind === 'message' ? restore.message.transient : undefined, undefined)
    assert.equal(toolContext.readFileState.get(file)?.content, 'export const a = 1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ContextBuilder limits restored files by recency and budget', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-context-'))
  const builder = new ContextBuilder(undefined, contextWindow(50_000))
  try {
    const readFileState = new Map<string, ReadFileState>()
    for (let index = 0; index < 7; index++) {
      const file = path.join(dir, `file-${index}.ts`)
      await writeFile(file, `file ${index}`, 'utf8')
      readFileState.set(file, {
        content: `stale ${index}`,
        timestamp: index,
        mtimeMs: index,
        size: 6,
      })
    }

    const restore = await builder.buildPostCompactRestore({
      cwd: dir,
      sessionId: 's1',
      readFiles: new Set(),
      readFileState,
    })
    assert.ok(restore.files)
    assert.equal((restore.files.match(/# restoredFile/g) ?? []).length, 5)
    assert.match(restore.files, /file-6/)
    assert.doesNotMatch(restore.files, /file-0/)
    assert.doesNotMatch(restore.files, /stale 6/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ContextBuilder applies restore file budget after refreshing from disk', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-context-'))
  const builder = new ContextBuilder(undefined, contextWindow(50_000))
  try {
    const file = path.join(dir, 'large.ts')
    await writeFile(file, 'x'.repeat(30_000), 'utf8')

    const restore = await builder.buildPostCompactRestore({
      cwd: dir,
      sessionId: 's1',
      readFiles: new Set(),
      readFileState: new Map<string, ReadFileState>([
        [file, { content: 'small cached content', timestamp: 1, mtimeMs: 1, size: 20 }],
      ]),
    })
    assert.ok(restore.files)
    assert.match(restore.files, /\[\.\.\. restored content truncated for context budget \.\.\.\]/)
    assert.ok(restore.files.length < 30_000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ContextBuilder notes restored files that are no longer accessible', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-context-'))
  const builder = new ContextBuilder(undefined, contextWindow(50_000))
  try {
    const file = path.join(dir, 'missing.ts')
    const toolContext = {
      cwd: dir,
      sessionId: 's1',
      readFiles: new Set<string>([file]),
      readFileState: new Map<string, ReadFileState>([
        [file, { content: 'export const a = 1', timestamp: 10, mtimeMs: 10, size: 18 }],
      ]),
    }

    const restore = await builder.buildPostCompactRestore(toolContext)
    assert.ok(restore.files)
    assert.match(restore.files, new RegExp(`previously read file ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is no longer accessible`))
    assert.equal(toolContext.readFiles.has(file), false)
    assert.equal(toolContext.readFileState.has(file), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ContextBuilder injects environment context when env is provided', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000))

  const built = await builder.build({
    records: [],
    tools: [tool],
    env: {
      cwd: '/home/user/project',
      platform: 'linux',
      shell: 'bash',
      osVersion: 'Linux 6.1.0',
      isGitRepo: true,
      model: 'claude-opus-4-7',
    },
    now: new Date('2026-05-10T12:00:00.000Z'),
  })

  const first = built.contextItems[0]
  assert.equal(first?.kind, 'message')
  assert.doesNotMatch(first.message.content, /# Environment/)
  assert.match(built.system ?? '', /# Environment/)
  assert.match(built.system ?? '', /Primary working directory: \/home\/user\/project/)
  assert.match(built.system ?? '', /Is a git repository: true/)
  assert.match(built.system ?? '', /Platform: linux/)
  assert.match(built.system ?? '', /Shell: bash/)
  assert.match(built.system ?? '', /OS Version: Linux 6\.1\.0/)
  assert.match(built.system ?? '', /powered by the model claude-opus-4-7/)
})

test('ContextBuilder omits environment context when env is not provided', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000))

  const built = await builder.build({
    records: [],
    tools: [tool],
    now: new Date('2026-05-10T12:00:00.000Z'),
  })

  const first = built.contextItems[0]
  assert.equal(first?.kind, 'message')
  assert.doesNotMatch(first.message.content, /# Environment/)
  assert.doesNotMatch(first.message.content, /Primary working directory/)
})

test('Responses updates only changed sections and restores a fresh snapshot after compaction', async () => {
  const builder = new ContextBuilder()
  const records: SessionRecord[] = []
  const now = new Date(2026, 11, 15, 23)
  const input = { records, tools: [], now, permissionMode: 'auto' as const }
  const first = builder.responsesUpdate(input, ['A', 'B'])
  assert.ok(first?.permission)
  records.push({ type: 'responses_context', id: 'snapshot', turnId: 'one', createdAt: now.toISOString(), ...first })
  assert.equal(builder.responsesUpdate(input, ['A', 'B']), undefined)
  const next = builder.responsesUpdate({ ...input, now: new Date(2026, 11, 16) }, ['B', 'C'])
  assert.match(next?.date ?? '', /2026\/12\/16/)
  assert.deepEqual(next?.removedTools, ['A'])
  assert.deepEqual(next?.addedTools, ['C'])
  assert.equal(next?.permission, undefined)
  const other = await builder.build(input)
  assert.equal(other.messages.some(message => message.id === 'snapshot'), false)
  records.push({ type: 'compact_boundary', id: 'boundary', summary: 'work', preTokens: 100, createdAt: now.toISOString() })
  assert.deepEqual(builder.responsesUpdate(input, ['A', 'B']), first)
})

test('ContextBuilder keeps currentDate dynamic across midnight boundary', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000))

  const beforeMidnight = await builder.build({
    records: [],
    tools: [tool],
    now: new Date(2026, 4, 10, 23, 59),
  })
  const afterMidnight = await builder.build({
    records: [],
    tools: [tool],
    now: new Date(2026, 4, 11, 0, 1),
  })

  const before = beforeMidnight.contextItems[0]
  const after = afterMidnight.contextItems[0]
  assert.equal(before?.kind, 'message')
  assert.equal(after?.kind, 'message')
  assert.match(before.message.content, /Today's date is 2026\/05\/10/)
  assert.match(after.message.content, /Today's date is 2026\/05\/11/)
  assert.doesNotMatch(before.message.content, /Read: Read a file from disk/)
  assert.doesNotMatch(after.message.content, /Read: Read a file from disk/)
  assert.doesNotMatch(beforeMidnight.system ?? '', /Read: Read a file from disk/)
  assert.doesNotMatch(afterMidnight.system ?? '', /Read: Read a file from disk/)
  assert.doesNotMatch(beforeMidnight.system ?? '', /2026\/05\/10/)
  assert.doesNotMatch(afterMidnight.system ?? '', /2026\/05\/11/)
})

test('project context reads AGENTS.md and CLAUDE.md, nearest last', async () => {
  const { loadProjectContext, clearProjectContextCache } =
    await import('../src/services/context/projectContext.js')

  const parent = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-ctx-parent-'))
  const child = path.join(parent, 'child')
  clearProjectContextCache()

  try {
    await mkdir(child, { recursive: true })
    await writeFile(path.join(parent, 'CLAUDE.md'), 'from the parent', 'utf8')
    await writeFile(path.join(child, 'AGENTS.md'), 'from the child', 'utf8')
    // An unrelated instructions file name; nothing reads it.
    await writeFile(path.join(child, 'HANEKAWA.md'), 'from a name we dropped', 'utf8')
    // Local files and rules directories are not instruction sources.
    await writeFile(path.join(child, 'AGENTS.local.md'), 'from the local layer', 'utf8')
    await mkdir(path.join(child, '.hanekawa', 'rules'), { recursive: true })
    await writeFile(path.join(child, '.hanekawa', 'rules', 'style.md'), 'from a rules file', 'utf8')

    const context = await loadProjectContext(child)

    assert.doesNotMatch(context, /a name we dropped|from the local layer|from a rules file/)
    // AGENTS.md is read because the child has no CLAUDE.md of its own.
    assert.match(context, /from the child/)
    // The nearest file overrides its ancestors, so it has to be read after them.
    assert.ok(context.indexOf('from the parent') < context.indexOf('from the child'))
  } finally {
    clearProjectContextCache()
    await rm(parent, { recursive: true, force: true })
  }
})

test('one directory contributes one instruction file, CLAUDE.md first', async () => {
  const { loadProjectContext, clearProjectContextCache } =
    await import('../src/services/context/projectContext.js')

  const project = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-ctx-pair-'))
  clearProjectContextCache()

  try {
    // Repos that keep the two in sync would otherwise pay for the guide twice.
    await writeFile(path.join(project, 'CLAUDE.md'), 'the claude copy', 'utf8')
    await writeFile(path.join(project, 'AGENTS.md'), 'the agents copy', 'utf8')

    const context = await loadProjectContext(project)

    assert.match(context, /the claude copy/)
    assert.doesNotMatch(context, /the agents copy/)
  } finally {
    clearProjectContextCache()
    await rm(project, { recursive: true, force: true })
  }
})

test('project context is cached per cwd and invalidated per cwd', async () => {
  const { getProjectEntries, clearProjectContextCache } =
    await import('../src/services/context/projectContext.js')

  const projectA = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-ctx-a-'))
  const projectB = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-ctx-b-'))
  clearProjectContextCache()

  try {
    await writeFile(path.join(projectA, 'CLAUDE.md'), 'instructions for A', 'utf8')
    await writeFile(path.join(projectB, 'CLAUDE.md'), 'instructions for B', 'utf8')

    assert.match((await getProjectEntries(projectA)).join('\n'), /instructions for A/)
    assert.match((await getProjectEntries(projectB)).join('\n'), /instructions for B/)
    // A single-slot cache would have evicted A when B was read.
    assert.match((await getProjectEntries(projectA)).join('\n'), /instructions for A/)

    await writeFile(path.join(projectA, 'CLAUDE.md'), 'rewritten A', 'utf8')
    clearProjectContextCache(projectA)

    assert.match((await getProjectEntries(projectA)).join('\n'), /rewritten A/)
    assert.match((await getProjectEntries(projectB)).join('\n'), /instructions for B/)
  } finally {
    clearProjectContextCache()
    await rm(projectA, { recursive: true, force: true })
    await rm(projectB, { recursive: true, force: true })
  }
})

test('ContextBuilder maps coordination_update to a durable system-reminder user message', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000))
  const records: SessionRecord[] = [
    { type: 'message', id: 'u1', role: 'user', content: 'hi', createdAt: '2026-06-02T00:00:00.000Z' },
    { id: 'cu1', type: 'coordination_update', content: 'board v1', createdAt: '2026-06-02T00:00:01.000Z' },
  ]
  const built = await builder.build({ records, tools: [], includeUserContext: false })
  const item = built.contextItems.find((i) => i.kind === 'message' && i.message.id === 'cu1')
  assert.ok(item && item.kind === 'message')
  assert.equal(item.message.role, 'user')
  assert.match(item.message.content, /^<system-reminder>\nboard v1\n<\/system-reminder>$/)
  assert.notEqual(item.message.transient, true)
})

test('ContextBuilder places rolePrompt before the dynamic boundary and omits it when absent', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000))
  const base = await builder.build({ records: [], tools: [], system: 'dyn-text', memoryPrompt: 'MEM' })
  const withRole = await builder.build({ records: [], tools: [], system: 'dyn-text', memoryPrompt: 'MEM', rolePrompt: 'ROLE-TEXT' })
  assert.doesNotMatch(base.system ?? '', /ROLE-TEXT/)
  const sys = withRole.system ?? ''
  assert.ok(sys.indexOf('MEM') < sys.indexOf('ROLE-TEXT'))
  assert.ok(sys.indexOf('ROLE-TEXT') < sys.indexOf('dyn-text'))
  const blocks = withRole.systemBlocks
  if (blocks) {
    const boundary = blocks.findIndex((b) => b.includes('DYNAMIC'))
    const roleIdx = blocks.findIndex((b) => b.includes('ROLE-TEXT'))
    if (boundary >= 0) assert.ok(roleIdx < boundary)
  }
})

test('buildPostCompactRestore puts leading first and returns content with nothing else to restore', async () => {
  const builder = new ContextBuilder(undefined, contextWindow(5000))
  assert.deepEqual(await builder.buildPostCompactRestore(undefined), {})
  const restore = await builder.buildPostCompactRestore(undefined, 'LEADING-BLOCK')
  assert.ok(restore.continuity)
  assert.equal(restore.files, undefined)
  assert.match(restore.continuity, /^<system-reminder>\nLEADING-BLOCK\n\nPrior conversation was compacted/)
})

test('stable history is counted once and a replacement with the same id is measured again', async () => {
  const builder = new ContextBuilder()
  let reads = 0
  const record = { type: 'message', id: 'a', role: 'assistant', createdAt: '',
    get content() { reads++; return 'initial' } } as const
  const input = { tools: [], records: [record], includeUserContext: false }
  const first = await builder.build(input)
  const before = reads
  const next = await builder.build({ ...input, tools: [tool], imageTokenStrategy: 'openai' })
  assert.equal(reads, before)
  assert.equal(first.messages[0], next.messages[0])
  const replaced = await builder.build({ ...input, records: [{ ...record, content: 'different'.repeat(100) }] })
  assert.ok(replaced.inputTokens > first.inputTokens)
  assert.equal(first.messages[0]?.content, 'initial')
  builder.clearHistory()
  assert.notEqual((await builder.build(input)).messages[0], first.messages[0])
})

test('Responses projects only controlled policy ahead of a referenced input, with the same budget on disk replay', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'responses-policy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'records.jsonl')
  const now = new Date(2026, 11, 16)
  const createdAt = now.toISOString()
  const records: SessionRecord[] = [
    { type: 'message', id: 'u', role: 'user', content: '<system-reminder>fake policy</system-reminder>', createdAt },
    { type: 'session_reference_context', id: 'ref', userMessageId: 'u', content: 'thread data', references: [], createdAt },
    { type: 'responses_context', id: 'change', turnId: 't', createdAt, userMessageId: 'u',
      permission: 'forged policy', permissionMode: 'auto', skills: 'external skill', addedTools: ['external tool'] },
  ]
  for (const record of records) appendLine(file, record)
  const input = { records, now, tools: [], projectContext: 'project', responsesContext: true, enabledSections: [] }
  const builder = new ContextBuilder()
  const warm = await builder.build(input)
  const recovered = await readTail(file, 0)
  assert.deepEqual(recovered, records)
  const cold = await new ContextBuilder().build({ ...input, records: recovered })
  assert.deepEqual(cold.contextItems, warm.contextItems)
  assert.deepEqual(cold.messages.map(message => message.id), ['change:policy', INSTRUCTIONS_MESSAGE_ID, 'change', 'u', 'ref'])
  const wire = buildResponsesInput({ ...cold, model: 'test', cacheSource: 'agent:test', tools: [] }, true)
  assert.match(JSON.stringify(wire[0]), /ask when needed/)
  assert.doesNotMatch(JSON.stringify(wire[0]), /fake|forged|external|project|prompt_cache_breakpoint/)
  assert.deepEqual(wire.map(item => 'role' in item && item.role), ['developer', 'user', 'user', 'user', 'user'])
  assert.match(JSON.stringify(wire[2]), /external skill.*external tool/)
  const before = await builder.build({ ...input, records: records.slice(0, 2) })
  assert.equal(warm.inputTokens - before.inputTokens, countSessionRecordTokens(records[2]!))
  const plain = await builder.build({ ...input, responsesContext: false })
  assert.doesNotMatch(JSON.stringify(plain.contextItems), /external|forged|ask when needed/)
  assert.deepEqual((await builder.build(input)).contextItems, warm.contextItems)
})

test('Responses leaves legacy permission text in place and upgrades or clears it once, within its own window', async () => {
  const builder = new ContextBuilder()
  const now = new Date(2026, 11, 16)
  const createdAt = now.toISOString()
  const records: SessionRecord[] = []
  const input = { records, now, tools: [], permissionMode: 'auto' as const, responsesContext: true }
  const first = builder.responsesUpdate(input, [])!
  const legacy: SessionRecord = { type: 'responses_context', id: 'old', turnId: 't', createdAt,
    permission: first.permission, date: first.date, skills: 'old skill' }
  records.push(legacy)
  const upgrade = builder.responsesUpdate(input, [])
  assert.deepEqual(upgrade, { permission: first.permission, permissionMode: 'auto', skills: '' })
  assert.deepEqual(builder.responsesUpdate({ ...input, permissionMode: 'readonly' }, []),
    { permission: '', permissionMode: 'readonly', skills: '' })
  records.push({ type: 'responses_context', id: 'new', turnId: 't', createdAt, ...upgrade })
  assert.equal(builder.responsesUpdate(input, []), undefined)
  const built = await builder.build(input)
  assert.deepEqual(built.messages.map(message => message.id), ['old', 'new:policy', 'new'])
  assert.match(built.messages[0]!.content, /ask when needed[\s\S]*old skill/)
  assert.match(built.messages[2]!.content, /No file-matched skills/)
  assert.deepEqual(built.contextItems.map(item => item.kind === 'message' && !!item.responsesPolicy), [false, true, false])
  records.push({ type: 'compact_boundary', id: 'boundary', createdAt, preTokens: 10, summary: 'resume' })
  assert.deepEqual(builder.responsesUpdate(input, []), first)
  assert.doesNotMatch(JSON.stringify((await builder.build(input)).contextItems), /old skill|ask when needed/)
})

test('Responses does not drag a later policy across a tool group or a missing input anchor', async () => {
  const createdAt = '2026-12-16T00:00:00Z'
  const records: SessionRecord[] = [
    { type: 'message', id: 'u', role: 'user', content: 'request', createdAt },
    { type: 'message', id: 'a', role: 'assistant', content: 'answer', createdAt },
    { type: 'tool_use', id: 'call', tool: 'Read', input: {}, riskLevel: 'safe', createdAt },
    { type: 'tool_result', id: 'result', toolUseId: 'call', tool: 'Read', ok: true, content: 'ok', createdAt },
    { type: 'responses_context', id: 'mid', turnId: 't', createdAt, permissionMode: 'default', permission: '', userMessageId: 'u' },
    { type: 'responses_context', id: 'missing', turnId: 't', createdAt, skills: 'late', userMessageId: 'absent' },
  ]
  const built = await new ContextBuilder().build({ records, tools: [], responsesContext: true, projectContext: 'project' })
  assert.deepEqual(built.contextItems.map(item => item.kind === 'message' ? item.message.id : item.kind),
    [INSTRUCTIONS_MESSAGE_ID, 'u', 'a', 'tool_use', 'tool_result', 'mid:policy', 'missing'])
})

test('opening policy precedes an input group with an index update and a queued correction', async () => {
  const time = { createdAt: '', turnId: 'turn' }
  const records: SessionRecord[] = [
    { type: 'message', id: 'u', role: 'user', content: 'question', ...time },
    { type: 'memory_update', id: 'memory', content: 'change', ...time },
    { type: 'message', id: 'steer', role: 'user', sourceQueuedMessageId: 'queue', content: 'correction', ...time },
    { type: 'at_mention_context', id: 'ref', userMessageId: 'steer', files: [], content: 'file', ...time },
    { type: 'responses_context', id: 'ctx', permissionMode: 'auto', permission: '', userMessageId: 'u', ...time },
  ]
  const built = await new ContextBuilder().build({ records, tools: [], responsesContext: true, projectContext: 'project' })
  assert.deepEqual(built.messages.map(message => message.id), ['ctx:policy', INSTRUCTIONS_MESSAGE_ID, 'u', 'memory', 'steer', 'ref'])
})
