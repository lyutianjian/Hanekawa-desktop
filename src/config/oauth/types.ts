/**
 * Pure, Electron-free types for Sign in with ChatGPT OAuth.
 *
 * The protocol module lives in `config/oauth/` so providers, probes and runtime
 * factories can consume tokens without ever importing Electron. Desktop main
 * injects OS-backed encryption (`safeStorage`) and browser launch (`openExternal`).
 */

export const CHATGPT_OAUTH_AUTH_TYPE = 'chatgpt-oauth' as const
export const CHATGPT_OAUTH_API_BASE_URL = 'https://chatgpt.com/backend-api/codex'
export const CHATGPT_OAUTH_DEFAULT_ENDPOINT = 'chatgpt'
export const CHATGPT_OAUTH_ISSUER = 'https://auth.openai.com'
export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const CHATGPT_OAUTH_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'api.connectors.read',
  'api.connectors.invoke',
] as const

export interface ChatGptOAuthEndpointAuth {
  type: typeof CHATGPT_OAUTH_AUTH_TYPE
  /** Older endpoints without an ID stay bound to the original login. */
  accountId?: string
}

export type EndpointAuth = ChatGptOAuthEndpointAuth

export function isChatGptOAuthAuth(auth: EndpointAuth | undefined): auth is ChatGptOAuthEndpointAuth {
  return auth?.type === CHATGPT_OAUTH_AUTH_TYPE
}

export interface CodexQuotaWindow {
  minutes: number
  usedPercent: number
  resetsAt?: number
}

export interface CodexQuota {
  observedAt: number
  windows: CodexQuotaWindow[]
  credits?: number
  planType?: string
}

export interface CodexAuthorization {
  accessToken: string
  workspaceId?: string
}

/** Public status safe to cross IPC to the renderer (never carries raw tokens). */
export interface ChatGptOAuthAccount {
  accountId: string
  email?: string
  name?: string
  planType?: string
  expiresAt: number
  needsLogin?: boolean
  quota?: CodexQuota
}

export interface ChatGptOAuthStatus {
  accounts: ChatGptOAuthAccount[]
  error?: string
  legacyAccountId?: string
}

export function boundAccountId(auth: EndpointAuth | undefined, status?: ChatGptOAuthStatus): string | undefined {
  return auth ? auth.accountId ?? status?.legacyAccountId : undefined
}

export type ChatGptOAuthErrorCode =
  | 'not_connected'
  | 'reauth_required'
  | 'cancelled'
  | 'timeout'
  | 'oauth_error'
  | 'storage_unavailable'
  | 'network'

export class ChatGptOAuthError extends Error {
  constructor(
    readonly code: ChatGptOAuthErrorCode,
    message: string,
    readonly causeError?: unknown,
  ) {
    super(message)
    this.name = 'ChatGptOAuthError'
  }
}

/** OS-backed encryption adapter (Electron `safeStorage` in desktop; in-memory in tests). */
export interface SecretCipher {
  readonly isAvailable: boolean
  encrypt(plaintext: string): Buffer
  decrypt(ciphertext: Buffer): string
}

/** Token provider consumed by `ResponsesProvider`, `probeEndpoint` and `ConfigService`. */
export interface ChatGptOAuthTokenProvider {
  getAuthorization(options?: { accountId?: string; forceRefresh?: boolean; signal?: AbortSignal }): Promise<CodexAuthorization>
  observeQuota?(accessToken: string, headers: Headers): void
  getActiveSecrets(): readonly string[]
}

/** Full OAuth controller consumed by `ShellHost`. */
export interface ChatGptOAuthController extends ChatGptOAuthTokenProvider {
  refreshQuota(accountId: string): Promise<CodexQuota>
  getStatus(): Promise<ChatGptOAuthStatus>
  startLogin(options?: { accountId?: string; signal?: AbortSignal }): Promise<ChatGptOAuthAccount>
  cancelLogin(): void
  disconnect(accountId: string): Promise<void>
}
