import type { Schedule } from '../schedule.js'

export interface TaskInput {
  name: string
  description: string
  instructions: string
  projectRoot: string
  mode: 'readonly' | 'default' | 'auto'
  model?: string
  schedule: Schedule
}

export interface TaskRun {
  startedAt: number
  source: 'manual' | 'timer'
  projectRoot: string
  sessionId?: string
  status: 'running' | 'completed' | 'failed' | 'interrupted'
  error?: string
}

export interface ScheduledTask extends TaskInput {
  id: string
  enabled: boolean
  history: TaskRun[]
}

export type TaskAction =
  | { kind: 'list' }
  | { kind: 'save'; taskId?: string; input: TaskInput }
  | { kind: 'toggle'; taskId: string; enabled: boolean }
  | { kind: 'remove' | 'run'; taskId: string }

export type AgentTaskAction =
  | { kind: 'list' }
  | { kind: 'create'; input: Omit<TaskInput, 'projectRoot'> }
  | { kind: 'update'; taskId: string; changes: Partial<Omit<TaskInput, 'projectRoot'>> }
  | { kind: 'toggle'; taskId: string; enabled: boolean }
  | { kind: 'remove' | 'run'; taskId: string }

export interface ScheduledTaskHost {
  forProject(root: string, action: AgentTaskAction): Promise<ScheduledTask[]>
}

export interface TaskCatalog {
  projects: { root: string; path: string; name: string }[]
  models: { key: string; model: string }[]
}
