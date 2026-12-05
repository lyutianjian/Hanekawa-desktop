/** Electron-free contract. Bindings and snapshots belong to the calling chat. */
export type ComputerObservationScope = 'window' | 'application'

export type ComputerWaitCondition =
  | { kind: 'element'; state: 'present' | 'absent'; role?: string; labelIncludes?: string; valueIncludes?: string }
  | ({ kind: 'window'; state: 'present' | 'absent' } & ({ windowId: string; titleIncludes?: never } | { titleIncludes: string; windowId?: never }))

export type ComputerSelectionType = 'text' | 'cursor_before' | 'cursor_after'
export type ComputerTextSelection = { start: number; length: number } | { text: string; prefix?: string; suffix?: string; selectionType?: ComputerSelectionType }

export type ComputerOperation =
  | { operation: 'status' }
  | { operation: 'list_apps'; includeLaunchable?: boolean }
  | { operation: 'bind'; app: string; windowId?: string; launchIfNeeded?: boolean }
  | { operation: 'launch'; app: string; windowId?: string; activate?: boolean; waitMs?: number }
  | { operation: 'get_state'; appId: string; windowId?: string; disableDiffing?: boolean; rootRef?: string; scope?: ComputerObservationScope; includeScreenshot?: boolean }
  | { operation: 'wait_for'; appId: string; windowId?: string; condition: ComputerWaitCondition; waitMs: number; scope?: ComputerObservationScope }
  | { operation: 'screenshot'; appId: string; windowId?: string }
  | { operation: 'click'; appId: string; ref: string }
  | { operation: 'focus'; appId: string; ref: string }
  | { operation: 'select_text'; appId: string; ref: string; selection: ComputerTextSelection }
  | { operation: 'set_value'; appId: string; ref: string; value: string; confirm?: boolean }
  | { operation: 'perform_action'; appId: string; ref: string; action: string }
  | { operation: 'click_at'; appId: string; snapshotId: string; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number; durationMs?: number; holdKey?: string }
  | { operation: 'drag'; appId: string; snapshotId: string; fromX: number; fromY: number; toX: number; toY: number; durationMs?: number; holdKey?: string }
  | { operation: 'press_key'; appId: string; snapshotId: string; key: string; ref?: string; durationMs?: number; foreground?: boolean; backgroundOnly?: boolean }
  | { operation: 'type_text'; appId: string; snapshotId: string; text: string; ref?: string; foreground?: boolean; backgroundOnly?: boolean }
  | { operation: 'paste'; appId: string; snapshotId: string; text: string; ref?: string; format?: 'text' | 'md' | 'html' }
  | { operation: 'scroll'; appId: string; snapshotId: string; direction: 'up' | 'down' | 'left' | 'right'; amount?: number; pages?: number; ref?: string; x?: number; y?: number }
  | { operation: 'batch'; appId: string; windowId?: string; snapshotId?: string; steps: ComputerBatchStep[] }
  | { operation: 'release'; appId: string }

export type ComputerBatchStep = Exclude<ComputerOperation, { operation: 'batch' | 'release' | 'launch' | 'bind' | 'status' | 'list_apps' }>

export interface ComputerAppTarget {
  name: string
  bundleId: string
  processId?: number
}

export interface ComputerRequest {
  sessionId: string
  turnId?: string
  input: ComputerOperation
  timeoutMs: number
  signal?: AbortSignal
  approveApp?: (target: ComputerAppTarget) => Promise<boolean>
}
export interface ComputerDiagnostics {
  requestId: string; sessionId: string; operation: string; appId?: string; snapshotId?: string
  queueMs: number; hostElapsedMs: number; nativeRequests: number; observations: number
  stages: Record<string, { count: number; elapsedMs: number }>
  textChars?: number; imageBytes?: number; mode?: 'full' | 'diff'
  errorCode?: string; delivery?: string; verified?: boolean
}
export interface ComputerResponse {
  diagnostics?: ComputerDiagnostics
  envelope: { ok: boolean; [key: string]: unknown }
  image?: { bytes: Buffer; name: string }
  stepImages?: { bytes: Buffer; name: string; step: number }[]
}
export interface ComputerHost {
  run(request: ComputerRequest): Promise<ComputerResponse>
}
