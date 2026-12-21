import type { SessionClient } from '../../../runtime/protocol/client.js'
import type { SidechatEvent, SidechatRequest } from '../../../runtime/protocol/sidechat.js'
import { createTranscriptState, type TranscriptItem } from './transcript.js'
import type { WaitingInput } from './waiting.js'
import { composeMessage, quoteLimit, snapshotQuote, type SelectionQuote } from '../../../media/selectionQuotes.js'

export type SidechatClient = Pick<SessionClient, 'onSidechat' | 'sendSidechat' | 'clearSidechat'>

class SidechatTurn {
  readonly startedAt = Date.now()
  readonly user: TranscriptItem
  assistant?: TranscriptItem
  lastTextAt?: number
  status: 'running' | 'done' | 'failed' = 'running'
  notice?: TranscriptItem

  constructor(readonly request: SidechatRequest, question: string, quotes: SelectionQuote[]) {
    const turnId = request.requestId
    this.user = { id: 'question:' + turnId, turnId, kind: 'user', text: composeMessage(question, [], quotes),
      createdAt: new Date(this.startedAt).toISOString() }
  }

  get answer() { return this.assistant?.text ?? '' }

  stream(text: string): void {
    const id = this.request.requestId
    this.lastTextAt = text ? Date.now() : undefined
    this.assistant = text ? { id, turnId: id, kind: 'assistant', text, pending: true } : undefined
  }

  finish(status: 'done' | 'failed', notice: string, text = this.answer): void {
    this.status = status
    const id = this.request.requestId
    if (notice) this.notice = { id: 'notice:' + id, turnId: id, kind: status === 'failed' ? 'error' : 'notice', text: notice }
    this.assistant = text.trim() ? { id, turnId: id, kind: 'assistant', text, createdAt: new Date().toISOString() } : undefined
  }
}

/** One temporary conversation per live session. Events are authoritative: the
 * RPC may reject after a clear or even the next request starting. */
export class SidechatThread {
  readonly turns: SidechatTurn[] = []
  draft = ''
  quotes: SelectionQuote[] = []
  branchId?: string
  error?: string
  clearing = false
  private pending?: { question: string; quotes: SelectionQuote[]; started?: SidechatTurn }
  private readonly unsubscribe: () => void

  constructor(readonly sessionId: string, private readonly client: SidechatClient, private readonly changed: () => void) {
    this.unsubscribe = client.onSidechat(event => this.receive(event))
  }

  get last() { return this.turns.at(-1) }
  get starting() { return !!this.pending }
  get busy() { return this.starting || this.last?.status === 'running' }
  get occupied() { return !!(this.last || this.starting || this.draft || this.quotes.length) }

  transcript() {
    const last = this.last
    const running = last?.status === 'running'
    const activity: WaitingInput = {
      isStreaming: this.busy,
      startedAt: running ? last.startedAt : undefined,
      turnId: running ? last.request.requestId : undefined,
      activity: running && last.lastTextAt !== undefined
        ? { kind: 'responding', lastTextAt: last.lastTextAt } : { kind: 'requesting' },
    }
    const items: TranscriptItem[] = []
    for (const turn of this.turns) {
      items.push(turn.user)
      if (turn.assistant) items.push(turn.assistant)
      if (turn.notice) items.push(turn.notice)
    }
    const state = { ...createTranscriptState(), items }
    return { state, activity }
  }

  dispose(): void {
    this.unsubscribe()
    this.reset()
  }

  private reset(): void {
    this.resetBranch()
    this.draft = ''
    this.quotes = []
  }

  private resetBranch(): void {
    this.turns.length = 0
    this.branchId = undefined
    this.pending = this.error = undefined
    this.clearing = false
  }

  add(quote: SelectionQuote): void {
    try {
      const next = [...this.quotes, snapshotQuote(quote)]
      this.error = quoteLimit(next)
      if (!this.error) this.quotes = next
    } catch (error) {
      this.error = describe(error)
    }
    this.changed()
  }

  async send(): Promise<void> {
    if (this.busy || this.clearing || !this.draft.trim()) return
    const pending: NonNullable<typeof this.pending> = { question: this.draft, quotes: this.quotes }
    this.pending = pending
    this.error = undefined
    this.changed()
    try {
      await this.client.sendSidechat({ sessionId: this.sessionId, branchId: this.branchId,
        text: pending.question, quotes: pending.quotes })
    } catch (error) {
      if (this.pending === pending) {
        // No branch took ownership yet. Keep the draft.
        this.pending = undefined
        this.error = describe(error)
      } else if (pending.started?.status === 'running' && this.last === pending.started) {
        // A transport failure can end an RPC without a terminal event.
        pending.started.finish('failed', describe(error))
      } else return
      this.changed()
    }
  }

  async clear(): Promise<void> {
    if (this.clearing || this.starting) return
    const branchId = this.branchId
    if (!branchId) {
      this.reset()
      this.changed()
      return
    }
    this.clearing = true
    this.changed()
    try {
      await this.client.clearSidechat({ sessionId: this.sessionId, branchId })
    } catch (error) {
      if (this.branchId !== branchId) return
      this.clearing = false
      this.error = describe(error)
      this.changed()
    }
  }

  private receive(event: SidechatEvent): void {
    const last = this.last
    if (event.sessionId !== this.sessionId || (this.branchId && this.branchId !== event.branchId)) return
    if (event.kind === 'cleared') {
      if (!last) return
      if (event.reason === 'source') {
        this.resetBranch()
        this.error = '主对话或模型来源已变化，侧聊已重置。'
      } else this.reset()
    } else if (event.kind === 'start') {
      const pending = this.pending
      if (!pending) return
      this.pending = undefined
      this.draft = ''
      this.quotes = this.quotes.filter(q => !pending.quotes.includes(q))
      const { sessionId, branchId, requestId } = event
      this.branchId = branchId
      pending.started = new SidechatTurn({ sessionId, branchId, requestId }, pending.question, pending.quotes)
      this.turns.push(pending.started)
    } else {
      if (last?.status !== 'running' || last.request.requestId !== event.requestId) return
      switch (event.kind) {
        case 'reset-text': last.stream(''); break
        case 'delta': last.stream(last.answer + event.text); break
        case 'done':
          last.finish('done', [event.reply.trimmed && '已省略较早的对话。', event.reply.toolNotice,
            event.reply.stopReason === 'max_tokens' && '已达到输出长度上限。'].filter(Boolean).join(' '), event.reply.content)
          break
        case 'failed': last.finish('failed', event.message); break
      }
    }
    this.changed()
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : '侧聊操作失败，请重试。'
}
