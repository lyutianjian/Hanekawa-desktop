import type { ComputerNode, ComputerObservation } from './nativeSchema.js'
import { destinationHint, quoted, type Row } from './observation.js'
import { editorRoles, publicRows, splitLabel } from './publicRows.js'
import { webState } from './wait.js'

// Charge complete blocks including JSON escaping. Leave room in the tool's
// 40k receipt for scope, diagnostics, provenance and partial-read guidance.
const budget = 24_000
const structure = new Map([
  ['AXWindow', 'Window'], ['AXApplication', 'Application'], ['AXSheet', 'Sheet'], ['AXDialog', 'Dialog'],
  ['AXWebArea', 'Web'], ['AXDocument', 'Document'], ['AXArticle', 'Article'], ['AXSection', 'Section'],
  ['AXList', 'List'], ['AXOutline', 'Outline'], ['AXTable', 'Table'], ['AXGrid', 'Grid'],
  ['AXColumn', 'Column'], ['AXCell', 'Cell'], ['AXRow', 'Row'], ['AXToolbar', 'Toolbar'], ['AXMenuBar', 'Menu bar'],
])

// Preserve source lines without allowing the contents of a field to inject
// a new heading, link or row. A clipped title and description are *not*
// contiguous even though the native preview joins them with a space.
function fields(node: ComputerNode, indent: string) {
  const { label, value, clipped } = node
  const quote = (text: string) => text.split(/\r\n?|\n/).map(quoted).join('\n' + indent + '  | ')
  const { title, description } = clipped ?? {}
  const parts: string[] = []
  const split = splitLabel(node)
  if (split) {
    const [left, right] = split
    if (left || title) parts.push(quote(left) + (title ? '…' : ''))
    if (right || description) parts.push(quote(right) + (description ? '…' : ''))
  } else if (label) parts.push(quote(label))
  if ((value && (label !== value || clipped)) || clipped?.value)
    parts.push((parts.length ? '→ ' : '') + quote(value) + (clipped?.value ? '…' : ''))
  return parts.join(' ')
}

// Use only the row's own declared role and preview. Never infer authors,
// heading levels, destinations from nearby text, or columns across rows.
function line(row: Row, hasChildren: boolean, indent: string) {
  const { display: node, parent } = row
  const text = fields(node, indent)
  const role = node.role
  const marker = structure.get(role)
  const suffix = text ? ' ' + text : hasChildren ? '' : ' [no text exposed]'
  if (role === 'AXWebArea' && node.hints?.url) return '[Web]' + suffix + ' (hint: ' + quoted(node.hints.url) + ')'
  if (marker) return '[' + marker + ']' + suffix
  if (role === 'AXHeading') return '#' + suffix
  if (role === 'AXParagraph') return text || '¶' + suffix
  if (role === 'AXListItem' || role === 'AXTreeItem') return '•' + suffix
  if (role === 'AXLink') {
    const hint = destinationHint(node, parent)
    return '[Link]' + suffix + (hint ? ' (hint: ' + quoted(hint) + ')' : '')
  }
  if (editorRoles.has(role))
    return '[Field]' + (text ? ' ' + text : '') + (!node.value && !node.clipped?.value ? ' [no value exposed]' : '')
  if (role === 'AXStaticText' || role === 'AXLabel') return text
  if (role === 'AXImage') return text ? '[Image] ' + text : '[Image]'
  if (role === 'AXGroup' && !text) return hasChildren ? '·' : ''
  return text ? (node.actions.includes('AXPress') ? '[Control] ' : '') + text : ''
}

export function readContent(data: ComputerObservation, webRoot = false) {
  const web = webState(data)
  const readiness = web && web !== 'ready' ? { status: 'pending', reason: web, resamples: 0 } : undefined
  // Scalar selections have no tree to apply control/ancestor screening to.
  // Never widen to the parent editor or expose an unverified fragment.
  const unavailable = data.scopeIssue ?? (data.selectedText ? 'text_selection'
    : data.webShell ? 'pending' : !data.nodes.length ? 'empty_sample' : undefined)
  if (unavailable) return {
    reading: { status: 'unavailable', reason: unavailable }, readiness, scopeIssue: data.scopeIssue,
    complete: false, truncated: data.truncated, truncationReasons: [...(data.nativeReasons ?? [])], text: '',
    nextRead: data.selectedText ? 'Use get_state with selection scope for an exact text selection.'
      : 'No stable AX text. Refresh the same scope; do not infer absence.',
  }

  const { rows, children, safe, busy, pending, reasons } = publicRows(data, webRoot)
  const lines: string[] = []
  const levels = new Map<Row, number>()
  let remaining = budget, hasText = false
  for (const row of rows) {
    const { display: node, parent } = row
    const owner = data.scope === 'application' ? '[' + (node.windowId ?? '?') + '] ' : ''
    const depth = parent ? levels.get(parent)! : 0
    const indent = ' '.repeat(depth)
    const exposed = safe.has(row)
    // Leave a single gap for a hidden branch. Never attribute its later
    // siblings to the last visible item or a different window.
    const body = exposed ? line(row, children.has(row), owner + indent)
      : parent && !safe.has(parent) ? '' : busy.has(row) ? '[pending]' : '[omitted]'
    levels.set(row, depth + Number(!!body))
    if (!body) continue
    const block = owner + indent + body
    const size = JSON.stringify(block).length
    if (size > remaining) {
      reasons.push('output_budget')
      break
    }
    remaining -= size
    lines.push(block)
    // A window or web title alone is not evidence of readable content.
    if (exposed && (node.value.trim() || (node.label.trim() && !editorRoles.has(node.role) &&
        !['AXWindow', 'AXApplication', 'AXWebArea'].includes(node.role)))) hasText = true
  }
  const complete = hasText && !pending && !readiness && reasons.length === 0
  const nextRead = pending || readiness ? 'Wait for the expected content, then read the same scope again.'
    : reasons.includes('output_budget') ? 'Use get_state in the same scope and narrow read_content with a fresh rootRef.'
    : reasons.includes('text_limit') ? 'Use get_state in the same scope, then read_text only on a newly marked readable field.'
    : !complete ? 'Inspect get_state in the same scope. Missing or withheld AX text cannot establish absence.'
    : undefined
  return {
    reading: { status: complete ? 'read' : hasText ? 'partial' : 'unavailable', ...(pending ? { pending } : {}) },
    readiness, complete, truncated: reasons.length > 0, truncationReasons: reasons, nextRead, text: lines.join('\n'),
  }
}
