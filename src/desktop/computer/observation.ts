import type { ComputerNode } from './nativeSchema.js'

export interface ObservationBaseline { snapshotId: string; revision: number; nodes: ComputerNode[] }

const budget = 28_000
const notice = 'Output truncated. Use get_state with rootRef for the first omitted element or its parent. A subtree may also exceed the budget.'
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
function quoted(text: string) {
  return JSON.stringify(text).replace(/[\u0085\u2028\u2029]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}

function hasMenuScroll(node: ComputerNode) {
  return node.actions.includes('AXShowMenu') && node.actions.includes('AXScrollToVisible')
}

function displayRole(role: string) {
  // Never let a custom role impersonate a short alias or inject another row.
  return roleNames.get(role) ?? (/^AX\w+$/.test(role) ? role : 'role=' + quoted(role))
}

interface Row {
  node: ComputerNode
  parent?: Row
  depth: number
  web: boolean
  webDomain?: string
  inList: boolean
  line: string
}

function describe(node: ComputerNode, web: boolean, parent?: Row) {
  const role = displayRole(node.role)
  const implicitPress = pressRoles.includes(role)
  const menuScroll = hasMenuScroll(node)
  const parts = [menuScroll ? role + '*' : role]
  if (node.label) parts.push(quoted(node.label))
  if (node.value) {
    const prefix = node.role === 'AXStaticText' && !node.label ? '=' : 'value='
    parts.push(node.value === node.label ? 'value=label' : prefix + quoted(node.value))
  }
  if (node.windowId && (!web || node.windowId !== parent?.node.windowId)) parts.push('windowId=' + node.windowId)
  if (node.hostedBy) parts.push('hostedBy=' + node.hostedBy)
  const hints = node.hints
  if (hints) {
    // A masked path on a named same-host link adds no distinguishing
    // information. A rootRef without its web area still displays the host.
    if (hints.url && !(node.role === 'AXLink' && node.label && parent?.webDomain && hints.url === parent.webDomain + '/…'))
      parts.push('url=' + quoted(hints.url))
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
    if (implicitPress && action === 'AXPress') continue
    if (menuScroll && (action === 'AXShowMenu' || action === 'AXScrollToVisible')) continue
    parts.push(actionNames.get(action) ?? 'action=' + quoted(action))
  }
  if (node.writableAttributes.length === 1 && node.writableAttributes[0] === 'AXFocused') parts.push('focus')
  else if (node.writableAttributes.length) parts.push('writable=' + node.writableAttributes.join(','))
  const range = node.selectedTextRange
  if (range) parts.push(range.start === 0 && range.length === 0 ? '@0' : 'selectedTextRange=' + JSON.stringify(range))
  if (node.bounds && (node.role === 'AXWindow' || (!web && (node.actions.includes('AXPress') || node.writableAttributes.length))))
    parts.push('bounds=' + JSON.stringify(node.bounds))
  return parts.join(' ')
}

function passiveWebChild(node: ComputerNode, parent: ComputerNode) {
  // WebKit advertises the context menu and scroll-to-visible even on plain text.
  return node.enabled && !node.hints && !node.hostedBy && node.windowId === parent.windowId && !node.selectedTextRange
    && !node.writableAttributes.length && node.actions.every(action => action === 'AXShowMenu' || action === 'AXScrollToVisible')
}

interface Branch {
  node: ComputerNode
  children: Branch[]
  web: boolean
}

// Only discard a whole description when it adds no control, state or text.
// Named descendants are compared in reading order after their own duplicates fold.
function repeatsDescription(parent: ComputerNode, children: Branch[]) {
  if (!children.length || (!parent.label && !parent.value)) return false
  const parts: string[] = []
  function collect({ node, children: nested }: Branch): boolean {
    if (!passiveWebChild(node, parent)) return false
    if (node.role !== 'AXStaticText' && node.role !== 'AXImage' && node.role !== 'AXGroup') return false
    const text = node.value || node.label
    if (nested.length) return node.role === 'AXGroup' && !text && nested.every(collect)
    if (node.label && node.label !== text) return false
    if (text) parts.push(text)
    return true
  }
  if (!children.every(collect)) return false
  if (!parts.length) return !!parent.label && parent.actions.includes('AXPress')
  // Native labels may share a truncated prefix at the 100-character limit.
  const combined = parts.join(' ')
  return combined.length < 100 && (combined === parent.label || combined === parent.value)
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

function fold(branch: Branch, parent?: ComputerNode): Branch {
  const { node, web } = branch
  branch.children = branch.children.map(child => fold(child, node))
  if (!web) return branch
  if (parent && node.role === 'AXGroup' && !node.label && !node.value
    && branch.children.length === 1 && passiveWebChild(node, parent)) return branch.children[0]!
  if (repeatsDescription(node, branch.children)) branch.children = []
  return branch
}

// Only fold the display tree. Native indices remain the action addresses.
function project(nodes: ComputerNode[], webRoot = false): Row[] {
  const roots: Branch[] = []
  const stack: Branch[] = []
  for (const node of nodes) {
    stack.length = node.depth
    const parent = stack.at(-1)
    const web = webRoot || node.role === 'AXWebArea' || !!parent?.web
    const branch = { node, web, children: [] }
    const siblings = parent?.children ?? roots
    siblings.push(branch)
    stack.push(branch)
  }

  const rows: Row[] = []
  function append({ node, children, web }: Branch, parent?: Row) {
    const depth = parent ? parent.depth + 1 : 0
    const row: Row = { node, parent, depth, web,
      webDomain: node.role === 'AXWebArea' ? node.hints?.url?.split('/', 1)[0] : parent?.webDomain,
      inList: !!parent && (parent.inList || ['AXTable', 'AXList', 'AXOutline', 'AXGrid', 'AXBrowser'].includes(parent.node.role)),
      line: '\t'.repeat(depth) + 'e' + node.index + ' ' + describe(node, web, parent) }
    rows.push(row)
    for (const child of children) append(child, row)
  }
  for (const root of roots) append(fold(root))
  return rows
}

function changes(rows: Row[], previous: ObservationBaseline) {
  const before = new Map(project(previous.nodes).map(row => [row.node.identity, row]))
  const lines: string[] = []
  const shown: Row[] = []
  for (const row of rows) {
    const old = before.get(row.node.identity)
    before.delete(row.node.identity)
    if (!old) lines.push('+ ' + row.line)
    else if (old.node.index !== row.node.index) {
      const source = ' (from ' + previous.snapshotId + ':e' + old.node.index + ')'
      lines.push('~ ' + row.line.replace(/^(\s*e\d+)/, '$1' + source))
    } else if (old.line !== row.line || old.parent?.node.identity !== row.parent?.node.identity)
      lines.push('~ ' + row.line)
    else continue
    shown.push(row)
  }
  for (const old of before.values()) lines.push('- ' + previous.snapshotId + ':e' + old.node.index)
  return { shown, lines: lines.length ? lines : ['No AX tree changes.'] }
}

function priority(row: Row, tail: Set<Row>) {
  if (!row.web) return row.inList ? 100 + row.depth : row.depth
  if (row.node.role === 'AXWebArea') return 0
  if (tail.has(row)) return 4
  if (['AXHeading', 'AXTextField', 'AXTextArea'].includes(row.node.role)) return 5
  if (row.node.role === 'AXStaticText' && !row.node.value.trim() && !row.node.label.trim()) return 60
  if (row.node.role === 'AXStaticText' || row.node.value) return 40
  return 50
}

// Reserve one marker per contiguous gap. Adding a row may split or close a gap.
// Charge the entire missing ancestor path before admitting a descendant.
function limited(rows: Row[], title: (shown: Row[]) => string) {
  const positions = new Map(rows.map((row, index) => [row, index]))
  const selected = new Set<Row>()
  const markerCost = '\n… e1499–e1499 omitted (parent e1499)'.length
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
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (selected.has(row)) lines.push(row.line)
    else {
      while (i + 1 < rows.length && !selected.has(rows[i + 1]!)) i++
      const parent = row.parent ? ' (parent e' + row.parent.node.index + ')' : ''
      lines.push('… e' + row.node.index + '–e' + rows[i]!.node.index + ' omitted' + parent)
    }
  }
  lines.push(notice)
  return lines.join('\n')
}

// Describe the capabilities actually used in this tree. A small native dialog
// should not pay for a long legend of web or text-editing conventions.
function legend(rows: Row[]) {
  const parts: string[] = []
  const roles = new Set(rows.map(row => roleNames.get(row.node.role)))
  const implicit = pressRoles.filter(role => roles.has(role))
  if (implicit.length) parts.push('press=AXPress (implicit on ' + implicit.join('/') + ' unless no-press)')
  else if (rows.some(({ node }) => node.actions.includes('AXPress'))) parts.push('press=AXPress')
  const menu = rows.some(({ node }) => node.actions.includes('AXShowMenu'))
  const scroll = rows.some(({ node }) => node.actions.includes('AXScrollToVisible'))
  if (menu || roles.has('menu')) parts.push('role first (menu=AXMenu);')
  if (menu) parts.push('trailing menu=AXShowMenu')
  if (scroll) parts.push('scroll=AXScrollToVisible')
  if (menu && scroll && rows.some(({ node }) => hasMenuScroll(node))) parts.push('*=menu+scroll')
  if (rows.some(({ node }) => node.writableAttributes.length === 1 && node.writableAttributes[0] === 'AXFocused'))
    parts.push('focus=writable AXFocused')
  if (rows.some(({ node }) => node.selectedTextRange?.start === 0 && node.selectedTextRange.length === 0))
    parts.push('@0=selectedTextRange(0,0)')
  return parts.length ? parts.join(' ') + '. ' : ''
}

export function renderObservation(snapshotId: string, revision: number, nodes: ComputerNode[], previous?: ObservationBaseline, webRoot = false) {
  const rows = project(nodes, webRoot)
  const header = `snapshotId=${snapshotId}; revision=${revision}; ref=<snapshotId>:e<index>; `
  if (previous) {
    const { shown, lines } = changes(rows, previous)
    const text = [header + legend(shown) + `Diff: baseRevision=${previous.revision}. Use the new prefix for surviving indices.`, ...lines].join('\n')
    if (text.length <= budget) return { text, truncated: false, mode: 'diff' as const, baseRevision: previous.revision }
  }
  const fullTitle = (shown: Row[]) => header + legend(shown) + 'Full AX tree.'
  const title = fullTitle(rows)
  const truncated = rows.reduce((sum, row) => sum + row.line.length + 1, title.length) > budget
  const text = truncated ? limited(rows, fullTitle) : [title, ...rows.map(row => row.line)].join('\n')
  return { text, truncated, mode: 'full' as const, baseRevision: null }
}
