import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod/v3'
import { AgentLoop, type AgentLoopOptions } from '../src/harness/loop.js'
import { ContextBuilder } from '../src/harness/contextBuilder.js'
import { PermissionGate } from '../src/harness/permissions.js'
import { ToolRunner } from '../src/harness/toolRunner.js'
import type { RecordStream } from '../src/harness/recordStream.js'
import type { ModelProvider, SessionRecord, Tool } from '../src/harness/types.js'

function recordStreamFor(records: SessionRecord[]): RecordStream {
  return {
    load: async () => records,
    append: async (record) => { records.push(record) },
    update: async (recordId, update) => {
      const index = records.findIndex((record) => record.id === recordId)
      const record = records[index]
      if (!record) return
      records[index] = update(record)
    },
  }
}

const noopTool: Tool = {
  name: 'noop',
  description: 'noop',
  inputSchema: z.object({}).strict(),
  riskLevel: 'safe',
  isReadOnly: true,
  isConcurrencySafe: true,
  async execute() {
    return { ok: true, content: 'ok' }
  },
}

function loopFor(provider: ModelProvider, records: SessionRecord[], options: Pick<AgentLoopOptions, 'maxTurns' | 'maxTurnsExceededBehavior'> = {}) {
  const tools = [noopTool]
  const runner = new ToolRunner(tools, new PermissionGate(async () => true), {
    onRecord: async (record) => { records.push(record) },
  })
  return new AgentLoop({
    provider,
    model: 'fake-model',
    tools,
    contextBuilder: new ContextBuilder(),
    toolRunner: runner,
    toolContext: { cwd: process.cwd(), sessionId: 's1', readFiles: new Set() },
    recordStream: recordStreamFor(records),
    ...options,
  })
}

test('main session without maxTurns runs past the old 100-turn cap', async () => {
  const records: SessionRecord[] = []
  let calls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      calls += 1
      if (calls > 150) return { content: 'done', toolCalls: [] }
      return { content: 'keep going', toolCalls: [{ id: `noop-${calls}`, name: 'noop', input: {} }] }
    },
  }

  const response = await loopFor(provider, records).run({ text: 'hello' })

  assert.equal(calls, 151)
  assert.equal(response.content, 'done')
})

test('repeated max_tokens still stops at the recovery limit without a turn cap', async () => {
  const records: SessionRecord[] = []
  let calls = 0
  const provider: ModelProvider = {
    name: 'fake',
    async createMessage() {
      calls += 1
      return { content: `chunk ${calls}`, toolCalls: [], stopReason: 'max_tokens' as const }
    },
  }

  const response = await loopFor(provider, records).run({ text: 'hello' })

  // One escalation retry plus MAX_RECOVERY_COUNT (3) continuations, then stop.
  assert.equal(calls, 5)
  assert.equal(response.stopReason, 'max_tokens')
})

for (const behavior of [undefined, 'partial'] as const) {
  test(`maxTurns stops at the configured limit with ${behavior ?? 'default'} behavior`, async () => {
    let calls = 0
    const loop = loopFor({
      name: 'fake',
      async createMessage() {
        calls++
        return { content: `turn ${calls}`, toolCalls: [{ id: `noop-${calls}`, name: 'noop', input: {} }] }
      },
    }, [], { maxTurns: 3, maxTurnsExceededBehavior: behavior })

    const run = loop.run({ text: 'hello' })
    if (behavior === 'partial') {
      const response = await run
      assert.equal(response.stopReason, 'max_turns')
      assert.equal(response.truncated, true)
      assert.deepEqual(response.segments, [response.content])
      assert.match(response.content, /turn 3/)
      assert.match(response.content, /Sub-agent output may be incomplete: reached max turns limit \(3\)/)
    } else {
      await assert.rejects(run, /Agent loop exceeded maximum tool iterations/)
    }
    assert.equal(calls, 3)
  })
}
