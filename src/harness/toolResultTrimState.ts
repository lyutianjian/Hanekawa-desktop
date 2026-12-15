import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { projectRecordImagesToText } from './turnImages.js'
import { outputPreview, prefix } from './outputPreview.js'
import { countTextTokens } from '../prompts/budget.js'
import { sessionPagePreview } from '../tools/ReadSessionTool/pagePreview.js'
import type { SessionRecord, ToolResultRecord, ToolResultTrimRecord } from './types.js'

/**
 * The trim ledger (spec §5.1).
 *
 * A tool result that has once gone out in some shape keeps that shape for the
 * rest of the session: prompt caching matches on a prefix, so re-deciding what
 * to trim on every request rewrites history mid-stream and throws away every
 * cached block behind the edit. So decisions are made once, for results the
 * model has not seen yet, and replayed verbatim afterwards.
 *
 * The replacement *string* is what gets persisted, never the rule that made it
 * — reformatting the wording in a later version must not shift a resumed
 * session's prefix by a single byte.
 */
export class ToolResultTrimState {
  private readonly seen = new Set<string>()
  private readonly trimmed = new Map<string, ToolResultTrimRecord>()
  private readonly projected = new WeakMap<ToolResultRecord, { trim: ToolResultTrimRecord; result: ToolResultRecord }>()
  private readonly pending: ToolResultTrimRecord[] = []

  /**
   * Rebuild from a session's records. Everything already in the log was
   * already sent, so it is frozen: a stored replacement replays, and anything
   * else stays whole forever.
   */
  static fromRecords(records: SessionRecord[]): ToolResultTrimState {
    const state = new ToolResultTrimState()
    // Legacy trims can only refer to preceding results. If several already
    // share a call ID, keep their original text rather than guessing the owner.
    const legacyIds = new Map<string, string | null>()
    for (const record of records) {
      if (record.type === 'tool_result') {
        state.seen.add(record.id)
        legacyIds.set(record.toolUseId, legacyIds.has(record.toolUseId) ? null : record.id)
      } else if (record.type === 'tool_result_trim') {
        const resultId = record.resultId ?? legacyIds.get(record.toolUseId)
        if (resultId) state.trimmed.set(resultId, record)
      }
    }
    return state
  }

  isSeen(resultId: string): boolean {
    return this.seen.has(resultId)
  }

  replacementFor(resultId: string): string | undefined {
    return this.trimmed.get(resultId)?.content
  }

  replay(record: ToolResultRecord): ToolResultRecord {
    const trim = this.trimmed.get(record.id)
    if (!trim) return record
    const previous = this.projected.get(record)
    if (previous?.trim === trim) return previous.result
    const result = trim.keepImages
      ? { ...record, content: trim.content, _tokens: undefined }
      : replaceToolResultContent(record, trim.content)
    this.projected.set(record, { trim, result })
    return result
  }

  markSeen(resultId: string): void {
    this.seen.add(resultId)
  }

  /** Freeze a decision and queue the record that makes it survive a restart. */
  recordTrim(result: ToolResultRecord, content: string, turnId?: string, keepImages = false): void {
    this.seen.add(result.id)
    const record: ToolResultTrimRecord = {
      ...(keepImages ? { keepImages: true } : {}),
      id: randomUUID(),
      type: 'tool_result_trim',
      resultId: result.id,
      toolUseId: result.toolUseId,
      content,
      createdAt: new Date().toISOString(),
      ...(turnId ? { turnId } : {}),
    }
    this.trimmed.set(result.id, record)
    this.pending.push(record)
  }

  /** Records to append; the caller owns the write, this class stays sync. */
  takePendingRecords(): ToolResultTrimRecord[] {
    return this.pending.splice(0, this.pending.length)
  }
}

/** A replaced result must not keep uploading the pixels it no longer describes. */
export function replaceToolResultContent(record: ToolResultRecord, content: string): ToolResultRecord {
  const projected = projectRecordImagesToText(record, { content })
  return { ...projected, _tokens: undefined }
}

type SpillSource = Pick<ToolResultRecord, 'tool' | 'content' | 'ok' | 'errorDetails' | 'errorCode'>

export function buildOversizeReplacement(
  record: SpillSource,
  spillDir?: string,
  options: { partial?: boolean; pathOnly?: boolean; isMcp?: boolean } = {},
): string {
  const { content, tool, ok, errorCode, errorDetails } = record
  const sessionPage = ok && tool === 'ReadSession'
  const pageable = sessionPage || options.isMcp || tool.startsWith('mcp__')
  const chunked = pageable && needsChunks(content)
  const spillPath = spillDir && writeSpillFile(spillDir, content, chunked)
  const instructions = 'Read that path with offset/limit for the rest' +
    (chunked ? '; each line is a JSON string; decode and concatenate without separators' : '')
  if (sessionPage) return sessionPagePreview(content, spillPath || undefined, instructions, options.pathOnly)
  const incomplete = options.partial || /^\[(?:Tool result truncated:|Output truncated:|Showing (?:results |lines |\d+ of ))/m.test(content)
  const scope = incomplete ? 'partial output (upstream truncated or paginated)' : 'full output'
  const where = spillPath
    ? `${scope} saved to ${spillPath} — ${instructions}`
    : `${scope} could not be saved; only this preview is available`
  const exit = errorDetails && typeof errorDetails === 'object' && 'exitCode' in errorDetails
    ? errorDetails.exitCode : undefined
  const status = typeof exit === 'number' ? `exit ${exit}` : ok ? 'ok' : errorCode ?? 'error'
  const header = `[Large result: ${tool} (${status}) produced ${content.length} characters (~${countTextTokens(content)} tokens); ${where}]`
  if (options.pathOnly && spillPath) return header
  return `${header}\n${outputPreview(content, tool === 'Bash')}`
}

// Mirrors FileReadTool's line display limit; the round-trip tests exercise both sides.
const READ_LINE_CHARS = 2000

function needsChunks(content: string): boolean {
  for (let start = 0; start < content.length;) {
    const end = content.indexOf('\n', start)
    if (end < 0) return content.length - start > READ_LINE_CHARS
    if (end - start > READ_LINE_CHARS) return true
    start = end + 1
  }
  return false
}

/** Read clips each line after 2,000 UTF-16 units. Encode only when needed;
 * JSON string chunks preserve original newlines and bound escape expansion. */
function encodeChunks(content: string): string {
  const lines: string[] = []
  for (let start = 0; start < content.length;) {
    let chunk = prefix(content.slice(start, start + 1801), 1800)
    while (JSON.stringify(chunk).length > READ_LINE_CHARS) chunk = prefix(chunk, Math.floor(chunk.length / 2))
    lines.push(JSON.stringify(chunk))
    start += chunk.length
  }
  return lines.join('\n')
}

function writeSpillFile(spillDir: string, content: string, chunked: boolean): string | undefined {
  const target = path.join(spillDir, `${randomUUID()}.txt`)
  try {
    mkdirSync(spillDir, { recursive: true })
    writeFileSync(target, chunked ? encodeChunks(content) : content, { flag: 'wx', mode: 0o600 })
    return target
  } catch {
    return undefined
  }
}
