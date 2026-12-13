/** Local wall-clock schedules. Sunday is 0 (or 7 in a cron expression). */
export type Schedule =
  | { kind: 'manual' }
  | { kind: 'hour'; minute: number }
  | { kind: 'daily' | 'weekdays'; time: string }
  | { kind: 'weekly'; day: number; time: string }
  | { kind: 'custom'; expression: string }

const limits = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const

function fieldValues(field: string, min: number, max: number): number[] {
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part)
    if (!match || (match[1] === '*' && match[2])) throw new Error('请使用数字、*、范围、逗号或步长')
    const start = match[1] === '*' ? min : Number(match[1])
    const end = match[2] ? Number(match[2]) : match[1] === '*' || match[3] ? max : start
    const step = Number(match[3] ?? 1)
    if (start < min || end > max || start > end || !Number.isSafeInteger(step) || step < 1) {
      throw new Error('范围或步长无效')
    }
    for (let value = start; value <= end; value += step) values.add(value)
  }
  return [...values].sort((a, b) => a - b)
}

function cronFields(schedule: Exclude<Schedule, { kind: 'manual' }>): string[] {
  if (schedule.kind === 'custom') return schedule.expression.trim().split(/\s+/)
  if (schedule.kind === 'hour') return [String(schedule.minute), '*', '*', '*', '*']
  const [hour, minute] = schedule.time.split(':')
  const day = schedule.kind === 'weekly' ? String(schedule.day) : schedule.kind === 'weekdays' ? '1-5' : '*'
  return [minute, hour, '*', '*', day]
}

/** Strictly after the supplied instant. Skip nonexistent local times on spring-forward days. */
export function nextRun(schedule: Schedule, after: Date): Date | undefined {
  if (schedule.kind === 'manual') return undefined
  const fields = cronFields(schedule)
  if (fields.length !== 5) throw new Error('Cron 需要五段：分、时、日、月、星期')
  const [minutes, hours, days, months, weekdays] = limits.map(([min, max], index) => {
    try {
      return fieldValues(fields[index], min, max)
    } catch (error) {
      throw new Error('第 ' + (index + 1) + ' 段（' + min + '–' + max + '）：' + (error as Error).message)
    }
  })
  // Traditional cron ORs two restricted day fields.
  const bothRestricted = !fields[2].startsWith('*') && !fields[4].startsWith('*')
  const date = new Date(after)
  date.setHours(12, 0, 0, 0)
  // Eight years includes the longest gap between leap days across a century.
  const lastYear = date.getFullYear() + 8
  for (; date.getFullYear() <= lastYear; date.setDate(date.getDate() + 1)) {
    if (!months.includes(date.getMonth() + 1)) continue
    const dom = days.includes(date.getDate())
    const dow = weekdays.includes(date.getDay()) || (date.getDay() === 0 && weekdays.includes(7))
    if (!(bothRestricted ? dom || dow : dom && dow)) continue
    for (const hour of hours) {
      for (const minute of minutes) {
        const candidate = new Date(date)
        candidate.setHours(hour, minute, 0, 0)
        if (candidate > after && candidate.getHours() === hour && candidate.getMinutes() === minute) return candidate
      }
    }
  }
  throw new Error('没有符合该表达式的日期')
}
