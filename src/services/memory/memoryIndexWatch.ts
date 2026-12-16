import path from 'node:path'
import type { MemoryIndexWatch } from '../../harness/types.js'
import { readMemoryIndex } from './memoryPrompt.js'

/**
 * Tracks the `MEMORY.md` the model has seen — the conversation's opening
 * snapshot, then every delivered change — so another session's edit reaches
 * it as a diff instead of a rewritten prefix.
 */
export function createMemoryIndexWatch(memoryDir: string, opening: string, revisions = new Map<string, number>()): MemoryIndexWatch {
  const indexPath = path.join(memoryDir, 'MEMORY.md')
  const seen = new Map<string, number>()
  const notified = new Map<string, number>()
  let known = opening
  function update(previous: string, restore: boolean) {
    // A writer can advance again while the summary is running. Restore only
    // the acknowledged snapshot; the next peek delivers the next change.
    const current = restore ? known : readMemoryIndex(memoryDir)
    const header = restore ? 'has changed since the conversation began.' : 'changed since you last saw it.'
    const index = formatMemoryIndexChange(indexPath, header, previous, current)
    const changed = new Map<string, number>()
    for (const [file, readVersion] of seen) {
      const version = restore ? notified.get(file) ?? readVersion : revisions.get(file) ?? 0
      if (version !== readVersion && (restore || notified.get(file) !== version)) changed.set(file, version)
    }
    const files = changed.size ? 'Previously read memory files changed or were deleted. Read again before relying on them:\n'
      + [...changed.keys()].join('\n') : undefined
    const content = [index, files].filter(Boolean).join('\n\n')
    if (!content) return undefined
    return {
      content,
      ack() {
        known = current
        for (const [file, version] of changed) notified.set(file, version)
      },
    }
  }
  return {
    peek: () => update(known, false),
    sinceOpening: () => update(opening, true)?.content,
    noteFile(file, op) {
      if (path.dirname(file) !== memoryDir || file === indexPath || !file.endsWith('.md')) return
      let version = revisions.get(file) ?? 0
      if (op !== 'read') revisions.set(file, ++version)
      notified.delete(file)
      if (op === 'delete') seen.delete(file)
      else seen.set(file, version)
    },
  }
}

export function formatMemoryIndexChange(indexPath: string, header: string, previous: string, current: string): string | undefined {
  const lines = (text: string) => text.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim() !== '')
  const before = lines(previous)
  const after = lines(current)
  const added = after.filter((line) => !before.includes(line))
  const removed = before.filter((line) => !after.includes(line))
  if (added.length === 0 && removed.length === 0) return undefined
  return [
    `${indexPath} ${header}`,
    ...(added.length > 0 ? ['', 'Added:', ...added] : []),
    ...(removed.length > 0 ? ['', 'Removed:', ...removed] : []),
  ].join('\n')
}
