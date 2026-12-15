import { applyToolResultBudget } from '../../harness/outputPreview.js'
import type { SessionReadResult, SessionSearchResult } from '../../runtime/protocol/sessionReferences.js'

/** Never slice serialized JSON or an opaque cursor. The spill covers this
 * page only; nextCursor starts beyond the omitted text. */
export function sessionPagePreview(
  content: string,
  filePath: string | undefined,
  instructions: string,
  pathOnly = false,
): string {
  const recovery = filePath
    ? { filePath, instructions }
    : { error: 'Current page could not be saved; only this preview is available.' }
  try {
    const page = JSON.parse(content) as SessionReadResult | SessionSearchResult
    const preview = {
      scope: 'current page only', omittedContent: true,
      itemCount: 'results' in page ? page.results.length : page.items.length,
      ...recovery,
    }
    // Keep identifiers for follow-up reads even when escaped text is huge.
    if ('results' in page) {
      const { schemaVersion, coverage, complete, nextCursor } = page
      const results = page.results.map(({ sessionId, uri, title, matchedIn, snippets }) => ({
        sessionId, uri, title: applyToolResultBudget(title, 120), matchedIn,
        snippets: snippets.slice(0, 1).map(({ messageId, text }) => ({ messageId, text: applyToolResultBudget(text, 180) })),
      }))
      const envelope = { schemaVersion, coverage, complete, nextCursor, preview }
      const sampled = JSON.stringify({ ...envelope, results })
      if (!(pathOnly && filePath) && sampled.length <= 12_000) return sampled
      return JSON.stringify({ ...envelope, results: results.map(({ sessionId }) => ({ sessionId })) })
    }

    const { sessionId, uri, title } = page.session
    const envelope = {
      schemaVersion: page.schemaVersion,
      session: { sessionId, uri, title: applyToolResultBudget(title, 256) },
      page: page.page, preview,
      diagnostics: page.diagnostics.slice(0, 4).map(message => applyToolResultBudget(message, 180)),
    }
    if (pathOnly && filePath) return JSON.stringify(envelope)
    const items = page.items.map(({ messageId, role, content, textOffset }) => ({
      messageId, role, textOffset, content: applyToolResultBudget(content, Math.floor(3000 / page.items.length)),
    }))
    const sampled = JSON.stringify({ ...envelope, items })
    return sampled.length <= 12_000 ? sampled : JSON.stringify(envelope)
  } catch {
    // A malformed older record must not break request preparation.
    return JSON.stringify({ preview: { scope: 'current page only', omittedContent: true, ...recovery } })
  }
}
