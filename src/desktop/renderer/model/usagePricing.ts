import type { ManualPricing, PricingReport } from '../../shellProtocol.js'
import { convertCostAmounts, formatMoney, type CurrencyConfig } from './usageDashboard.js'

export function formatUnitPrice(value: number, currency: string, display: CurrencyConfig): string {
  const code = currency.toUpperCase()
  if (code !== 'USD' && code !== 'CNY') return code + ' ' + value
  const amount = convertCostAmounts({ [code]: value }, display)
  return formatMoney(amount, display.currency, amount > 0 && amount < 0.000001 ? 'table' : 'exact')
}

export type PricingRow = PricingReport['rows'][number]

export const priceFields = [
  ['inputPerMillionTokens', '输入'],
  ['outputPerMillionTokens', '输出'],
  ['cacheReadInputPerMillionTokens', '缓存读取'],
  ['cacheWriteInputPerMillionTokens', '缓存写入'],
] as const

export type PriceDraft = Record<typeof priceFields[number][0] | 'currency', string>

export function priceDraft(row: PricingRow): PriceDraft {
  const price = row.manualPrice ?? row.price
  return {
    currency: price?.currency ?? 'USD',
    inputPerMillionTokens: String(price?.inputPerMillionTokens ?? ''),
    outputPerMillionTokens: String(price?.outputPerMillionTokens ?? ''),
    cacheReadInputPerMillionTokens: String(price?.cacheReadInputPerMillionTokens ?? ''),
    cacheWriteInputPerMillionTokens: String(price?.cacheWriteInputPerMillionTokens ?? ''),
  }
}

export function parseManualPricing(draft: PriceDraft): ManualPricing | { error: string } {
  const pricing: ManualPricing = { currency: draft.currency, inputPerMillionTokens: 0, outputPerMillionTokens: 0 }
  for (const [key, label] of priceFields) {
    const raw = draft[key].trim()
    if (!raw) {
      if (key === 'inputPerMillionTokens' || key === 'outputPerMillionTokens') return { error: '请填写' + label + '单价。' }
      continue
    }
    if (!/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !Number.isFinite(Number(raw))) {
      return { error: label + '单价必须是非负数。' }
    }
    pricing[key] = Number(raw)
  }
  return pricing
}
