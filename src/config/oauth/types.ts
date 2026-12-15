/**
 * Pure, Electron-free types for Sign in with ChatGPT OAuth.
 *
 * The protocol module lives in `config/oauth/` so providers, probes and runtime
 * factories can consume tokens without ever importing Electron. Desktop main
 * injects OS-backed encryption (`safeStorage`) and browser launch (`openExternal`).
 */

export const CHATGPT_OAUTH_AUTH_TYPE = 'chatgpt-oauth' as const
export const CHATGPT_OAUTH_API_BASE_URL = 'https://api.openai.com/v1'
export const CHATGPT_OAUTH_DEFAULT_ENDPOINT = 'chatgpt'
export const CHATGPT_OAUTH_ISSUER = 'https://auth.openai.com'
export const CHATGPT_OAUTH_DYNAMIC_CLIENT_ID = 'dynamic_agent_client'
export const CHATGPT_OAUTH_AGENT_NAME = 'Hanekawa'
export const CHATGPT_OAUTH_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'resource.invoke',
  'chatgpt.tokens.use.direct',
] as const

export interface ChatGptOAuthEndpointAuth {
  type: typeof CHATGPT_OAUTH_AUTH_TYPE
  /** Reserved for future multi-account support; absent selects the active account. */
  accountId?: string
}

export type EndpointAuth = ChatGptOAuthEndpointAuth

export function isChatGptOAuthAuth(auth: EndpointAuth | undefined): auth is ChatGptOAuthEndpointAuth {
  return auth?.type === CHATGPT_OAUTH_AUTH_TYPE
}

/** Public status safe to cross IPC to the renderer (never carries raw tokens). */
export interface ChatGptOAuthStatus {
  connected: boolean
  email?: string
  name?: string
  planType?: string
  accountId?: string
  expiresAt?: number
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
  getAccessToken(options?: { forceRefresh?: boolean; signal?: AbortSignal }): Promise<string>
  getActiveSecrets(): readonly string[]
}

/** Full OAuth controller consumed by `ShellHost`. */
export interface ChatGptOAuthController extends ChatGptOAuthTokenProvider {
  getStatus(): Promise<ChatGptOAuthStatus>
  startLogin(options?: { signal?: AbortSignal }): Promise<ChatGptOAuthStatus>
  cancelLogin(): void
  disconnect(): Promise<void>
}
