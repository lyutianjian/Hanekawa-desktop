import type { Text, EditorSelection } from '@codemirror/state'
import type { SelectionQuote } from '../../../media/selectionQuotes.js'

/** Never rely on mounted .cm-lines: they may represent only a fraction of the range. */
export function editorQuote(path: string, doc: Text, selection: EditorSelection): SelectionQuote | undefined {
  const { from, to } = selection.main
  if (selection.ranges.length !== 1 || from === to) return
  const first = doc.lineAt(from)
  const last = doc.lineAt(to - 1)
  return {
    text: doc.sliceString(from, to),
    source: {
      kind: 'file', path, startLine: first.number, endLine: last.number,
      startColumn: from - first.from + 1, endColumn: Math.min(to, last.to) - last.from + 1,
    },
  }
}
