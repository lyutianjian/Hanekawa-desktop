import { z } from 'zod/v3'
import type { Tool } from '../../harness/types.js'
import { resolveToolPath } from '../../utils/paths.js'
import { assertEditUnchanged, prepareFileEdit, rememberReadFile } from '../fileState.js'
import { locateEdit, replacement, spliceEdit, type EditLocation, type StringEdit } from '../editLocations.js'
import { multipleMatchFailure, noMatchFailure } from '../FileEditTool/FileEditTool.js'
import { patchDetail } from '../editPatch.js'
import { writeTextFile } from '../textFile.js'
import { trackFileEdit } from '../trackFileEdit.js'
import { DESCRIPTION } from './prompt.js'
import { configFileView, restoreConfigApiKeys } from '../configFileView.js'

const MAX_ISSUES = 12

interface ResolvedEdit extends EditLocation {
  index: number
  value: string
}

export const multiEditTool: Tool = {
  name: 'MultiEdit',
  description: DESCRIPTION,
  searchHint: 'multiple edits batch changes',
  inputSchema: z.object({
    filePath: z.string().min(1).describe('Path to the file. Relative paths resolve against the working directory.'),
    edits: z.array(z.object({
      // Validate emptiness alongside the other indexed preconditions, before any write.
      oldString: z.string().describe('Non-empty exact text to replace. Use \\n for line breaks; never include Read\'s line-number prefixes.'),
      newString: z.string().describe('Replacement text. Empty string deletes the matched text.'),
      replaceAll: z.boolean().optional().describe('Replace every occurrence of this edit\'s oldString instead of requiring exactly one match.'),
    }).strict()).min(1).describe('Edits applied to the original content. Ranges must not overlap.'),
  }).strict(),
  riskLevel: 'confirm',
  userFacingName: () => 'MultiEdit',
  shouldDisplayResult: () => true,
  getToolUseSummary(input) {
    const parsed = typeof input === 'object' && input !== null
      ? input as { filePath?: unknown; edits?: unknown }
      : undefined
    const filePath = typeof parsed?.filePath === 'string' ? parsed.filePath : undefined
    const editCount = Array.isArray(parsed?.edits) ? parsed.edits.length : undefined
    if (!filePath) return null
    return editCount === undefined ? filePath : `${filePath}, ${editCount} edits`
  },
  getActivityDescription(input) {
    const filePath = typeof input === 'object' && input !== null
      ? (input as { filePath?: unknown }).filePath
      : undefined
    return typeof filePath === 'string' ? `Editing ${filePath}` : 'Editing file'
  },
  async execute(input, context) {
    const { filePath, edits } = input as { filePath: string; edits: StringEdit[] }
    if (!edits.length) {
      return { ok: false, errorCode: 'invalid_input', content: 'At least one edit is required.' }
    }
    const absolute = resolveToolPath(context, filePath)
    if (absolute.toLowerCase().endsWith('.ipynb')) {
      return {
        ok: false,
        content: `Cannot edit .ipynb files with the MultiEdit tool. Use the NotebookEdit tool to modify notebook cells.`,
        errorCode: 'invalid_input',
      }
    }
    const prepared = await prepareFileEdit(absolute, filePath, context)
    if ('error' in prepared) return prepared.error
    const { target, file, notice } = prepared
    const raw = file.content
    const originalContent = configFileView(absolute, raw)
    const resolved: ResolvedEdit[] = []
    const issues: string[] = []
    let omitted = 0
    function report(describe: () => string) {
      if (issues.length >= MAX_ISSUES) {
        omitted++
        return
      }
      // Keep whole lines only: don't split a token before tool-output redaction.
      const message = describe()
      const cut = message.lastIndexOf('\n', 780)
      issues.push(message.length <= 800 ? message : message.slice(0, Math.max(0, cut)) + '\n[… omitted]')
    }

    for (const [index, edit] of edits.entries()) {
      const label = `edits[${index}].oldString`
      if (!edit.oldString) {
        report(() => `${label} must not be empty.`)
        continue
      }
      const matches = locateEdit(target.canonical, originalContent, edit)
      if (!matches.length) {
        report(() => noMatchFailure(originalContent, edit.oldString, label).content)
      } else if (matches.length > 1 && !edit.replaceAll) {
        report(() => multipleMatchFailure(originalContent, edit.oldString, matches, label).content)
      } else {
        for (const match of matches) {
          resolved.push({ ...match, index, value: replacement(originalContent, match, edit) })
        }
      }
    }

    // The furthest-reaching previous range also catches nested overlaps.
    resolved.sort((a, b) => a.start - b.start)
    let furthest: ResolvedEdit | undefined
    for (const current of resolved) {
      const previous = furthest
      if (previous && current.start < previous.end) {
        report(() => `Overlapping edits: edits[${previous.index}] (${previous.start}..${previous.end}) overlaps with edits[${current.index}] (${current.start}..${current.end}).`)
      }
      if (!previous || current.end > previous.end) furthest = current
    }
    if (issues.length) {
      if (omitted) issues.push(`${omitted} additional issues omitted.`)
      return { ok: false, errorCode: 'precondition_failed', content: issues.join('\n\n') }
    }

    let nextContent = originalContent
    for (const edit of resolved.reverse()) {
      nextContent = spliceEdit(nextContent, edit, edit.value)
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
    return {
      ok: true,
      content: `Applied ${edits.length} edits to ${filePath}` + notice,
      metadata: {
        display: {
          summary: `Applied ${edits.length} edit${edits.length === 1 ? '' : 's'} to ${filePath}`,
          ...patchDetail(absolute, originalContent, configFileView(absolute, nextContent)),
        },
      },
    }
  },
}
