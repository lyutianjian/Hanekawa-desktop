import { randomUUID } from 'node:crypto'
import type { AgentTaskAction, ScheduledTask, TaskAction, TaskRun } from '../protocol/scheduledTasks.js'
import { nextRun } from '../schedule.js'
import type { TaskStore } from './store.js'

export type TaskExecutor = (
  task: ScheduledTask,
  onSession: (id: string) => void,
) => Promise<Exclude<TaskRun['status'], 'running'>>

/** One desktop writer. Only record changes are serialized, never model turns. */
export class Scheduler {
  private readonly listeners = new Set<() => void>()

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private tasks?: ScheduledTask[]
  private pending = Promise.resolve()
  private readonly due = new Map<string, number>()
  private timer?: ReturnType<typeof setInterval>

  constructor(
    private readonly store: TaskStore,
    private readonly execute: TaskExecutor,
    private readonly now = Date.now,
  ) {}

  start(): void {
    const check = () => this.tick().catch(error => console.error('定时任务调度失败', error))
    void check()
    this.timer = setInterval(check, 5000)
  }

  stop(): Promise<void> {
    clearInterval(this.timer)
    return this.pending
  }

  private schedule(task: ScheduledTask, now: number): void {
    const next = task.enabled && nextRun(task.schedule, new Date(now))
    if (next) this.due.set(task.id, next.getTime())
    else this.due.delete(task.id)
  }

  private enqueue<T>(operation: (tasks: ScheduledTask[]) => Promise<T>): Promise<T> {
    const result = this.pending.then(async () => {
      if (!this.tasks) {
        this.tasks = await this.store.load()
        for (const task of this.tasks) this.schedule(task, this.now())
      }
      return operation(this.tasks)
    })
    this.pending = result.then(() => {}, () => {})
    return result
  }

  private async commit(tasks: ScheduledTask[]): Promise<void> {
    await this.store.save(tasks)
    this.tasks = tasks
    for (const listener of this.listeners) listener()
  }

  tick(): Promise<void> {
    return this.enqueue(async tasks => {
      const now = this.now()
      for (const task of tasks) {
        const due = this.due.get(task.id)
        if (due === undefined || now < due) continue
        this.schedule(task, now)
        // A wake from sleep does not replay missed minutes.
        if (now - due >= 60000 || task.history[0]?.status === 'running') continue
        await this.launch(task, 'timer')
      }
    })
  }

  command(action: TaskAction): Promise<ScheduledTask[]> {
    return this.enqueue(tasks => this.apply(tasks, action))
  }

  forProject(root: string, action: AgentTaskAction): Promise<ScheduledTask[]> {
    return this.enqueue(async tasks => {
      const local = tasks.filter(task => task.projectRoot === root)
      if (action.kind === 'list') return local
      if (action.kind === 'create') {
        const saved = await this.apply(tasks, { kind: 'save', input: { ...action.input, projectRoot: root } })
        return [saved[0]]
      }
      const task = local.find(item => item.id === action.taskId)
      if (!task) throw new Error('当前项目中没有此任务')
      if (action.kind === 'update') {
        const { id, history, enabled, ...input } = task
        await this.apply(tasks, { kind: 'save', taskId: id, input: { ...input, ...action.changes } })
      } else {
        await this.apply(tasks, action)
      }
      return this.tasks!.filter(item => item.id === task.id)
    })
  }

  private async apply(tasks: ScheduledTask[], action: TaskAction): Promise<ScheduledTask[]> {
    if (action.kind === 'list') return tasks
    if (action.kind === 'save' && !action.taskId) {
      const task = { ...action.input, id: randomUUID(), enabled: true, history: [] }
      await this.commit([task, ...tasks])
      this.schedule(task, this.now())
    } else {
      const task = tasks.find(item => item.id === action.taskId)
      if (!task) throw new Error('定时任务已不存在')
      const running = task.history[0]?.status === 'running'
      if (action.kind === 'toggle' || action.kind === 'save') {
        const updated = action.kind === 'toggle'
          ? { ...task, enabled: action.enabled }
          : { ...action.input, id: task.id, enabled: task.enabled, history: task.history }
        await this.commit(tasks.map(item => item === task ? updated : item))
        this.schedule(updated, this.now())
      } else if (action.kind === 'remove') {
        if (running) throw new Error('请先在会话中停止正在执行的任务')
        await this.commit(tasks.filter(item => item !== task))
        this.due.delete(task.id)
      } else {
        if (running) throw new Error('此任务正在运行')
        await this.launch(task, 'manual')
      }
    }
    return this.tasks!
  }

  private async launch(task: ScheduledTask, source: TaskRun['source']): Promise<void> {
    const run: TaskRun = { source, startedAt: this.now(), status: 'running', projectRoot: task.projectRoot }
    const history = [run, ...task.history.slice(0, 49)]
    await this.commit(this.tasks!.map(item => item.id === task.id ? { ...item, history } : item))
    void this.run(task).catch(error => console.error('保存运行记录失败', error))
  }

  private async run(task: ScheduledTask): Promise<void> {
    const update = (patch: Partial<TaskRun>) => this.enqueue(async tasks => {
      const current = tasks.find(item => item.id === task.id)!
      const [last, ...rest] = current.history
      const history = [{ ...last, ...patch }, ...rest]
      await this.commit(tasks.map(item => item === current ? { ...item, history } : item))
    })
    let outcome: Partial<TaskRun>
    try {
      const status = await this.execute(task, sessionId => {
        void update({ sessionId }).catch(error => console.error('保存任务会话失败', error))
      })
      outcome = { status }
    } catch (error) {
      outcome = { status: 'failed', error: error instanceof Error ? error.message : String(error) }
    }
    await update(outcome)
  }
}
