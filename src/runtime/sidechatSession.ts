import { randomUUID } from 'node:crypto'
import type { AgentLoop } from '../harness/loop.js'
import { SidechatBranch, type SidechatQuestion } from '../harness/sidechat.js'
import { SidechatBudgetError } from '../harness/sidechatContext.js'
import type { SidechatProgress } from '../harness/sidechatSync.js'
import type { SessionRecord } from '../harness/types.js'
import type { SessionRecordLedger } from './recordLedger.js'
import { quoteLimit, snapshotQuote } from '../media/selectionQuotes.js'
import type { SidechatAction, SidechatEvent, SidechatResult, SidechatTarget } from './protocol/sidechat.js'

interface Fork {
  target: SidechatTarget
  lifetime: AbortSignal
  branch?: SidechatBranch
  progress?: SidechatProgress
  active?: { id: string; controller: AbortController }
  failed?: { id: string; question: SidechatQuestion }
}

/** Owned by the pane, not a queue entry or an additional foreground session. */
export class SidechatSession {
  private fork?: Fork
  private readonly listeners = new Set<(event: SidechatEvent) => void>()

  constructor(private readonly cwd: string, private readonly ledger: SessionRecordLedger) {}

  get active(): boolean {
    return this.fork?.active !== undefined
  }

  noteRecord(record: SessionRecord): void {
    const fork = this.fork
    if (!fork?.branch || fork.progress === 'oversized') return
    // Don't rescan a growing ledger for every tool result while the update
    // badge is up. A click re-reads the full committed window.
    if (record.type === 'compact_boundary' ||
        ((!fork.progress || fork.progress === 'current') && (record.type === 'message' || record.type === 'tool_result'))) {
      this.refresh()
    }
  }

  private refresh(stage = false): void {
    const fork = this.fork
    if (!fork?.branch) return
    const state = fork.branch.progress(this.ledger.list(), stage)
    if (state === (fork.progress ?? 'current')) return
    fork.progress = state
    this.emit({ ...fork.target, kind: 'progress', state })
  }

  subscribe(listener: (event: SidechatEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(event: SidechatEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  private readonly sourceChanged = () => this.release('source')

  release(reason: 'clear' | 'session' | 'source' = 'session'): void {
    const fork = this.fork
    if (!fork) return
    this.fork = undefined
    fork.lifetime.removeEventListener('abort', this.sourceChanged)
    fork.active?.controller.abort()
    fork.branch?.close()
    this.emit({ ...fork.target, kind: 'cleared', reason })
  }

  dispose(): void {
    this.release()
    this.listeners.clear()
  }

  async execute(loop: AgentLoop, action: SidechatAction): Promise<SidechatResult | void> {
    let fork = this.fork
    if (action.branchId !== fork?.target.branchId || (fork && action.sessionId !== fork.target.sessionId)) {
      throw new Error('侧聊已变化，请重新打开。')
    }
    if (action.kind === 'clear') return this.release('clear')
    if (action.kind === 'stop') {
      if (fork?.active?.id !== action.requestId) throw new Error('该侧聊请求已结束。')
      fork.active.controller.abort()
      return
    }
    if (fork?.active) throw new Error('请等待本次侧聊回复或先停止。')

    if (action.kind === 'sync') {
      if (fork?.progress !== 'oversized') this.refresh(true)
      return
    }
    if (action.kind === 'restart') {
      if (!fork?.branch || (fork.progress !== 'disconnected' && fork.progress !== 'oversized')) {
        throw new Error('当前侧聊无需重新分叉。')
      }
      const previous = fork.target
      fork.branch.close()
      fork.branch = fork.failed = fork.progress = undefined
      fork.target = { ...previous, branchId: randomUUID() }
      this.emit({ ...previous, kind: 'restarted', nextBranchId: fork.target.branchId })
      return
    }

    let question: SidechatQuestion
    if (action.kind === 'retry') {
      if (fork?.failed?.id !== action.requestId) throw new Error('这条侧聊已无法重试。')
      question = fork.failed.question
    } else {
      if (!action.text.trim()) throw new Error('请输入侧聊问题。')
      const quotes = action.quotes?.map(snapshotQuote) ?? []
      const limit = quoteLimit(quotes)
      if (limit) throw new Error(limit)
      if (quotes.some(q => q.source.kind !== 'file' && q.source.sessionId !== action.sessionId)) {
        throw new Error('引用不属于当前会话。')
      }
      question = { text: action.text, quotes }
    }
    // Allocate before snapshot I/O so even a cold open can be stopped or cleared.
    if (!fork) {
      fork = { target: { sessionId: action.sessionId, branchId: randomUUID() }, lifetime: loop.sidechatLifetime }
      this.fork = fork
      fork.lifetime.addEventListener('abort', this.sourceChanged, { once: true })
    }
    const controller = new AbortController()
    const { signal } = controller
    const request = { ...fork.target, requestId: randomUUID() }
    fork.active = { id: request.requestId, controller }
    fork.failed = undefined
    try {
      this.emit({ ...request, kind: 'start', ...(action.kind === 'retry' ? { retryOf: action.requestId } : {}) })
      if (!fork.branch) {
        const branch = await SidechatBranch.open(loop, this.cwd, signal, fork.target)
        if (signal.aborted) {
          branch.close()
          signal.throwIfAborted()
        }
        fork.branch = branch
        this.refresh()
        this.emit({ ...request, kind: 'inherited', at: new Date().toISOString() })
      }
      const reply = await fork.branch.ask(loop, question, {
        signal,
        // Capture the issuing runtime, not whichever session owns the pane at settlement.
        onUsage: (usage, model, meta) => loop.recordSidechatUsage(usage, model, meta),
        // A provider can still flush buffered chunks after cancellation.
        onTextDelta: text => {
          if (!signal.aborted) this.emit({ ...request, kind: 'delta', text })
        },
        onStreamEvent: event => {
          if (!signal.aborted && event.type === 'request_start') this.emit({ ...request, kind: 'reset-text' })
        },
      })
      signal.throwIfAborted()
      fork.active = undefined
      this.emit({ ...request, kind: 'done', reply })
      this.refresh()
      return { ...request, ...reply }
    } catch (error) {
      const stopped = signal.aborted
      const message = stopped ? '侧聊已停止。' : error instanceof Error ? error.message : '侧聊失败，请重试。'
      if (this.fork === fork) {
        fork.active = undefined
        fork.failed = { id: request.requestId, question }
        if (error instanceof SidechatBudgetError && fork.branch) {
          fork.progress = 'oversized'
          this.emit({ ...fork.target, kind: 'progress', state: fork.progress })
        }
        if (fork.branch?.closed) this.release('source')
        else this.emit(stopped ? { ...request, kind: 'stopped' } : { ...request, kind: 'failed', message })
      }
      throw new Error(message, { cause: error })
    }
  }
}
