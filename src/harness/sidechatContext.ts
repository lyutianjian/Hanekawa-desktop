import { estimateImageBlockBytes, resolveMaxImageBytes, resolveMaxRequestBodyBytes } from '../media/imageRequestLimits.js'
import { resolveImageTokenStrategy } from '../media/imageTokens.js'
import { countContextItemTokens, planContextItems, requestOverhead } from '../prompts/budget.js'
import { INSTRUCTIONS_MESSAGE_ID } from './contextBuilder.js'
import type { AgentLoop } from './loop.js'
import { requestContextReserveBytes, resolveMaxMediaItems } from './mediaStrip.js'
import type { SidechatSnapshot } from './sidechatSnapshot.js'
import type { ContextChatMessage, ModelContextItem, ModelProvider, RequestImageBytes } from './types.js'

/** A unit is indivisible: a side question and answer, or a parent reply with its tool wave. */
export type SidechatUnit = readonly ModelContextItem[]

export function inheritedUnits(items: readonly ModelContextItem[]): SidechatUnit[] {
  const groups: ModelContextItem[][] = []
  for (const item of items) {
    const last = groups.at(-1)
    const first = last?.[0]
    if (last && item.kind !== 'message' && (first?.kind !== 'message' || first.message.role === 'assistant')) {
      last.push(item)
    } else groups.push([item])
  }
  return groups
}

function representative(group: SidechatUnit): ContextChatMessage {
  const first = group[0]!
  if (first.kind !== 'message') {
    // A tool-only wave has no assistant text. Its full measured cost is supplied separately.
    return { kind: 'message', message: { id: 'tool-wave', content: '', role: 'assistant', createdAt: '' } }
  }
  return first.message.id === INSTRUCTIONS_MESSAGE_ID || first.message.id === 'meta:environment'
    ? { ...first, pinned: true } : first
}

export class SidechatBudgetError extends Error {
  constructor() { super('侧聊上下文容量不足，请缩短问题或引用，或从最新上下文新开侧聊。') }
}

export function selectSidechatContext(snapshot: SidechatSnapshot, units: SidechatUnit[], usableTokens: number) {
  const strategy = resolveImageTokenStrategy(snapshot.source.providerName)
  const overhead = requestOverhead({
    system: [snapshot.system, snapshot.deferredAnnouncement].filter(Boolean).join('\n\n'),
    tools: snapshot.tools.map(({ name, description, apiInputSchema }) => ({ name, description, inputSchema: apiInputSchema })),
  })
  const costs = units.map(group => group.reduce((sum, item) => sum + countContextItemTokens(item, strategy), 0))
  const representatives = units.map(representative)
  // Current question is mandatory only for this request; do not change its replay metadata.
  const last = representatives.length - 1
  representatives[last] = { ...representatives[last]!, pinned: true }
  // The loop's usable threshold already reserves output. Do not charge that reserve twice.
  const plan = planContextItems(representatives, { contextWindow: usableTokens, summaryOutputTokens: 0 },
    undefined, undefined, strategy, undefined, { overhead, costs })
  if (plan.overflowTokens > 0 || plan.availableTokens <= 0) {
    throw new SidechatBudgetError()
  }
  const kept = new Set(plan.items)
  const reads = new Set<string>()
  const selected = units.filter((group, index) => {
    if (!kept.has(representatives[index]!)) return false
    // A compact Read result cannot survive the full page it points to.
    const local = new Set<string>()
    for (const item of group) {
      if (item.kind !== 'tool_result' || item.tool !== 'Read') continue
      if (item.readAnchorId && !reads.has(item.readAnchorId) && !local.has(item.readAnchorId)) return false
      local.add(item.toolUseId)
    }
    for (const id of local) reads.add(id)
    return true
  })
  return { selected, trimmed: selected.length !== units.length }
}

/** A branch only has historical images. Omit unavailable/over-limit refs visibly, never load new paths. */
export async function sidechatImages(
  loop: Pick<AgentLoop, 'readSidechatImage'>, provider: ModelProvider, snapshot: SidechatSnapshot,
  units: SidechatUnit[], signal: AbortSignal,
) {
  const items = units.flat()
  const refsFor = (item: ModelContextItem) => item.kind === 'message' ? item.message.images
    : item.kind === 'tool_result' ? item.images : undefined
  const refs = items.flatMap(item => refsFor(item) ?? [])
  if (!refs.length) return { units, items, trimmed: false, imageBytes: undefined }
  const imageBytes = new Map<string, RequestImageBytes>()
  const maxBody = resolveMaxRequestBodyBytes(provider.maxRequestBodyBytes?.())
  const maxImage = resolveMaxImageBytes(provider.maxImageBytes?.())
  const maxCount = resolveMaxMediaItems(provider.maxImagesPerRequest?.())
  let remaining = maxBody - requestContextReserveBytes(maxBody)
    - Buffer.byteLength(JSON.stringify([snapshot.system, snapshot.tools, snapshot.deferredAnnouncement, items]))
  const retained = new Set<number>()
  for (let index = refs.length - 1; index >= 0 && retained.size < maxCount; index--) {
    const ref = refs[index]!
    if (ref.byteLength > maxImage || estimateImageBlockBytes(ref) > remaining) continue
    let image = imageBytes.get(ref.id)
    if (!image) {
      const loaded = await loop.readSidechatImage(ref)
      signal.throwIfAborted()
      if (!loaded?.ok || loaded.value.bytes.byteLength !== ref.byteLength || loaded.value.mimeType !== ref.mimeType) continue
      image = loaded.value
      imageBytes.set(ref.id, image)
    }
    retained.add(index)
    remaining -= estimateImageBlockBytes(ref)
  }
  if (retained.size === refs.length) return { units, items, trimmed: false, imageBytes }
  let index = 0
  const projected = units.map(group => group.map(item => {
    const refs = refsFor(item)
    if (!refs?.length || item.kind === 'tool_use') return item
    const images = refs.filter(() => retained.has(index++))
    if (images.length === refs.length) return item
    const original = item.kind === 'message' ? item.message : item
    const notice = '\n[部分历史图片不可用或超过请求限制，已省略。]'
    const content = original.content.endsWith(notice) ? original.content : original.content + notice
    return item.kind === 'message' ? { ...item, message: { ...item.message, images, content } }
      : { ...item, images, content, apiResultBlock: undefined }
  }))
  return { units: projected, items: projected.flat(), trimmed: true, imageBytes }
}
