import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as flush } from 'node:timers/promises'
import { nextRun } from '../src/runtime/schedule.js'
import { TaskStore } from '../src/runtime/scheduled/store.js'
import { Scheduler } from '../src/runtime/scheduled/scheduler.js'
import { taskActionSchema } from '../src/runtime/protocol/scheduledTaskSchema.js'
import { createScheduledTaskTool } from '../src/tools/ScheduledTaskTool/ScheduledTaskTool.js'
import { filterToolsForSubAgent } from '../src/tools/AgentTool/AgentTool.js'
import { toolSearchTool } from '../src/tools/ToolSearchTool/ToolSearchTool.js'
import { filterToolsForRequest, resolveToolSearchState } from '../src/utils/toolSearch.js'
import { ToolRegistry } from '../src/runtime/toolRegistry.js'
import type { TaskInput } from '../src/runtime/protocol/scheduledTasks.js'
import type { ToolContext } from '../src/harness/types.js'

const input: TaskInput = {
  name: '日报', description: '当日摘要', instructions: '整理提交', mode: 'readonly', projectRoot: '/a',
  schedule: { kind: 'hour', minute: 0 },
}

test('local time schedules roll over days and months and skip weekends', () => {
  const friday = new Date(2026, 11, 11, 23, 59)
  assert.equal(nextRun({ kind: 'manual' }, friday), undefined)
  assert.deepEqual(nextRun(input.schedule, friday), new Date(2026, 11, 12))
  assert.deepEqual(nextRun({ kind: 'daily', time: '23:59' }, friday), new Date(2026, 11, 12, 23, 59))
  assert.deepEqual(nextRun({ kind: 'weekly', day: 0, time: '09:00' }, friday), new Date(2026, 11, 13, 9))
  assert.deepEqual(nextRun({ kind: 'weekdays', time: '09:00' }, friday), new Date(2026, 11, 14, 9))
  const cron = (expression: string) => nextRun({ kind: 'custom', expression }, friday)
  assert.deepEqual(cron('*/15 8,9 * * 1-5'), new Date(2026, 11, 14, 8))
  assert.deepEqual(cron('0 9 29 2 *'), new Date(2028, 1, 29, 9))
  assert.deepEqual(cron('0 9 12 * 7'), new Date(2026, 11, 12, 9))
  for (const invalid of ['* *', '0 9 31 2 *', '*/0 * * * *', '60 * * * *', '5-2 * * * *']) {
    assert.throws(() => cron(invalid))
  }
  assert.equal(taskActionSchema.safeParse({ kind: 'save', input: { ...input, mode: 'bypass' } }).success, false)
})

test('a running session survives edits, skips overlap and missed times, and recovers on restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'scheduler-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new TaskStore(join(dir, 'tasks.json'))
  let now = new Date(2026, 11, 11, 8, 59).getTime()
  let calls = 0
  let complete!: () => void
  const turn = new Promise<'completed'>(resolve => { complete = () => resolve('completed') })
  const host = new Scheduler(store, async (_, opened) => {
    calls++
    opened('session')
    return turn
  }, () => now)
  const [{ id }] = await host.command({ kind: 'save', input })
  now += 60000
  await Promise.all([host.tick(), host.tick()])
  await assert.rejects(host.command({ kind: 'run', taskId: id }), /运行/)
  await assert.rejects(host.command({ kind: 'remove', taskId: id }), /停止/)
  now += 3600000
  await host.tick()
  assert.equal(calls, 1)
  assert.equal((await host.command({ kind: 'list' }))[0].history[0].sessionId, 'session')
  assert.equal((await store.load())[0].history[0].status, 'interrupted')
  await host.forProject('/a', { kind: 'update', taskId: id, changes: { name: '修改' } })
  complete()
  await flush()
  now += 3700000
  await host.tick()
  assert.equal(calls, 1)
  const [saved] = await store.load()
  assert.equal(saved.history[0].status, 'completed')
  assert.equal(saved.name, '修改')
  await host.command({ kind: 'toggle', taskId: id, enabled: false })
  now = new Date(2026, 11, 11, 12).getTime()
  await host.tick()
  assert.equal(calls, 1)
  await host.command({ kind: 'remove', taskId: id })
  assert.deepEqual(await store.load(), [])
})

test('main session tool uses the same store and cannot mutate another project or propagate to children', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'scheduler-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const scheduler = new Scheduler(new TaskStore(join(dir, 'tasks.json')), async () => { throw new Error('目录已移除') })
  const tool = createScheduledTaskTool(scheduler, '/a')
  const registry = new ToolRegistry([tool])
  assert.deepEqual(registry.buildRuntimeTools(), [tool])
  assert.deepEqual(registry.buildRuntimeTools('thread'), [])
  const scheduled = registry.buildRuntimeTools(undefined, true)
  registry.register(scheduled, undefined, [], true)
  registry.setServerTools('test', [])
  assert.deepEqual(scheduled, [])
  assert.deepEqual(filterToolsForSubAgent([tool]), [])
  const call = (args: object) => tool.execute(args, {} as ToolContext)
  const { projectRoot, mode, ...fields } = input
  await call({ action: 'create', ...fields })
  const [{ id }] = await scheduler.command({ kind: 'list' })
  await assert.rejects(scheduler.forProject('/b', { kind: 'remove', taskId: id }))
  await call({ action: 'update', taskId: id, schedule: { kind: 'manual' } })
  await call({ action: 'run', taskId: id })
  await flush()
  const [updated] = await scheduler.command({ kind: 'list' })
  assert.equal(updated.mode, 'readonly')
  assert.deepEqual(updated.schedule, { kind: 'manual' })
  assert.equal(updated.history[0].error, '目录已移除')
})

test('ToolSearch defers scheduled tasks until discovered and supports Chinese and cron keywords', async () => {
  const tool = createScheduledTaskTool({ forProject: async () => [] }, '/a')
  const tools = [toolSearchTool, tool]
  const state = resolveToolSearchState({ tools, contextWindowSize: 200000, providerSupportsDynamicToolSearch: true })
  assert.equal(state.enabled, true)
  assert.deepEqual(state.deferredTools, [tool])
  assert.deepEqual(filterToolsForRequest(tools, new Set()), [toolSearchTool])
  const context = { _allTools: tools } as ToolContext
  for (const query of ['select:ScheduledTask', 'cron', '定时任务', '调整定时任务']) {
    const result = await toolSearchTool.execute({ query }, context)
    const { matches } = JSON.parse(result.content)
    assert.deepEqual(matches, ['ScheduledTask'])
    assert.deepEqual(filterToolsForRequest(tools, new Set(matches)), tools)
  }
  const child = { _allTools: filterToolsForSubAgent(tools) } as ToolContext
  const result = await toolSearchTool.execute({ query: 'select:ScheduledTask' }, child)
  assert.deepEqual(JSON.parse(result.content).matches, [])
})
