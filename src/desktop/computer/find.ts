import { computerTextFields } from '../../runtime/protocol/computerHost.js'
import type { ComputerNode, ComputerObservation } from './nativeSchema.js'
import { busyNode } from './wait.js'
import { displayRole, legend, project, quoted, type Row } from './observation.js'

// Only public AX previews participate. No serialized rows, ids, URL hints,
// action names, off-page text or joins across distinct fields.
const maxHits = 12
const budget = 14_000 // JSON-escaped match blocks, leaving room for the legend and receipt
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' })

function normalize(text: string) {
  // Fold common full-width input, but don't turn e.g. ² into 2 or strip accents.
  return text.normalize('NFC').replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .trim().replace(/\s+/g, ' ').toLowerCase()
}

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

function hintFields({ hints }: ComputerNode) {
  return [hints?.help, hints?.placeholder, hints?.identifier, hints?.kind]
}

function rank(node: ComputerNode, term: string) {
  if (!term) return 0 // role-only lookup keeps AX order
  const { title, description, value } = node.clipped ?? {}
  let score = quality(node.value, term, !!value)
  // The native combined label may contain a gap between a clipped title
  // and a description. Never manufacture an exact match across that gap.
  if (title || description) {
    const split = title ? title.shown : node.label.length - description!.shown
    score = Math.min(score, quality(node.label.slice(0, split), term, !!title),
      quality(node.label.slice(split), term, !!description))
  } else score = Math.min(score, quality(node.label, term))
  for (const hint of hintFields(node))
    if (hint) score = Math.min(score, quality(hint, term) + 0.5)
  // Stable sort preserves AX order within each tier; never merge names.
  const interactive = node.actions.includes('AXPress') || node.writableAttributes.length > 0
  return score + (!node.enabled ? 0.2 : interactive ? 0 : 0.1)
}

// Native AXURL and long fields are already screened. Short, ordinary
// titles/values (e.g. an address bar) can still echo credentials or paths.
// Exclude the row from BOTH matching and context, not just final output.
const privateText = /:\/\/|(?:^|[^\p{L}\p{N}_])(?:mailto|file|javascript|data|tel|blob):|\/(?:Users|private|Volumes|home|var|tmp|etc|opt|root|Library|System|Applications|usr)\/|~\/|[a-z]:\\|\\\\|[a-z0-9]\.[a-z]{2,63}(?::\d{1,5})?[/#?]\S|[?&#][^\s=]{1,96}=|[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/iu

// A field name and its value need not share an attribute, or even a
// node. Block known credential owners before inspecting any descendants.
// Match whole field names, not instructions like “Change password”.
const credentialName = /^(?:(?:enter|your|current|old|new|confirm|repeat|retype) )*(?:pass(?:word|code|phrase)|pin(?: code)?|(?:api|private|secret)[ _-]?key|(?:client[ _-]?)?secret|(?:(?:access|api|auth|refresh|session|bearer)[ _-]?)?token|(?:登录|确认|当前|新|旧)?密码|口令|验证码|密钥|令牌)(?:[ _-]?(?:field|input))?\s*[:：*]?$/iu
const credentialAssignment = /bearer\s+\S|(?:token|password|passcode|secret|api[_ -]?key|密码|密钥|令牌|验证码)["']?\s*[:=：]/iu

// Width folding for screening includes punctuation (e.g. ｔｏｋｅｎ＝),
// unlike literal query matching. Keep this separate from broad NFKC.
function screen(text: string) {
  return text.replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

function credential(text: string) {
  const screened = screen(text)
  return credentialAssignment.test(screened) || credentialName.test(normalize(screened))
}

// Some providers put a standalone caption directly before an unnamed
// editor. Never carry that association across owners, roots or other rows.
function followsCredentialName(node: ComputerNode, previous?: ComputerNode) {
  if (!previous || !node.depth || node.depth !== previous.depth || node.windowId !== previous.windowId ||
      node.label.trim() || !['AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField'].includes(node.role) ||
      !['AXStaticText', 'AXLabel'].includes(previous.role)) return false
  return [previous.label, previous.value].some(text => credentialName.test(normalize(screen(text))))
}

function protectedBranch(node: ComputerNode, previous?: ComputerNode) {
  return node.secure || node.role === 'AXSecureTextField' || !!node.hostedBy ||
    credential(node.label) || credential(node.value) || followsCredentialName(node, previous) ||
    hintFields(node).some(text => text && (credential(text) || privateText.test(screen(text))))
}

// A rootRef starts a new preorder at depth zero. Keep a previously
// observed protection boundary even through intermediate subtree reads.
export function restrictedFindRoot(nodes: ComputerNode[], index: number) {
  let depth = Infinity
  for (let i = nodes.findIndex(n => n.index === index); i >= 0; i--) {
    const node = nodes[i]!
    if (node.depth >= depth) continue
    if (protectedBranch(node, nodes[i - 1]) || busyNode(node)) return true
    depth = node.depth
    if (!depth) break
  }
  return false
}

function safePreview(node: ComputerNode) {
  return !computerTextFields.some(field => node.clipped?.[field]?.readable === false)
    && ![node.label, node.value, node.role, ...node.actions].some(text => privateText.test(screen(text)))
    && ![node.role, ...node.actions].some(text => credentialAssignment.test(screen(text)))
}

function summary({ node }: Row) {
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
  const reasons: string[] = [...(data.nativeReasons ?? [])]
  const unavailable = data.scopeIssue ?? (data.selectedText ? 'text_selection'
    : loading ? 'pending' : !data.nodes.length ? 'empty_sample' : undefined)
  if (unavailable) {
    return { result: {
      find: { status: 'unavailable', reason: unavailable }, complete: false, truncated: data.truncated, truncationReasons: reasons,
      text: 'No stable AX elements to search. Do not infer absence.',
      nextRead: loading ? 'Wait for the expected control and refresh the same scope.' : 'Use get_state in the same scope to inspect current evidence.',
    } }
  }
  const pending = data.nodes.some(busyNode)
  const rows = project(data.nodes, webRoot, data.truncated || pending, data.scope === 'application')
  const children = new Map<Row, Row[]>()
  const blocked = new Set<Row>()
  const busy = new Set<Row>()
  const safe = new Set<Row>()
  const candidates: { row: Row; score: number }[] = []
  const term = query ? normalize(query) : ''
  for (const row of rows) {
    const { node, parent } = row
    if (parent) {
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent)!.push(row)
    }
    if (busyNode(node) || (parent && busy.has(parent))) {
      busy.add(row)
      continue
    }
    // The host validates native indices against preorder before search.
    // Consult the original sibling, never an apparent sibling after folding.
    if ((parent && blocked.has(parent)) || protectedBranch(node, data.nodes[node.index - 1]) ||
        (data.windowId && node.windowId && data.windowId !== node.windowId)) {
      blocked.add(row)
      continue
    }
    if (!safePreview(node)) continue
    safe.add(row)
    if (role && node.role !== role) continue
    const score = rank(node, term)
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
  if (safe.size + busy.size !== rows.length && !reasons.includes('unsafe_read')) reasons.push('unsafe_read')
  if (data.nodes.some(n => n.clipped)) reasons.push('text_limit')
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
