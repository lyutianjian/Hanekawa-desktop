import type { SidechatProgress } from '../../harness/sidechatSync.js'
import type { SelectionQuote } from '../../media/selectionQuotes.js'
import type { SidechatReply } from '../../harness/sidechat.js'

export interface SidechatTarget {
  sessionId: string
  branchId: string
}

export interface SidechatRequest extends SidechatTarget {
  requestId: string
}

export type SidechatAction =
  | { kind: 'send'; sessionId: string; branchId?: string; text: string; quotes?: SelectionQuote[] }
  | ({ kind: 'retry' } & SidechatRequest)
  | ({ kind: 'stop' } & SidechatRequest)
  | ({ kind: 'sync' } & SidechatTarget)
  | ({ kind: 'restart' } & SidechatTarget)
  | ({ kind: 'clear' } & SidechatTarget)

export type SidechatResult = SidechatRequest & SidechatReply

/** No provider wire data, reasoning or tool arguments travel to the panel. */
export type SidechatEvent =
  | (SidechatRequest & (
    | { kind: 'start'; retryOf?: string }
    | { kind: 'inherited'; at: string }
    | { kind: 'reset-text' }
    | { kind: 'delta'; text: string }
    | { kind: 'done'; reply: SidechatReply }
    | { kind: 'stopped' }
    | { kind: 'failed'; message: string }
  ))
  | (SidechatTarget & { kind: 'progress'; state: SidechatProgress })
  | (SidechatTarget & { kind: 'restarted'; nextBranchId: string })
  | (SidechatTarget & { kind: 'cleared'; reason: 'clear' | 'source' | 'session' })
