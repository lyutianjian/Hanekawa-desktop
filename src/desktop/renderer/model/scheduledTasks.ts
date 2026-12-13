import type { ScheduledTask, TaskInput, TaskRun } from '../../../runtime/protocol/scheduledTasks.js'
import { nextRun, type Schedule } from '../../../runtime/schedule.js'

export const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
export const modes = { readonly: '只读', default: '默认权限', auto: '自动审批' }
export const frequencies = {
  manual: '手动', hour: '每小时', daily: '每天', weekdays: '工作日', weekly: '每周', custom: '自定义（Cron 表达式）',
}
export const runStatus: Record<TaskRun['status'], string> = {
  running: '运行中', completed: '已完成', failed: '失败', interrupted: '已中断',
}

export function scheduleText(value: Schedule): string {
  switch (value.kind) {
    case 'manual': return '手动运行'
    case 'hour': return '每小时第 ' + value.minute + ' 分钟'
    case 'custom': return 'Cron · ' + value.expression
    case 'weekly': return weekdays[value.day] + ' ' + value.time
    default: return frequencies[value.kind] + ' ' + value.time
  }
}

export function nextRunText(value: Schedule, now = new Date()): string {
  const date = nextRun(value, now)
  if (!date) return '仅在点击「立即运行」时执行'
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  const day = date.toDateString() === now.toDateString() ? '今天'
    : date.toDateString() === tomorrow.toDateString() ? '明天' : date.toLocaleDateString('zh-CN')
  return '下次运行 ' + day + ' ' + date.toTimeString().slice(0, 5)
}

export function taskState(task: ScheduledTask): string {
  if (task.history[0]?.status === 'running') return '运行中'
  return task.enabled ? '已启用' : '已暂停'
}

export function visibleTasks(tasks: ScheduledTask[], query: string, state: string, sort: string): ScheduledTask[] {
  const needle = query.trim().toLowerCase()
  const matches = tasks.filter(task =>
    (!state || taskState(task) === state) &&
    (task.name + ' ' + task.description).toLowerCase().includes(needle))
  if (sort === 'name') matches.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  if (sort === 'next') {
    const now = new Date()
    const times = new Map(matches.map(task => [task.id, task.enabled ? nextRun(task.schedule, now)?.getTime() ?? Infinity : Infinity]))
    matches.sort((a, b) => times.get(a.id)! - times.get(b.id)!)
  }
  return matches
}

const taskActions = {
  list: '查看', create: '创建', update: '修改', pause: '暂停', resume: '恢复', run: '立即运行', delete: '删除',
}

/** The tool runner validates the call before asking. Show all instructions in the scrollable approval block. */
export function taskApproval(raw: unknown) {
  const input = raw as Partial<TaskInput> & { action: keyof typeof taskActions; taskId?: string }
  const action = taskActions[input.action]
  const mode = input.mode ?? (input.action === 'create' ? 'readonly' : undefined)
  const content = [
    input.name,
    input.taskId && '任务 ID  ' + input.taskId,
    input.schedule && '执行时间  ' + scheduleText(input.schedule),
    mode && '执行权限  ' + modes[mode],
    input.model && '模型  ' + input.model,
    input.description,
    input.instructions,
  ].filter(Boolean).join('\n')
  const reason = input.action === 'delete' ? '会删除任务和运行记录，保留已生成的会话。'
    : input.action === 'run' ? '将在当前项目中开启独立会话并立即执行。'
    : '此操作会更改当前项目的本地定时任务。'
  return { title: action + '定时任务', reason, content }
}
