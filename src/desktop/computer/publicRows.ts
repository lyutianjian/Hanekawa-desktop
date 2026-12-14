import { computerTextFields } from '../../runtime/protocol/computerHost.js'
import type { ComputerNode, ComputerObservation } from './nativeSchema.js'
import { busyNode } from './wait.js'
import { project, type Row } from './observation.js'

export function normalize(text: string) {
  // Fold common full-width input, but don't turn e.g. ² into 2 or strip accents.
  return text.normalize('NFC').replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .trim().replace(/\s+/g, ' ').toLowerCase()
}

export function hintFields({ hints }: ComputerNode) {
  return [hints?.help, hints?.placeholder, hints?.identifier, hints?.kind]
}

// Native AXURL and long fields are already screened. Short, ordinary
// titles/values (e.g. an address bar) can still echo credentials or paths.
// Exclude the row before matching, contextualizing or formatting content.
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

// Only clipped metadata proves a field boundary. Preserve real leading
// and trailing spaces, removing just the one separator added by native.
export function splitLabel({ label, clipped }: ComputerNode): [string, string] | undefined {
  const { title, description } = clipped ?? {}
  if (!title && !description) return
  const split = title ? title.shown : label.length - description!.shown
  let left = label.slice(0, split), right = label.slice(split)
  if (left && right) {
    if (title) right = right.slice(1)
    else left = left.slice(0, -1)
  }
  return [left, right]
}

function captions(node: ComputerNode) {
  return [node.label, node.value, ...(splitLabel(node) ?? [])]
}

const labels = new Set(['AXStaticText', 'AXLabel'])
export const editorRoles: ReadonlySet<string> = new Set(['AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField'])

// Resolve labels BEFORE display folding. The same protection must apply to
// an omitted root, a folded field, a rerooted group and find's context.
function credentialTargets(nodes: ComputerNode[]) {
  const targets = new Set<ComputerNode>()
  const owners = new Map<ComputerNode, ComputerNode>()
  const children = new Map<ComputerNode, ComputerNode[]>()
  const stack: ComputerNode[] = []
  for (const node of nodes) {
    stack.length = node.depth
    const parent = stack.at(-1)
    if (parent) {
      owners.set(node, parent)
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent)!.push(node)
    }
    stack.push(node)
  }
  function singleChild(node: ComputerNode) {
    const nested = children.get(node)
    if (nested?.length === 1 && nested[0]!.windowId === node.windowId) return nested[0]
  }
  function layout(node: ComputerNode) {
    return node.role === 'AXGroup' && !node.label && !node.value && !node.hints && !node.clipped &&
      !node.preserve && !node.hostedBy && !node.selectedTextRange && !node.settable && !node.writableAttributes.length &&
      node.actions.every(action => action === 'AXScrollToVisible' || action === 'AXShowMenu')
  }
  function unwrap(node: ComputerNode) {
    while (layout(node)) {
      const child = singleChild(node)
      if (!child) break
      node = child
    }
    return node
  }
  const names = (node: ComputerNode) => captions(node).filter(text => credentialName.test(normalize(screen(text))))
  // AX links and headings can repeat an entire caption in their own
  // label. Screening only the children leaks the aggregate, whether or
  // not project() folds them away. Match the actual pair, not a prefix
  // such as "API Key" in an unrelated heading.
  function protectEcho(parent: ComputerNode, keys: string[], field: ComputerNode) {
    const nested = field.role === 'AXCell' && singleChild(field)
    const values = captions(field)
    if (nested) values.push(...captions(unwrap(nested)))
    const echoes = new Set<string>()
    const pairs = new Set<string>()
    for (const value of values) {
      if (!value.trim()) continue
      echoes.add(normalize(value))
      for (const key of keys) {
        echoes.add(normalize(key + value))
        pairs.add(' ' + normalize(key + ' ' + value) + ' ')
      }
    }
    function repeats(text: string) {
      const field = normalize(text)
      if (echoes.has(field)) return true
      // A folded caption may also include an icon or other text. Only
      // accept the full adjacent key/value with AX separator boundaries.
      for (const pair of pairs) if ((' ' + field + ' ').includes(pair)) return true
      return false
    }
    for (let owner: ComputerNode | undefined = parent; owner; owner = owners.get(owner)) {
      if (owner.windowId && owner.windowId !== field.windowId) break
      if (captions(owner).some(repeats)) targets.add(owner)
      else if (!layout(owner)) break
    }
  }
  for (const [parent, siblings] of children) {
    for (let i = 1; i < siblings.length; i++) {
      const previous = siblings[i - 1]!, next = siblings[i]!
      if (previous.windowId !== next.windowId) continue
      const caption = unwrap(previous), field = unwrap(next)
      const cells = parent.role === 'AXRow' && caption.role === 'AXCell' && field.role === 'AXCell'
      if (!cells && (!labels.has(caption.role) || field.label.trim() ||
          !(editorRoles.has(field.role) || (field.role === 'AXStaticText' && field.value.trim())))) continue
      const keys = names(caption)
      const child = cells && singleChild(caption)
      const title = child && unwrap(child)
      if (title && labels.has(title.role)) keys.push(...names(title))
      if (!keys.length) continue
      protectEcho(parent, keys, field)
      targets.add(next)
      targets.add(field)
    }
  }
  return targets
}

function protectedBranch(node: ComputerNode, targets: Set<ComputerNode>) {
  return node.secure || node.role === 'AXSecureTextField' || !!node.hostedBy ||
    targets.has(node) || captions(node).some(credential) ||
    hintFields(node).some(text => text && (credential(text) || privateText.test(screen(text))))
}

// A rootRef starts a new preorder at depth zero. Keep a previously
// observed protection boundary even through intermediate subtree reads.
export function restrictedProjectionRoot(nodes: ComputerNode[], index: number) {
  const targets = credentialTargets(nodes)
  let depth = Infinity
  for (let i = nodes.findIndex(n => n.index === index); i >= 0; i--) {
    const node = nodes[i]!
    if (node.depth >= depth) continue
    if (protectedBranch(node, targets) || busyNode(node)) return true
    depth = node.depth
    if (!depth) break
  }
  return false
}

function safePreview(node: ComputerNode) {
  return !computerTextFields.some(field => node.clipped?.[field]?.readable === false)
    && ![...captions(node), node.role, ...node.actions].some(text => privateText.test(screen(text)))
    && ![node.role, ...node.actions].some(text => credentialAssignment.test(screen(text)))
}

// Keep the screened public AX tree common to search and reading. Parent
// edges are retained even at omissions; a gap must not join adjacent items.
export function publicRows(data: ComputerObservation, webRoot: boolean) {
  const reasons: string[] = [...(data.nativeReasons ?? [])]
  const pending = data.nodes.some(busyNode)
  const targets = credentialTargets(data.nodes)
  const rows = project(data.nodes, webRoot, data.truncated || pending, data.scope === 'application' ? 'application' : 'public')
  const children = new Map<Row, Row[]>()
  const blocked = new Set<Row>()
  const busy = new Set<Row>()
  const safe = new Set<Row>()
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
    if ((parent && blocked.has(parent)) || protectedBranch(node, targets) ||
        (data.windowId && node.windowId && data.windowId !== node.windowId)) {
      blocked.add(row)
      continue
    }
    if (!safePreview(node)) continue
    safe.add(row)
  }
  if (safe.size + busy.size !== rows.length && !reasons.includes('unsafe_read')) reasons.push('unsafe_read')
  if (data.nodes.some(n => n.clipped)) reasons.push('text_limit')
  return { rows, children, safe, busy, pending, reasons }
}
