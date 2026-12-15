import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v3'
import { AgentLoop } from '../src/harness/loop.js'
import { ContextBuilder } from '../src/harness/contextBuilder.js'
import { PermissionGate } from '../src/harness/permissions.js'
import { ToolRunner } from '../src/harness/toolRunner.js'
import type { ModelProvider, ModelRequest, SessionRecord, Tool, ToolCall } from '../src/harness/types.js'
import { ToolRegistry } from '../src/runtime/toolRegistry.js'
import { getAllTools } from '../src/tools/index.js'
import { createAgentTool } from '../src/tools/AgentTool/AgentTool.js'
import { createBrowserTool } from '../src/tools/BrowserTool/BrowserTool.js'
import { createComputerTool } from '../src/tools/ComputerTool/ComputerTool.js'
import { createScheduledTaskTool } from '../src/tools/ScheduledTaskTool/ScheduledTaskTool.js'
import { toolSearchTool } from '../src/tools/ToolSearchTool/ToolSearchTool.js'
import { fixedContextTokens } from '../src/harness/contextBreakdown.js'
import { isDeferredTool, resetToolSearchCache, selectRequestTools, nativeReferenceNames } from '../src/utils/toolSearch.js'
import { buildAnthropicPayload } from '../src/config/providers/anthropicPayload.js'

async function scratch(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'desktop-discovery-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return cwd
}

function session(cwd: string, tools: Tool[], provider: ModelProvider, records: SessionRecord[] = [], contextBuilder = new ContextBuilder()) {
  const append = async (record: SessionRecord) => { records.push(record) }
  const gate = new PermissionGate(async () => true, [{ toolName: 'Denied', behavior: 'deny', source: 'config' }])
  return new AgentLoop({
    provider, model: 'mock', contextWindow: 48_000, tools, contextBuilder,
    toolRunner: new ToolRunner(tools, gate, { onRecord: append }),
    toolContext: { cwd, sessionId: 'discovery', readFiles: new Set() },
    recordStream: { load: async () => [...records], append },
  })
}

test('desktop cold start: undiscovered schemas cannot crowd out history in a 48k window', async t => {
  const cwd = await scratch(t)
  const requests: ModelRequest[] = []
  const provider: ModelProvider = {
    name: 'anthropic', supportsDynamicToolSearch: () => true,
    async createMessage(request) { requests.push(request); return { content: 'ok', toolCalls: [] } },
  }
  const tools = new ToolRegistry([
    ...await getAllTools(),
    createBrowserTool({} as Parameters<typeof createBrowserTool>[0]),
    createComputerTool({ run: async () => assert.fail() }),
    createScheduledTaskTool({ forProject: async () => assert.fail() }, cwd),
  ]).buildRuntimeTools()
  tools.push(createAgentTool({ cwd, provider, model: 'mock', tools: () => tools, permissionPrompt: async () => false }))
  const small = tools.map(tool => isDeferredTool(tool) ? { ...tool, description: '', apiInputSchema: { type: 'object' } } : tool)
  const costs: number[] = []
  for (const catalog of [small, tools]) {
    const builder = new ContextBuilder()
    const build = builder.build.bind(builder)
    builder.build = async input => {
      const result = await build(input)
      costs.push(result.overhead.total)
      return result
    }
    const loop = session(cwd, catalog, provider, [
      { type: 'message', id: 'history', role: 'user', content: 'keep this', createdAt: new Date().toISOString() },
    ], builder)
    await loop.run({ text: 'hi' })
    const request = requests.at(-1)!
    const wire = buildAnthropicPayload(request, undefined, { dynamicToolSearch: true })
    t.diagnostic(`registry=${catalog.length}, declared=${wire.tools?.length}, bytes=${Buffer.byteLength(JSON.stringify(wire.tools))}, fixed=${costs.at(-1)}`)
    const sources = await loop.describeContextSources([])
    assert.deepEqual(sources.loadedTools, request.tools)
    assert.equal(sources.deferredTools.length, 8)
    assert.ok(JSON.stringify(wire.messages.at(-1)).includes(JSON.stringify(sources.deferredAnnouncement)))
    assert.equal(wire.tools?.length, 21)
    assert.equal(request.allDeferredToolNames?.size, 8)
    assert.ok(request.messages.some(message => message.id === 'history'))
  }
  assert.equal(new Set(costs).size, 1)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0]?.tools, requests[1]?.tools)
})

function deferred(name: string): Tool {
  return {
    name, description: name.repeat(100), shouldDefer: true,
    inputSchema: z.object({}).strict(), riskLevel: 'safe', isReadOnly: true,
    execute: async () => ({ ok: true, content: '{"matches":["Hidden"]}' }),
  }
}

function scripted(firstCalls: ToolCall[] = [], name = 'anthropic') {
  const requests: ModelRequest[] = []
  const provider: ModelProvider = {
    name, supportsDynamicToolSearch: () => true,
    async createMessage(request) {
      requests.push(request)
      return { content: 'ok', toolCalls: requests.length === 1 ? firstCalls : [] }
    },
  }
  return { requests, provider }
}

const declared = (request: ModelRequest) => request.tools?.map(tool => tool.name)
function native(request: ModelRequest) {
  const payload = buildAnthropicPayload(request, undefined, { dynamicToolSearch: true })
  const tools: Array<{ name: string; defer_loading?: boolean }> = payload.tools
  return tools.filter(tool => tool.defer_loading).map(tool => tool.name)
}

test('real direct calls discover on success and invalid arguments, never on unknown, excluded, or denied calls', async t => {
  const cwd = await scratch(t)
  const { provider, requests } = scripted([
    { id: '1', name: 'D', input: {} },
    { id: '2', name: 'Invalid', input: { extra: true } },
    { id: '3', name: 'Unknown', input: {} },
    { id: '4', name: 'Hidden', input: {} },
    { id: '5', name: 'Denied', input: {} },
  ])
  const tools = [toolSearchTool, deferred('D'), deferred('Invalid'), deferred('Hidden'), deferred('Denied')]
  const records: SessionRecord[] = []
  const loop = session(cwd, tools, provider, records)
  const before = await loop.describeContextSources([])
  await loop.run({ text: 'call' }, undefined, undefined, { allowedTools: ['ToolSearch', 'D', 'Invalid', 'Denied'] })
  assert.ok(records.some(record => record.type === 'tool_result' && record.tool === 'Denied' && record.errorCode === 'permission_denied'))
  assert.deepEqual(declared(requests[0]!), ['ToolSearch'])
  assert.deepEqual(declared(requests[1]!), ['ToolSearch', 'D', 'Invalid'])
  assert.deepEqual(native(requests[1]!), [])
  assert.equal(requests[1]!.allDeferredToolNames?.has('Hidden'), false)
  assert.ok(fixedContextTokens(await loop.describeContextSources(records)) > fixedContextTokens(before))
  tools.push(deferred('Unknown'))
  const reopened = session(cwd, tools, provider, JSON.parse(JSON.stringify(records)))
  await reopened.run({ text: 'after skill' })
  assert.deepEqual(declared(requests[2]!), ['ToolSearch', 'D', 'Invalid'])
  assert.ok(requests[2]!.allDeferredToolNames?.has('Hidden'))
  assert.equal((await reopened.compact()).compacted, true)
  assert.deepEqual(declared(requests[3]!), ['ToolSearch', 'D', 'Invalid'])
  await reopened.run({ text: 'post-compact' })
  assert.deepEqual(declared(requests[4]!), ['ToolSearch', 'D', 'Invalid'])
  assert.deepEqual(native(requests[4]!), [])
})

test('native search references require retained evidence; JSON matches and compacted names load inline', async t => {
  const cwd = await scratch(t)
  for (const providerName of ['anthropic', 'openai']) {
    const tools = [toolSearchTool, deferred('D'), deferred('Other')]
    const records: SessionRecord[] = []
    const { provider, requests } = scripted([{ id: 's', name: 'ToolSearch', input: { query: 'select:D' } }], providerName)
    const loop = session(cwd, tools, provider, records)
    await loop.run({ text: 'search' })
    assert.deepEqual(declared(requests[1]!), ['ToolSearch', 'D'])
    assert.deepEqual(native(requests[1]!), providerName === 'anthropic' ? ['D'] : [])
    assert.equal(nativeReferenceNames([], new Set(['D'])).size, 0)
    // Reopen historical records with no new metadata, compact before any normal turn.
    for (const record of records) {
      if (record.type !== 'tool_result') continue
      delete record.discoveredTools
      if (providerName === 'anthropic') record.content = '[legacy native result]'
    }
    const reopened = session(cwd, tools, provider, records)
    await reopened.compact()
    assert.deepEqual(declared(requests[2]!), ['ToolSearch', 'D'])
    const boundary = records.at(-1)
    assert.ok(boundary?.type === 'compact_boundary')
    assert.deepEqual(boundary.preCompactDiscoveredTools, ['D'])
    await session(cwd, tools, provider, [boundary]).run({ text: 'resume' })
    assert.deepEqual(declared(requests[3]!), ['ToolSearch', 'D'])
    assert.deepEqual(native(requests[3]!), [])
  }
})

test('active Skill rechecks MCP removal, replacement and model capabilities; missing search falls back to inline', async t => {
  const cwd = await scratch(t)
  const registry = new ToolRegistry([toolSearchTool, deferred('D')])
  const tools = registry.buildRuntimeTools()
  registry.register(tools)
  const mcp = { ...deferred('M'), isMcp: true }
  registry.setServerTools('server', [mcp])
  const { provider, requests } = scripted()
  provider.createMessage = async request => {
    requests.push(request)
    if (requests.length === 1) registry.removeServerTools('server')
    return { content: 'ok', toolCalls: requests.length === 1 ? [{ id: 'm', name: 'M', input: {} }] : [] }
  }
  const loop = session(cwd, tools, provider)
  await loop.run({ text: 'start' }, undefined, undefined, { allowedTools: ['ToolSearch', 'D', 'M'] })
  assert.deepEqual([...requests[1]!.allDeferredToolNames!], ['D'])
  registry.setServerTools('server', [{ ...mcp, description: 'new' }])
  await loop.run({ text: 'reconnect' })
  assert.deepEqual(declared(requests[2]!), ['ToolSearch'])
  await loop.run({ text: 'no search' }, undefined, undefined, { allowedTools: ['M'] })
  assert.deepEqual(declared(requests[3]!), ['M'])
  assert.equal(requests[3]?.tools?.[0]?.description, 'new')
  const fallback = { ...provider, supportsDynamicToolSearch: () => false }
  await loop.run({ text: 'switch' }, undefined, undefined, {
    model: { provider: fallback, model: 'other', modelKey: 'other', providerName: 'other' },
  })
  assert.deepEqual(declared(requests[4]!), ['D', 'M'])
  await loop.run({ text: 'restore' })
  assert.deepEqual(declared(requests[5]!), ['ToolSearch'])
})

test('auto threshold, disabled search, malformed/failed matches, and latest boundary', t => {
  const saved = process.env.HANEKAWA_TOOL_SEARCH
  t.after(() => {
    if (saved === undefined) delete process.env.HANEKAWA_TOOL_SEARCH
    else process.env.HANEKAWA_TOOL_SEARCH = saved
    resetToolSearchCache()
  })
  const tools = [toolSearchTool, deferred('D'), deferred('Other')]
  const result = { type: 'tool_result', id: 's', toolUseId: 'u', tool: 'ToolSearch', ok: true, createdAt: '', content: '{"matches":["D"]}' } as const
  const records: SessionRecord[] = [
    result,
    { type: 'compact_boundary', id: 'b', createdAt: '', preTokens: 10, summary: 'D', preCompactDiscoveredTools: ['Other', 'Gone'] },
    { ...result, ok: false },
    { ...result, discoveredTools: [] },
    { ...result, content: 'select:D' },
    { ...result, tool: 'Other' },
  ]
  function names(mode: string, contextWindowSize: number) {
    process.env.HANEKAWA_TOOL_SEARCH = mode
    resetToolSearchCache()
    const selection = selectRequestTools({ tools, providerSupportsDynamicToolSearch: true, contextWindowSize }, records)
    assert.deepEqual([...selection.discovered], ['Other'])
    return selection.declared.map(tool => tool.name)
  }
  assert.deepEqual(names('auto:10', 500), ['ToolSearch', 'Other'])
  assert.deepEqual(names('auto:10', 50_000), ['D', 'Other'])
  assert.deepEqual(names('false', 500), ['D', 'Other'])
})

test('an aborted direct call cannot discover a schema or issue another request', async t => {
  const cwd = await scratch(t)
  const controller = new AbortController()
  const { provider, requests } = scripted([{ id: 'c', name: 'D', input: {} }])
  const tool = deferred('D')
  tool.execute = async () => {
    controller.abort()
    return { ok: true, content: 'late result' }
  }
  const records: SessionRecord[] = []
  const loop = session(cwd, [toolSearchTool, tool], provider, records)
  await assert.rejects(loop.run({ text: 'cancel' }, controller.signal), { name: 'AbortError' })
  assert.equal(requests.length, 1)
  assert.deepEqual((await loop.describeContextSources(records)).loadedTools, [toolSearchTool])
})

test('auto-compact moves a provider count by the newly declared schema cost', async t => {
  const cwd = await scratch(t)
  const records: SessionRecord[] = [{ type: 'message', id: 'history', role: 'user', content: 'earlier', createdAt: new Date().toISOString() }]
  const { provider, requests } = scripted([{ id: 'call', name: 'D', input: {} }])
  const respond = provider.createMessage.bind(provider)
  provider.createMessage = async request => {
    const response = await respond(request)
    return requests.length === 1
      ? { ...response, usage: { inputTokens: 25_000, outputTokens: 5, cacheReadInputTokens: 0 } }
      : response
  }
  // 25k measured + ~1.5k newly loaded crosses 26k auto-compact, below the 27k history cut.
  const tools = [toolSearchTool, { ...deferred('D'), description: 'x'.repeat(4500) }]
  await session(cwd, tools, provider, records).run({ text: 'call' })
  const boundary = records.find(record => record.type === 'compact_boundary')
  assert.ok(boundary && boundary.preTokens >= 26_000 && boundary.preTokens < 27_000)
  assert.deepEqual(boundary.preCompactDiscoveredTools, ['D'])
  assert.equal(requests.length, 3)
  assert.deepEqual(declared(requests[1]!), ['ToolSearch', 'D'])
  assert.deepEqual(declared(requests[2]!), ['ToolSearch', 'D'])
})
