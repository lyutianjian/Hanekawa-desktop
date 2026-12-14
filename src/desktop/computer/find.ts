import type { ComputerNode, ComputerObservation } from './nativeSchema.js'
import { busyNode } from './wait.js'
import { displayRole, legend, quoted, type Row } from './observation.js'
import { hintFields, normalize, publicRows, splitLabel } from './publicRows.js'

// Only public AX previews participate. No serialized rows, ids, URL hints,
// action names, off-page text or joins across distinct fields.
const maxHits = 12
const budget = 14_000 // JSON-escaped match blocks, leaving room for the legend and receipt
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' })

function quality(text: string, term: string, clipped = false) {
  const field = normalize(text)
  if (field === term) return clipped ? 1 : 0
  let segments: Intl.Segments | undefined
  for (let start = field.indexOf(term); start !== -1; start = field.indexOf(term, start + 1)) {
    const end = start + term.length
    segments ??= graphemes.segment(field)
    if (segments.containing(start)?.index === start && (end === field.length || segments.containing(end)?.index === end))
      return start === 0 ? 1 : 2
  }
  return Infinity
}

function rank(node: ComputerNode, term: string) {
  if (!term) return 0 // role-only lookup keeps AX order
  const { title, description, value } = node.clipped ?? {}
  let score = quality(node.value, term, !!value)
  // The native combined label may contain a gap between a clipped title
  // and a description. Never manufacture an exact match across that gap.
  const split = splitLabel(node)
  if (split) {
    score = Math.min(score, quality(split[0], term, !!title), quality(split[1], term, !!description))
  } else score = Math.min(score, quality(node.label, term))
  for (const hint of hintFields(node))
    if (hint) score = Math.min(score, quality(hint, term) + 0.5)
  // Stable sort preserves AX order within each tier; never merge names.
  const interactive = node.actions.includes('AXPress') || node.writableAttributes.length > 0
  return score + (!node.enabled ? 0.2 : interactive ? 0 : 0.1)
}

function summary({ display: node }: Row) {
  const hint = node.label || node.value || node.hints?.help || node.hints?.placeholder || node.hints?.kind || node.hints?.identifier
  const role = displayRole(node.role)
  if (!hint) return role
  let end = 0
  for (const { index, segment } of graphemes.segment(hint)) {
    if (index + segment.length > 64) break
    end = index + segment.length
  }
  return role + ' ' + quoted(hint.slice(0, end) + (end < hint.length || node.clipped ? '…' : ''))
}

const boundaries = new Set(['AXApplication', 'AXWindow', 'AXDialog', 'AXSheet', 'AXWebArea', 'AXDocument', 'AXList', 'AXTable', 'AXGrid', 'AXOutline', 'AXBrowser'])
const items = new Set(['AXRow', 'AXListItem', 'AXTreeItem'])

// The parent chain, not proximity in a flattened string, establishes
// context. Never hop between windows, frames, rows or selected roots.
function context(hit: Row, children: Map<Row, Row[]>, safe: Set<Row>) {
  const path: string[] = []
  const sameOwner = (row: Row) => safe.has(row) && row.node.windowId === hit.node.windowId
  let branch = hit
  let nearby = ''
  for (let parent = hit.parent; parent && sameOwner(parent) && path.length < 4; parent = parent.parent) {
    path.unshift(summary(parent))
    if (boundaries.has(parent.node.role)) break
    // Only see through a cell or an anonymous layout wrapper. A named
    // group is not an invitation to peek into the next group.
    const local = branch === hit || branch.node.role === 'AXCell' ||
      (branch.node.role === 'AXGroup' && !branch.node.label && !branch.node.value)
    if (!nearby && local && !items.has(branch.node.role) && !boundaries.has(branch.node.role)) {
      const siblings = children.get(parent)!
      const index = siblings.indexOf(branch)
      const side = (direction: number) => {
        const labels: string[] = []
        for (let i = 1; i <= 2; i++) {
          let row = siblings[index + direction * i]
          if (!row || !sameOwner(row) || boundaries.has(row.node.role) || items.has(row.node.role)) break
          // A table cell may carry its caption in a single text child.
          const nested = children.get(row)
          if (row.node.role === 'AXCell' && !row.node.label && !row.node.value && nested?.length === 1 &&
              nested[0]!.node.role === 'AXStaticText' && sameOwner(nested[0]!)) row = nested[0]!
          labels.push(summary(row))
        }
        return (direction < 0 ? labels.reverse() : labels).join(', ')
      }
      const left = side(-1), right = side(1)
      nearby = [left && 'before: ' + left, right && 'after: ' + right].filter(Boolean).join('; ')
    }
    if (items.has(parent.node.role)) break
    branch = parent
  }
  const details = [path.length && 'in: ' + path.join(' > '), nearby].filter(Boolean).join('; ')
  return details ? '\n  ' + details : ''
}

export function findElements(data: ComputerObservation, query?: string, role?: string, webRoot = false) {
  const loading = data.webShell || (data.nodes.length > 0 && data.nodes.every(node => node.depth > 0 || busyNode(node)))
  const unavailable = data.scopeIssue ?? (data.selectedText ? 'text_selection'
    : loading ? 'pending' : !data.nodes.length ? 'empty_sample' : undefined)
  if (unavailable) {
    return { result: {
      find: { status: 'unavailable', reason: unavailable }, complete: false, truncated: data.truncated, truncationReasons: [...(data.nativeReasons ?? [])],
      text: 'No stable AX elements to search. Do not infer absence.',
      nextRead: loading ? 'Wait for the expected control and refresh the same scope.' : 'Use get_state in the same scope to inspect current evidence.',
    } }
  }
  const { children, safe, pending, reasons } = publicRows(data, webRoot)
  const candidates: { row: Row; score: number }[] = []
  const term = query ? normalize(query) : ''
  for (const row of safe) {
    const { node } = row
    if (role && node.role !== role) continue
    const score = rank(row.display, term)
    if (Number.isFinite(score)) candidates.push({ row, score })
  }

  const shown: Row[] = []
  const lines: string[] = []
  let remaining = budget
  for (const { row } of candidates.sort((a, b) => a.score - b.score)) {
    if (shown.length === maxHits) break
    const line = row.line.trimStart() + context(row, children, safe)
    const size = JSON.stringify(line).length
    if (size > remaining) break
    remaining -= size
    lines.push(line)
    shown.push(row)
  }
  const omitted = shown.length < candidates.length
  if (omitted) reasons.push('output_budget')
  const complete = !pending && reasons.length === 0
  const textIndices = new Set(shown.filter(row => row.node.clipped).map(row => row.node.index))
  const owners = data.scope === 'application' ? Object.fromEntries(shown.flatMap(({ node }) =>
    node.windowId ? [['e' + node.index, node.windowId]] : [])) : undefined
  const status = shown.length ? 'matched' : complete ? 'no_match' : 'incomplete'
  const nextRead = pending ? 'Wait for the expected control; busy branches are excluded.'
    : omitted ? 'Narrow find by query, role or a published rootRef.'
    : shown.some(({ node }) => node.enabled && node.clipped) ? 'Use read_text on a relevant marked field.'
    : reasons.includes('virtualized') ? 'Inspect the virtualized list in get_state; unexposed rows were not searched.'
    : reasons.includes('row_limit') ? 'Use get_state in the same scope to locate the sampled list, then find with its rootRef.'
    : !complete ? 'Inspect get_state in the same scope. Respect privacy limits; missing evidence cannot prove absence.'
    : undefined
  return {
    visible: new Set(shown.map(row => row.node.index)), textIndices,
    result: {
      find: { status, matched: candidates.length, shown: shown.length, ...(owners ? { owners } : {}), ...(pending ? { pending } : {}) },
      complete, truncated: reasons.length > 0, truncationReasons: reasons, nextRead,
      text: lines.length ? legend(shown) + 'AX matches only. Context has no refs.\n' + lines.join('\n')
        : complete ? 'No matching public AX rows in this sample.' : 'No matches displayed. Do not infer absence.',
    },
  }
}
