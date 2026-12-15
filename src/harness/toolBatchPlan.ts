import { lstat, realpath, stat } from 'node:fs/promises'
import { deleteFileTool } from '../tools/FileDeleteTool/FileDeleteTool.js'
import { editFileTool } from '../tools/FileEditTool/FileEditTool.js'
import { readFileTool } from '../tools/FileReadTool/FileReadTool.js'
import { writeFileTool } from '../tools/FileWriteTool/FileWriteTool.js'
import { multiEditTool } from '../tools/MultiEditTool/MultiEditTool.js'
import { notebookEditTool } from '../tools/NotebookEditTool/NotebookEditTool.js'
import { resolveToolPath } from '../utils/paths.js'
import { resolveWriteTarget } from './risk/paths.js'
import { isConcurrentRead, MAX_CONCURRENT_TOOL_CALLS, type PreparedCall } from './toolConcurrency.js'
import type { ToolRunner } from './toolRunner.js'
import type { ToolContext } from './types.js'

// Only these particular implementations have a known single-file write scope.
const writers = new Set([editFileTool, multiEditTool, notebookEditTool, writeFileTool, deleteFileTool])

interface FileResource {
  name: string
  dev: bigint
  ino: bigint
}

interface Access {
  write: boolean
  /** Without a proven regular file, a reader covers all files and a writer runs alone. */
  file?: FileResource
}

async function locate(item: PreparedCall, context: Pick<ToolContext, 'cwd'>, write: boolean): Promise<Access> {
  if (!write && item.tool !== readFileTool) return { write }
  try {
    const input = item.call.input as { filePath?: unknown; notebook_path?: unknown }
    const file = item.tool === notebookEditTool ? input.notebook_path : input.filePath
    if (typeof file !== 'string' || !file) return { write }
    const absolute = resolveToolPath(context, file)
    // Read follows the leaf. Delete unlinks the entry, but its freshness check
    // and backup may follow the link. Never schedule that as a single-file edit.
    const target = write ? resolveWriteTarget(absolute) : await realpath(absolute)
    const entry = await lstat(target, { bigint: true })
    if (!entry.isFile() || !entry.ino) return { write }
    const current = await stat(absolute, { bigint: true })
    if (entry.dev !== current.dev || entry.ino !== current.ino) return { write }
    // Write checks for case collisions even on case-sensitive filesystems.
    const name = target.normalize('NFC').toLowerCase()
    return { write, file: { name, dev: entry.dev, ino: entry.ino } }
  } catch {
    // Missing targets can create parents; dangling aliases and inaccessible
    // paths cannot prove independence. Leave diagnosis to the actual tool.
    return { write }
  }
}

function conflicts(a: Access, b: Access): boolean {
  if (!a.write && !b.write) return false
  if (!a.file || !b.file) return true
  return a.file.name === b.file.name || (a.file.dev === b.file.dev && a.file.ino === b.file.ino)
}

/**
 * Indices into the still-pending calls in model order. Start at most this wave,
 * wait for it to settle, then plan anew: a barrier may have replaced any path.
 * This is not authorization, a lock, or a substitute for write-time rechecks.
 */
export async function planToolBatch(
  pending: readonly PreparedCall[],
  context: Pick<ToolContext, 'cwd'>,
  runner: ToolRunner,
): Promise<number[]> {
  const candidates: { item: PreparedCall; write: boolean }[] = []
  for (const item of pending) {
    const write = !!item.tool && writers.has(item.tool)
    if (!write && !isConcurrentRead(item, runner)) break
    candidates.push({ item, write })
    if (candidates.length === MAX_CONCURRENT_TOOL_CALLS) break
  }
  if (!candidates.length) return pending.length ? [0] : []
  // Ordinary read batches don't need filesystem probes.
  if (!candidates.some(candidate => candidate.write)) return candidates.map((_, i) => i)

  const accesses = await Promise.all(candidates.map(({ item, write }) => locate(item, context, write)))
  const ready: number[] = []
  for (const [i, access] of accesses.entries()) {
    // Include blocked predecessors too: Read A, Edit A, Read A cannot
    // start the last Read alongside the first one.
    if (!accesses.slice(0, i).some(earlier => conflicts(earlier, access))) ready.push(i)
  }
  return ready
}
