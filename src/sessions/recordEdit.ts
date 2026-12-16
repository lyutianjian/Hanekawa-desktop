import type { CompactBoundaryRecord, SessionRecord } from '../harness/types.js'
import { parseJsonLines } from '../utils/json.js'

/** Older readers only see the suffix following a boundary. Keep pending inputs
 * there physically, without copying a message or changing any existing ID. */
export function boundaryIndex(records: readonly SessionRecord[], boundary: CompactBoundaryRecord): number {
  const first = boundary.pendingInputIds?.[0]
  if (!first) return records.length
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!
    if (record.type === 'compact_boundary') break
    if (record.type === 'message' && record.role === 'user' && record.id === first) return i
  }
  throw new Error('Pending compact input is no longer in the active window')
}

export function appendInWindow(records: SessionRecord[], record: SessionRecord): void {
  if (record.type === 'compact_boundary') records.splice(boundaryIndex(records, record), 0, record)
  else records.push(record)
}

export type RecordEdit = CompactBoundaryRecord | {
  id: string
  update(record: SessionRecord): SessionRecord
}

/** Preserve unrelated lines verbatim, including unknown fields and malformed JSONL. */
export function editTranscript(content: string, edit: RecordEdit) {
  const lines = content.split('\n')
  const records: SessionRecord[] = []
  const offsets: number[] = []
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue
    const [record] = parseJsonLines<SessionRecord>(line)
    if (!record) continue
    records.push(record)
    offsets.push(index)
  }
  if ('update' in edit) {
    const index = records.findIndex(record => record.id === edit.id)
    if (index < 0) return
    const updated = edit.update(records[index]!)
    records[index] = updated
    lines[offsets[index]!] = JSON.stringify(updated)
  } else {
    const index = boundaryIndex(records, edit)
    records.splice(index, 0, edit)
    lines.splice(offsets[index]!, 0, JSON.stringify(edit))
  }
  return { records, content: lines.join('\n') }
}
