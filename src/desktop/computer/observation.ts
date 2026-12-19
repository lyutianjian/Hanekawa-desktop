import { computerTextFields } from '../../runtime/protocol/computerHost.js'
import type { ComputerNode, ComputerObservation } from './nativeSchema.js'

export interface ObservationBaseline { snapshotId: string; revision: number; nodes: ComputerNode[] }

const budget = 28_000
const notice = 'Output truncated. Check gaps with read_page before a fresh get_state with rootRef invalidates the cursor.'
const actionNames = new Map([['AXPress', 'press'], ['AXShowMenu', 'menu'], ['AXScrollToVisible', 'scroll']])
// Display aliases only. Native action checks and wait_for use the original AX data.
const pressRoles = ['button', 'link', 'menuBarItem', 'menuItem', 'checkBox', 'radioButton', 'popUpButton']
const roleNames = new Map([
  ...pressRoles, 'application', 'window', 'sheet', 'dialog', 'toolbar', 'menuBar', 'menu', 'group',
  'webArea', 'heading', 'image', 'textField', 'textArea', 'comboBox', 'slider', 'scrollArea', 'scrollBar',
  'list', 'table', 'outline', 'grid', 'browser', 'column', 'row', 'cell', 'tabGroup', 'splitGroup',
].map(name => ['AX' + name[0]!.toUpperCase() + name.slice(1), name] as const))
roleNames.set('AXStaticText', 'text')

// JSON permits literal Unicode line breaks. Keep every untrusted field on
// one visual row while preserving the exact string for JSON readers.
export function quoted(text: string) {
  return JSON.stringify(text).replace(/[\u0085\u2028\u2029]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}

function hasMenuScroll(node: ComputerNode) {
  return node.actions.includes('AXShowMenu') && node.actions.includes('AXScrollToVisible')
}

export function displayRole(role: string) {
  // Never let a custom role impersonate a short alias or inject another row.
  return roleNames.get(role) ?? (/^AX\w+$/.test(role) ? role : 'role=' + quoted(role))
}

export interface Row {
  // Keep the original for permission, privacy and action checks.
  node: ComputerNode
  display: ComputerNode
  parent?: Row
  depth: number
  web: boolean
  webAddress?: string
  caption?: string
  inList: boolean
  description: string
  line: string
}

// A masked path on a named same-host link adds no distinguishing
// information. A rootRef without its web area still displays the host.
export function destinationHint(node: ComputerNode, parent?: Row) {
  const url = node.hints?.url
  const page = parent?.webAddress
  if (node.role !== 'AXLink' || !page || !url) return url
  if (url.startsWith(page + '#')) return url.slice(page.length)
  const host = page.split('/', 1)[0]!
  if (!url.startsWith(host + '/')) return url
  const path = url.slice(host.length)
  return node.label && path === '/…' ? undefined : path
}

function focusOnly(node: ComputerNode) {
  return node.writableAttributes.length === 1 && node.writableAttributes[0] === 'AXFocused'
}

function compactPress(node: ComputerNode) {
  return (node.role === 'AXGroup' || node.role === 'AXImage') && hasMenuScroll(node) && node.actions.includes('AXPress')
}

type Projection = 'tree' | 'public' | 'application'

function describe(node: ComputerNode, web: boolean, parent: Row | undefined, view: Projection) {
  const role = displayRole(node.role)
  const implicitPress = pressRoles.includes(role)
  const menuScroll = hasMenuScroll(node)
  const focusLink = node.role === 'AXLink' && focusOnly(node)
  const press = compactPress(node)
  const parts = [role + (menuScroll ? '*' : '') + (focusLink ? '+' : press ? '!' : '')]
  if (node.label) parts.push(quoted(node.label))
  if (node.value) {
    const prefix = node.role === 'AXStaticText' && !node.label ? '=' : 'value='
    parts.push(!node.clipped && node.value === node.label ? 'value=label' : prefix + quoted(node.value))
  }
  if (node.clipped) for (const field of computerTextFields) {
    const clip = node.clipped[field]
    if (clip) {
      const blocked = !clip.readable || !node.enabled || node.hostedBy
      parts.push('[' + field + ' ' + clip.shown + '/' + clip.total + (blocked ? ' unavailable]' : ']'))
    }
  }
  if (node.rowCount) parts.push('[rows: ' + node.rowCount + ', sampled; pass rootRef to inspect more]')
  if (node.virtualRows) parts.push('[virtualized: AX exposes ' + node.virtualRows.exposed + '/' + node.virtualRows.total + ' rows]')
  if (node.windowId && (view === 'application' || !web || node.windowId !== parent?.node.windowId)) parts.push('windowId=' + node.windowId)
  if (node.hostedBy) parts.push('hostedBy=' + node.hostedBy)
  const hints = node.hints
  if (hints) {
    // A search hit may be delivered without its enclosing frame.
    const hint = destinationHint(node, view === 'tree' ? parent : undefined)
    if (hint) parts.push(/^[#/]/.test(hint) ? '→' + hint : 'url=' + quoted(hint))
    for (const key of ['kind', 'help', 'placeholder', 'identifier'] as const)
      if (hints[key]) parts.push(key + '=' + quoted(hints[key]))
    if (hints.selected) parts.push('selected')
    if (hints.expanded !== undefined) parts.push(hints.expanded ? 'expanded' : 'collapsed')
    if (hints.checked !== undefined) parts.push(hints.checked === 'mixed' ? 'mixed' : hints.checked ? 'checked' : 'unchecked')
    if (hints.busy) parts.push('busy')
  }
  if (!node.enabled) parts.push('disabled')
  if (implicitPress && !node.actions.includes('AXPress')) parts.push('no-press')
  for (const action of node.actions) {
    if ((implicitPress || press) && action === 'AXPress') continue
    if (menuScroll && (action === 'AXShowMenu' || action === 'AXScrollToVisible')) continue
    parts.push(actionNames.get(action) ?? 'action=' + quoted(action))
  }
  if (!focusLink && node.writableAttributes.length)
    parts.push(focusOnly(node) ? 'focus' : 'writable=' + node.writableAttributes.join(','))
  const range = node.selectedTextRange
  if (range) parts.push(range.start === 0 && range.length === 0 ? '@0' : 'selectedTextRange=' + JSON.stringify(range))
  if (node.bounds && (node.role === 'AXWindow' || (!web && (node.actions.includes('AXPress') || node.writableAttributes.length))))
    parts.push('bounds=' + JSON.stringify(node.bounds))
  return parts.join(' ')
}

interface Branch {
  node: ComputerNode
  children: Branch[]
  web: boolean
}

// An anonymous group can itself be an item, column or menu entry. Only
// unwrap content under known layout owners, not arbitrary application roles.
const layoutOwners = new Set([
  'AXWindow', 'AXSheet', 'AXDialog', 'AXToolbar', 'AXScrollArea', 'AXSplitGroup', 'AXGroup',
  'AXWebArea', 'AXDocument', 'AXForm', 'AXCell', 'AXListItem', 'AXHeading', 'AXLink', 'AXButton',
])
const captionOwners = new Set(['AXButton', 'AXLink', 'AXRadioButton', 'AXCheckBox', 'AXPopUpButton'])

function passive({ node, web }: Branch, parent: ComputerNode) {
  if (!node.enabled || node.clipped || parent.clipped || node.preserve || node.hints || node.hostedBy || parent.hostedBy || node.windowId !== parent.windowId
    || node.secure || node.settable || node.selectedTextRange || node.writableAttributes.length) return false
  // Only WebKit's generic scroll / menu+scroll affordances are presentation
  // noise. A standalone context menu, or any native action, owns a ref.
  return !node.actions.length || (web && node.actions.includes('AXScrollToVisible')
    && node.actions.every(action => action === 'AXShowMenu' || action === 'AXScrollToVisible'))
}

// Drop a complete caption, never a matching subset of siblings. A native
// control must expose AXPress and a real text caption, not just an image or
// a value that happens to match. Keep named groups and all item boundaries.
function repeatsDescription({ node: parent, children, web }: Branch) {
  // A preserved owner cannot stand in for a caption. It can still
  // contain anonymous layout wrappers around separate child controls.
  if (parent.preserve || !children.length || (!parent.label && !parent.value)) return false
  if (web && parent.role === 'AXGroup') {
    // A group may be a post, form or row, not an aggregate caption.
    if (parent.hints || children.length !== 1 || children[0]!.node.role !== 'AXStaticText') return false
  } else if (!(web && parent.role === 'AXHeading') && !captionOwners.has(parent.role)) return false
  if (!web && (!parent.label || !parent.actions.includes('AXPress'))) return false

  const parts: { role: string; text: string }[] = []
  function collect(child: Branch): boolean {
    if (!passive(child, parent)) return false
    const { node, children: nested } = child
    if (node.role === 'AXGroup') {
      if (!web || node.label) return false
      if (nested.length) return !node.value && nested.every(collect)
      // Some WebKit controls repeat their caption on a value-only group.
    } else if (nested.length || (node.role !== 'AXStaticText' && node.role !== 'AXImage')) return false
    const text = node.value || node.label
    if ((node.label && node.label !== text) || (!text && node.role !== 'AXImage')) return false
    parts.push({ role: node.role, text })
    return true
  }
  if (!children.every(collect)) return false
  // An icon and a text label can independently echo the same short title.
  // Never deduplicate equal texts, separate links, or long clipped prefixes.
  if (parts.length === 2 && parts.some(p => p.role === 'AXImage') && parts.some(p => p.role === 'AXStaticText')
    && parent.label.length < 100 && parts.every(p => p.text === parent.label)) return true
  if (!web && (parts.length !== 1 || parts[0]!.role !== 'AXStaticText')) return false
  const combined = parts.map(p => p.text).filter(Boolean).join(' ')
  return !!combined && combined.length < 100 && (combined === parent.label || (web && combined === parent.value))
}

// A rootRef read starts at depth zero. Recover its ancestry from the source
// snapshot, including nodes that were folded or omitted from the displayed rows.
export function isWebSubtree(nodes: ComputerNode[], rootIndex: number) {
  let depth = Infinity
  for (let i = nodes.findIndex(node => node.index === rootIndex); i >= 0; i--) {
    const node = nodes[i]!
    if (node.depth >= depth) continue
    if (node.role === 'AXWebArea') return true
    depth = node.depth
    if (!depth) break
  }
  return false
}

// WebKit can concatenate a whole item's non-link text into AXValue.
// Require every word, in order and with multiplicity, from visible leaves.
// Never subtract matching substrings from a partly distinct description.
function repeatsText({ node, children, web }: Branch) {
  if (!web || node.role !== 'AXGroup' || !node.value || node.clipped || node.hostedBy || !node.enabled ||
      node.hints || node.settable || node.writableAttributes.length || node.selectedTextRange ||
      node.actions.some(action => action !== 'AXScrollToVisible' && action !== 'AXShowMenu')) return false
  const text: string[] = []
  function collect(child: Branch): boolean {
    const item = child.node
    if (item.windowId !== node.windowId || item.clipped || item.secure || item.hostedBy) return false
    if (item.role === 'AXLink') return true
    if (item.role === 'AXStaticText' && !child.children.length) {
      const value = item.value || item.label
      if (value.trim()) text.push(value)
      return true
    }
    return item.role !== 'AXWebArea' && child.children.every(collect)
  }
  const words = (value: string) => value.trim().replace(/\s+/g, ' ')
  return children.every(collect) && text.length > 1 && words(text.join(' ')) === words(node.value)
}

function decoration(child: Branch, parent: ComputerNode) {
  const { node } = child
  if (child.children.length || node.label || node.value || !passive(child, parent)) return false
  if (node.role === 'AXGroup') return layoutOwners.has(parent.role)
  return node.role === 'AXImage' && !!parent.label && captionOwners.has(parent.role)
}

function fold(branch: Branch, parent?: ComputerNode): Branch {
  const { node } = branch
  branch.children = branch.children.map(child => fold(child, node))
  if (branch.web) branch.children = branch.children.filter(child => !decoration(child, node))
  if (parent && node.role === 'AXGroup' && !node.label && !node.value && layoutOwners.has(parent.role)
    && branch.children.length === 1 && passive(branch, parent)) {
    const child = branch.children[0]!
    if (!child.node.hostedBy && child.node.windowId === node.windowId) return child
  }
  if (repeatsDescription(branch)) branch.children = []
  return branch
}

// An unnamed pressable group can expose its caption as a separate text
// leaf beside an icon. Keep each press target, and attach only passive text.
// Find and content still screen and match that leaf at its original index.
function controlCaption({ node, children, web }: Branch) {
  if (!web || node.role !== 'AXGroup' || !node.actions.includes('AXPress') || !node.enabled ||
      node.label || node.value || node.secure || node.hostedBy || children.length !== 2) return
  const icon = children[0]!, caption = children[1]!
  if (icon.node.role !== 'AXImage' || icon.node.label || icon.node.value || icon.children.length ||
      icon.node.windowId !== node.windowId || icon.node.hostedBy || icon.node.secure) return
  const text = caption.node
  if (text.role !== 'AXStaticText' || caption.children.length || !passive(caption, node) ||
      (text.label && text.value && text.label !== text.value)) return
  const value = text.label || text.value
  if (value.trim() && value.length < 100) return { source: caption, value }
}

// Only fold the display tree. Native indices remain the action addresses.
export function project(nodes: ComputerNode[], webRoot = false, partial = false, view: Projection = 'tree'): Row[] {
  const roots: Branch[] = []
  const stack: Branch[] = []
  for (const node of nodes) {
    // Missing siblings or ancestors invalidate single-child and whole-caption proofs.
    if (node.depth > stack.length) partial = true
    stack.length = node.depth
    const parent = stack.at(-1)
    const web = webRoot || node.role === 'AXWebArea' || !!parent?.web
    const branch = { node, web, children: [] }
    const siblings = parent?.children ?? roots
    siblings.push(branch)
    stack.push(branch)
  }

  const rows: Row[] = []
  function append(branch: Branch, parent?: Row) {
    const { node, children, web } = branch
    const depth = parent ? parent.depth + 1 : 0
    const display = !partial && repeatsText(branch) ? { ...node, value: '' } : node
    const attached = !partial && view === 'tree' ? controlCaption(branch) : undefined
    const caption = attached?.value
    const description = describe(display, web, parent, view) + (caption ? ' :' + quoted(caption) : '')
    const row: Row = { node, display, parent, depth, web, description, caption,
      webAddress: node.role === 'AXWebArea' ? node.hints?.url?.split('#', 1)[0] : parent?.webAddress,
      inList: !!parent && (parent.inList || ['AXTable', 'AXList', 'AXOutline', 'AXGrid', 'AXBrowser'].includes(parent.node.role)),
      line: '\t'.repeat(depth) + 'e' + node.index + ' ' + description }
    rows.push(row)
    for (const child of children) if (child !== attached?.source) append(child, row)
  }
  for (const root of roots) append(partial ? root : fold(root))
  return rows
}

// Only native identities (unique in a validated frame) anchor a match.
// Do not parse refs out of descriptions, or equate objects by label. A
// different owner can even render identically under web window elision.
function changes(rows: Row[], previous: ObservationBaseline) {
  const before = new Map(project(previous.nodes).map(row => [row.node.identity, row]))
  let ordered = true
  let last = -1
  for (const row of rows) {
    const old = before.get(row.node.identity)
    if (!old) continue
    if (old.node.windowId !== row.node.windowId || old.node.hostedBy !== row.node.hostedBy ||
        old.node.secure !== row.node.secure || old.node.role !== row.node.role) return
    // Reordering or reparenting is not just a shift. Keep every move
    // explicit in that case, even across a run of identical sibling labels.
    if (old.node.index <= last || old.parent?.node.identity !== row.parent?.node.identity) ordered = false
    last = old.node.index
  }
  const lines: string[] = []
  const shown: Row[] = []
  let shifted = false
  const run: { row: Row; from: number }[] = []
  function moved(row: Row, from: number) {
    lines.push('~ ' + '\t'.repeat(row.depth) + 'e' + row.node.index +
      ' (from ' + previous.snapshotId + ':e' + from + ') ' + row.description)
    shown.push(row)
  }
  function flush() {
    if (run.length >= 3) {
      const start = run[0]!, end = run.at(-1)!
      lines.push('shift ' + previous.snapshotId + ':e' + start.from + '..e' + end.from +
        ' -> e' + start.row.node.index + '..e' + end.row.node.index)
      shifted = true
    } else for (const { row, from } of run) moved(row, from)
    run.length = 0
  }
  for (const row of rows) {
    const old = before.get(row.node.identity)
    before.delete(row.node.identity)
    const unchanged = old && old.description === row.description && old.depth === row.depth &&
      old.web === row.web && old.parent?.node.identity === row.parent?.node.identity
    if (ordered && old && unchanged && old.node.index !== row.node.index) {
      // Every integer in BOTH ranges must be a real displayed row.
      // Even one folded caption breaks the run. Never span window owners.
      const tail = run.at(-1)
      if (tail && (tail.from + 1 !== old.node.index || tail.row.node.index + 1 !== row.node.index ||
          tail.row.node.windowId !== row.node.windowId || tail.row.node.hostedBy !== row.node.hostedBy)) flush()
      run.push({ row, from: old.node.index })
      continue
    }
    flush()
    if (old && old.node.index !== row.node.index) moved(row, old.node.index)
    else if (!unchanged) {
      lines.push((old ? '~ ' : '+ ') + row.line)
      shown.push(row)
    }
  }
  flush()
  for (const old of before.values()) lines.push('- ' + previous.snapshotId + ':e' + old.node.index)
  return { shown, shifted, lines: lines.length ? lines : ['No AX tree changes.'] }
}

function priority(row: Row, tail: Set<Row>) {
  if (!row.web) {
    if (row.node.clipped && ['AXStaticText', 'AXTextArea', 'AXTextField', 'AXDocument', 'AXParagraph'].includes(row.node.role))
      return row.inList ? 90 + row.depth : Math.min(row.depth, 5)
    return row.inList ? 100 + row.depth : row.depth
  }
  if (row.node.role === 'AXWebArea') return 0
  if (tail.has(row)) return 4
  if (['AXHeading', 'AXTextField', 'AXTextArea'].includes(row.node.role)) return 5
  if (row.node.clipped && ['AXStaticText', 'AXDocument', 'AXParagraph'].includes(row.node.role)) return 10
  if (row.node.role === 'AXStaticText' && !row.node.value.trim() && !row.node.label.trim()) return 60
  if (row.node.role === 'AXStaticText' || row.node.value) return 40
  return 50
}

// Reserve one marker per contiguous gap. Adding a row may split or close a gap.
// Charge the entire missing ancestor path before admitting a descendant.
function limited(rows: Row[], title: (shown: Row[]) => string) {
  const positions = new Map(rows.map((row, index) => [row, index]))
  const selected = new Set<Row>()
  const markerCost = '\n… e2099–e2099 omitted (parent e2099)'.length
  // Reserve the full legend; omitting rows can only shorten it.
  let remaining = budget - title(rows).length - notice.length - 1 - markerCost
  // Keep a small trailing block per web area for navigation and footer controls.
  const tail = new Set<Row>()
  let count = 0
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (!row.web || row.node.role === 'AXWebArea') count = 0
    else if (count++ < 8) tail.add(row)
  }
  const order = [...rows].sort((a, b) => priority(a, tail) - priority(b, tail))
  for (const row of order) {
    const added: Row[] = []
    let cost = 0
    for (let current: Row | undefined = row; current && !selected.has(current); current = current.parent) {
      const i = positions.get(current)!
      const left = i > 0 && !selected.has(rows[i - 1]!)
      const right = i + 1 < rows.length && !selected.has(rows[i + 1]!)
      cost += current.line.length + 1 + (Number(left) + Number(right) - 1) * markerCost
      selected.add(current)
      added.push(current)
    }
    if (cost <= remaining) remaining -= cost
    else for (const item of added) selected.delete(item)
  }

  const lines = [title([...selected])]
  const omittedRoots = new Set<number>()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (selected.has(row)) lines.push(row.line)
    else {
      while (i + 1 < rows.length && !selected.has(rows[i + 1]!)) i++
      const parent = row.parent ? ' (parent e' + row.parent.node.index + ')' : ''
      // Only the explicitly named entry point is a read grant. The
      // rest of the range is descriptive, never a set of action refs.
      omittedRoots.add(row.node.index)
      lines.push('… e' + row.node.index + '–e' + rows[i]!.node.index + ' omitted' + parent)
    }
  }
  lines.push(notice)
  return { text: lines.join('\n'), shown: [...selected], omittedRoots }
}

// Describe the capabilities actually used in this tree. A small native dialog
// should not pay for a long legend of web or text-editing conventions.
export function legend(rows: Row[]) {
  const parts: string[] = []
  const roles = new Set(rows.map(row => roleNames.get(row.node.role)))
  if (rows.some(row => row.node.clipped)) parts.push('[field shown/total UTF-16]: read_text unless unavailable.')
  const implicit = pressRoles.filter(role => roles.has(role))
  if (implicit.length) parts.push('press=AXPress (implicit on ' + implicit.join('/') + ' unless no-press)')
  else if (rows.some(({ node }) => node.actions.includes('AXPress'))) parts.push('press=AXPress')
  const menu = rows.some(({ node }) => node.actions.includes('AXShowMenu'))
  const scroll = rows.some(({ node }) => node.actions.includes('AXScrollToVisible'))
  if (menu || roles.has('menu')) parts.push('role first (menu=AXMenu);')
  if (menu) parts.push('trailing menu=AXShowMenu')
  if (scroll) parts.push('scroll=AXScrollToVisible')
  if (menu && scroll && rows.some(({ node }) => hasMenuScroll(node))) parts.push('*=menu+scroll')
  if (rows.some(({ caption }) => caption)) parts.push(':=child text')
  if (rows.some(({ node }) => compactPress(node))) parts.push('! means press')
  if (rows.some(({ node }) => node.role === 'AXLink' && focusOnly(node))) parts.push('+ means focus')
  if (rows.some(({ node }) => focusOnly(node))) parts.push('focus=writable AXFocused')
  if (rows.some(({ node }) => node.selectedTextRange?.start === 0 && node.selectedTextRange.length === 0))
    parts.push('@0=selectedTextRange(0,0)')
  return parts.length ? parts.join(' ') + '. ' : ''
}

export function renderObservation(snapshotId: string, revision: number, nodes: ComputerNode[], previous?: ObservationBaseline,
  webRoot = false, nativeTruncated = false, webPending = false) {
  const rows = project(nodes, webRoot, nativeTruncated || webPending)
  const header = `snapshotId=${snapshotId}; revision=${revision}; ref=<snapshotId>:e<index>; `
  const fieldTruncated = nodes.some(node => node.clipped)
  const fullTitle = (shown: Row[], omitted = false) => header + legend(shown) + (webPending || nativeTruncated || omitted ? 'Partial AX tree.' : fieldTruncated ? 'AX tree with clipped text.' : 'Full AX tree.')
  const title = fullTitle(rows)
  const fullLength = rows.reduce((sum, row) => sum + row.line.length + 1, title.length)
  const diff = previous && !nativeTruncated && !webPending && !fieldTruncated ? changes(rows, previous) : undefined
  if (previous && diff) {
    const { shown, lines, shifted } = diff
    const note = shifted ? 'shift: unchanged rows, old -> new inclusive. ' : ''
    const text = [header + legend(shown) + `Diff: baseRevision=${previous.revision}. ` + note + 'Use the new prefix for surviving indices.', ...lines].join('\n')
    // Surviving rows include unchanged published refs, not the folded
    // native nodes beneath them. Never recover grants by parsing AX text.
    if (text.length <= budget && text.length < fullLength) return { text, truncated: false, fieldTruncated, mode: 'diff' as const, baseRevision: previous.revision,
      visibleIndices: new Set(rows.map(row => row.node.index)) }
  }
  const truncated = fullLength > budget
  const { text, shown, omittedRoots } = truncated ? limited(rows, shown => fullTitle(shown, true)) : { text: [title, ...rows.map(row => row.line)].join('\n'), shown: rows, omittedRoots: undefined }
  const textIndices = fieldTruncated ? new Set(shown.filter(row => row.node.clipped).map(row => row.node.index)) : undefined
  const visibleIndices = new Set(shown.map(row => row.node.index))
  // Keep only the complement of the actual display projection in preorder.
  // Neither raw indices inside a gap nor a fresh projection of its subtree
  // can recover the folded rows, web context and original omission boundaries.
  const omittedRows = truncated ? rows.filter(row => !visibleIndices.has(row.node.index)) : undefined
  return { text, truncated, fieldTruncated, textIndices, visibleIndices, omittedRows, omittedRoots, mode: 'full' as const, baseRevision: null }
}

// A page is part of the same historical observation, never an incremental
// tree diff. Gaps may be discontinuous. Identify the exact displayed parent
// (always on an earlier line/page) and any owner elided by web compression.
export function renderPage(snapshotId: string, revision: number, omitted: readonly Row[], start: number) {
  const rows: Row[] = []
  const lines: string[] = []
  const header = `snapshotId=${snapshotId}; revision=${revision}; ref=<snapshotId>:e<index>; Omitted AX rows (captured, not live). `
  let length = header.length
  for (let i = start; i < omitted.length && rows.length < 64; i++) {
    const row = omitted[i]!
    const parent = row.parent
    const owner = row.node.windowId
    const line = row.line + (parent ? ' parent=e' + parent.node.index : '') +
      (row.web && owner && owner === parent?.node.windowId ? ' windowId=' + owner : '')
    length += line.length + 1
    if (length > budget) break
    rows.push(row)
    lines.push(line)
  }
  // A shorter prefix may use a different legend. Never split a row or
  // silently advance past one that won't fit even on an empty page.
  while (rows.length) {
    const text = [header + legend(rows), ...lines].join('\n')
    if (text.length <= budget) return { text, rows }
    rows.pop()
    lines.pop()
  }
}

// Keep recovery separate from untrusted row text and from readiness.
// A reason from the host never turns into native evidence for wait_for.
export function truncationDetails(data: ComputerObservation, rendered: ReturnType<typeof renderObservation>, pending: boolean) {
  const raw = data.nativeReasons ?? []
  const truncationReasons = [...raw, ...(rendered.truncated ? ['output_budget'] : []), ...(rendered.fieldTruncated ? ['text_limit'] : [])]
  if (!truncationReasons.length) return { truncationReasons }
  const hints: string[] = []
  if (pending) hints.push('Wait for the expected control before drawing conclusions.')
  if (raw.includes('unsafe_read')) hints.push('Leave privacy-unverified branches unread.')
  if (raw.includes('native_unknown')) hints.push('AX evidence is incomplete; do not infer absence.')
  if (data.nodes.length === 0) hints.push('Refresh get_state for the target window.')
  else if (rendered.truncated) hints.push('Verify coverage with read_page using nextCursor before refreshing. Omitted rows may be unrelated controls. For a new subtree use get_state with rootRef, not scrolling.')
  else if (raw.includes('depth_limit')) hints.push('Continue get_state from a deep parent with rootRef.')
  else if (raw.some(r => r === 'time_limit' || r === 'node_limit' || r === 'payload_limit' || r === 'row_limit'))
    hints.push('Narrow get_state with rootRef on the relevant branch or sampled list.')
  if (rendered.fieldTruncated && data.nodes.some(node => rendered.textIndices?.has(node.index) && node.enabled &&
      !node.hostedBy && computerTextFields.some(field => node.clipped?.[field]?.readable)))
    hints.push('Use read_text on a marked available field.')
  if (raw.includes('virtualized') && !pending && !rendered.truncated && data.scope === 'window')
    hints.push('Only scroll the marked list if a needed row is not exposed; recheck state.')
  return { truncationReasons, ...(hints.length ? { nextRead: hints.join(' ') } : {}) }
}
