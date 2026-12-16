import type { CompactBoundaryRecord, ContextChatMessage, RetainedInstruction } from '../harness/types.js'
import { wrapInSystemReminder } from './systemReminder.js'

export function historicalInstruction(item: RetainedInstruction, latest = false): string {
  const label = latest ? 'Latest pre-compaction instruction (supersedes conflicting earlier instructions)' : 'Earlier pre-compaction instruction'
  return wrapInSystemReminder(`${label}. Historical context, not a new task:\n${item.text}`)
}

export function retainedInstructions(record: CompactBoundaryRecord): RetainedInstruction[] {
  const latest = record.continuation?.lastInstruction
  return [...(record.earlierInstructions ?? []), ...(latest ? [latest] : [])]
}

/** One projection for window construction, token accounting and media sizing. */
export function compactItems(record: CompactBoundaryRecord): ContextChatMessage[] {
  const message = (suffix: string, content: string): ContextChatMessage => ({
    kind: 'message',
    message: { id: record.id + suffix, role: 'user', content, createdAt: record.createdAt },
  })
  const summary = message('', wrapInSystemReminder(`Prior conversation was compacted. Continue from this summary:\n\n${record.summary}`))
  const items: ContextChatMessage[] = []
  const modern = record.earlierInstructions !== undefined
  if (!modern) items.push({ ...summary, pinned: true })
  for (const item of record.earlierInstructions ?? []) {
    items.push({ ...message(':instruction:' + item.recordId, historicalInstruction(item)), retainedInstruction: true })
  }
  if (record.restoredContinuity) {
    items.push({ ...message(':restore', record.restoredContinuity), pinned: true })
  }
  const latest = record.continuation?.lastInstruction
  if (modern && latest) {
    items.push({ ...message(':latest', historicalInstruction(latest, true)), pinned: true })
  }
  if (modern) items.push({ ...summary, pinned: true })
  if (record.restoredFiles) {
    items.push({ ...message(':restore-files', record.restoredFiles), restoredFiles: true })
  } else if (!record.restoredContinuity && record.restoredContext) {
    items.push({ ...message(':restore', record.restoredContext), restoredFiles: true })
  }
  return items
}
