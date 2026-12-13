import { appendFileSync, closeSync, createReadStream, fstatSync, openSync, readSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { SessionRecord } from '../harness/types.js'
import { parseJsonLines } from '../utils/json.js'
import type { TranscriptPosition } from './sqliteIndex.js'

export async function positionOf(file: string): Promise<TranscriptPosition | undefined> {
  const info = await stat(file, { throwIfNoEntry: false })
  if (!info) return undefined
  return { bytes: info.size, identity: `${info.dev}:${info.ino}:${info.birthtimeMs}`, modified: info.mtimeMs }
}

export function unchanged(previous: TranscriptPosition | undefined, next: TranscriptPosition): boolean {
  return previous?.identity === next.identity && previous.bytes === next.bytes && previous.modified === next.modified
}

/** Bound migration memory to a chunk and the longest individual record per open file. */
export async function* transcriptBatches(file: string, offset = 0): AsyncGenerator<SessionRecord[]> {
  const stream = createReadStream(file, { start: offset, encoding: 'utf8' })
  let pending = ''
  for await (const chunk of stream) {
    pending += chunk
    const end = pending.lastIndexOf('\n')
    if (end < 0) continue
    yield parseJsonLines<SessionRecord>(pending.slice(0, end))
    pending = pending.slice(end + 1)
  }
  if (pending) yield parseJsonLines<SessionRecord>(pending)
}

export async function readTail(file: string, offset: number): Promise<SessionRecord[]> {
  const records: SessionRecord[] = []
  for await (const batch of transcriptBatches(file, offset)) {
    for (const record of batch) records.push(record)
  }
  return records
}

/** A crash can leave an unfinished line. Keep it available for diagnostics
 * without letting the next record become part of the malformed line. */
export function appendLine(file: string, record: SessionRecord): void {
  const fd = openSync(file, 'a+', 0o600)
  try {
    const size = fstatSync(fd).size
    const last = Buffer.alloc(1)
    if (size) readSync(fd, last, 0, 1, size - 1)
    const separator = size && last[0] !== 10 ? '\n' : ''
    appendFileSync(fd, separator + JSON.stringify(record) + '\n')
  } finally {
    closeSync(fd)
  }
}
