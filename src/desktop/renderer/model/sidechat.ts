import type { SessionClient } from '../../../runtime/protocol/client.js'
import type { SidechatEvent, SidechatRequest } from '../../../runtime/protocol/sidechat.js'
import { quoteLimit, snapshotQuote, type SelectionQuote } from '../../../media/selectionQuotes.js'

export type SidechatClient = Pick<SessionClient, 'onSidechat' | 'sendSidechat' | 'retrySidechat' | 'stopSidechat' | 'clearSidechat' | 'syncSidechat'>

export interface SidechatTurn {
  request: SidechatRequest
  question: string
  quotes: SelectionQuote[]
  answer: string
  status: 'running' | 'done' | 'failed' | 'stopped'
  notice?: string
}

/** One temporary conversation per live session. Events are authoritative: the
 * RPC may reject after a stop, a clear, or even the next request starting. */
export class SidechatThread {
  readonly turns: SidechatTurn[] = []
  draft = ''
  quotes: SelectionQuote[] = []
  inherited?: string
  branchId?: string
  progress: Extract<SidechatEvent, { kind: 'progress' }>['state'] = 'current'
  syncing = false
  error?: string
  clearing = false
  stopping = false
  private pending?: { question: string; quotes: SelectionQuote[]; retry?: SidechatTurn; started?: SidechatTurn }
  private readonly unsubscribe: () => void

  constructor(readonly sessionId: string, private readonly client: SidechatClient, private readonly changed: () => void) {
    this.unsubscribe = client.onSidechat(event => this.receive(event))
  }

  get last() { return this.turns.at(-1) }
  get starting() { return !!this.pending }
  get busy() { return this.starting || this.last?.status === 'running' }
  get occupied() { return !!(this.last || this.starting || this.draft || this.quotes.length) }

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
    this.progress = 'current'
    this.syncing = false
    this.pending = this.inherited = this.error = undefined
    this.clearing = this.stopping = false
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

  async sync(): Promise<void> {
    const branchId = this.branchId
    if (!branchId || this.syncing || this.busy || this.clearing) return
    if (this.progress === 'staged' || this.progress === 'current') return
    this.syncing = true
    this.error = undefined
    this.changed()
    try {
      await this.client.syncSidechat({ sessionId: this.sessionId, branchId },
        this.progress === 'available' ? 'sync' : 'restart')
    } catch (error) {
      if (this.branchId === branchId) this.error = describe(error)
    } finally {
      if (this.branchId === branchId) {
        this.syncing = false
        this.changed()
      }
    }
  }

  async send(retry = false): Promise<void> {
    if (this.busy || this.clearing || this.syncing) return
    const previous = retry ? this.last : undefined
    if (retry && previous?.status !== 'failed' && previous?.status !== 'stopped') return
    if (previous && previous.request.branchId !== this.branchId) return
    const question = previous?.question ?? this.draft
    if (!question.trim()) return
    const pending: NonNullable<typeof this.pending> = { question, quotes: previous?.quotes ?? this.quotes, retry: previous }
    this.pending = pending
    this.error = undefined
    this.changed()
    try {
      if (previous) await this.client.retrySidechat(previous.request)
      else await this.client.sendSidechat({ sessionId: this.sessionId, branchId: this.branchId,
        text: question, quotes: pending.quotes })
    } catch (error) {
      if (this.pending === pending) {
        // No branch took ownership yet. Keep the draft.
        this.pending = undefined
        this.error = describe(error)
      } else if (pending.started?.status === 'running' && this.last === pending.started) {
        // A transport failure can end an RPC without a terminal event.
        pending.started.status = 'failed'
        pending.started.notice = describe(error)
        this.stopping = false
      } else return
      this.changed()
    }
  }

  async control(kind: 'clear' | 'stop'): Promise<void> {
    if (this.clearing || this.starting || this.syncing) return
    const last = this.last
    if (!last) {
      if (kind === 'clear') { this.reset(); this.changed() }
      return
    }
    if (kind === 'stop') {
      if (last.status !== 'running' || this.stopping) return
      this.stopping = true
    } else this.clearing = true
    this.changed()
    try {
      if (kind === 'stop') await this.client.stopSidechat(last.request)
      else await this.client.clearSidechat({ sessionId: this.sessionId, branchId: this.branchId! })
    } catch (error) {
      if (this.last !== last || (kind === 'stop' && last.status !== 'running')) return
      if (kind === 'stop') this.stopping = false
      else this.clearing = false
      this.error = describe(error)
      this.changed()
    }
  }

  private receive(event: SidechatEvent): void {
    const last = this.last
    if (event.sessionId !== this.sessionId || (this.branchId && this.branchId !== event.branchId)) return
    if (event.kind === 'progress') {
      if (!this.branchId) return
      this.progress = event.state
    } else if (event.kind === 'restarted') {
      if (!this.branchId) return
      if (this.progress === 'oversized' && last?.status === 'failed' && !this.draft && !this.quotes.length) {
        this.draft = last.question
        this.quotes = [...last.quotes]
      }
      this.branchId = event.nextBranchId
      this.progress = 'current'
      this.syncing = false
      this.inherited = undefined
    } else if (event.kind === 'cleared') {
      if (!last) return
      if (event.reason === 'source') {
        this.resetBranch()
        this.error = '主对话或模型来源已变化，侧聊已重置。'
      } else this.reset()
    } else if (event.kind === 'start') {
      const pending = this.pending
      if (!pending || pending.retry?.request.requestId !== event.retryOf) return
      this.pending = undefined
      if (pending.retry) this.turns.pop()
      else {
        this.draft = ''
        this.quotes = this.quotes.filter(q => !pending.quotes.includes(q))
      }
      const { sessionId, branchId, requestId } = event
      this.branchId = branchId
      pending.started = { request: { sessionId, branchId, requestId }, question: pending.question,
        quotes: pending.quotes, answer: '', status: 'running' }
      this.turns.push(pending.started)
    } else {
      if (last?.status !== 'running' || last.request.requestId !== event.requestId) return
      switch (event.kind) {
        case 'inherited': this.inherited = event.at; break
        case 'reset-text': last.answer = ''; break
        case 'delta': last.answer += event.text; break
        case 'done':
          last.status = 'done'
          last.answer = event.reply.content
          last.notice = [event.reply.trimmed && '上下文已裁剪，请求前缀有变化。', event.reply.toolNotice,
            event.reply.stopReason === 'max_tokens' && '已达到输出长度上限。'].filter(Boolean).join(' ')
          break
        case 'stopped': last.status = 'stopped'; last.notice = '已停止'; break
        case 'failed': last.status = 'failed'; last.notice = event.message; break
      }
      if (last.status !== 'running') this.stopping = false
    }
    this.changed()
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : '侧聊操作失败，请重试。'
}
