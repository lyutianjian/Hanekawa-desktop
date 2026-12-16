import type { WorkspaceTarget } from '../runtime/protocol/workspaceFiles.js'

export type FileRoute =
  | { kind: 'editor' | 'preview' | 'finder' | 'choose' }
  | { kind: 'external'; preferred: 'Safari' | 'Numbers' | 'Pages' | 'Keynote' | 'Preview' }

const textExtension = /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less|sass|go|rs|pyi?|java|kt|swift|[ch](?:pp|xx)?|cc|cs|m|mm|rb|php|lua|r|sql|sh|zsh|fish|bash|ps1|pl|dart|scala|xml|json[c5]?|jsonl|ya?ml|toml|ini|conf|config|properties|env|log|txt|text|rst|diff|patch|lock|gitignore|gitattributes|editorconfig)$/i
const textFilename = /^(?:dockerfile|makefile|readme|license|changelog|\.env(?:\.[\w-]+)?)$/i

/** Route the canonical target, not the label or a symlink's extension.
 * Recommendations only: preference/application availability belongs to the caller. */
export function fileRoute(target: WorkspaceTarget): FileRoute {
  if (target.kind === 'directory') return { kind: 'finder' }
  const name = target.path.slice(target.path.lastIndexOf('/') + 1)
  if (textExtension.test(name) || textFilename.test(name)) return { kind: 'editor' }
  if (/\.(?:md|markdown|png|jpe?g|gif|webp|svg)$/i.test(name)) return { kind: 'preview' }
  if (/\.html?$/i.test(name)) return { kind: 'external', preferred: 'Safari' }
  if (/\.(?:csv|xlsx?)$/i.test(name)) return { kind: 'external', preferred: 'Numbers' }
  if (/\.docx$/i.test(name)) return { kind: 'external', preferred: 'Pages' }
  if (/\.pptx$/i.test(name)) return { kind: 'external', preferred: 'Keynote' }
  if (/\.pdf$/i.test(name)) return { kind: 'external', preferred: 'Preview' }
  return { kind: 'choose' }
}
