import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { checkWindowsPathSafety } from '../../utils/permissions/protectedPaths.js'

export interface BashDirectory {
  requested: string
  cwd: string
  identity: string
}

/** Resolve only an explicit override. Never turn a bad directory into the session default. */
export function bashDirectory(base: string, input: { cwd?: unknown; workdir?: unknown }): BashDirectory | null | undefined {
  const { cwd, workdir } = input
  if (cwd === undefined && workdir === undefined) return undefined
  if (cwd !== undefined && workdir !== undefined && cwd !== workdir) return null
  const raw = cwd === undefined ? workdir : cwd
  if (typeof raw !== 'string' || !raw.trim() || /[\x00-\x1f\x7f]/.test(raw) ||
      checkWindowsPathSafety(raw).suspicious || /^[A-Za-z]:(?![\\/])/.test(raw)) return null
  try {
    const requested = path.resolve(base, raw)
    // Native realpath walks links before '..', unlike path.resolve. Refuse
    // ambiguous spellings rather than approving one path and starting another.
    const actual = realpathSync.native(path.isAbsolute(raw) ? raw : base + path.sep + raw)
    if (actual !== realpathSync.native(requested) || /[\x00-\x1f\x7f]/.test(actual)) return null
    const stat = statSync(actual, { bigint: true })
    if (!stat.isDirectory()) return null
    return { requested, cwd: actual, identity: `${stat.dev}:${stat.ino}` }
  } catch {
    return null
  }
}
