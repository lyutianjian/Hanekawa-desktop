import { isDeepStrictEqual } from 'node:util'
import type { ComputerOperation } from '../../runtime/protocol/computerHost.js'
import type { ComputerNode, ComputerObservation, ComputerWindow } from './nativeSchema.js'
import { legend } from './observation.js'
import { editorRoles, normalize, publicRows } from './publicRows.js'
import { busyNode, type ObservationSample } from './wait.js'

function changeField(input: ComputerOperation, target: ComputerNode) {
  if (input.operation === 'click' && ['AXCheckBox', 'AXSwitch'].includes(target.role) &&
      target.actions.includes('AXPress') && typeof target.hints?.checked === 'boolean') return 'checked'
  if (!editorRoles.has(target.role)) return
  if (input.operation === 'set_value' && !input.confirm && input.value && target.settable &&
      target.writableAttributes.includes('AXValue')) return 'value'
  if (input.operation === 'select_text' && 'start' in input.selection && target.selectedTextRange &&
      target.writableAttributes.includes('AXSelectedTextRange')) return 'selection'
}

function consistentToggle(node: ComputerNode) {
  // CFBoolean may have no projected AXValue. Reject conflicting text.
  return !node.value || node.value === (node.hints?.checked ? '1' : '0')
}

// Selection offsets are UTF-16 units. A missing range is ordinary;
// an impossible one is not grounds for narrowing the response. Leave
// interpretation of incomplete or unavailable text to the regular view.
function consistentRange({ selectedTextRange: range, value }: ComputerNode) {
  if (!range) return true
  const end = range.start + range.length
  return end <= value.length && !/[\uDC00-\uDFFF]/.test(value.charAt(range.start) + value.charAt(end))
}

function safeSource(source: ComputerObservation, target: ComputerNode) {
  const { nodes, windows, windowId, scope } = source
  const owner = windows.find(w => w.id === windowId)
  // Keep a pinned background window eligible, but never omit a sheet,
  // popup, nonstandard surface or contradictory focus from the receipt.
  if (!source.localGuard || !owner || !isDeepStrictEqual(owner.bounds, source.bounds) ||
      windows.some(w => w.role !== 'AXWindow') || windows.filter(w => w.current).length > 1 ||
      new Set(windows.map(w => w.id)).size !== windows.length || scope !== 'window' ||
      source.truncated || source.webShell || source.scopeSubtree || !target.enabled || target.windowId !== windowId ||
      nodes[0]?.role !== 'AXWindow') return false

  const label = normalize(target.label)
  // AXWindow may not supply AXWindow on itself. Never guess a child owner.
  return !nodes.some(node => node.clipped || node.hostedBy || node.secure || busyNode(node) || !consistentRange(node) ||
    (node.index !== 0 && !node.depth) || ((node.index !== 0 || node.windowId !== undefined) && node.windowId !== windowId) ||
    (node.index !== target.index && node.role === target.role && normalize(node.label) === label) ||
    ['AXSheet', 'AXDialog', 'AXSystemDialog', 'AXMenu', 'AXPopover', 'AXAlert'].includes(node.role) ||
    ((node.role === 'AXWebArea' || node.role === 'AXDocument') && !node.hints?.url))
}

function publicTarget(data: ComputerObservation, index: number) {
  const { safe, rows } = publicRows(data, false)
  const row = rows.find(row => row.node.index === index)
  return row && safe.has(row) ? row : undefined
}

// A full native sample can lack a published tree baseline (find, display
// budget or an earlier local result). In that case return one fresh control
// instead of printing a full tree which may even omit the changed row.
// This is an output optimization, never an alternative to settling.
export function trackLocalAction(source: ComputerObservation, index: number, input: ComputerOperation) {
  const target = source.nodes[index]
  if (!target) return
  const field = changeField(input, target)
  if (!field || (field === 'checked' && !consistentToggle(target)) ||
      !safeSource(source, target) || !publicTarget(source, index)) return

  // Preserve identity, exact address, ownership, role, label, capabilities,
  // geometry and all unrelated hints. A write can also move the caret and
  // remove the empty field's placeholder. A toggle can mirror AXChecked in
  // AXValue. No other change, even transiently during polling, is local.
  function sameControl(node: ComputerNode) {
    const expected = { ...target }
    if (field === 'checked') {
      if (typeof node.hints?.checked !== 'boolean' || !consistentToggle(node)) return false
      expected.hints = { ...target.hints, checked: node.hints.checked }
      expected.value = node.value
    } else {
      if (node.selectedTextRange) {
        if (!consistentRange(node)) return false
        expected.selectedTextRange = node.selectedTextRange
      }
      if (field === 'value') {
        expected.value = node.value
        if (!target.value && node.value && target.hints?.placeholder) {
          const { placeholder: _, ...rest } = target.hints
          if (Object.keys(rest).length) expected.hints = rest
          else delete expected.hints
        }
      }
    }
    return isDeepStrictEqual(expected, node)
  }

  let eligible = true
  let last: ComputerObservation | undefined
  return {
    // list_windows can briefly see a popup before the AX walk returns.
    windows(windows: ComputerWindow[]) {
      if (!isDeepStrictEqual(source.windows, windows)) eligible = false
    },
    sample({ observation: data, pendingWeb }: ObservationSample) {
      if (!eligible) return
      last = data
      eligible = !!data?.localGuard && !pendingWeb && !data.truncated && !data.webShell &&
        data.processId === source.processId && data.scope === source.scope && data.windowId === source.windowId &&
        isDeepStrictEqual(data.windows, source.windows) && isDeepStrictEqual(data.bounds, source.bounds) &&
        data.nodes.length === source.nodes.length && data.nodes.every((node, i) =>
          i === index ? sameControl(node) : isDeepStrictEqual(node, source.nodes[i]))
    },
    render(data: ComputerObservation, id: string) {
      if (!eligible || last !== data) return
      const node = data.nodes[index]!
      if (field === 'checked' && node.hints?.checked === target.hints?.checked) return
      if (field === 'value' && (node.value === target.value || input.operation !== 'set_value' || node.value !== input.value)) return
      if (field === 'selection' && (input.operation !== 'select_text' || !isDeepStrictEqual(node.selectedTextRange, input.selection) ||
          isDeepStrictEqual(node.selectedTextRange, target.selectedTextRange))) return
      const row = publicTarget(data, index)
      if (!row) return
      const text = `snapshotId=${id}; revision=${data.revision}; ref=<snapshotId>:e<index>; ${legend([row])}Local AX target only.\n${row.line.trimStart()}`
      if (text.length > 2048) return
      return { index, text, local: { ref: id + ':e' + index, field } }
    },
  }
}
