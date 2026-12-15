import path from 'node:path'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { bashDirectory } from '../../tools/BashTool/directory.js'
import { extractBashWritePaths } from '../../tools/BashTool/writeTargets.js'
import type { Tool } from '../types.js'
import { isPreapprovedUrl, urlHostname } from '../../utils/permissions/webFetchDomains.js'
import { classifyBash } from './bash.js'
import { classifyPath, resolveWriteTarget, workspaceRootOf } from './paths.js'
import { maxTier, tierRank, type RiskAssessment, type RiskContext, type RiskReason, type RiskTier } from './types.js'

export { createRiskContext } from './paths.js'
export type { RiskAssessment, RiskContext, RiskReason, RiskTier } from './types.js'

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'NotebookRead'])
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Delete'])
/** Tools that run their `command` in the shell, graded and governed as Bash. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'Monitor'])

type ClassifiableTool = Pick<Tool, 'name' | 'riskLevel' | 'isReadOnly' | 'isReadOnlyInput' | 'classifyRisk'>

/**
 * The risk of one tool call, independent of the permission mode. Pure apart
 * from reading the filesystem to resolve symlinks and expand globs.
 */
export function classifyToolCall(tool: ClassifiableTool, input: unknown, ctx: RiskContext): RiskAssessment {
  const fields = input && typeof input === 'object' ? input as Record<string, unknown> : {}

  if (SHELL_TOOLS.has(tool.name)) {
    const command = typeof fields.command === 'string' ? fields.command : ''
    const directory = tool.name === 'Bash' ? bashDirectory(ctx.cwd, fields) : undefined
    if (directory === null) return invalidDirectory()
    const bash = classifyBash(command, ctx, directory?.cwd)
    if (directory) {
      const { requested, cwd } = directory
      bash.reasons.push(...classifyPath({ raw: cwd, abs: cwd }, 'read', ctx))
      // A command with implicit outputs (build scripts, git, etc.) may act
      // on an entirely different project, even without any file operands.
      if (!workspaceRootOf(cwd, ctx)) {
        bash.reasons.push({ level: 'risky', code: 'outside_cwd', message: 'Runs outside the workspace.' })
      }
      try {
        const reads = boundPaths([...bash.readPaths, cwd], cwd, requested)
        // Do not back up a path different from the one approved. In particular,
        // cd and a symlink followed by '..' can defeat lexical extraction.
        for (const target of extractBashWritePaths(command, cwd)) {
          if (bash.writePaths.includes(target)) continue
          // cp/mv also extract a speculative destination/basename when the
          // destination might be a directory. Only include real directories.
          const parent = path.dirname(target)
          if (!bash.writePaths.includes(parent)) return invalidDirectory()
          if (!statSync(parent, { throwIfNoEntry: false })?.isDirectory()) continue
          bash.writePaths.push(target)
          bash.reasons.push(...classifyPath({ raw: target, abs: target }, 'write', ctx))
        }
        const writes = boundPaths(bash.writePaths, cwd, requested)
        return { ...assessment(bash.reasons, false, reads, writes, bash.commands), bashDirectory: directory }
      } catch {
        return invalidDirectory()
      }
    }
    return assessment(bash.reasons, false, bash.readPaths, bash.writePaths, bash.commands)
  }

  if (READ_TOOLS.has(tool.name) || WRITE_TOOLS.has(tool.name)) {
    const write = WRITE_TOOLS.has(tool.name)
    const raw = filePathOf(fields)
    if (raw === undefined && write) {
      return assessment([{ level: 'normal', code: 'write', message: `${tool.name} writes a file.` }], true, [], [])
    }
    // The file tools resolve against the workspace and never expand `~`.
    const abs = path.resolve(ctx.cwd, raw ?? '.')
    const reasons = classifyPath({ raw: raw ?? '.', abs }, write ? 'write' : 'read', ctx)
    if (!write) return assessment(reasons, false, [abs], [])
    return assessment(reasons, true, [], [abs], [], writeTargetOf(abs))
  }

  if (tool.name === 'WebFetch') {
    const url = typeof fields.url === 'string' ? fields.url : ''
    if (isPreapprovedUrl(url)) return assessment([], false, [], [])
    return assessment([{ level: 'normal', code: 'network', message: `Fetches ${urlHostname(url) || 'a URL'}.` }], false, [], [])
  }

  const level = tool.classifyRisk?.(input, ctx) ?? metadataTier(tool, input)
  const reasons: RiskReason[] = level === 'readonly'
    ? []
    : [{ level, code: 'tool', message: level === 'risky' ? `${tool.name} is marked dangerous.` : `Uses ${tool.name}.` }]
  return assessment(reasons, false, [], [])
}

function invalidDirectory(): RiskAssessment {
  const reason = { level: 'critical' as const, code: 'invalid_cwd', message: 'Invalid Bash directory or unresolved path.' }
  return { ...assessment([reason], false, [], []), bashDirectory: null }
}

// Match deny rules on both the caller's spelling and the physical path.
// A new file can be absent, but a dangling link is not an absent file.
function boundPaths(paths: string[], cwd: string, requested: string): string[] {
  const result = new Set(paths)
  for (const file of paths) {
    if (!path.isAbsolute(file)) continue
    if (requested !== cwd) result.add(path.resolve(requested, path.relative(cwd, file)))
    const entry = lstatSync(file, { throwIfNoEntry: false })
    result.add(entry ? realpathSync(file) : resolveWriteTarget(file))
  }
  return [...result]
}

function metadataTier(tool: ClassifiableTool, input: unknown): RiskTier {
  if (tool.isReadOnlyInput?.(input) ?? tool.isReadOnly === true) return 'readonly'
  if (tool.riskLevel === 'safe') return 'readonly'
  return tool.riskLevel === 'dangerous' ? 'risky' : 'normal'
}

function filePathOf(fields: Record<string, unknown>): string | undefined {
  for (const key of ['filePath', 'file_path', 'path', 'notebook_path']) {
    const value = fields[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

function writeTargetOf(absolute: string): string | null {
  try {
    return resolveWriteTarget(absolute)
  } catch {
    return null
  }
}

function assessment(
  reasons: RiskReason[],
  isFileWrite: boolean,
  readPaths: string[],
  writePaths: string[],
  commands: string[] = [],
  writeTarget?: string | null,
): RiskAssessment {
  const seen = new Set<string>()
  const unique = reasons.filter((reason) => {
    const key = `${reason.code}\0${reason.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  unique.sort((a, b) => tierRank(b.level) - tierRank(a.level))
  const level = unique.reduce<RiskTier>((highest, reason) => maxTier(highest, reason.level), 'readonly')
  return {
    level,
    reasons: unique,
    isFileWrite,
    readPaths,
    writePaths,
    commands,
    ...(writeTarget === undefined ? {} : { writeTarget }),
  }
}
