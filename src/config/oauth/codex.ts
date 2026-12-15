import { z } from 'zod/v3'
import { CODEX_ORIGINATOR } from '../../utils/userAgent.js'
import { CHATGPT_OAUTH_API_BASE_URL, type CodexAuthorization, type CodexQuota, type CodexQuotaWindow } from './types.js'

const CLIENT_VERSION = '0.177.3'
export const CODEX_MODELS_URL = `${CHATGPT_OAUTH_API_BASE_URL}/models?client_version=${CLIENT_VERSION}`

export function codexHeaders(auth: CodexAuthorization): Record<string, string> {
  return {
    Authorization: `Bearer ${auth.accessToken}`,
    'User-Agent': `${CODEX_ORIGINATOR}/${CLIENT_VERSION} (${process.platform}; ${process.arch}) Hanekawa`,
    originator: CODEX_ORIGINATOR,
    version: CLIENT_VERSION,
    ...(auth.workspaceId ? { 'ChatGPT-Account-Id': auth.workspaceId } : {}),
  }
}

const windowSchema = z.object({
  used_percent: z.number().finite().nonnegative(),
  limit_window_seconds: z.number().positive().finite(),
  reset_at: z.number().nonnegative().nullish(),
  reset_after_seconds: z.number().nonnegative().nullish(),
})

const usageSchema = z.object({
  plan_type: z.string().nullish(),
  rate_limit: z.object({
    primary_window: windowSchema.nullish(),
    secondary_window: windowSchema.nullish(),
  }).nullish(),
  credits: z.object({
    unlimited: z.boolean().optional(),
    balance: z.unknown(),
  }).nullish(),
})

function readWindow(value: z.infer<typeof windowSchema>, now: number): CodexQuotaWindow {
  const reset = value.reset_at ?? (value.reset_after_seconds != null ? now / 1000 + value.reset_after_seconds : undefined)
  return {
    minutes: value.limit_window_seconds / 60,
    usedPercent: value.used_percent,
    ...(reset && value.used_percent > 0 ? { resetsAt: reset * 1000 } : {}),
  }
}

export function parseCodexQuota(value: unknown, now: number): CodexQuota {
  const parsed = usageSchema.safeParse(value)
  if (!parsed.success) throw new Error('无法解析 Codex 额度。')
  const { rate_limit: limits, credits, plan_type: planType } = parsed.data
  const windows = [limits?.primary_window, limits?.secondary_window]
    .flatMap(window => window ? [readWindow(window, now)] : [])
    .sort((a, b) => a.minutes - b.minutes)
  const raw = credits?.balance
  const balance = typeof raw === 'string' && raw.trim() ? Number(raw) : raw
  const hasBalance = !credits?.unlimited && typeof balance === 'number' && Number.isFinite(balance) && balance >= 0
  if (!windows.length && !hasBalance) throw new Error('该账号未返回 Codex 额度。')
  return { observedAt: now, windows, ...(planType ? { planType } : {}), ...(hasBalance ? { credits: balance } : {}) }
}

/** A partial response header must not erase the other limit window. */
export function quotaFromHeaders(headers: Headers, now: number, previous?: CodexQuota): CodexQuota | undefined {
  const windows = new Map(previous?.windows.map(window => [window.minutes, window]))
  let updated = false
  for (const tier of ['primary', 'secondary']) {
    const get = (name: string) => headers.get(`x-codex-${tier}-${name}`)?.trim()
    const used = get('used-percent')
    if (!used) continue
    const parsed = windowSchema.safeParse({
      used_percent: Number(used),
      limit_window_seconds: Number(get('window-minutes')) * 60,
      reset_at: Number(get('reset-at')) || undefined,
      reset_after_seconds: Number(get('reset-after-seconds')) || undefined,
    })
    if (!parsed.success) continue
    const window = readWindow(parsed.data, now)
    windows.set(window.minutes, window)
    updated = true
  }
  if (!updated) return undefined
  return { ...previous, observedAt: now, windows: [...windows.values()].sort((a, b) => a.minutes - b.minutes) }
}
