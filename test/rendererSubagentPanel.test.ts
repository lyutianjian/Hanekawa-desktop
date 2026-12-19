import test from 'node:test'
import assert from 'node:assert/strict'

import { subagentEntries, subagentTone } from '../src/desktop/renderer/model/subagentPanel.js'
import { applySessionEvent, createTranscriptState, withDetachedRuns, type TranscriptItem } from '../src/desktop/renderer/model/transcript.js'
import { splitAgentReply } from '../src/desktop/renderer/model/agentReply.js'

function agent(id: string, overrides: Partial<TranscriptItem> = {}, tool: Partial<NonNullable<TranscriptItem['tool']>> = {}): TranscriptItem {
  return {
    id,
    kind: 'tool',
    text: id,
    toolName: 'Agent',
    tool: { displayName: 'explore agent', useSummary: `job ${id}`, ...tool },
    ...overrides,
  }
}

test('running sub-agents come first in start order, then the finished newest first', () => {
  const entries = subagentEntries([
    agent('a'),
    agent('b', { pending: true }),
    { id: 'r', kind: 'tool', text: 'Read', toolName: 'Read', tool: { displayName: 'Read', useSummary: 'x' } },
    agent('c'),
    agent('d', { pending: true }),
  ])
  assert.deepEqual(entries.map((entry) => [entry.id, entry.status]), [
    ['b', 'running'], ['d', 'running'], ['c', 'done'], ['a', 'done'],
  ])
})

test('an entry carries the task, the fuller reply without the model-facing notices, and the run', () => {
  const [entry] = subagentEntries([agent('a', {}, {
    task: '找到所有用法',
    content: '完整的回复，比摘要长。\n\n[Sub-agent output may be incomplete.]'
      + '\n\nAgent ID: explore-1. Use SendMessage with this agent_id to continue the same sub-agent.',
    durationMs: 41_000,
    agentType: 'explore',
    subagent: { subagentType: 'explore', model: 'opus', toolUseCount: 12, summary: '短摘要' },
  })])
  assert.equal(entry?.task, '找到所有用法')
  assert.equal(entry?.reply, '完整的回复，比摘要长。')
  assert.deepEqual(entry?.notes, ['输出可能不完整'])
  assert.equal(entry?.model, 'opus')
  assert.equal(entry?.agentType, 'explore')
  assert.equal(entry?.durationMs, 41_000)
})

test('the short description survives replay and results independently of the full task', () => {
  const records = [
    { type: 'tool_use', id: 'call', tool: 'Agent', riskLevel: 'safe', input: { subagent_type: 'explore', description: '核对工具权限', task: '阅读所有工具，逐一核对它们的权限和风险分类。' }, createdAt: '2026-10-25T00:00:00Z' },
    { type: 'tool_result', id: 'result', tool: 'Agent', toolUseId: 'call', ok: true, content: '检查完毕', createdAt: '2026-10-25T00:00:03Z' },
  ] as const
  const [running] = subagentEntries(createTranscriptState(records.slice(0, 1)).items)
  const [done] = subagentEntries(createTranscriptState(records).items)
  assert.equal(running?.description, '核对工具权限')
  assert.equal(done?.description, '核对工具权限')
  assert.equal(done?.task, '阅读所有工具，逐一核对它们的权限和风险分类。')
  assert.equal(done?.reply, '检查完毕')
})

test('old calls without a description get a bounded single-line preview, not the whole brief', () => {
  const task = `目标目录是 /project，\n${'检查所有工具的权限。'.repeat(30)}`
  const [entry] = subagentEntries([agent('old', {}, { task })])
  assert.equal(entry?.description.length, 80)
  assert.equal(entry?.description.includes('\n'), false)
  assert.ok(entry?.description.endsWith('…'))
  assert.equal(entry?.task, task)
})

test('a running entry says when it started, not what it is doing or how much; a background start notice yields to the run summary', () => {
  const [running] = subagentEntries([agent('a', { pending: true }, {
    startedAt: '2026-09-24T10:00:00.000Z',
    live: { tool: 'Read', summary: 'notes.txt', toolCount: 3 },
  })])
  // The run's own page lists its steps: a count beside the row would be the same
  // thing said twice, and a tool name there was a third place to keep in step.
  assert.deepEqual(['live' in (running ?? {}), 'toolCount' in (running ?? {})], [false, false])
  assert.equal(running?.startedAt, Date.parse('2026-09-24T10:00:00.000Z'))

  const [background] = subagentEntries([agent('b', {}, {
    content: 'Started explore sub-agent "scan" in the background.',
    subagent: { subagentType: 'explore', summary: '后台跑完的完整报告：扫描了全部工具目录，列出了每一处调用和对应的文件路径。' },
  })])
  assert.equal(background?.reply, '后台跑完的完整报告：扫描了全部工具目录，列出了每一处调用和对应的文件路径。')
})

test('an entry finds its run id from the run, the live progress, or the result notice, and knows when the run is over', () => {
  const [fromRun, fromLive, fromNotice, failed] = subagentEntries([
    agent('a', {}, { subagent: { subagentType: 'explore', agentId: 'explore-1' } }),
    agent('b', { pending: true }, { live: { tool: 'Read', summary: '', toolCount: 1, agentId: 'explore-2' } }),
    agent('c', {}, { content: 'Started explore sub-agent "scan" in the background.\n\nAgent ID: explore-3. Use SendMessage with this agent_id to continue the same sub-agent.' }),
    agent('d', { failed: true }),
  ]).sort((x, y) => x.id.localeCompare(y.id))
  assert.equal(fromRun?.agentId, 'explore-1')
  assert.equal(fromLive?.agentId, 'explore-2')
  assert.equal(fromNotice?.agentId, 'explore-3')
  assert.deepEqual([fromRun, fromLive, fromNotice, failed].map((entry) => entry?.finished), [true, false, false, true])
})

test('a background run counts as running while the registry says so, its start-notice span hidden', () => {
  const items = [agent('a', {}, { content: 'Started explore sub-agent "scan" in the background.', durationMs: 12 }), agent('b')]
  const state = { ...createTranscriptState([]), items }
  const [running, done] = subagentEntries(withDetachedRuns(state, new Set(['a'])).items)
  assert.deepEqual([running?.id, running?.status, running?.finished, running?.durationMs], ['a', 'running', false, undefined])
  assert.deepEqual([done?.id, done?.status], ['b', 'done'])
  assert.equal(withDetachedRuns(state, new Set()), state)
  const resumed = { ...state, items: [agent('a', {}, { subagent: { subagentType: 'general', durationMs: 42_000 } })] }
  assert.equal(subagentEntries(withDetachedRuns(resumed, new Set(['a'])).items)[0]?.finished, false, 'an earlier completed turn does not hide a resumed run\'s spinner')
})

test('a background agent uses its completion time and counts input, cache writes, cache reads and output', () => {
  const records = [
    { type: 'tool_use', id: 'call', tool: 'Agent', riskLevel: 'safe', input: { subagent_type: 'general', task: '检查目录' }, createdAt: '2026-10-25T00:00:00.000Z' },
    { type: 'tool_result', id: 'result', tool: 'Agent', toolUseId: 'call', ok: true, content: 'Started in the background.', createdAt: '2026-10-25T00:00:00.010Z' },
    {
      type: 'subagent_transcript', id: 'finished', agentId: 'agent-1', parentToolUseId: 'call', subagentType: 'general', model: 'deepseek',
      usage: { inputTokens: 900, cacheCreationInputTokens: 600, cacheReadInputTokens: 3_000, outputTokens: 500 },
      createdAt: '2026-10-25T00:00:42.000Z',
    },
  ] as const
  const replayed = createTranscriptState(records)
  assert.equal(replayed.items[0]?.tool?.durationMs, 10, 'the parent call only waited for startup')
  const [entry] = subagentEntries(replayed.items)
  assert.equal(entry?.durationMs, 42_000, 'the detail counts through the agent finishing')
  assert.equal(entry?.tokens, 5_000)
  const measured = createTranscriptState([...records.slice(0, 2), { ...records[2], durationMs: 41_500 }])
  assert.equal(subagentEntries(measured.items)[0]?.durationMs, 41_500, 'the measured run time takes precedence over the parent timestamps')

  let live = createTranscriptState([])
  for (const record of records) live = applySessionEvent(live, { type: 'record', record }).state
  assert.deepEqual(subagentEntries(live.items), [entry], 'the live and reopened views use the same facts')
})

test('an Agent call the stop cut off is interrupted, not failed', () => {
  const [stopped, failed] = subagentEntries([
    agent('a', { failed: true }, { errorCode: 'aborted' }),
    agent('b', { failed: true }, { errorCode: 'execution_failed' }),
  ]).sort((x, y) => x.id.localeCompare(y.id))
  assert.deepEqual([stopped?.status, stopped?.finished], ['interrupted', true])
  assert.equal(failed?.status, 'failed')
})

test('a status wears the thread list\'s tone, so one state reads the same in both lists', () => {
  const statuses = ['running', 'awaiting-approval', 'done', 'failed', 'interrupted'] as const
  // A stopped run gets the neutral rung, not the failure colour: nothing failed.
  assert.deepEqual(statuses.map(subagentTone), ['running', 'attention', 'muted', 'danger', 'neutral'])
})

const CONTINUE = 'Agent ID: general-1. Use SendMessage with this agent_id to continue the same sub-agent.'

test('splitAgentReply drops the continuation id and turns the other notices into notes', () => {
  assert.deepEqual(splitAgentReply(`报告\n\n${CONTINUE}`), { text: '报告', notes: [] })
  assert.deepEqual(splitAgentReply('报告'), { text: '报告', notes: [] })

  const full = [
    '报告',
    '[Tool result truncated: exceeded 100 chars; original 250 chars]',
    '[Sub-agent output may be incomplete: model stopped because it reached max output tokens.]',
    'Worktree: /tmp/wt/general-1\nBase ref: main\nChange summary:\n M a.ts\n?? b.ts',
    CONTINUE,
  ].join('\n\n')
  assert.deepEqual(splitAgentReply(full), {
    text: '报告',
    notes: [
      '回复过长，只保留前 100 字（原 250 字）',
      '达到输出上限，输出可能不完整',
      '在 worktree 中运行 · /tmp/wt/general-1（基于 main）',
    ],
  })
})

test('splitAgentReply translates the background start line', () => {
  assert.deepEqual(
    splitAgentReply(`Started general sub-agent "扫一遍 tools" in the background.\n\n${CONTINUE}`),
    { text: '已在后台启动 general 子代理「扫一遍 tools」。', notes: [] },
  )
})
