import { isDeepStrictEqual } from 'node:util'
import type { ComputerActionEffect, ComputerOperation } from '../../runtime/protocol/computerHost.js'
import type { ComputerNode, ComputerObservation, ComputerWindow } from './nativeSchema.js'
import { legend } from './observation.js'
import { editorRoles, normalize, publicRows } from './publicRows.js'
import { busyNode, type ObservationSample } from './wait.js'

function intention(input: ComputerOperation, target: ComputerNode) {
  if (input.operation === 'click' && ['AXCheckBox', 'AXSwitch', 'AXRadioButton'].includes(target.role) &&
      target.actions.includes('AXPress') && typeof target.hints?.checked === 'boolean') {
    return { field: 'checked', expected: target.role === 'AXRadioButton' || !target.hints.checked } as const
  }
  if (!editorRoles.has(target.role)) return
  if (input.operation === 'set_value' && !input.confirm && target.settable &&
      target.writableAttributes.includes('AXValue')) return { field: 'value', expected: input.value } as const
  if (!target.selectedTextRange) return
  if (input.operation === 'select_text' && 'start' in input.selection && target.writableAttributes.includes('AXSelectedTextRange'))
    return { field: 'selection', expected: { ...input.selection } } as const
  // Never infer a target from focus, an append from a suffix, or a
  // successful insertion from key events alone. Compare the whole field.
  if (input.operation === 'type_text' && input.ref && input.text && !/[\p{Cc}\p{Cs}]/u.test(input.text)) {
    const { start, length } = target.selectedTextRange
    const expected = target.value.slice(0, start) + input.text + target.value.slice(start + length)
    if (expected.length <= 480) return { field: 'value', expected } as const
  }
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

export function guardedWindow(source: ComputerObservation) {
  const { nodes, windows, windowId, scope } = source
  const owner = windows.find(w => w.id === windowId)
  // Keep a pinned background window eligible, but never omit a sheet,
  // popup, nonstandard surface or contradictory focus from the receipt.
  if (!source.localGuard || !owner || !isDeepStrictEqual(owner.bounds, source.bounds) ||
      windows.some(w => w.role !== 'AXWindow') || windows.filter(w => w.current).length > 1 ||
      new Set(windows.map(w => w.id)).size !== windows.length || scope !== 'window' ||
      source.truncated || source.webShell || source.scopeSubtree ||
      nodes[0]?.role !== 'AXWindow') return false

  // AXWindow may not supply AXWindow on itself. Never guess a child owner.
  return !nodes.some(node => node.clipped || node.hostedBy || node.secure || busyNode(node) || !consistentRange(node) ||
    (node.index !== 0 && !node.depth) || ((node.index !== 0 || node.windowId !== undefined) && node.windowId !== windowId) ||
    ['AXSheet', 'AXDialog', 'AXSystemDialog', 'AXMenu', 'AXPopover', 'AXAlert'].includes(node.role) ||
    ((node.role === 'AXWebArea' || node.role === 'AXDocument') && !node.hints?.url))
}

function safeSource(source: ComputerObservation, target: ComputerNode) {
  if (!target.enabled || target.windowId !== source.windowId || !guardedWindow(source)) return false
  const label = normalize(target.label)
  return !source.nodes.some(node => node.index !== target.index && node.role === target.role && normalize(node.label) === label)
}

function publicTarget(data: ComputerObservation, index: number, peer?: ComputerNode) {
  const { safe, rows } = publicRows(data, false)
  if (peer && !rows.some(row => row.node.index === peer.index && safe.has(row))) return
  return rows.find(row => row.node.index === index && safe.has(row))
}

function sameToggle(before: ComputerNode, after: ComputerNode) {
  const checked = after.hints?.checked
  if (typeof checked !== 'boolean' || !consistentToggle(after)) return false
  const hints = { ...before.hints, checked }
  // Some radio providers mirror AXValue in AXSelected, emitted only
  // when true. Permit that mirror to move with a proven toggle, but
  // never accept an independent selection change or infer a toggle.
  if (before.role === 'AXRadioButton' && checked !== before.hints?.checked) {
    if (checked && after.hints?.selected) hints.selected = true
    if (!checked) delete hints.selected
  }
  return isDeepStrictEqual({ ...before, value: after.value, hints }, after)
}

// Only a direct, fully exposed radio group can have a second legitimate
// change: its previously checked peer must turn off as this one turns on.
// Never treat a missing AXSelected, adjacent label or a generic press as proof.
function radioPeer(nodes: ComputerNode[], target: ComputerNode) {
  let parent = target.index - 1
  while (parent >= 0 && nodes[parent]!.depth >= target.depth) parent--
  if (nodes[parent]?.role !== 'AXRadioGroup') return
  let previous: ComputerNode | undefined
  let count = 0
  for (let i = parent + 1; i < nodes.length && nodes[i]!.depth >= target.depth; i++) {
    const node = nodes[i]!
    if (node.depth !== target.depth || node.role !== 'AXRadioButton' || !node.exactState ||
        typeof node.hints?.checked !== 'boolean' || !consistentToggle(node)) return
    count++
    if (!node.hints.checked) continue
    if (previous) return
    previous = node
  }
  if (count >= 2) return { peer: previous === target ? undefined : previous }
}

// One guard for both the ordinary tree/diff and the shorter local receipt.
// Observation identity is private evidence only, never an action grant.
export function trackLocalAction(source: ComputerObservation, index: number, input: ComputerOperation) {
  if (!source.nodes[index]?.exactState) return
  const target = source.nodes[index]!
  const intent = intention(input, target)
  if (!intent || !safeSource(source, target)) return
  const { field, expected } = intent
  const radio = target.role === 'AXRadioButton'
  const group = radio ? radioPeer(source.nodes, target) : undefined
  if (radio && !group) return
  const peer = group?.peer
  if (!publicTarget(source, index, peer)) return
  if (field === 'checked' && !consistentToggle(target)) return

  // The local shortcut deliberately excludes keyboard input, radio groups
  // and clears. They must keep the ordinary context and capability boundary.
  const compact = input.operation !== 'type_text' && !radio && expected !== ''
  function sameControl(node: ComputerNode) {
    if (field === 'checked') return sameToggle(target, node)
    const allowed = { ...target }
    if (node.selectedTextRange) {
      if (!consistentRange(node)) return false
      allowed.selectedTextRange = node.selectedTextRange
    }
    if (field === 'value') {
      allowed.value = node.value
      if (!target.value && node.value && target.hints?.placeholder) {
        const { placeholder: _, ...rest } = target.hints
        if (Object.keys(rest).length) allowed.hints = rest
        else delete allowed.hints
      }
    }
    return isDeepStrictEqual(allowed, node)
  }

  const state = (node: ComputerNode) => field === 'checked' ? node.hints?.checked :
    field === 'value' ? node.value : node.selectedTextRange
  let eligible = true
  let last: ComputerObservation | undefined
  function finish(data: ComputerObservation): LocalEvidence | undefined {
    if (!eligible || last !== data) return
    const row = publicTarget(data, index, peer)
    if (!row) return
    const current = state(row.node)
    const changed = !isDeepStrictEqual(state(target), current)
    const matches = isDeepStrictEqual(current, expected)
    const status = matches ? (changed ? 'matched' : 'already_matched') : (changed ? 'different' : 'unchanged')
    return {
      effect: { field, status },
      render: id => {
        if (!compact || status !== 'matched') return
        const text = `snapshotId=${id}; revision=${data.revision}; ref=<snapshotId>:e<index>; ${legend([row])}Local AX target only.\n${row.line.trimStart()}`
        if (text.length > 2048) return
        return { index, text, local: { ref: id + ':e' + index, field } }
      },
    }
  }
  return {
    // Only prepare the intermediate read for exact native controls. Web
    // documents require a full walk to establish their current identity.
    probeIndex: compact && !source.nodes.some(n => n.role === 'AXWebArea' || n.role === 'AXDocument') ? index : undefined,
    invalidate() { eligible = false },
    // list_windows can briefly see a popup before the AX walk returns.
    windows(windows: ComputerWindow[]) {
      if (!isDeepStrictEqual(source.windows, windows)) eligible = false
    },
    sample({ observation: data, pendingWeb }: ObservationSample) {
      if (!eligible) return
      eligible = !!data?.localGuard && data.revision > (last ?? source).revision && !pendingWeb && !data.truncated && !data.webShell &&
        data.processId === source.processId && data.scope === source.scope && data.windowId === source.windowId &&
        isDeepStrictEqual(data.windows, source.windows) && isDeepStrictEqual(data.bounds, source.bounds) &&
        data.nodes.length === source.nodes.length && data.nodes.every((node, i) => {
          if (i === index) return sameControl(node)
          if (peer && i === peer.index) return sameToggle(peer, node) && node.hints?.checked !== data.nodes[index]!.hints?.checked
          return isDeepStrictEqual(node, source.nodes[i])
        })
      last = data
    },
    finish,
  }
}

export interface LocalEvidence {
  effect: Exclude<ComputerActionEffect, { status: 'unobservable' }>
  render(id: string): { index: number; text: string; local: { ref: string; field: LocalEvidence['effect']['field'] } } | undefined
}
