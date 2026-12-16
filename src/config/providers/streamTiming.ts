import { MIN_STREAM_CHUNKS, MIN_STREAM_MS, MIN_STREAM_TOKENS } from '../../harness/streamSpeed.js'
import type { RequestUsageMeta } from '../../harness/types.js'

export class StreamTiming {
  private readonly startedAt = performance.now()
  private first?: number
  private last = 0
  private chunks = 0
  private apiTokens: number | undefined = 0
  private text = ''
  private readonly local: boolean

  constructor(model: string) {
    this.local = /(?:^|\/)(?:gpt-(?:4o|4\.1|4\.5|5|6)|o[134])(?:[.\-]|$)/i.test(model)
  }

  readonly output = (text: string, tokens?: number): void => {
    if (!text) return
    this.last = performance.now()
    this.chunks++
    if (this.first === undefined) {
      this.first = this.last
      return
    }
    if (this.local) this.text += text
    if (this.apiTokens !== undefined) {
      this.apiTokens = tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0
        ? this.apiTokens + tokens : undefined
    }
  }

  async finish(complete: boolean): Promise<RequestUsageMeta> {
    const meta: RequestUsageMeta = { durationMs: Math.round(performance.now() - this.startedAt) }
    if (this.first === undefined) return meta
    meta.firstTokenMs = Math.round(this.first - this.startedAt)
    const durationMs = this.last - this.first
    if (!complete || this.chunks < MIN_STREAM_CHUNKS || durationMs < MIN_STREAM_MS) return meta
    let tokens = this.apiTokens
    if (tokens === undefined) {
      if (!this.local) return meta
      // Timing runs during usage settlement and must never replace the provider result.
      try {
        const { countTokens } = await import('gpt-tokenizer/encoding/o200k_base')
        tokens = countTokens(this.text, { disallowedSpecial: new Set() })
      } catch (error) {
        console.warn('[hanekawa] Stream token counting failed:', error instanceof Error ? error.name : 'unknown error')
        return meta
      }
    }
    if (tokens >= MIN_STREAM_TOKENS) {
      meta.streamSpeed = {
        tokens,
        durationMs: Math.round(durationMs),
        chunks: this.chunks,
        source: this.apiTokens === undefined ? 'local' : 'api',
      }
    }
    return meta
  }
}
