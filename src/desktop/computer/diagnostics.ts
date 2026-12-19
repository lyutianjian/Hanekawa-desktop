import { randomUUID } from 'node:crypto'
import type { ComputerObservation } from './nativeSchema.js'
import type { ComputerDiagnostics, ComputerRequest, ComputerResponse } from '../../runtime/protocol/computerHost.js'

/** Numeric timings and opaque identifiers only; never retain application content. */
export class ComputerTrace {
  readonly started = performance.now()
  readonly data: ComputerDiagnostics
  constructor(request: ComputerRequest) {
    this.data = { requestId: randomUUID(), sessionId: request.sessionId, operation: request.input.operation,
      ...('appId' in request.input ? { appId: request.input.appId } : {}), stages: {}, nativeRequests: 0, observations: 0,
      queueMs: 0, hostElapsedMs: 0 }
  }
  stage(name: string, elapsedMs: number): void {
    const old = this.data.stages[name] ?? { count: 0, elapsedMs: 0 }
    this.data.stages[name] = { count: old.count + 1, elapsedMs: Math.round((old.elapsedMs + elapsedMs) * 1000) / 1000 }
  }
  sample({ metrics, nodes }: ComputerObservation): void {
    if (!metrics) return
    const totals: NonNullable<ComputerDiagnostics['nativeSampling']> = this.data.nativeSampling ??= {
      count: 0, elapsedMs: 0, initialWindowsMs: 0, finalWindowsMs: 0, traversalMs: 0, visitedNodes: 0, emittedNodes: 0,
    }
    totals.count++
    totals.emittedNodes += nodes.length
    totals.visitedNodes += metrics.visitedNodes
    totals.elapsedMs += metrics.elapsedMs
    totals.initialWindowsMs += metrics.initialWindowsMs
    totals.finalWindowsMs += metrics.finalWindowsMs
    totals.traversalMs += metrics.traversalMs
    if (metrics.screenshotMs !== undefined) totals.screenshotMs = (totals.screenshotMs ?? 0) + metrics.screenshotMs
  }
  finish(response?: ComputerResponse, error?: { code?: string }): ComputerDiagnostics {
    this.data.hostElapsedMs = Math.round(performance.now() - this.started)
    if (response) {
      const result = response.envelope.data as Record<string, unknown> | undefined
      // Never mark a cancelled, revoked or failed receipt verified.
      if (response.envelope.ok && !result?.batch && (result?.action as { verified?: boolean } | undefined)?.verified === true)
        this.data.verified = true
      if (typeof result?.appId === 'string') this.data.appId = result.appId
      if (typeof result?.snapshotId === 'string') this.data.snapshotId = result.snapshotId
      if (typeof result?.text === 'string') this.data.textChars = result.text.length
      if (result?.mode === 'full' || result?.mode === 'diff' || result?.mode === 'find' || result?.mode === 'page' || result?.mode === 'content' || result?.mode === 'local') this.data.mode = result.mode
      this.data.imageBytes = (response.image?.bytes.length ?? 0) + (response.stepImages?.reduce((sum, image) => sum + image.bytes.length, 0) ?? 0)
      if (!response.envelope.ok) {
        const failure = response.envelope.error as { code?: string } | undefined
        if (failure?.code) this.data.errorCode = failure.code
      }
    }
    if (error?.code) this.data.errorCode = error.code
    return this.data
  }
}
