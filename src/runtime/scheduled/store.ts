import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod/v3'
import { taskInputSchema } from '../protocol/scheduledTaskSchema.js'
import type { ScheduledTask } from '../protocol/scheduledTasks.js'

const tasksSchema = taskInputSchema.extend({
  id: z.string().uuid(),
  enabled: z.boolean(),
  history: z.array(z.object({
    startedAt: z.number(),
    source: z.enum(['manual', 'timer']),
    projectRoot: z.string().min(1),
    sessionId: z.string().min(1).optional(),
    status: z.enum(['running', 'completed', 'failed', 'interrupted']),
    error: z.string().optional(),
  }).strict()),
}).array()

export class TaskStore {
  constructor(private readonly file: string) {}

  async load(): Promise<ScheduledTask[]> {
    let content: string
    try {
      content = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const tasks = tasksSchema.parse(JSON.parse(content))
    const interrupted = tasks.filter(task => task.history[0]?.status === 'running')
    for (const task of interrupted) task.history[0].status = 'interrupted'
    if (interrupted.length) await this.save(tasks)
    return tasks
  }

  async save(tasks: ScheduledTask[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    const temp = this.file + '.tmp'
    await writeFile(temp, JSON.stringify(tasks, null, 2), { mode: 0o600 })
    await rename(temp, this.file)
  }
}
