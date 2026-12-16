import { getRecordsAfterLastCompact } from './requestPrep.js'
import { toolToAPISchema } from './toolApiSchema.js'
import type { ModelContextItem, ModelRequest, SessionRecord, ToolDeclaration } from './types.js'

export class SidechatSourceChanged extends Error {
  constructor() { super('主会话来源已改变，请重新开启侧聊。') }
}

export interface SidechatSource {
  /** Opaque, loop-local identity. Even matching model names cannot cross a runtime rebuild. */
  readonly runtimeId: string
  readonly providerName: string
  readonly modelKey?: string
  readonly model: string
  readonly responseSource?: string
  readonly thinkingSource?: string
}

type StableRequest = Pick<ModelRequest, 'system' | 'systemBlocks' | 'responsesDeveloperMessages'
  | 'thinking' | 'effort' | 'promptCacheRetention' | 'hasDeferredTools' | 'deferredAnnouncement'>

export interface SidechatSnapshot extends Readonly<StableRequest> {
  readonly sessionId: string
  readonly source: SidechatSource
  readonly generation: number
  readonly state: 'pending' | 'confirmed' | 'rebuilt'
  readonly boundaryId?: string
  /** In physical log order, even when parallel results are projected in call order. */
  readonly lastRecordId?: string
  readonly requestRecordId?: string
  /** Appended answers are context, not part of the parent's input prefix. */
  readonly stableInputCount: number
  readonly cacheTtl1h?: boolean
  readonly contextItems: readonly ModelContextItem[]
  readonly tools: readonly ToolDeclaration[]
  readonly allDeferredToolNames: readonly string[]
  readonly trimmed: boolean
}

/** Never copy a request by spreading it: it owns credentials via closures, mutable caches and live tools. */
export function stableRequest(request: StableRequest & Pick<ModelRequest, 'contextItems' | 'tools' | 'allDeferredToolNames'>) {
  const { system, systemBlocks, responsesDeveloperMessages, thinking, effort, promptCacheRetention,
    hasDeferredTools, deferredAnnouncement } = request
  const tools = request.tools?.map(tool => {
    const { name, description, isMcp, shouldDefer, alwaysLoad } = tool
    return { name, description, isMcp, shouldDefer, alwaysLoad, apiInputSchema: toolToAPISchema(tool) }
  }) ?? []
  return {
    ...structuredClone({ system, systemBlocks, responsesDeveloperMessages, thinking, effort, promptCacheRetention,
      hasDeferredTools, deferredAnnouncement, tools, allDeferredToolNames: [...request.allDeferredToolNames ?? []] }),
    // History fragments are immutable in the loop. Detach them only when a fork is actually requested.
    contextItems: request.contextItems?.filter(item => item.kind !== 'message' || !item.message.transient) ?? [],
  }
}

export function detachedSnapshot(data: SidechatSnapshot): SidechatSnapshot {
  const copy = structuredClone(data)
  const freeze = (value: unknown): void => {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value)
      for (const child of Object.values(value)) freeze(child)
    }
  }
  freeze(copy)
  return copy
}

function visible(record: SessionRecord, responses: boolean): boolean {
  switch (record.type) {
    case 'message': return !record.transient
    case 'responses_context': return responses
    case 'compact_boundary': case 'tool_use': case 'tool_result': case 'tool_use_summary':
    case 'memory_update': case 'coordination_update': case 'at_mention_context': case 'session_reference_context':
      return true
    default: return false
  }
}

/** Resolve the physical high-water mark of the prepared (possibly reordered) input. */
export function requestPosition(prepared: SessionRecord[], log: SessionRecord[], responses: boolean) {
  const boundaryId = prepared.find(record => record.type === 'compact_boundary')?.id
  const ids = new Set<string>()
  for (const record of prepared) {
    if (visible(record, responses)) ids.add(record.id)
  }
  let requestRecordId: string | undefined
  for (let i = log.length - 1; i >= 0; i--) {
    const record = log[i]!
    if (!visible(record, responses)) continue
    if (ids.has(record.id)) requestRecordId ??= record.id
    // A correction inserted before an already-prepared context update is
    // neither in the prefix nor in its suffix. Force a fresh projection.
    else if (requestRecordId) return { boundaryId, requestRecordId: undefined }
    if (record.type === 'compact_boundary') break
  }
  return { boundaryId, requestRecordId }
}

/** Old writers placed unmarked partial assistant text immediately before
 * the interruption marker. Restrict recovery to that same-turn adjacency;
 * never remove unrelated legacy assistant history or a recorded final step. */
function interruptedAssistantIds(records: readonly SessionRecord[]): Set<string> {
  const ids = new Set<string>()
  for (const [index, record] of records.entries()) {
    if (record.type === 'message' && record.role === 'assistant' && record.interruptedStream) {
      ids.add(record.id)
    } else if (record.type === 'turn_interruption') {
      const previous = records[index - 1]
      if (previous?.type === 'message' && previous.role === 'assistant'
          && previous.turnId === record.turnId && previous.completesStepWithoutTools === undefined
          && previous.toolCallIds === undefined && !previous.modelOrder) {
        ids.add(previous.id)
      }
    }
  }
  return ids
}

/**
 * Filter before request prep can synthesize lost results. A serial tool wave
 * may not even have logged the next use yet: the response is the authority
 * for expected IDs. Do not discard newer human instructions after an abort.
 */
export function sidechatWindow(log: readonly SessionRecord[], responses: boolean) {
  const active = getRecordsAfterLastCompact(log)
  const interrupted = interruptedAssistantIds(active)
  const records = active.filter(record => visible(record, responses) && !interrupted.has(record.id))
  const excluded = new Set<SessionRecord>()
  let group: SessionRecord[] = []
  let expected: readonly string[] | undefined
  const calls = new Set<string>()
  const results = new Set<string>()
  let parallel = false
  const finish = () => {
    const first = group[0]
    const unstarted = first?.type === 'message' && first.completesStepWithoutTools === false && !calls.size
    const incomplete = expected
      ? expected.length !== calls.size || expected.some(id => !calls.has(id))
      : parallel && calls.size < 2 // Older logs tag only multi-call responses.
    if (unstarted || incomplete || calls.size !== results.size) {
      for (const record of group) excluded.add(record)
    }
    group = []
    expected = undefined
    parallel = false
    calls.clear()
    results.clear()
  }
  for (const record of records) {
    if (record.type === 'message' && !record.modelOrder) {
      finish()
      if (record.role === 'assistant' && !record.completesStepWithoutTools) {
        group.push(record)
        expected = record.toolCallIds
      }
    } else if (record.type === 'tool_use') {
      group.push(record)
      parallel ||= !!record.modelOrder
      calls.add(record.id)
    } else if (record.type === 'tool_result') {
      const lost = !record.ok && record.id.startsWith(record.toolUseId + '-lost-result')
        && record.content === '[Tool result was lost in transport.]'
      if (lost || !calls.has(record.toolUseId) || results.has(record.toolUseId)) excluded.add(record)
      else {
        group.push(record)
        results.add(record.toolUseId)
      }
    } else if (group.length) {
      // Updates interleaved with an unfinished wave cannot move the cursor past it.
      group.push(record)
    }
  }
  finish()
  const firstGap = records.findIndex(record => excluded.has(record))
  return {
    records: records.filter(record => !excluded.has(record)),
    boundaryId: records[0]?.type === 'compact_boundary' ? records[0].id : undefined,
    firstGap,
    interrupted,
  }
}

/** A moved boundary, ambiguous cursor or a late Responses policy needs a full projection. */
export function sidechatCursor(window: ReturnType<typeof sidechatWindow>, view?: SidechatSnapshot): number {
  if (!view?.requestRecordId || view.boundaryId !== window.boundaryId) return -1
  // A recent main send may legitimately replay its own stopped text. Rebuild
  // rather than inheriting that prefix or counting it as cacheable side input.
  if (window.interrupted.size && view.contextItems.some(item =>
    item.kind === 'message' && window.interrupted.has(item.message.id))) return -1
  const cursor = window.records.findIndex(record => record.id === view.requestRecordId)
  if (cursor < 0 || (window.firstGap >= 0 && cursor >= window.firstGap)) return -1
  for (let i = cursor + 1; i < window.records.length; i++) {
    const record = window.records[i]!
    if (record.id === view.requestRecordId || record.type === 'responses_context') return -1
  }
  return cursor
}
