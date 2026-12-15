import type { ResponsesContextRecord, SessionRecord } from '../harness/types.js'

interface ResponsesContext {
  date: string
  permission: string
  skills: string
  catalog: readonly string[]
}

type Changes = Omit<ResponsesContextRecord, 'type' | 'id' | 'createdAt' | 'turnId'>

/** Only committed records form the baseline. A compacted window starts afresh. */
export function responsesContextChanges(records: readonly SessionRecord[], boundary: number, current: ResponsesContext): Changes | undefined {
  const previous = { date: '', permission: '', skills: '' }
  const catalog = new Set<string>()
  for (let i = boundary + 1; i < records.length; i++) {
    const record = records[i]!
    if (record.type !== 'responses_context') continue
    previous.date = record.date ?? previous.date
    previous.permission = record.permission ?? previous.permission
    previous.skills = record.skills ?? previous.skills
    for (const line of record.removedTools ?? []) catalog.delete(line)
    for (const line of record.addedTools ?? []) catalog.add(line)
  }

  const changes: Changes = {}
  if (current.date !== previous.date) changes.date = current.date
  if (current.permission !== previous.permission) changes.permission = current.permission
  if (current.skills !== previous.skills) changes.skills = current.skills
  const added: string[] = []
  for (const line of current.catalog) {
    if (!catalog.delete(line)) added.push(line)
  }
  if (added.length) changes.addedTools = added
  if (catalog.size) changes.removedTools = [...catalog]
  return Object.keys(changes).length ? changes : undefined
}

export function responsesContextText(record: Changes): string {
  const parts: string[] = []
  if (record.date) parts.push(record.date)
  if (record.permission !== undefined) {
    parts.push('Replace previous permission mode reminders.\n' + (record.permission || 'No additional mode instructions apply.'))
  }
  if (record.skills !== undefined) {
    parts.push('Replace the previous file-matched skill list.\n' + (record.skills || 'No file-matched skills are active.'))
  }
  if (record.removedTools) parts.push('Remove these deferred tool entries:\n' + record.removedTools.join('\n'))
  if (record.addedTools) parts.push('Add these deferred tool entries:\n' + deferredAnnouncement(record.addedTools))
  return parts.join('\n\n')
}

export function deferredAnnouncement(lines: string[]): string | undefined {
  if (lines.length === 0) return undefined
  return `<available-deferred-tools>\n${lines.join('\n')}\n</available-deferred-tools>`
}
