/** Electron-free contract. Bindings and snapshots belong to the calling chat. */
export const computerObservationScopes = ['window', 'application', 'web', 'focused', 'selection'] as const
export type ComputerObservationScope = typeof computerObservationScopes[number]

export function isNarrowScope(scope: ComputerObservationScope | undefined) {
  return scope === 'web' || scope === 'focused' || scope === 'selection'
}

export type ComputerWaitCondition =
  | { kind: 'element'; state: 'present' | 'absent'; role?: string; labelIncludes?: string; valueIncludes?: string }
  | ({ kind: 'window'; state: 'present' | 'absent' } & ({ windowId: string; titleIncludes?: never } | { titleIncludes: string; windowId?: never }))

export const pageCursorPattern = /^p[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const maxFindQuery = 200
export const findRolePattern = /^AX[A-Za-z0-9_]{1,98}$/
export function validFindQuery(value: string) {
  return value.length <= maxFindQuery && /[\p{L}\p{N}\p{P}\p{S}]/u.test(value)
    && !/[\p{Cs}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value)
}

export type ComputerSelectionType = 'text' | 'cursor_before' | 'cursor_after'
export const computerTextFields = ['title', 'description', 'value'] as const
export const maxTextSource = 1_048_576
export const maxTextPage = 4096
export type ComputerTextSelection = { start: number; length: number } | { text: string; prefix?: string; suffix?: string; selectionType?: ComputerSelectionType }

type ComputerWindowInput = { appId: string; snapshotId: string; foreground?: boolean; backgroundOnly?: boolean }

export type ComputerOperation =
  | { operation: 'status' }
  | { operation: 'list_apps'; includeLaunchable?: boolean }
  /** Background launch is enabled unless launchIfNeeded is false. */
  | { operation: 'bind'; app: string; windowId?: string; launchIfNeeded?: boolean }
  | { operation: 'launch'; app: string; windowId?: string; activate?: boolean; waitMs?: number; backgroundDrag?: boolean }
  | { operation: 'get_state'; appId: string; windowId?: string; disableDiffing?: boolean; rootRef?: string; scope?: ComputerObservationScope; includeScreenshot?: boolean }
  | { operation: 'read_content'; appId: string; scope?: ComputerObservationScope; rootRef?: string }
  | { operation: 'find'; appId: string; query?: string; role?: string; scope?: ComputerObservationScope; rootRef?: string }
  | { operation: 'wait_for'; appId: string; windowId?: string; condition: ComputerWaitCondition; waitMs: number; scope?: ComputerObservationScope }
  | { operation: 'read_page'; appId: string; snapshotId: string; cursor: string }
  | { operation: 'read_text'; appId: string; ref: string; field: typeof computerTextFields[number]; offset: number; length: number }
  | { operation: 'screenshot'; appId: string; windowId?: string }
  | { operation: 'click'; appId: string; ref: string }
  | { operation: 'focus'; appId: string; ref: string }
  | { operation: 'select_text'; appId: string; ref: string; selection: ComputerTextSelection }
  | { operation: 'set_value'; appId: string; ref: string; value: string; confirm?: boolean }
  | { operation: 'perform_action'; appId: string; ref: string; action: string }
  | (ComputerWindowInput & { operation: 'click_at'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number; durationMs?: number; holdKey?: string })
  | (ComputerWindowInput & { operation: 'drag'; fromX: number; fromY: number; toX: number; toY: number; durationMs?: number; holdKey?: string })
  | (ComputerWindowInput & { operation: 'move'; x?: number; y?: number; ref?: string })
  | (ComputerWindowInput & { operation: 'press_key'; key: string; ref?: string; durationMs?: number })
  | (ComputerWindowInput & { operation: 'type_text'; text: string; ref?: string })
  | (ComputerWindowInput & { operation: 'paste'; text: string; ref?: string; format?: 'text' | 'md' | 'html' })
  | (ComputerWindowInput & { operation: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; amount?: number; pages?: number; ref?: string; x?: number; y?: number })
  | { operation: 'batch'; appId: string; windowId?: string; snapshotId?: string; steps: ComputerBatchStep[] }
  | { operation: 'release'; appId: string }

export type ComputerBatchStep = Exclude<ComputerOperation, { operation: 'batch' | 'read_content' | 'find' | 'read_page' | 'read_text' | 'release' | 'launch' | 'bind' | 'status' | 'list_apps' }>

/** A post-action AX comparison, not a delivery acknowledgement or proof of business success. */
export type ComputerActionEffect =
  | { status: 'unobservable' }
  | { status: 'matched' | 'already_matched' | 'unchanged' | 'different'; field: 'value' | 'selection' | 'checked' }

export type ComputerDelivery = 'ax_semantic' | 'bg_post_to_pid' | 'bg_synthetic_focus' | 'bg_chromium' | 'fg_physical'

export const computerWindowInputOperations: ReadonlySet<string> = new Set(['click_at', 'drag', 'move', 'press_key', 'type_text', 'paste', 'scroll'])

export const computerObservationOperations: ReadonlySet<string> = new Set(['get_state', 'wait_for', 'screenshot'])

/** A batch contains literal refs, not variables bound to intermediate observations.
 * Both model validation and direct host callers must reject these plans up front. */
export function computerBatchSnapshotIssue(steps: readonly ComputerBatchStep[], snapshotId?: string) {
  let observed = false
  for (const [index, step] of steps.entries()) {
    const observation = computerObservationOperations.has(step.operation)
    const ref = 'ref' in step ? step.ref : 'rootRef' in step ? step.rootRef : undefined
    if (observed && (!observation || ref !== undefined)) {
      return { index, code: 'INVALID_INPUT', message: 'Observations replace the snapshot. Use a separate call for subsequent actions or rootRef.' }
    }
    for (const source of ['snapshotId' in step ? step.snapshotId : undefined, ref?.split(':')[0]]) {
      if (source === undefined) continue
      snapshotId ??= source
      if (source !== snapshotId) return { index, code: 'STALE_SNAPSHOT', message: 'Batch steps must use the same current snapshot.' }
    }
    observed ||= observation
  }
}

export interface ComputerAppTarget {
  name: string
  bundleId: string
  processId?: number
}

export interface ComputerAppCandidate extends ComputerAppTarget {
  isRunning: boolean
  bundleName?: string
  appPath?: string
}

export interface ComputerRequest {
  sessionId: string
  turnId?: string
  input: ComputerOperation
  timeoutMs: number
  signal?: AbortSignal
  /** In-process only. The host can revoke a single prompt without aborting the tool's entire turn. */
  approveApp?: (target: ComputerAppTarget, signal?: AbortSignal) => Promise<boolean>
  /** In-process tool calls defer AX diff publication until the result is recorded.
   * A standalone host consumer receives the complete envelope directly. */
  afterResultRecorded?: (acknowledge: () => void) => void
}
export interface ComputerDiagnostics {
  requestId: string; sessionId: string; operation: string; appId?: string; snapshotId?: string
  queueMs: number; hostElapsedMs: number; nativeRequests: number; observations: number
  stages: Record<string, { count: number; elapsedMs: number }>
  textChars?: number; imageBytes?: number; mode?: 'full' | 'diff' | 'find' | 'page' | 'content' | 'local'
  errorCode?: string; delivery?: ComputerDelivery; verified?: boolean
}
/** A capture's geometry belongs to that sample, not the last observation in
 * a batch. The attachment store, not the host, knows the eventual send size. */
export interface ComputerScreenshot {
  bytes: Buffer
  name: string
  sample: {
    windowId: string; revision: number; sampledAt: number
    boundsInPoints: { x: number; y: number; width: number; height: number }
    imageSizeInPixels: { width: number; height: number }
  }
}
export interface ComputerResponse {
  /** In-process only. Recheck before publishing standalone action evidence and around attachment I/O. */
  captureCurrent?: () => boolean
  diagnostics?: ComputerDiagnostics
  envelope: { ok: boolean; [key: string]: unknown }
  image?: ComputerScreenshot
  stepImages?: (ComputerScreenshot & { step: number })[]
}
export interface ComputerHost {
  run(request: ComputerRequest): Promise<ComputerResponse>
  hasApprovedBinding?(sessionId: string, appId: string): boolean
}
