import { setTimeout as delay } from 'node:timers/promises'
import { ComputerError } from './errors.js'
import type { ComputerWaitCondition } from '../../runtime/protocol/computerHost.js'
import type { ComputerNode, ComputerObservation, ComputerWindow } from './nativeSchema.js'

export interface ObservationSample {
  observation?: ComputerObservation
  windows: ComputerWindow[]
  /** Poll-local evidence only; never part of the native wire or another wait. */
  pendingWeb?: WebReadiness['reason']
}
export type WaitStatus = 'settled' | 'matched' | 'timed_out' | 'unsupported'

// Loading is a document-root signal, not the size of the page, an
// animated descendant or a list of known browser bundle identifiers.
export function webState(data: ComputerObservation) {
  if (data.scope === 'application') return
  if (data.scopeIssue === 'no_web_area') return 'web_missing'
  if (data.webShell) return data.webShell
  let parentDepth: number | undefined, ready = false, busy = false
  for (const node of data.nodes) {
    if (parentDepth !== undefined && node.depth <= parentDepth) parentDepth = undefined
    if (node.role !== 'AXWebArea' || node.secure || node.hostedBy ||
        (node.windowId && node.windowId !== data.windowId)) continue
    if (node.hints?.busy) busy = true
    if (parentDepth !== undefined) continue
    parentDepth = node.depth
    if (!node.hints?.busy) ready = true
  }
  // A busy iframe must not delay access to its ready parent. It can
  // still hide matches, so this snapshot cannot establish absence.
  if (ready) return busy ? 'web_partial' : 'ready'
  if (busy) return 'web_busy'
}

export interface WebReadiness {
  status: 'ready' | 'timed_out' | 'pending'
  reason: Exclude<ReturnType<typeof webState>, 'ready' | undefined>
  resamples: number
}

// One optional budget for sleep AND AX traversal. Leave time for IPC,
// validation and publishing. If the helper itself hangs, kill that IPC
// instead of publishing an earlier, now invalid native revision.
export async function sampleWebReadiness(first: ComputerObservation, reason: WebReadiness['reason'],
  read: (budgetMs: number, signal: AbortSignal) => Promise<ComputerObservation>, remainingMs: () => number, signal: AbortSignal) {
  const end = performance.now() + 1500
  const budget = () => Math.min(Math.floor(end - performance.now()), remainingMs() - 750)
  const readiness: WebReadiness = { status: 'timed_out', reason, resamples: 0 }
  let data = first
  for (const pause of [80, 200]) {
    signal.throwIfAborted()
    if (budget() < pause + 300) break
    await delay(pause, undefined, { signal })
    signal.throwIfAborted()
    const resampleMs = budget()
    if (resampleMs < 300) break
    const watchdog = new AbortController()
    const timer = setTimeout(() => watchdog.abort(new ComputerError('ETIMEDOUT',
      'AX readiness IPC timed out. Bind again; the earlier snapshot has expired.')), resampleMs + 500)
    try {
      const active = AbortSignal.any([signal, watchdog.signal])
      data = await read(resampleMs, active)
      active.throwIfAborted()
    } finally { clearTimeout(timer) }
    readiness.resamples++
    if (data.truncated) { readiness.status = 'pending'; break }
    const state = webState(data)
    if (state === 'ready') { readiness.status = 'ready'; break }
    // If a WebArea disappears during navigation, do not treat the gap
    // between documents as evidence that loading completed.
    if (state) readiness.reason = state
    if (state === 'web_partial') { readiness.status = 'pending'; break }
  }
  return { data, readiness }
}

export function checkCondition(condition: ComputerWaitCondition, sample: ObservationSample): 'matched' | 'unsupported' | undefined {
  let present: boolean
  if (condition.kind === 'window') {
    present = sample.windows.some(window => condition.windowId !== undefined
      ? window.id === condition.windowId : window.title.includes(condition.titleIncludes))
  } else {
    if (!sample.observation || sample.observation.selectedText) return 'unsupported'
    if (sample.observation.scopeIssue) {
      if (sample.observation.scopeIssue === 'unavailable') return 'unsupported'
      return // A missing root isn't a tree; keep polling, even for absence.
    }
    let uncertain = sample.observation.truncated
    present = sample.observation.nodes.some(node => {
      if (condition.role !== undefined && node.role !== condition.role) return false
      // Never match across a clipped title and the description appended
      // after it. Unknown suffixes cannot prove absence, but a definite
      // mismatch on another field still rules out the whole node.
      const { title, description, value } = node.clipped ?? {}
      const label = condition.labelIncludes
      const labelMatches = label === undefined || (title
        ? node.label.slice(0, title.shown).includes(label) ||
          node.label.slice(title.shown ? title.shown + 1 : 0).includes(label)
        : node.label.includes(label))
      const valueMatches = condition.valueIncludes === undefined || node.value.includes(condition.valueIncludes)
      if (labelMatches && valueMatches) return true
      if ((labelMatches || title || description) && (valueMatches || value)) uncertain = true
      return false
    })
    if (condition.state === 'absent' && uncertain) return 'unsupported'
    // A pending shell cannot prove absence. Let the existing wait own
    // polling; do not start a second readiness loop inside it.
    if (condition.state === 'absent' && (sample.pendingWeb || sample.observation.webShell ||
        sample.observation.nodes.some(node => node.role === 'AXWebArea' && node.hints?.busy))) return
  }
  return present === (condition.state === 'present') ? 'matched' : undefined
}

/** One local polling budget; native reads also share the request's hard deadline. */
export async function pollObservation(read: () => Promise<ObservationSample>, check: (sample: ObservationSample) => Exclude<WaitStatus, 'timed_out'> | undefined,
  waitMs: number, signal: AbortSignal, busyBudgetMs?: number): Promise<{ sample: ObservationSample; wait: { status: WaitStatus; elapsedMs: number } }> {
  const start = performance.now()
  let end = start + waitMs
  signal.throwIfAborted()
  if (busyBudgetMs !== undefined) await delay(40, undefined, { signal })
  let pending: { processId: number; scope: ComputerObservation['scope']; windowId: string; reason: WebReadiness['reason'] } | undefined
  while (true) {
    let sample = await read()
    signal.throwIfAborted()
    // Both explicit waits and post-input settling must survive the gap
    // between documents. Never carry evidence over a window/owner change.
    const data = sample.observation
    if (data?.windowId && data.scope !== 'application') {
      const state = webState(data)
      if (state === 'ready' || pending?.scope !== data.scope || pending.windowId !== data.windowId || pending.processId !== data.processId) pending = undefined
      if (state && state !== 'ready') pending = { processId: data.processId, scope: data.scope, windowId: data.windowId, reason: state }
      if (pending) sample = { ...sample, pendingWeb: pending.reason }
    } else pending = undefined
    if (busyBudgetMs && isBusy(sample)) end = start + busyBudgetMs
    const status = check(sample)
    const elapsedMs = Math.round(performance.now() - start)
    if (status) return { sample, wait: { status, elapsedMs } }
    const remaining = end - performance.now()
    if (remaining <= 0) return { sample, wait: { status: 'timed_out', elapsedMs } }
    await delay(Math.min(busyBudgetMs === undefined ? 100 : 80, remaining), undefined, { signal })
    signal.throwIfAborted()
    if (performance.now() >= end) return { sample, wait: { status: 'timed_out', elapsedMs: Math.round(performance.now() - start) } }
  }
}

export function busyNode(node: ComputerNode) {
  return !!node.hints?.busy || (node.enabled && (
    (node.role === 'AXBusyIndicator' && node.value !== '0' && node.value !== 'false') ||
    (node.role === 'AXProgressIndicator' && (node.value === '' || Number(node.value) < 1))
  ))
}

function isBusy(sample: ObservationSample) {
  return !!sample.pendingWeb || !!sample.observation?.webShell || sample.observation?.nodes.some(busyNode)
}

export function stableObservation(): (sample: ObservationSample) => 'settled' | 'unsupported' | undefined {
  let previous: string | undefined
  let unchangedSince = 0
  return sample => {
    const data = sample.observation
    if (!data || data.scopeIssue || data.selectedText || data.truncated || data.nodes.some(n => n.clipped)) return 'unsupported'
    if (isBusy(sample)) { previous = undefined; return undefined }
    const current = JSON.stringify([data.scope, data.windowId, data.bounds, data.nodes])
    const now = performance.now()
    if (current !== previous) { previous = current; unchangedSince = now }
    return now - unchangedSince >= 200 ? 'settled' : undefined
  }
}
