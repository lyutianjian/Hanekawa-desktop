import type { ComputerNode } from './nativeSchema.js'

export interface ObservationBaseline { snapshotId: string; revision: number; nodes: ComputerNode[] }

const budget = 28_000
const notice = 'Output truncated. Use get_state with rootRef for the first omitted element or its parent. A subtree may also exceed the budget.'
const actionNames = new Map([['AXPress', 'press'], ['AXShowMenu', 'menu'], ['AXScrollToVisible', 'scroll']])

interface Row {
  node: ComputerNode
  parent?: Row
  depth: number
  web: boolean
  inList: boolean
  line: string
}

function describe(node: ComputerNode, web: boolean, parent?: Row) {
  const parts = [node.role]
  if (node.label) parts.push(JSON.stringify(node.label))
  if (node.value) parts.push(node.value === node.label ? 'value=label' : 'value=' + JSON.stringify(node.value))
  if (node.windowId && (!web || node.windowId !== parent?.node.windowId)) parts.push('windowId=' + node.windowId)
  if (node.hostedBy) parts.push('hostedBy=' + node.hostedBy)
  if (!node.enabled) parts.push('disabled')
  const menuScroll = node.actions.includes('AXShowMenu') && node.actions.includes('AXScrollToVisible')
  for (const action of node.actions) {
    if (menuScroll && (action === 'AXShowMenu' || action === 'AXScrollToVisible')) continue
    parts.push(actionNames.get(action) ?? 'action=' + JSON.stringify(action))
  }
  if (menuScroll) parts.push('ms')
  if (web && node.writableAttributes.length === 1 && node.writableAttributes[0] === 'AXFocused') parts.push('focus')
  else if (node.writableAttributes.length) parts.push('writable=' + node.writableAttributes.join(','))
  const range = node.selectedTextRange
  if (range) parts.push(range.start === 0 && range.length === 0 ? '@0' : 'selectedTextRange=' + JSON.stringify(range))
  if (node.bounds && (node.role === 'AXWindow' || (!web && (node.actions.includes('AXPress') || node.writableAttributes.length))))
    parts.push('bounds=' + JSON.stringify(node.bounds))
  return parts.join(' ')
}

function passive(node: ComputerNode) {
  return node.enabled && !node.hostedBy && !node.selectedTextRange && !node.writableAttributes.length && !node.actions.length
}

// Native indices remain the only action addresses. Folding changes display depth only.
function project(nodes: ComputerNode[]): Row[] {
  const children = new Map<ComputerNode, number>()
  const stack: ComputerNode[] = []
  for (const node of nodes) {
    stack.length = node.depth
    const parent = stack.at(-1)
    if (parent) children.set(parent, (children.get(parent) ?? 0) + 1)
    stack.push(node)
  }

  const rows: Row[] = []
  const path: Row[] = []
  for (const node of nodes) {
    while (path.length && path.at(-1)!.node.depth >= node.depth) path.pop()
    const parent = path.at(-1)
    const web = node.role === 'AXWebArea' || !!parent?.web
    if (parent && web && passive(node) && node.windowId === parent.node.windowId) {
      if (node.role === 'AXGroup' && !node.label && !node.value && children.get(node) === 1) continue
      // Do not drop independent replies or an aggregate sharing only a prefix.
      const text = node.value || node.label
      if (node.role === 'AXStaticText' && !children.has(node) && children.get(parent.node) === 1
        && text && text.length < 100 && (!node.label || node.label === text)
        && (text === parent.node.label || text === parent.node.value)) continue
    }
    const depth = path.length
    const row: Row = { node, parent, depth, web,
      inList: !!parent && (parent.inList || ['AXTable', 'AXList', 'AXOutline', 'AXGrid', 'AXBrowser'].includes(parent.node.role)),
      line: '\t'.repeat(depth) + 'e' + node.index + ' ' + describe(node, web, parent) }
    rows.push(row)
    path.push(row)
  }
  return rows
}

function changes(rows: Row[], previous: ObservationBaseline) {
  const before = new Map(project(previous.nodes).map(row => [row.node.identity, row]))
  const lines: string[] = []
  for (const row of rows) {
    const old = before.get(row.node.identity)
    before.delete(row.node.identity)
    if (!old) lines.push('+ ' + row.line)
    else if (old.node.index !== row.node.index) {
      const source = ' (from ' + previous.snapshotId + ':e' + old.node.index + ')'
      lines.push('~ ' + row.line.replace(/^(\s*e\d+)/, '$1' + source))
    } else if (old.line !== row.line || old.parent?.node.identity !== row.parent?.node.identity)
      lines.push('~ ' + row.line)
  }
  for (const old of before.values()) lines.push('- ' + previous.snapshotId + ':e' + old.node.index)
  return lines.length ? lines : ['No AX tree changes.']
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
function limited(rows: Row[], header: string) {
  const positions = new Map(rows.map((row, index) => [row, index]))
  const selected = new Set<Row>()
  const markerCost = '\n… e1499–e1499 omitted (parent e1499)'.length
  let remaining = budget - header.length - notice.length - 1 - markerCost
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

  const lines = [header]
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

export function renderObservation(snapshotId: string, revision: number, nodes: ComputerNode[], previous?: ObservationBaseline) {
  const rows = project(nodes)
  const header = `snapshotId=${snapshotId}; revision=${revision}; ref=<snapshotId>:e<index>; press=AXPress menu=AXShowMenu scroll=AXScrollToVisible ms=menu+scroll focus=writable AXFocused @0=selectedTextRange(0,0). `
  if (previous) {
    const text = [header + `Diff: baseRevision=${previous.revision}. Use the new prefix for surviving indices.`, ...changes(rows, previous)].join('\n')
    if (text.length <= budget) return { text, truncated: false, mode: 'diff' as const, baseRevision: previous.revision }
  }
  const title = header + 'Full AX tree.'
  const truncated = rows.reduce((sum, row) => sum + row.line.length + 1, title.length) > budget
  const text = truncated ? limited(rows, title) : [title, ...rows.map(row => row.line)].join('\n')
  return { text, truncated, mode: 'full' as const, baseRevision: null }
}
