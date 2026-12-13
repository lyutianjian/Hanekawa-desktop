import { z } from 'zod/v3'
import { nextRun } from '../schedule.js'
import type { TaskAction } from './scheduledTasks.js'

const text = z.string().trim().min(1)
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const schedule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('manual') }).strict(),
  z.object({ kind: z.literal('hour'), minute: z.number().int().min(0).max(59) }).strict(),
  z.object({ kind: z.literal('daily'), time }).strict(),
  z.object({ kind: z.literal('weekdays'), time }).strict(),
  z.object({ kind: z.literal('weekly'), day: z.number().int().min(0).max(6), time }).strict(),
  z.object({ kind: z.literal('custom'), expression: text.max(256) }).strict(),
]).superRefine((value, ctx) => {
  if (value.kind !== 'custom') return
  try {
    nextRun(value, new Date())
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: (error as Error).message })
  }
})

export const taskInputSchema = z.object({
  name: text.max(128),
  description: text.max(512),
  instructions: text.max(64000),
  projectRoot: text,
  mode: z.enum(['readonly', 'default', 'auto']),
  model: text.optional(),
  schedule,
}).strict()

const taskId = z.string().uuid()
export const taskActionSchema: z.ZodType<TaskAction> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('list') }).strict(),
  z.object({ kind: z.literal('save'), taskId: taskId.optional(), input: taskInputSchema }).strict(),
  z.object({ kind: z.literal('toggle'), taskId, enabled: z.boolean() }).strict(),
  z.object({ kind: z.literal('run'), taskId }).strict(),
  z.object({ kind: z.literal('remove'), taskId }).strict(),
])
