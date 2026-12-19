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

/** An unknown result means clipped text could conceal a match. */
export function matchElement(condition: Extract<ComputerWaitCondition, { kind: 'element' }>, node: ComputerNode) {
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
  if ((labelMatches || title || description) && (valueMatches || value)) return undefined
  return false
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
      const match = matchElement(condition, node)
      if (match === undefined) uncertain = true
      return match
    })
    if (condition.state === 'absent' && uncertain) return 'unsupported'
    // Busy controls (including native lists) can hide a match too.
    // Presence still uses positive evidence, even on a loading surface.
    if (condition.state === 'absent' && isBusy(sample)) return
  }
  return present === (condition.state === 'present') ? 'matched' : undefined
}

interface PendingDocument {
  owner?: string
  parent: string
  slot: number
  siblings: number
  left?: string
  right?: string
}

// A window can have several top-level documents and each can host
// iframes. Never let a ready neighbour clear a missing loading document.
// Native identities may change after a gap. Accept a replacement only
// under the same parent with the same owner, sibling count and adjacent peers.
function trackDocuments(data: ComputerObservation, pending: Map<string, PendingDocument>) {
  const parents: ComputerNode[] = []
  const groups = new Map<string, ComputerNode[]>()
  const live = new Map<string, ComputerNode>()
  for (const node of data.nodes) {
    parents.length = node.depth
    const parent = parents.at(-1)
    parents.push(node)
    if (node.role !== 'AXWebArea' || node.secure || node.hostedBy ||
        (data.windowId && node.windowId && node.windowId !== data.windowId)) continue
    const owner = node.windowId ?? data.windowId
    const key = (owner ?? '') + ':' + (parent?.identity ?? 'root')
    let peers = groups.get(key)
    if (!peers) groups.set(key, peers = [])
    peers.push(node)
    live.set(node.identity, node)
  }
  const windows = new Set(data.windows.map(w => w.id))
  if (!data.truncated) for (const [id, old] of pending) {
    if (old.owner && !windows.has(old.owner)) { pending.delete(id); continue }
    const same = live.get(id)
    if (same) {
      if ((same.windowId ?? data.windowId) === old.owner && !same.hints?.busy) pending.delete(id)
      continue
    }
    const peers = groups.get(old.parent)
    if (old.owner && peers?.length === old.siblings && peers[old.slot - 1]?.identity === old.left &&
        peers[old.slot + 1]?.identity === old.right && !peers[old.slot]!.hints?.busy) pending.delete(id)
  }
  for (const [parent, peers] of groups) for (const [slot, node] of peers.entries()) {
    if (!node.hints?.busy || pending.has(node.identity)) continue
    // Bound retained evidence even if every traversal replaces every
    // frame. Overflow can't prove readiness for the rest of this poll.
    if (pending.size >= 2100) { pending.set('overflow', { parent: '', slot: 0, siblings: 0 }); return }
    pending.set(node.identity, { owner: node.windowId ?? data.windowId, parent, slot, siblings: peers.length,
      left: peers[slot - 1]?.identity, right: peers[slot + 1]?.identity })
  }
}

function documentTracker() {
  const documents = new Map<string, PendingDocument>()
  let owner: string | undefined, reason: WebReadiness['reason'] | undefined
  return (data?: ComputerObservation) => {
    const key = data && [data.processId, data.scope, data.windowId].join(':')
    if (owner !== key) { documents.clear(); reason = undefined; owner = key }
    if (!data) return
    const state = webState(data)
    if (documents.size || data.nodes.some(n => n.role === 'AXWebArea' && n.hints?.busy))
      trackDocuments(data, documents)
    if (state && state !== 'ready') reason = state
    if (documents.size) return reason ?? 'web_partial'
    if (state === 'ready' && !data.truncated) reason = undefined
    return reason
  }
}

interface PollClock {
  now(): number
  sleep(ms: number, signal: AbortSignal): Promise<void>
}
const quietIntervalMs = 200
const realTime: PollClock = {
  now: () => performance.now(),
  sleep: (ms, signal) => delay(ms, undefined, { signal }),
}

// Exact, poll-local equality. Never sample just the first few nodes, or
// mistake revision/timestamp churn for changes. Window-only waits have
// no AX data. An unrelated window's title isn't part of a narrow tree.
function observationKey({ observation, windows, pendingWeb }: ObservationSample) {
  if (!observation) return JSON.stringify(windows)
  const { revision: _, sampledAt: __, metrics: _metrics, probeReady: _probe, windows: catalogue, ...tree } = observation
  return JSON.stringify([pendingWeb, tree, observation.scope === 'application' ? catalogue :
    catalogue.filter(w => w.id === observation.windowId)])
}

/** One local polling budget; native reads also share the request's hard deadline. */
export async function pollObservation(read: () => Promise<ObservationSample>,
  check: (sample: ObservationSample, quietMs: number) => Exclude<WaitStatus, 'timed_out'> | undefined,
  waitMs: number, signal: AbortSignal, busyBudgetMs?: number, clock: PollClock = realTime,
  checkTarget?: (data: ComputerObservation) => Promise<boolean | undefined>):
  Promise<{ sample: ObservationSample; wait: { status: WaitStatus; elapsedMs: number } }> {
  const start = clock.now()
  let end = start + waitMs
  const action = busyBudgetMs !== undefined
  const result = (sample: ObservationSample, status: WaitStatus) =>
    ({ sample, wait: { status, elapsedMs: Math.round(clock.now() - start) } })
  signal.throwIfAborted()
  if (action) await clock.sleep(40, signal)
  signal.throwIfAborted()
  if (clock.now() >= end) throw new ComputerError('ETIMEDOUT', 'AX polling budget expired before the first observation.')
  let previous: string | undefined, unchangedSince = 0, repeats = 0
  const pendingDocument = documentTracker()
  while (true) {
    const requestedAt = clock.now()
    let sample = await read()
    signal.throwIfAborted()
    const pendingWeb = pendingDocument(sample.observation)
    if (pendingWeb) sample = { ...sample, pendingWeb }
    const busy = isBusy(sample)
    if (action && busy) end = start + busyBudgetMs
    const key = observationKey(sample)
    if (key !== previous) {
      previous = key
      unchangedSince = clock.now()
      repeats = 0
    } else repeats++
    // Count only time between the first reply and this request. A slow
    // final traversal cannot by itself manufacture 200ms of quiet.
    const quietMs = Math.max(0, requestedAt - unchangedSince)
    const status = check(sample, quietMs)
    signal.throwIfAborted()
    const now = clock.now()
    const remaining = end - now
    if (status && (status !== 'settled' || remaining >= 0)) return result(sample, status)
    if (remaining <= 0) return result(sample, 'timed_out')

    // Follow changes promptly. After two identical samples, aim for the
    // quiet boundary rather than a fourth IPC round. Back off only when
    // polls keep returning the same unanswered condition or busy state.
    let pause = repeats === 0 ? (action ? 80 : 100) : repeats === 1 ? 125 : 200
    if (action && !busy && repeats && quietMs < quietIntervalMs) {
      // This read's cost counts toward the *next* request's quiet
      // window, not evidence of stability in this reply.
      pause = Math.max(40, Math.ceil(quietIntervalMs - (now - unchangedSince)) + 2)
    }
    // Keep a last opportunity near the deadline even after backing off.
    // Don't spin at the edge or start another read after an oversleep.
    if (remaining >= 75) pause = Math.min(pause, remaining - 25)
    else if (remaining <= pause) pause = Math.ceil(remaining)
    await clock.sleep(pause, signal)
    signal.throwIfAborted()
    if (clock.now() >= end) return result(sample, 'timed_out')

    // Only the first post-action walk can arm a target check. It replaces
    // the middle traversal, never the final full sample or its equality test.
    if (sample.observation?.probeReady && checkTarget && !busy && end - unchangedSince > quietIntervalMs &&
        clock.now() - unchangedSince < quietIntervalMs) {
      const same = await checkTarget(sample.observation)
      signal.throwIfAborted()
      if (same) {
        const gap = quietIntervalMs + 2 - (clock.now() - unchangedSince)
        if (gap > 0) await clock.sleep(gap, signal)
        signal.throwIfAborted()
      } else if (same === false) previous = undefined
      // Even if the probe ran late, only a fresh walk can publish refs.
    }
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

export function stableObservation(sample: ObservationSample, quietMs: number) {
  const data = sample.observation
  if (!data || data.scopeIssue || data.selectedText || data.truncated || data.nodes.some(n => n.clipped))
    return 'unsupported'
  if (!isBusy(sample) && quietMs >= quietIntervalMs) return 'settled'
}
