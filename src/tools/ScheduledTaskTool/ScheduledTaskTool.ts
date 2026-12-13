import type { Tool } from '../../harness/types.js'
import { z } from 'zod/v3'
import { taskInputSchema } from '../../runtime/protocol/scheduledTaskSchema.js'
import type { AgentTaskAction, ScheduledTaskHost } from '../../runtime/protocol/scheduledTasks.js'
import { DESCRIPTION, SCHEDULED_TASK_TOOL_NAME } from './prompt.js'

const fields = taskInputSchema.omit({ projectRoot: true })
const schema = fields.partial().extend({
  action: z.enum(['list', 'create', 'update', 'pause', 'resume', 'run', 'delete']),
  taskId: z.string().uuid().optional(),
}).strict()

function command({ action, taskId, ...changes }: z.infer<typeof schema>): AgentTaskAction {
  if (action === 'create') return { kind: 'create', input: fields.parse({ mode: 'readonly', ...changes }) }
  if (action === 'list') return { kind: 'list' }
  if (!taskId) throw new Error('请指定 taskId')
  if (action === 'update') {
    if (!Object.keys(changes).length) throw new Error('请指定需要修改的字段')
    return { kind: 'update', taskId, changes }
  }
  if (action === 'pause' || action === 'resume') return { kind: 'toggle', taskId, enabled: action === 'resume' }
  return { kind: action === 'delete' ? 'remove' : 'run', taskId }
}

export function createScheduledTaskTool(host: ScheduledTaskHost, root: string): Tool {
  return {
    name: SCHEDULED_TASK_TOOL_NAME,
    mainSessionOnly: true,
    shouldDefer: true,
    searchHint: '定时任务 周期任务 创建定时任务 调整定时任务 schedule recurring tasks cron timers automation',
    isConcurrencySafe: false,
    description: DESCRIPTION,
    inputSchema: schema,
    riskLevel: 'dangerous',
    isReadOnlyInput: input => (input as { action?: string })?.action === 'list',
    userFacingName: () => '定时任务',
    async execute(input, context) {
      const parsed = schema.parse(input)
      if (parsed.model && !context.modelConfig?.listModelKeys().includes(parsed.model)) {
        return { ok: false, content: '模型不存在，请指定已配置的模型名称' }
      }
      const request = command(parsed)
      const result = await host.forProject(root, request)
      const tasks = result.map(({ history, ...task }) => ({ ...task, lastRun: history[0] }))
      return { ok: true, content: JSON.stringify({ action: request.kind, tasks }) }
    },
  }
}
