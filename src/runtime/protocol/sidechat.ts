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
  | ({ kind: 'clear' } & SidechatTarget)

export type SidechatResult = SidechatRequest & SidechatReply

/** No provider wire data, reasoning or tool arguments travel to the panel. */
export type SidechatEvent =
  | (SidechatRequest & (
    | { kind: 'start' }
    | { kind: 'reset-text' }
    | { kind: 'delta'; text: string }
    | { kind: 'done'; reply: SidechatReply }
    | { kind: 'failed'; message: string }
  ))
  | (SidechatTarget & { kind: 'cleared'; reason: 'clear' | 'source' | 'session' })
