import { fileRoute } from '../../fileRoute.js'
export { fileRoute, type FileRoute } from '../../fileRoute.js'

/** A syntactic candidate, never permission to open. Only the host can tell
 * whether the target exists and is a directory, regardless of trailing slash. */
export interface FileReference {
  readonly path: string
  readonly line?: number
  readonly column?: number
}

export type LinkTarget =
  | { kind: 'web'; href: string }
  | { kind: 'local'; reference: FileReference }
  | { kind: 'invalid' }

export function safeHref(href: string): string | undefined {
  const trimmed = href.trim()
  return /^(?:https?|mailto):/i.test(trimmed) ? trimmed : undefined
}

const invalid = { kind: 'invalid' } as const
const scheme = /^[a-z][a-z0-9+.-]*:/i

export function parseLinkTarget(raw: string, source: 'markdown' | 'code' = 'markdown'): LinkTarget {
  const href = raw.trim()
  const web = safeHref(href)
  if (web) return { kind: 'web', href: web }
  // Keep a file URL local: no UNC, network authority or browser navigation.
  const local = href.replace(/^file:\/\/(?:localhost)?(?=\/)/i, '')
  const position = /(?:#L(\d+)(?:C(\d+))?|:(\d+)(?::(\d+))?)$/i.exec(local)
  const bare = position ? local.slice(0, position.index) : local
  if (!bare || /[?#]/.test(bare)) return invalid
  let path: string
  // Split before decoding so an encoded # or : belongs to the filename.
  // A literal code span isn't a URL: e.g. 100% real.txt and %20.txt are names.
  try { path = source === 'markdown' || local !== href ? decodeURIComponent(bare) : bare }
  catch { return invalid }
  if (/^(?:javascript|data|vbscript|file):/i.test(local)) return invalid
  if (scheme.test(path) || path.startsWith('//') || /[\\\x00-\x1f\x7f]/.test(path)) return invalid
  if (source === 'code' && !explicitPath(path)) return invalid
  if (!position) return { kind: 'local', reference: { path } }
  const line = Number(position[1] ?? position[3])
  const columnText = position[2] ?? position[4]
  const column = columnText === undefined ? undefined : Number(columnText)
  if (!Number.isSafeInteger(line) || line < 1 || (column !== undefined && (!Number.isSafeInteger(column) || column < 1))) return invalid
  return { kind: 'local', reference: column === undefined ? { path, line } : { path, line, column } }
}

function explicitPath(path: string): boolean {
  if (/[;|&<>()={}*'"$]/.test(path) || path.includes('://')) return false
  if (/^(?:\.{1,2})?\/./.test(path)) return true
  // A bare host, command or expression isn't enough evidence. For ambiguous
  // names the author can always use ./ or a Markdown destination.
  if (/^(?:www\.|[\w-]+(?:\.[\w-]+)+\/|console\.log$)/i.test(path) || /\s/.test(path.split('/', 1)[0]!)) return false
  if (path.endsWith('/')) return true
  return fileRoute({ kind: 'file', path }).kind !== 'choose' || (path.includes('/') && /\.[\w-]+$/.test(path))
}
