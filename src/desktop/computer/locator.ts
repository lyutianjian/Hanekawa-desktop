import type { ComputerBatchTargetClick, ComputerWaitCondition } from '../../runtime/protocol/computerHost.js'
import { ComputerError } from './errors.js'
import { guardedWindow } from './localObservation.js'
import type { ComputerNode, ComputerObservation } from './nativeSchema.js'
import { project, type Row } from './observation.js'
import { publicRows } from './publicRows.js'
import { matchElement } from './wait.js'

type Target = ComputerBatchTargetClick['target']

const documents = new Set(['AXWebArea', 'AXDocument'])
const collections = new Set(['AXTable', 'AXGrid', 'AXOutline', 'AXList', 'AXBrowser'])

function documentOf(row: Row) {
  for (let item: Row | undefined = row; item; item = item.parent) {
    if (documents.has(item.node.role)) return item
  }
}

function enclosingRow(item: Row) {
  for (let parent = item.parent; parent; parent = parent.parent) {
    if (parent.node.role === 'AXRow') return parent
    if (collections.has(parent.node.role) || documents.has(parent.node.role)) return
  }
}

// A result table cannot authorize a nested table, or a cell in one
// record authorize a button in another. Compare actual tree objects.
function anchored(button: Row, anchor: Row, row?: Row) {
  if (button === anchor) return true
  if (anchor.node.role === 'AXRow') return anchor === row
  if (row && !collections.has(anchor.node.role) && enclosingRow(anchor) === row) return true
  for (let parent = button.parent; parent; parent = parent.parent) {
    if (documents.has(parent.node.role) || parent.node.role === 'AXWindow') return false
    if (parent === anchor) return true
    if (collections.has(parent.node.role)) return false
  }
  return false
}

function candidates(rows: Row[], { role, label, rowText }: Target) {
  const buttons = rows.filter(row => row.node.role === role && row.node.label === label)
  if (rowText === undefined) return buttons.map(button => ({ button, context: undefined }))

  // Pair by the actual row object, never proximity, an outer table row
  // or the text of an unrelated descendant such as a button caption.
  const cells = new Map<Row, Row[]>()
  for (const item of rows) {
    const node = item.node
    if (node.label !== rowText && node.value !== rowText) continue
    if (node.role !== 'AXCell' && !(node.role === 'AXStaticText' && item.parent?.node.role === 'AXCell')) continue
    const row = enclosingRow(item)
    if (!row) continue
    if (!cells.has(row)) cells.set(row, [])
    cells.get(row)!.push(item)
  }
  return buttons.flatMap(button => {
    const row = enclosingRow(button)
    const context = row && cells.get(row)
    return context ? [{ button, context }] : []
  })
}

export function hasButtonTarget(nodes: ComputerNode[], target: Target) {
  return candidates(project(nodes, false, false, 'public'), target).length > 0
}

export function locateButton(data: ComputerObservation, visible: ReadonlySet<number>, target: Target,
  condition: ComputerWaitCondition, editedIndices: readonly number[] = []) {
  if (!guardedWindow(data))
    throw new ComputerError('TARGET_UNVERIFIED', 'A complete, ready window is required to locate the button.')
  const { rows, safe } = publicRows(data, false)
  // Disabled or unpublished duplicates still invalidate uniqueness.
  const matches = candidates(rows, target)
  if (!matches.length) throw new ComputerError('TARGET_NOT_FOUND', 'No button matched the exact target.')
  if (matches.length > 1) throw new ComputerError('TARGET_AMBIGUOUS', 'Multiple buttons matched the exact target.')

  function verified(row: Row) {
    for (let item: Row | undefined = row; item; item = item.parent) {
      if (!safe.has(item) || !visible.has(item.node.index) || !item.node.enabled) return false
    }
    return true
  }
  if (condition.kind !== 'element' || condition.state !== 'present')
    throw new ComputerError('TARGET_UNVERIFIED', 'The target requires a present element.')
  // Count even folded nodes, since wait_for matches the native tree.
  const anchors = data.nodes.filter(node => matchElement(condition, node))
  if (anchors.length > 1) throw new ComputerError('TARGET_AMBIGUOUS', 'Multiple elements matched the wait condition.')
  const anchor = rows.find(item => item.node === anchors[0])
  const { button, context: cells } = matches[0]!
  const row = enclosingRow(button)
  const context = cells?.find(verified)
  if (!verified(button) || !button.node.actions.includes('AXPress') || (cells && !context))
    throw new ComputerError('TARGET_UNVERIFIED', 'Cannot verify a visible, enabled AXPress button and its context.')
  const document = documentOf(button)
  if (!anchor || !verified(anchor) || documentOf(anchor) !== document || !anchored(button, anchor, row))
    throw new ComputerError('TARGET_UNVERIFIED', 'Cannot associate the button with the awaited element.')
  for (const index of editedIndices) {
    const field = rows.find(item => item.node.index === index)
    if (!field || documentOf(field) !== document)
      throw new ComputerError('TARGET_UNVERIFIED', 'The button must share the edited document.')
  }
  return { button: button.node, context: context?.node, row: row?.node, anchor: anchor.node }
}
