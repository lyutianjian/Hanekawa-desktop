import type { ReadFileState, ToolContext } from '../../harness/types.js'
import { isGlobalConfig } from '../configFileView.js'
import { redactApiKeyFields } from '../../config/apiKeys.js'

function lineStarts(text: string): Uint32Array {
  const starts: number[] = []
  for (let start = 0; start < text.length;) {
    starts.push(start)
    const newline = text.indexOf('\n', start)
    if (newline < 0) break
    start = newline + 1
  }
  return Uint32Array.from(starts)
}

interface IndexedView {
  text: string
  starts: Uint32Array
}

interface CacheEntry {
  masked?: string
  starts: Uint32Array
  bytes: number
  state: WeakRef<ReadFileState>
  config: boolean
  redact: ToolContext['redactToolOutput']
  revision?: number
}

export class LineIndexCache {
  private readonly entries = new Map<string, CacheEntry>()
  private bytes = 0

  constructor(private readonly budget = 8 * 1024 * 1024) {}

  get(file: string, state: ReadFileState, context: ToolContext): IndexedView {
    const config = isGlobalConfig(file)
    const redact = context.redactToolOutput
    const revision = context.redactionRevision?.()
    const previous = this.entries.get(file)
    if (previous) {
      this.entries.delete(file)
      this.bytes -= previous.bytes
    }

    // Retain only derived data. The raw text lives exclusively in fileState.
    const hit = previous?.state.deref() === state && previous.config === config &&
      previous.redact === redact && previous.revision === revision
    if (hit && (!redact || revision !== undefined)) {
      this.entries.set(file, previous)
      this.bytes += previous.bytes
      return { text: previous.masked ?? state.content, starts: previous.starts }
    }

    // Custom redactors without a revision can change in place.
    const raw = redact?.(state.content) ?? state.content
    const text = config ? redactApiKeyFields(raw) : raw
    const masked = text === state.content ? undefined : text
    const starts = hit && previous.masked === masked ? previous.starts : lineStarts(text)
    const bytes = starts.byteLength + (masked?.length ?? 0) * 2
    if (!bytes || bytes > this.budget) return { text, starts }
    for (const [key, oldest] of this.entries) {
      if (this.bytes + bytes <= this.budget) break
      this.entries.delete(key)
      this.bytes -= oldest.bytes
    }
    this.entries.set(file, { masked, starts, bytes, state: new WeakRef(state), config, redact, revision })
    this.bytes += bytes
    return { text, starts }
  }
}

// The session owns the map. Releasing it also releases its derived views.
const caches = new WeakMap<Map<string, ReadFileState>, LineIndexCache>()

export function indexedView(file: string, state: ReadFileState, context: ToolContext): IndexedView {
  const files = context.readFileState!
  let cache = caches.get(files)
  if (!cache) {
    cache = new LineIndexCache()
    caches.set(files, cache)
  }
  return cache.get(file, state, context)
}
