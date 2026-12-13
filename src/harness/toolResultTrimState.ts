import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { projectRecordImagesToText } from './turnImages.js'
import { outputPreview } from './outputPreview.js'
import { countTextTokens } from '../prompts/budget.js'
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
    for (const record of records) {
      if (record.type === 'tool_result') state.seen.add(record.toolUseId)
      if (record.type === 'tool_result_trim') {
        state.seen.add(record.toolUseId)
        state.trimmed.set(record.toolUseId, record)
      }
    }
    return state
  }

  isSeen(toolUseId: string): boolean {
    return this.seen.has(toolUseId)
  }

  replacementFor(toolUseId: string): string | undefined {
    return this.trimmed.get(toolUseId)?.content
  }

  replay(record: ToolResultRecord): ToolResultRecord {
    const trim = this.trimmed.get(record.toolUseId)
    if (!trim) return record
    const previous = this.projected.get(record)
    if (previous?.trim === trim) return previous.result
    const result = trim.keepImages
      ? { ...record, content: trim.content, _tokens: undefined }
      : replaceToolResultContent(record, trim.content)
    this.projected.set(record, { trim, result })
    return result
  }

  markSeen(toolUseId: string): void {
    this.seen.add(toolUseId)
  }

  /** Freeze a decision and queue the record that makes it survive a restart. */
  recordTrim(toolUseId: string, content: string, turnId?: string, keepImages = false): void {
    this.seen.add(toolUseId)
    const record: ToolResultTrimRecord = {
      ...(keepImages ? { keepImages: true } : {}),
      id: randomUUID(),
      type: 'tool_result_trim',
      toolUseId,
      content,
      createdAt: new Date().toISOString(),
      ...(turnId ? { turnId } : {}),
    }
    this.trimmed.set(toolUseId, record)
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
  options: { partial?: boolean; pathOnly?: boolean } = {},
): string {
  const { content, tool, ok, errorCode, errorDetails } = record
  const spillPath = spillDir && writeSpillFile(spillDir, content)
  const incomplete = options.partial || /^\[(?:Tool result truncated:|Output truncated:|Showing (?:results |lines |\d+ of ))/m.test(content)
  const scope = incomplete ? 'partial output (upstream truncated or paginated)' : 'full output'
  const where = spillPath
    ? `${scope} saved to ${spillPath} — Read that path with offset/limit for the rest`
    : `${scope} could not be saved; only this preview is available`
  const exit = errorDetails && typeof errorDetails === 'object' && 'exitCode' in errorDetails
    ? errorDetails.exitCode : undefined
  const status = typeof exit === 'number' ? `exit ${exit}` : ok ? 'ok' : errorCode ?? 'error'
  const header = `[Large result: ${tool} (${status}) produced ${content.length} characters (~${countTextTokens(content)} tokens); ${where}]`
  if (options.pathOnly && spillPath) return header
  return `${header}\n${outputPreview(content, tool === 'Bash')}`
}

function writeSpillFile(spillDir: string, content: string): string | undefined {
  const target = path.join(spillDir, `${randomUUID()}.txt`)
  try {
    mkdirSync(spillDir, { recursive: true })
    writeFileSync(target, content, { flag: 'wx', mode: 0o600 })
    return target
  } catch {
    return undefined
  }
}
