import path from 'node:path'
import { z } from 'zod/v3'
import { hasCompletePricing } from '../harness/usage.js'
import { readJsonFile, writeJsonFile } from '../utils/json.js'
import { getGlobalHanekawaDir } from '../utils/paths.js'
import type { ModelConfig } from './service.js'

const rate = z.number().finite().nonnegative()
const cost = z.object({
  input: rate, output: rate, cache_read: rate.optional(), cache_write: rate.optional(),
})
const entry = z.object({ provider: z.string(), id: z.string(), cost })
const stateSchema = z.object({
  auto: z.boolean().default(true),
  syncedAt: z.number().optional(),
  entries: z.array(entry).default([]),
  sources: z.record(z.string()).default({}),
})
type State = z.infer<typeof stateSchema>
type Entry = z.infer<typeof entry>
type Model = Pick<ModelConfig, 'model' | 'endpoint' | 'pricing' | 'pricingSource'>

function normalized(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1).split(':')[0]!.trim().toLowerCase().replaceAll('@', '-').replace(/\[1m\]$/, '').trim()
}

const remoteModel = z.object({
  status: z.string().optional(),
  modalities: z.object({ output: z.array(z.string()) }).optional(),
  cost,
})

export function parsePriceCatalog(data: unknown): Entry[] {
  const entries: Entry[] = []
  for (const [provider, raw] of Object.entries(z.record(z.unknown()).parse(data))) {
    const group = z.object({ models: z.record(z.unknown()) }).safeParse(raw)
    if (!group.success) continue
    for (const [id, record] of Object.entries(group.data.models)) {
      const model = remoteModel.safeParse(record)
      if (!model.success || model.data.status === 'deprecated') continue
      const outputs = model.data.modalities?.output
      if (outputs && (outputs.length !== 1 || outputs[0] !== 'text')) continue
      if (!normalized(id) || /embedding|realtime|transcribe|moderation|tts|audio|image|video/i.test(id)) continue
      entries.push({ provider, id, cost: model.data.cost })
    }
  }
  if (!entries.length) throw new Error('models.dev 未返回有效的文本模型价格')
  return entries
}

const families: Record<string, string> = {
  gpt: 'openai', o1: 'openai', o3: 'openai', o4: 'openai', claude: 'anthropic', gemini: 'google',
  deepseek: 'deepseek', grok: 'xai', kimi: 'moonshotai', glm: 'zai', qwen: 'alibaba',
  mimo: 'xiaomi', minimax: 'minimax-cn', longcat: 'longcat',
}

function sourceId(item: Entry): string {
  return item.provider + '/' + item.id
}

function automaticSource(model: Model, candidates: Entry[]): Entry | undefined {
  const id = normalized(model.model)
  const family = id.split('-')[0]!
  const original = families[family]
  const endpoint = model.endpoint?.trim().toLowerCase()
  const exact = candidates.filter(item => item.id.toLowerCase() === model.model.trim().toLowerCase())
  const pool = exact.length ? exact : candidates.filter(item => item.id.toLowerCase() === id)
  return pool.find(item => item.provider === endpoint)
    ?? pool.find(item => item.provider === original)
    ?? (pool.length === 1 ? pool[0] : undefined)
}

async function download(): Promise<unknown> {
  const response = await fetch('https://models.dev/api.json', { signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error('models.dev HTTP ' + response.status)
  return response.json()
}

export class ModelPrices {
  private state = stateSchema.parse({})
  private index = new Map<string, Entry[]>()
  private error?: string
  private pending?: Promise<void>

  constructor(private readonly file: string, private readonly fetchCatalog = download) {}

  private install(state: State): void {
    this.state = state
    this.index.clear()
    for (const item of state.entries) {
      const id = normalized(item.id)
      const matches = this.index.get(id) ?? []
      matches.push(item)
      this.index.set(id, matches)
    }
  }

  async load(): Promise<void> {
    this.install(stateSchema.parse(await readJsonFile(this.file, {})))
  }

  private async save(state: State): Promise<void> {
    await writeJsonFile(this.file, state)
    this.install(state)
  }

  sync(force = false): Promise<void> {
    if (this.pending) return this.pending
    if (!force && (!this.state.auto || Date.now() - (this.state.syncedAt ?? 0) < 6 * 3600_000)) return Promise.resolve()
    this.pending = this.update().finally(() => { this.pending = undefined })
    return this.pending
  }

  private async update(): Promise<void> {
    try {
      const entries = parsePriceCatalog(await this.fetchCatalog())
      await this.save({ ...this.state, entries, syncedAt: Date.now() })
      this.error = undefined
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error)
    }
  }

  async setAuto(auto: boolean): Promise<void> {
    await this.pending
    await this.save({ ...this.state, auto })
  }

  validateSource(model: Model, source: string): void {
    if (source !== 'auto' && source !== 'off' && !this.matches(model).some(item => sourceId(item) === source)) {
      throw new Error('该模型的价格来源已变化，请刷新后重试')
    }
  }

  private source(key: string, model: Model): string {
    if (model.pricingSource) return model.pricingSource
    if (hasCompletePricing(model.pricing)) return 'manual'
    return this.state.sources[key] ?? 'auto'
  }

  private matches(model: Model): Entry[] {
    return this.index.get(normalized(model.model)) ?? []
  }

  private selected(key: string, model: Model): Entry | undefined {
    const source = this.source(key, model)
    const matches = this.matches(model)
    return source === 'auto' ? automaticSource(model, matches) : matches.find(item => sourceId(item) === source)
  }

  price(key: string, model: Model): ModelConfig['pricing'] {
    if (this.source(key, model) === 'manual') return model.pricing
    const price = this.selected(key, model)?.cost
    if (!price) return undefined
    return {
      currency: 'USD',
      inputPerMillionTokens: price.input,
      outputPerMillionTokens: price.output,
      cacheReadInputPerMillionTokens: price.cache_read,
      cacheWriteInputPerMillionTokens: price.cache_write,
    }
  }

  async report(models: Record<string, ModelConfig>) {
    await this.pending
    return {
      auto: this.state.auto, syncedAt: this.state.syncedAt, error: this.error,
      rows: Object.entries(models).map(([key, model]) => {
        const selected = this.selected(key, model)
        return {
          key, model: model.model, manualPrice: model.pricing, price: this.price(key, model),
          source: this.source(key, model),
          matched: selected && sourceId(selected),
          choices: this.matches(model).map(sourceId).sort(),
        }
      }),
    }
  }
}

export const modelPrices = new ModelPrices(path.join(getGlobalHanekawaDir(), 'model-pricing.json'))
