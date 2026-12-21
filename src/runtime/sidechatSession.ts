import { randomUUID } from 'node:crypto'
import type { AgentLoop } from '../harness/loop.js'
import { SidechatBranch } from '../harness/sidechat.js'
import { quoteLimit, snapshotQuote } from '../media/selectionQuotes.js'
import type { SidechatAction, SidechatEvent, SidechatResult, SidechatTarget } from './protocol/sidechat.js'

interface Fork {
  target: SidechatTarget
  lifetime: AbortSignal
  branch?: SidechatBranch
  active?: AbortController
}

/** Owned by the pane, not a queue entry or an additional foreground session. */
export class SidechatSession {
  private fork?: Fork
  private readonly listeners = new Set<(event: SidechatEvent) => void>()

  constructor(private readonly cwd: string) {}

  get active(): boolean {
    return this.fork?.active !== undefined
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
    fork.active?.abort()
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
    if (fork?.active) throw new Error('请等待本次侧聊回复。')
    if (!action.text.trim()) throw new Error('请输入侧聊问题。')
    const quotes = action.quotes?.map(snapshotQuote) ?? []
    const limit = quoteLimit(quotes)
    if (limit) throw new Error(limit)
    if (quotes.some(q => q.source.kind !== 'file' && q.source.sessionId !== action.sessionId)) {
      throw new Error('引用不属于当前会话。')
    }
    // Clear can arrive while the first snapshot is still being built.
    if (!fork) {
      fork = { target: { sessionId: action.sessionId, branchId: randomUUID() }, lifetime: loop.sidechatLifetime }
      this.fork = fork
      fork.lifetime.addEventListener('abort', this.sourceChanged, { once: true })
    }
    const controller = new AbortController()
    const { signal } = controller
    const request = { ...fork.target, requestId: randomUUID() }
    fork.active = controller
    try {
      this.emit({ ...request, kind: 'start' })
      if (!fork.branch) {
        const branch = await SidechatBranch.open(loop, this.cwd, signal, fork.target)
        if (signal.aborted) {
          branch.close()
          signal.throwIfAborted()
        }
        fork.branch = branch
      }
      const reply = await fork.branch.ask(loop, { text: action.text, quotes }, {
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
      return { ...request, ...reply }
    } catch (error) {
      const stopped = signal.aborted
      const message = stopped ? '侧聊已停止。' : error instanceof Error ? error.message : '侧聊失败，请重试。'
      if (this.fork === fork) {
        fork.active = undefined
        if (fork.branch?.closed) this.release('source')
        else this.emit({ ...request, kind: 'failed', message })
      }
      throw new Error(message, { cause: error })
    }
  }
}
