import { z } from 'zod/v3'
import type { Tool, ToolResult } from '../../harness/types.js'
import { resolveToolPath } from '../../utils/paths.js'
import { patchDetail } from '../editPatch.js'
import { assertEditUnchanged, prepareFileEdit, rememberReadFile } from '../fileState.js'
import { locateEdit, replacement, spliceEdit, type EditLocation } from '../editLocations.js'
import { writeTextFile } from '../textFile.js'
import { trackFileEdit } from '../trackFileEdit.js'
import { DESCRIPTION } from './prompt.js'
import { configFileView, restoreConfigApiKeys } from '../configFileView.js'

export const editFileTool: Tool = {
  name: 'Edit',
  description: DESCRIPTION,
  searchHint: 'modify change file content',
  inputSchema: z.object({
    filePath: z.string().min(1).describe('Path to the file. Relative paths resolve against the working directory.'),
    oldString: z.string().min(1).describe('Exact text to replace, including indentation. Use \\n for line breaks; never include Read\'s line-number prefixes.'),
    newString: z.string().describe('Replacement text. Empty string deletes the matched text.'),
    replaceAll: z.boolean().optional().describe('Replace every occurrence instead of requiring exactly one match. Defaults to false.'),
  }).strict(),
  riskLevel: 'confirm',
  userFacingName: () => 'Edit',
  getToolUseSummary: filePathSummary,
  shouldDisplayResult: () => true,
  getActivityDescription(input) {
    const filePath = filePathSummary(input)
    return filePath ? `Editing ${filePath}` : 'Editing file'
  },
  async execute(input, context) {
    const { filePath, oldString, newString, replaceAll = false } = input as {
      filePath: string
      oldString: string
      newString: string
      replaceAll?: boolean
    }
    const absolute = resolveToolPath(context, filePath)
    if (absolute.toLowerCase().endsWith('.ipynb')) {
      return {
        ok: false,
        content: `Cannot edit .ipynb files with the Edit tool. Use the NotebookEdit tool to modify notebook cells.`,
        errorCode: 'invalid_input',
      }
    }
    if (oldString.length === 0) {
      return { ok: false, content: 'Refusing to edit: oldString must not be empty.', errorCode: 'precondition_failed' }
    }
    const prepared = await prepareFileEdit(absolute, filePath, context)
    if ('error' in prepared) return prepared.error
    const { target, file, notice } = prepared
    const raw = file.content
    const original = configFileView(absolute, raw)
    const edit = { oldString, newString, replaceAll }
    const matches = locateEdit(target.canonical, original, edit)
    if (matches.length === 0) {
      return noMatchFailure(original, oldString)
    }
    if (matches.length > 1 && !replaceAll) {
      return multipleMatchFailure(original, oldString, matches)
    }

    let nextContent = original
    for (const match of matches.reverse()) {
      nextContent = spliceEdit(nextContent, match, replacement(original, match, edit))
    }

    nextContent = restoreConfigApiKeys(absolute, nextContent, raw)
    await trackFileEdit(context, absolute)
    const changed = await assertEditUnchanged(prepared, filePath)
    if (changed) {
      return changed
    }
    await writeTextFile(target.canonical, nextContent, file)
    context.noteMemoryFile?.(absolute, 'write')
    await rememberReadFile(absolute, nextContent, context, file)
    const label = matches.length > 1
      ? `Edited ${filePath} (${matches.length} occurrences)`
      : `Edited ${filePath}`
    return {
      ok: true,
      content: label + notice,
      metadata: {
        display: {
          summary: label,
          ...patchDetail(absolute, original, configFileView(absolute, nextContent)),
        },
      },
    }
  },
}

function filePathSummary(input: unknown): string | null {
  const filePath = typeof input === 'object' && input !== null
    ? (input as { filePath?: unknown }).filePath
    : undefined
  return typeof filePath === 'string' ? filePath : null
}

interface StringMatchContext {
  index: number
  line: number
  column: number
  context: string
}

function excerpt(text: string): string {
  return text.length <= 640 ? text : '[Long excerpt omitted; use Read for these lines.]'
}

export function multipleMatchFailure(content: string, oldString: string, matches: EditLocation[], label = 'oldString'): ToolResult {
  const shown = matches.slice(0, 5).map(match => matchContext(content, match.start))
  const trailing = matches[0]?.method === 'trailing-spaces'
  const header = trailing
    ? `Found ${matches.length} possible matches for ${label} ignoring trailing spaces. Copy exact text with surrounding lines; replaceAll cannot use this fallback.`
    : `Found ${matches.length} matches for ${label}, but replaceAll is false. To change every occurrence set replaceAll: true; to change one, extend ${label} with surrounding lines until it is unique.`
  const sections = shown.map((match, offset) =>
    `Match ${offset + 1} at line ${match.line}, column ${match.column}:\n${match.context}`)
  const truncated = matches.length > shown.length
  const footer = truncated ? `\nShowing first ${shown.length} of ${matches.length} matches.` : ''
  return {
    ok: false,
    content: `${header}\n\n${sections.join('\n\n')}${footer}`,
    errorCode: 'precondition_failed',
    errorDetails: { oldStringLength: oldString.length, occurrences: matches.length, matches: shown, truncated },
  }
}

/**
 * A zero-match failure needs different advice than an ambiguous one, and the
 * old shared message ("found 0") gave none. Whitespace is called out because it
 * is the overwhelmingly common cause once line endings are normalized.
 */
export function noMatchFailure(content: string, oldString: string, label = 'oldString'): ToolResult {
  // A failed match must not run a quadratic similarity scan on a large file.
  const diagnose = content.length <= 128_000 && oldString.length <= 4096
    && content.length * oldString.length <= 4_000_000
  const reason = diagnose ? diagnoseNearMiss(content, oldString) : null
  const actual = reason ? linesMatchingIgnoringIndent(content, oldString.replace(/\n$/, '')) : null
  const closest = !diagnose || actual ? null : mostSimilarLines(content, oldString)
  const advice = actual
    ? `${reason} Lines ${actual.start}-${actual.end} as they appear in the file:\n${excerpt(actual.text)}`
    : closest
      ? `The most similar text in the file is lines ${closest.start}-${closest.end}. If that is the target, copy it exactly from here:\n${excerpt(closest.text)}`
      : 'Read the file again and copy the exact text, including indentation. If the text appears more than once, include surrounding lines to make it unique.'
  return {
    ok: false,
    content: `String to replace not found in file (${label}).\n${reason && !actual ? reason + ' ' : ''}${advice}\n\n${label}:\n${excerpt(oldString)}`,
    errorCode: 'precondition_failed',
    errorDetails: {
      oldStringLength: oldString.length,
      occurrences: 0,
      nearMiss: reason ?? null,
    },
  }
}

/** Explains why an exact match failed when a laxer comparison would have hit. */
function diagnoseNearMiss(content: string, oldString: string): string | null {
  if (!content) return null
  const collapse = (value: string) => value.replace(/[ \t]+/g, ' ').replace(/[ \t]+$/gm, '')
  if (collapse(content).includes(collapse(oldString))) {
    return 'The text is present but the whitespace differs (indentation or trailing spaces).'
  }
  if (content.replace(/\s+/g, '').includes(oldString.replace(/\s+/g, ''))) {
    return 'The text is present but the line breaks or spacing differ.'
  }
  if (/^[ \t]*\d+\t/m.test(oldString)) {
    return "oldString may include Read's line-number prefixes; verify whether these are actual file columns."
  }
  return null
}

/** The file's own lines where `oldString` matches line for line once leading and trailing whitespace is ignored. */
function linesMatchingIgnoringIndent(content: string, oldString: string): { start: number; end: number; text: string } | null {
  const wanted = oldString.split('\n').map((line) => line.trim())
  if (wanted.every((line) => line === '')) return null
  const lines = content.split('\n')
  for (let i = 0; i + wanted.length <= lines.length; i += 1) {
    if (wanted.every((line, k) => lines[i + k]!.trim() === line)) {
      return { start: i + 1, end: i + wanted.length, text: lines.slice(i, i + wanted.length).join('\n') }
    }
  }
  return null
}

/**
 * The run of file lines, as many as `oldString` has, that resembles it most
 * (mean per-line bigram similarity), so a misremembered edit can be retried
 * without another Read. Null below a similarity that would only mislead.
 */
function mostSimilarLines(content: string, oldString: string): { start: number; end: number; text: string } | null {
  const wanted = oldString.replace(/\n+$/, '').split('\n').map((line) => bigrams(line.trim()))
  const lines = content.split('\n')
  if (wanted.length > lines.length) return null
  const fileBigrams = lines.map((line) => bigrams(line.trim()))
  let best = { score: 0, start: 0 }
  for (let i = 0; i + wanted.length <= lines.length; i += 1) {
    let score = 0
    for (let k = 0; k < wanted.length; k += 1) score += dice(wanted[k]!, fileBigrams[i + k]!)
    score /= wanted.length
    if (score > best.score) best = { score, start: i }
  }
  if (best.score < 0.6) return null
  const end = best.start + wanted.length
  return { start: best.start + 1, end, text: lines.slice(best.start, end).join('\n') }
}

function bigrams(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (let i = 0; i + 1 < text.length; i += 1) {
    const pair = text.slice(i, i + 2)
    counts.set(pair, (counts.get(pair) ?? 0) + 1)
  }
  return counts
}

function dice(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 && b.size === 0) return 1
  let shared = 0
  let total = 0
  for (const [pair, count] of a) {
    shared += Math.min(count, b.get(pair) ?? 0)
    total += count
  }
  for (const count of b.values()) total += count
  return total === 0 ? 0 : (2 * shared) / total
}

function matchContext(content: string, index: number): StringMatchContext {
  const before = content.slice(0, index)
  const line = before.split('\n').length
  const lastLineBreak = before.lastIndexOf('\n')
  const column = index - lastLineBreak

  const lines = content.split('\n')
  const startLine = Math.max(1, line - 2)
  const endLine = Math.min(lines.length, line + 2)
  const width = String(endLine).length
  const snippet = lines
    .slice(startLine - 1, endLine)
    .map((text, offset) => {
      const currentLine = startLine + offset
      const marker = currentLine === line ? '>' : ' '
      return `${marker} ${String(currentLine).padStart(width, ' ')} | ${text}`
    })
    .join('\n')

  return { index, line, column, context: excerpt(snippet) }
}
