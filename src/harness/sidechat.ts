import { randomUUID } from 'node:crypto'
import { composeMessage, type SelectionQuote } from '../media/selectionQuotes.js'
import type { AgentLoop } from './loop.js'
import { requestModel } from './requestUsage.js'
import { inheritedUnits, selectSidechatContext, sidechatImages, type SidechatUnit } from './sidechatContext.js'
import { SidechatSourceChanged, type SidechatSnapshot } from './sidechatSnapshot.js'
import { sidechatDelta, syncMaterial, type SidechatProgress } from './sidechatSync.js'
import { SidechatTransport } from './sidechatTransport.js'
import type { ContextChatMessage, ModelRequest, SessionRecord } from './types.js'

type Parent = Pick<AgentLoop, 'sidechatSnapshot' | 'resolveSidechatModel' | 'getContextBudget' | 'readSidechatImage'>

export interface SidechatQuestion {
  text: string
  quotes?: readonly SelectionQuote[]
}

export interface SidechatOptions extends Pick<ModelRequest, 'onTextDelta' | 'onStreamEvent'> {
  signal?: AbortSignal
  onUsage?: Parameters<typeof requestModel>[2]
}

export interface SidechatReply {
  content: string
  trimmed: boolean
  toolNotice?: string
  stopReason?: string
}

function message(role: 'user' | 'assistant', content: string): ContextChatMessage {
  return { kind: 'message', message: { id: randomUUID(), role, content, createdAt: new Date().toISOString() } }
}

/** One temporary conversation. The parent is passed per request, not retained in fork state. */
export class SidechatBranch {
  readonly #transport: SidechatTransport
  #snapshot?: SidechatSnapshot
  #history: SidechatUnit[]
  #active?: AbortController
  #first = true
  #cursor?: string
  #staged?: { material: ContextChatMessage; through?: string }

  static async open(parent: Parent, projectRoot?: string, signal?: AbortSignal, target?: { sessionId: string; branchId: string }): Promise<SidechatBranch> {
    const snapshot = await parent.sidechatSnapshot(signal)
    signal?.throwIfAborted()
    if (target && target.sessionId !== snapshot.sessionId) throw new SidechatSourceChanged()
    return new SidechatBranch(snapshot, projectRoot, target?.branchId)
  }

  private constructor(snapshot: SidechatSnapshot, projectRoot?: string, branchId?: string) {
    this.#snapshot = snapshot
    this.#cursor = snapshot.lastRecordId
    this.#transport = new SidechatTransport(snapshot, projectRoot, branchId)
    const rule = message('user', '这是只读侧聊。只能依据已有材料回答当前问题，不继续执行主任务，不使用工具。材料不足时说明限制，建议转到主对话。')
    const boundary = message('user', '以上是继承的主对话历史。以下是独立的侧聊问答。')
    this.#history = [...inheritedUnits(snapshot.contextItems), [{ ...rule, pinned: true, responsesPolicy: true }],
      [{ ...boundary, pinned: true }]]
  }

  get id() { return this.#transport.id }
  get closed() { return this.#transport.closed }

  progress(log: readonly SessionRecord[], stage = false): SidechatProgress {
    if (this.#staged) return 'staged'
    if (!this.#snapshot) return 'disconnected'
    const delta = sidechatDelta(log, this.#snapshot.boundaryId, this.#cursor)
    if (!delta) return 'disconnected'
    if (!delta.entries.length) return 'current'
    if (!stage || this.#active) return 'available'
    this.#staged = { material: message('user', syncMaterial(delta)), through: delta.through }
    return 'staged'
  }

  cancel(): void { this.#active?.abort() }

  close(): void {
    this.cancel()
    this.#transport.close()
    this.#snapshot = undefined
    this.#staged = undefined
    this.#history = []
  }

  async ask(parent: Parent, question: SidechatQuestion, options: SidechatOptions = {}): Promise<SidechatReply> {
    const snapshot = this.#snapshot
    if (!snapshot || this.closed) throw new Error('侧聊已关闭。')
    if (this.#active) throw new Error('请等待本次侧聊回复或先停止。')
    if (!question.text.trim()) throw new Error('请输入侧聊问题。')
    const quotes = question.quotes ?? []
    const user = message('user', composeMessage(question.text, [], quotes))
    user.pinned = quotes.length > 0
    // The reference and the next question share a single budget/commit unit.
    const staged = this.#staged
    const input = staged ? [{ ...staged.material, pinned: user.pinned }, user] : [user]
    const active = new AbortController()
    this.#active = active
    const signal = options.signal ? AbortSignal.any([active.signal, options.signal]) : active.signal
    try {
      signal.throwIfAborted()
      const runtime = await parent.resolveSidechatModel(snapshot.source, signal)
      signal.throwIfAborted()
      const budget = parent.getContextBudget()
      const output = runtime.provider.resolveOutputTokens?.({ thinking: snapshot.thinking }) ?? 0
      const usable = Math.min(budget.usableContextWindow, budget.contextWindow - output)
      const { selected, trimmed } = selectSidechatContext(snapshot, [...this.#history, input], usable)
      const images = await sidechatImages(parent, runtime.provider, snapshot, selected, signal)
      signal.throwIfAborted()
      const rebuilt = trimmed || images.trimmed
      const { system, systemBlocks, responsesDeveloperMessages, thinking, effort, promptCacheRetention,
        hasDeferredTools, deferredAnnouncement, allDeferredToolNames, tools, source } = snapshot
      let streamed = ''
      const request = this.#transport.bind({
        system, systemBlocks, responsesDeveloperMessages, thinking, effort, promptCacheRetention,
        hasDeferredTools, deferredAnnouncement, allDeferredToolNames: new Set(allDeferredToolNames),
        cacheRuntime: snapshot.cacheTtl1h === undefined ? undefined : { resolvedTtl1h: snapshot.cacheTtl1h },
        tools: [...tools], contextItems: images.items, imageBytes: images.imageBytes,
        messages: images.items.flatMap(item => item.kind === 'message' ? [item.message] : []),
        model: source.model, turnId: randomUUID(), retry: { signal },
        responseSource: source.responseSource, thinkingSource: source.thinkingSource,
        onTextDelta: delta => {
          if (this.#active !== active) return
          streamed += delta
          options.onTextDelta?.(delta)
        },
        onStreamEvent: event => {
          if (this.#active !== active) return
          if (event.type === 'request_start') streamed = ''
          options.onStreamEvent?.(event)
        },
      }, rebuilt ? 0 : this.#first ? snapshot.stableInputCount : undefined)
      const { response } = await requestModel(runtime.provider, request, options.onUsage)
      signal.throwIfAborted()
      request.retry?.signal?.throwIfAborted()
      const result = { content: response.content || streamed, trimmed: rebuilt || snapshot.trimmed, stopReason: response.stopReason }
      // No tool runner, fabricated result or unpaired opaque replay. Keep only the visible UI text.
      if (response.toolCalls.length || response.stopReason === 'tool_use' || response.stopReason === 'tool_calls') {
        return { ...result, toolNotice: '这一步需要使用工具，请转到主对话继续。' }
      }
      if (!result.content.trim()) throw new Error('侧聊未收到有效回答，请重试。')
      const answer = message('assistant', result.content)
      const { reasoningContent, thinkingBlocks, thinkingSource, reasoningDetails, responseItems, responseSource } = response
      answer.message = { ...answer.message, model: source.model, completesStepWithoutTools: true,
        reasoningContent, thinkingBlocks, thinkingSource, reasoningDetails, responseItems, responseSource }
      // Commit the pair and its budget cut together. Cancellation/retry sees the last successful prefix.
      // Historical images omitted on the wire must not reappear inside a later cache prefix.
      this.#history = [...images.units.slice(0, -1), [...input, answer]]
      if (staged) {
        this.#cursor = staged.through
        this.#staged = undefined
      }
      this.#first = false
      return result
    } catch (error) {
      if (this.closed || error instanceof SidechatSourceChanged) this.close()
      throw error
    } finally {
      this.#active = undefined
    }
  }
}
