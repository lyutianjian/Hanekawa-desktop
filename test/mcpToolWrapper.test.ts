import test from 'node:test'
import assert from 'node:assert/strict'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { buildOpenAIPayload } from '../src/config/providers/openaiPayload.js'
import { fixedContextTokens } from '../src/harness/contextBreakdown.js'
import { getCachedToolSchema } from '../src/harness/toolApiSchema.js'
import { validateJsonSchemaInput, validateToolInput } from '../src/harness/toolValidation.js'
import type { ToolContext } from '../src/harness/types.js'
import { countTextTokens } from '../src/prompts/budget.js'
import { wrapMcpTool } from '../src/services/mcp/toolWrapper.js'

test('wrapMcpTool marks schema mcp_readonly_hint tools as read-only', () => {
  const tool = wrapMcpTool('server', {
    name: 'search',
    description: 'Search docs',
    inputSchema: {
      type: 'object',
      properties: {},
      mcp_readonly_hint: true,
    },
  }, {} as Client)

  assert.equal(tool.isReadOnly, true)
  assert.equal(tool.isConcurrencySafe, true)
  assert.equal(tool.riskLevel, 'safe')
})

test('wrapMcpTool marks annotation readOnlyHint tools as read-only', () => {
  const tool = wrapMcpTool('server', {
    name: 'list',
    description: 'List docs',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    annotations: {
      readOnlyHint: true,
    },
  }, {} as Client)

  assert.equal(tool.isReadOnly, true)
  assert.equal(tool.riskLevel, 'safe')
})

test('wrapMcpTool leaves unannotated tools non-read-only', () => {
  const tool = wrapMcpTool('server', {
    name: 'write',
    description: 'Write docs',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }, {} as Client)

  assert.equal(tool.isReadOnly, false)
  assert.equal(tool.isConcurrencySafe, false)
  assert.equal(tool.riskLevel, 'confirm')
})

function wrapped(inputSchema: unknown) {
  return wrapMcpTool('server', { name: 'lookup', description: 'Lookup', inputSchema }, {} as Client)
}

const bytes = (schema: unknown) => Buffer.byteLength(JSON.stringify(schema))

test('MCP compaction uses serialized UTF-8 bytes and shares one schema for budgeting and wire', t => {
  const small = { type: 'object', $defs: { unused: { description: '' } } }
  small.$defs.unused.description = 'a'.repeat(5_000 - bytes(small))
  assert.equal(bytes(small), 5_000)
  assert.equal(wrapped(small).apiInputSchema, small)

  const schema = { type: 'object', $defs: { unused: { description: '中文'.repeat(850) } } }
  assert.ok(JSON.stringify(schema).length < 5_000)
  const tool = wrapped(schema)
  const payload = buildOpenAIPayload({ model: 'mock', messages: [], cacheSource: 'agent:test', tools: [tool] })
  const wire = payload.tools?.[0].function.parameters
  t.diagnostic(`Chinese: ${bytes(schema)} → ${bytes(wire)} bytes`)
  assert.deepEqual(wire, { type: 'object', $defs: {} })
  assert.equal(wire, tool.apiInputSchema)
  const declaration = getCachedToolSchema(tool)
  assert.equal(declaration.input_schema, wire)
  assert.equal(fixedContextTokens({ system: '', loadedTools: [tool], deferredTools: [] }),
    countTextTokens(JSON.stringify(declaration)))
})

test('MCP retains reachable cycles across definition tables, nested arrays, unions and conditions', t => {
  const unused = { description: 'dead'.repeat(1_500), $ref: '#/$defs/unused' }
  const live = { type: 'object', properties: { parent: { $ref: '#/definitions/live' } } }
  const schema = {
    type: 'object',
    properties: {
      description: { type: 'array', items: { type: 'array', items: {
        oneOf: [{ $ref: '#/$defs/live' }, { anyOf: [false, { type: 'null' }] }],
      } } },
    },
    allOf: [{ if: { required: ['description'] }, then: { $ref: '#/$defs/condition' } }],
    $defs: { live, unused, condition: { required: ['other'] } },
    definitions: { live: { $ref: '#/$defs/live' }, unused: { $ref: '#/definitions/unused' } },
  }
  const original = structuredClone(schema)
  const api = wrapped(schema).apiInputSchema
  t.diagnostic(`References: ${bytes(schema)} → ${bytes(api)} bytes`)
  assert.deepEqual(api, {
    ...original, $defs: { live, condition: original.$defs.condition }, definitions: { live: original.definitions.live },
  })
  assert.deepEqual(schema, original)
})

test('MCP trims only repeated annotations and long examples, leaving business data and calls intact', async t => {
  const units = '等待时间（毫秒），启用重试时必填。'
  const literal = { description: 'text\n\ntext', examples: ['x'.repeat(1_100)], $ref: 'data' }
  const schema = {
    type: 'object', required: ['description'], additionalProperties: false,
    properties: {
      description: {
        type: 'integer', minimum: 1, description: Array(100).fill(units).join('\n\n'),
        examples: [10, 'x'.repeat(1_500)],
      },
      examples: { enum: ['fast', 'safe'], default: 'fast' },
      $defs: { const: literal, default: literal, enum: [literal] },
      count: { $ref: '#/$defs/count' },
    },
    $defs: { count: { type: 'integer' } },
  }
  const original = structuredClone(schema)
  let sent: unknown
  const tool = wrapMcpTool('server', { name: 'lookup', description: '', inputSchema: schema }, {
    async callTool(params) {
      sent = params.arguments
      return { content: [] }
    },
  })
  t.diagnostic(`Annotations: ${bytes(schema)} → ${bytes(tool.apiInputSchema)} bytes`)
  assert.deepEqual(tool.apiInputSchema, {
    ...original, properties: {
      ...original.properties, description: { type: 'integer', minimum: 1, description: units, examples: [10] },
    },
  })
  const input = { description: 10, examples: 'safe' }
  assert.equal(validateToolInput(tool, input).ok, true)
  for (const invalid of [{}, { description: 0 }, { ...input, examples: 'invalid' }, { ...input, extra: 1 }]) {
    assert.equal(validateToolInput(tool, invalid).ok, false)
    assert.deepEqual(validateToolInput(tool, invalid), validateJsonSchemaInput(original, invalid))
  }
  // The existing local validator does not resolve $ref; no new validation policy here.
  assert.equal(validateToolInput(tool, { ...input, count: 'not an integer' }).ok, true)
  await tool.execute(input, {} as ToolContext)
  assert.equal(sent, input)
  assert.deepEqual(schema, original)
})

test('MCP leaves ambiguous references, resources, unknown vocabularies and irreducible schemas alone', t => {
  const large = { description: 'x'.repeat(5_001) }
  for (const child of [
    { $ref: '#/$defs/missing' }, { $ref: '#/$defs/a~1b' }, { $ref: 'https://example.com/a' },
    { $ref: '#/properties/x' }, { $dynamicRef: '#node' }, { $recursiveRef: '#' },
    { $anchor: 'node' }, { $id: 'nested' }, { $defs: { nested: true } }, { custom: { $ref: '#/$defs/x' } },
  ]) {
    const schema = { type: 'object', properties: { x: child }, $defs: { x: large } }
    assert.equal(wrapped(schema).apiInputSchema, schema)
  }
  const schema = { type: 'object', properties: { x: large } }
  const api = wrapped(schema).apiInputSchema
  t.diagnostic(`Irreducible: ${bytes(schema)} → ${bytes(api)} bytes`)
  assert.equal(api, schema)
})
