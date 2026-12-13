import { setTimeout as delay } from 'node:timers/promises'
import type { ComputerWaitCondition } from '../../runtime/protocol/computerHost.js'
import type { ComputerObservation, ComputerWindow } from './nativeSchema.js'

export interface ObservationSample {
  observation?: ComputerObservation
  windows: ComputerWindow[]
}
export type WaitStatus = 'settled' | 'matched' | 'timed_out' | 'unsupported'

export function checkCondition(condition: ComputerWaitCondition, sample: ObservationSample): 'matched' | 'unsupported' | undefined {
  let present: boolean
  if (condition.kind === 'window') {
    present = sample.windows.some(window => condition.windowId !== undefined
      ? window.id === condition.windowId : window.title.includes(condition.titleIncludes))
  } else {
    if (!sample.observation) return 'unsupported'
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
  let sample = await read()
  while (true) {
    signal.throwIfAborted()
    if (busyBudgetMs && isBusy(sample)) end = start + busyBudgetMs
    const status = check(sample)
    const elapsedMs = Math.round(performance.now() - start)
    if (status) return { sample, wait: { status, elapsedMs } }
    const remaining = end - performance.now()
    if (remaining <= 0) return { sample, wait: { status: 'timed_out', elapsedMs } }
    await delay(Math.min(busyBudgetMs === undefined ? 100 : 80, remaining), undefined, { signal })
    signal.throwIfAborted()
    if (performance.now() >= end) return { sample, wait: { status: 'timed_out', elapsedMs: Math.round(performance.now() - start) } }
    sample = await read()
  }
}

function isBusy(sample: ObservationSample) {
  return sample.observation?.nodes.some(node => node.hints?.busy || (node.enabled && (
    (node.role === 'AXBusyIndicator' && node.value !== '0' && node.value !== 'false') ||
    (node.role === 'AXProgressIndicator' && (node.value === '' || Number(node.value) < 1))
  )))
}

export function stableObservation(): (sample: ObservationSample) => 'settled' | 'unsupported' | undefined {
  let previous: string | undefined
  let unchangedSince = 0
  return sample => {
    const data = sample.observation
    if (!data || data.truncated || data.nodes.some(n => n.clipped)) return 'unsupported'
    if (isBusy(sample)) { previous = undefined; return undefined }
    const current = JSON.stringify([data.scope, data.windowId, data.bounds, data.nodes])
    const now = performance.now()
    if (current !== previous) { previous = current; unchangedSince = now }
    return now - unchangedSince >= 200 ? 'settled' : undefined
  }
}
