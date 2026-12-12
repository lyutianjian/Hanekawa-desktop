import { mkdir, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod/v3'
import type { Tool, ToolResult } from '../../harness/types.js'
import { resolveToolPath } from '../../utils/paths.js'
import { getReadFileContent, rememberReadFile, requireFreshRead, resolveTextFileMeta } from '../fileState.js'
import { patchDetail } from '../editPatch.js'
import { assertTargetUnchanged, resolveSafeTarget } from '../pathSafety.js'
import { writeTextFile } from '../textFile.js'
import { trackFileEdit } from '../trackFileEdit.js'
import { DESCRIPTION } from './prompt.js'
import { configFileView, restoreConfigApiKeys } from '../configFileView.js'

export const writeFileTool: Tool = {
  name: 'Write',
  description: DESCRIPTION,
  searchHint: 'create write new file',
  inputSchema: z.object({
    filePath: z.string().min(1).describe('Path to the file. Relative paths resolve against the working directory. Parent directories are created as needed.'),
    expectedState: z.enum(['missing', 'existing']).optional().describe('Require the target to still be absent or present when applying a previewed change.'),
    content: z.string().describe('Full contents of the file. Use \\n for line breaks.'),
  }).strict(),
  riskLevel: 'confirm',
  userFacingName: () => 'Write',
  getToolUseSummary: filePathSummary,
  shouldDisplayResult: () => true,
  getActivityDescription(input) {
    const filePath = filePathSummary(input)
    return filePath ? `Writing ${filePath}` : 'Writing file'
  },
  async execute(input, context) {
    const { filePath, content: requestedContent, expectedState } = input as { filePath: string; content: string; expectedState?: 'missing' | 'existing' }
    const absolute = resolveToolPath(context, filePath)
    const resolved = await resolveSafeTarget(absolute, filePath, { approvedTarget: context.approvedWriteTarget })
    if ('error' in resolved) {
      return resolved.error
    }
    const { target } = resolved
    const conflict = await detectCaseInsensitiveNameConflict(absolute, filePath)
    if (conflict) {
      return conflict
    }
    const exists = await fileExists(absolute)
    if ((expectedState === 'missing' && exists) || (expectedState === 'existing' && !exists)) {
      return { ok: false, errorCode: 'stale_file', content: `The target ${filePath} is now ${exists ? 'present' : 'missing'}. Review the change before applying it.` }
    }
    if (exists) {
      const stale = await requireFreshRead(absolute, filePath, context)
      if (stale) {
        return stale
      }
    }
    // The read-before-write rule means an overwrite already has the previous
    // text in hand; a new file diffs against nothing. Either way the patch
    // costs no extra filesystem read.
    const previousContent = exists ? getReadFileContent(absolute, context) : ''
    const content = restoreConfigApiKeys(absolute, requestedContent, previousContent)
    // An existing file keeps its on-disk encoding, BOM and line endings; a new
    // one is UTF-8/LF without a BOM. Either way the remembered content stays LF
    // (and BOM-free) so a later Edit matches a model-supplied string.
    const meta = exists
      ? await resolveTextFileMeta(absolute, context)
      : { encoding: 'utf8' as BufferEncoding, bom: false, lineEndings: 'LF' as const }
    await trackFileEdit(context, absolute)
    // The last check before anything is created or written, after the snapshot
    // has been taken: no directory may be made through a path that no longer
    // matches the approved target.
    const changed = await assertTargetUnchanged(target, filePath)
    if (changed) {
      return changed
    }
    await mkdir(path.dirname(target.canonical), { recursive: true })
    await writeTextFile(target.canonical, content, meta)
    context.noteMemoryFile?.(absolute, 'write')
    await rememberReadFile(absolute, content, context, meta)
    return {
      ok: true,
      content: `Wrote ${filePath}`,
      metadata: {
        display: {
          summary: exists ? `Overwrote ${filePath}` : `Created ${filePath}`,
          ...(previousContent !== undefined ? patchDetail(absolute, configFileView(absolute, previousContent), configFileView(absolute, content)) : {}),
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

async function detectCaseInsensitiveNameConflict(absolute: string, filePath: string): Promise<ToolResult | undefined> {
  const parent = path.dirname(absolute)
  const basename = path.basename(absolute)

  let entries: string[]
  try {
    entries = await readdir(parent)
  } catch {
    return undefined
  }

  const foldedBasename = basename.toLowerCase()
  const conflict = entries.find((entry) => entry.toLowerCase() === foldedBasename && entry !== basename)
  if (!conflict) {
    return undefined
  }

  return {
    ok: false,
    content: `Refusing to create ${filePath}: ${conflict} already exists in the same directory with different casing. Read or address that path before retrying.`,
    errorCode: 'precondition_failed',
    errorDetails: {
      requested: basename,
      existing: conflict,
    },
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const fileStat = await stat(filePath)
    return fileStat.isFile()
  } catch {
    return false
  }
}
