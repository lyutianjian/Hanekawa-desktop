import { createHash } from 'node:crypto'
import { countTextTokens } from '../prompts/budget.js'
import { completeReadPage, type ReadPage } from '../tools/FileReadTool/FileReadTool.js'
import type { ModelContextItem, ToolResult, ToolResultRecord } from './types.js'

interface Page extends ReadPage {
  call: string
  digest: string
  source?: string
}

function digest(content: string): string {
  return createHash('sha256').update(content, 'utf16le').digest('hex')
}

// Compare complete numbered rows, excluding the page notices. A range
// match alone must not stand in for the actual text on the wire.
function matchesRows(anchor: Page, original: string, page: Page, content: string): boolean {
  if (page.start === anchor.start && page.end === anchor.end) return content === original
  const count = page.end - page.start + 1
  const offset = page.start - anchor.start
  const rows = original.split('\n', offset + count).slice(offset)
  const requested = content.split('\n', count)
  return rows.length === count && rows.every((line, index) => line === requested[index])
}

/**
 * One live loop, never the transcript. Only a successful request can supply
 * anchors for the next tool batch. Keep identities, not file contents.
 * A decision can degrade to full text but never retarget an old result.
 */
export class ReadProjection {
  private delivered = new Map<string, Page>()
  private pending = new Map<string, Page>()
  private model?: object

  register(record: ToolResultRecord, result: ToolResult): void {
    const page = completeReadPage(result)
    const version = page?.version.deref()
    if (!page || !version || !/^[\w.-]{1,128}$/.test(record.toolUseId)) return
    let source: string | undefined
    for (const [id, previous] of this.delivered) {
      if (previous.session !== page.session || previous.file !== page.file || previous.version.deref() !== version) continue
      if (previous.total !== page.total || previous.start > page.start || previous.end < page.end) continue
      // A repeat after a reference may be a request for the actual lines.
      source = previous.source ? undefined : id
    }
    this.pending.set(record.id, { ...page, call: record.toolUseId, digest: digest(record.content), source })
  }

  // Run after selection, pairing repair and all tool-result replacements.
  // The three built-in serializers send plain text Read items verbatim.
  project(items: ModelContextItem[], model: object, session: string) {
    if (!this.pending.size && !this.delivered.size) return { contextItems: items, savings: 0, confirm() {} }
    const next = new Map<string, Page>()
    const uses = new Set<string>()
    const results = new Set<string>()
    const ambiguous = new Set<string>()
    for (const item of items) {
      if (item.kind === 'message') continue
      const [seen, id] = item.kind === 'tool_use' ? [uses, item.id] : [results, item.toolUseId]
      if (seen.has(id) || item.tool !== 'Read') ambiguous.add(id)
      seen.add(id)
    }
    const originals = new Map<string, string>()
    let savings = 0
    const contextItems = items.map(item => {
      if (item.kind !== 'tool_result' || !item.recordId || item.tool !== 'Read' || !item.ok ||
          item.apiResultBlock || item.images || !uses.has(item.toolUseId) || ambiguous.has(item.toolUseId)) return item
      const page = this.pending.get(item.recordId) ?? this.delivered.get(item.recordId)
      if (!page || page.session !== session || page.call !== item.toolUseId || digest(item.content) !== page.digest) return item

      const anchor = page.source && model === this.model ? next.get(page.source) : undefined
      const original = page.source && originals.get(page.source)
      if (anchor && original && matchesRows(anchor, original, page, item.content)) {
        const content = `[Unchanged: lines ${page.start}-${page.end} of ${page.total} are in Read ${anchor.call} above.]`
        const saved = countTextTokens(item.content) - countTextTokens(content)
        if (saved > 0 && content.length < item.content.length) {
          savings += saved
          next.set(item.recordId, page)
          return { ...item, content, readAnchorId: anchor.call }
        }
      }
      originals.set(item.recordId, item.content)
      next.set(item.recordId, page.source ? { ...page, source: undefined } : page)
      return item
    })
    return {
      contextItems,
      savings,
      confirm: () => {
        this.model = model
        this.delivered = next
        this.pending.clear()
      },
    }
  }
}
