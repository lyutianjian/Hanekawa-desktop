import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { ChatGptSecretStore, type StoredChatGptCredentials } from './secretStore.js'
import {
  CHATGPT_OAUTH_AGENT_NAME,
  CHATGPT_OAUTH_API_BASE_URL,
  CHATGPT_OAUTH_DYNAMIC_CLIENT_ID,
  CHATGPT_OAUTH_ISSUER,
  CHATGPT_OAUTH_SCOPES,
  ChatGptOAuthError,
  type ChatGptOAuthController,
  type ChatGptOAuthStatus,
  type SecretCipher,
} from './types.js'

const DEFAULT_AUTHORIZATION_ENDPOINT = `${CHATGPT_OAUTH_ISSUER}/api/accounts/authorize`
const DEFAULT_TOKEN_ENDPOINT = `${CHATGPT_OAUTH_ISSUER}/api/accounts/oauth/token`
const REFRESH_SKEW_MS = 120_000
const LOGIN_TIMEOUT_MS = 5 * 60_000
const CALLBACK_PATH = '/auth/callback'

interface OidcEndpoints {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
}

interface TokenResponseBody {
  access_token?: string
  refresh_token?: string
  id_token?: string
  expires_in?: number
  scope?: string
  client_id?: string
  error?: string
  error_description?: string
}

interface DecodedIdTokenClaims {
  iss?: string
  sub?: string
  aud?: string | string[]
  exp?: number
  nonce?: string
  email?: string
  name?: string
  'https://api.openai.com/auth'?: {
    chatgpt_plan_type?: string
    chatgpt_account_id?: string
    chatgpt_user_id?: string
  }
}

export interface OAuthCallbackListener {
  listen(
    onRequest: (req: { method?: string; url?: string }) => { status: number; headers?: Record<string, string>; body: string },
  ): Promise<{ redirectUri: string; close: () => void }>
}

export interface ChatGptOAuthServiceOptions {
  cipher: SecretCipher
  openExternal: (url: string) => Promise<void> | void
  /** Override `~/.hanekawa/auth` (for tests). */
  authDir?: string
  /** Override issuer / discovery origin (for tests). */
  issuer?: string
  /** Override `fetch` (for tests). */
  fetchImpl?: typeof fetch
  /** Override loopback HTTP listener (for tests without TCP sockets). */
  callbackListener?: OAuthCallbackListener
  /** Override clock (for tests). */
  now?: () => number
  /** Override login timeout in ms (for tests). */
  loginTimeoutMs?: number
  /** Optional hook notified whenever credentials load, refresh, or clear. */
  onCredentialsChanged?: () => void
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64UrlEncode(randomBytes(32))
  const challenge = base64UrlEncode(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

function decodeJwtPayload(jwt: string): DecodedIdTokenClaims | undefined {
  const parts = jwt.split('.')
  if (parts.length !== 3 || !parts[1]) return undefined
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const json = Buffer.from(padded, 'base64').toString('utf8')
    const parsed = JSON.parse(json) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as DecodedIdTokenClaims) : undefined
  } catch {
    return undefined
  }
}

function extractIssuedClientId(
  callbackClientId: string | undefined,
  tokenClientId: string | undefined,
  previousClientId: string | undefined,
  claims: DecodedIdTokenClaims | undefined,
): string | undefined {
  const candidates: Array<string | undefined> = [callbackClientId, tokenClientId]
  if (typeof claims?.aud === 'string') candidates.push(claims.aud)
  else if (Array.isArray(claims?.aud)) candidates.push(...claims.aud)
  candidates.push(previousClientId)
  const valid = candidates.filter(
    (value): value is string =>
      typeof value === 'string'
      && value.trim() !== ''
      && value !== CHATGPT_OAUTH_DYNAMIC_CLIENT_ID
      && !/^https?:\/\//i.test(value.trim()),
  )
  return valid.find((value) => value.startsWith('oaiapp_')) ?? valid[0]
}

function toStatus(credentials: StoredChatGptCredentials | undefined): ChatGptOAuthStatus {
  if (!credentials) return { connected: false }
  return {
    connected: true,
    ...(credentials.email ? { email: credentials.email } : {}),
    ...(credentials.name ? { name: credentials.name } : {}),
    ...(credentials.planType ? { planType: credentials.planType } : {}),
    ...(credentials.accountId ? { accountId: credentials.accountId } : {}),
    expiresAt: credentials.expiresAt,
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function callbackHtmlPage(title: string, message: string, ok: boolean): string {
  const accent = ok ? '#10a37f' : '#dc2626'
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #111; color: #f3f4f6; }
  .card { max-width: 420px; padding: 28px 32px; border-radius: 14px; background: #1c1c1e; border: 1px solid #2c2c2e; text-align: center; }
  .dot { width: 12px; height: 12px; border-radius: 999px; background: ${accent}; margin: 0 auto 14px; }
  h1 { font-size: 18px; margin: 0 0 10px; font-weight: 600; }
  p { font-size: 14px; line-height: 1.55; margin: 0; color: #a1a1aa; }
</style>
</head>
<body>
  <div class="card">
    <div class="dot"></div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`
}

class InvalidRegistrationError extends ChatGptOAuthError {}

/**
 * Manages Sign in with ChatGPT OAuth 2.0 + PKCE + OIDC login, OS-encrypted
 * credential storage, and single-flight access-token refresh.
 */
export class ChatGptOAuthService implements ChatGptOAuthController {
  private readonly store: ChatGptSecretStore
  private readonly openExternal: (url: string) => Promise<void> | void
  private readonly issuer: string
  private readonly fetchImpl: typeof fetch
  private readonly callbackListener: OAuthCallbackListener
  private readonly now: () => number
  private readonly loginTimeoutMs: number
  private readonly onCredentialsChanged?: () => void

  private cached: StoredChatGptCredentials | undefined
  private cacheLoaded = false
  private discoveredEndpoints: OidcEndpoints | undefined
  private credentialQueue = Promise.resolve()
  private pendingLogin: AbortController | undefined
  private session = new AbortController()
  private inFlightRefresh: Promise<StoredChatGptCredentials> | undefined

  constructor(options: ChatGptOAuthServiceOptions) {
    this.store = new ChatGptSecretStore({
      ...(options.authDir !== undefined ? { authDir: options.authDir } : {}),
      cipher: options.cipher,
    })
    this.openExternal = options.openExternal
    this.issuer = (options.issuer ?? CHATGPT_OAUTH_ISSUER).replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
    this.callbackListener = options.callbackListener ?? createLoopbackCallbackListener()
    this.now = options.now ?? (() => Date.now())
    this.loginTimeoutMs = options.loginTimeoutMs ?? LOGIN_TIMEOUT_MS
    this.onCredentialsChanged = options.onCredentialsChanged
  }

  getActiveSecrets(): readonly string[] {
    if (!this.cached) return []
    return [
      this.cached.accessToken,
      ...(this.cached.refreshToken ? [this.cached.refreshToken] : []),
    ]
  }

  // Only serialize disk and cache access. A slow network request must never hold up sign-out.
  private withCredentials<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.credentialQueue.then(operation)
    this.credentialQueue = result.then(() => undefined, () => undefined)
    return result
  }

  private loadCached(): Promise<StoredChatGptCredentials | undefined> {
    return this.withCredentials(async () => {
      if (!this.cacheLoaded) {
        this.cached = await this.store.load()
        this.cacheLoaded = true
      }
      return this.cached
    })
  }

  private setCached(credentials: StoredChatGptCredentials | undefined): void {
    this.cached = credentials
    this.cacheLoaded = true
    this.onCredentialsChanged?.()
  }

  async getStatus(): Promise<ChatGptOAuthStatus> {
    try {
      const credentials = await this.loadCached()
      return toStatus(credentials)
    } catch {
      return { connected: false }
    }
  }

  cancelLogin(): void {
    this.pendingLogin?.abort(new ChatGptOAuthError('cancelled', '已取消 ChatGPT 登录。'))
  }

  private endSession(): void {
    this.session.abort(new ChatGptOAuthError('cancelled', 'ChatGPT 登录状态已更改。'))
    this.session = new AbortController()
    this.inFlightRefresh = undefined
  }

  private clearCredentials(): Promise<void> {
    this.endSession()
    return this.withCredentials(async () => {
      await this.store.clear()
      this.setCached(undefined)
    })
  }

  disconnect(): Promise<void> {
    this.cancelLogin()
    return this.clearCredentials()
  }

  async getAccessToken(options?: { forceRefresh?: boolean; signal?: AbortSignal }): Promise<string> {
    options?.signal?.throwIfAborted()
    const session = this.session.signal
    const credentials = await this.loadCached()
    session.throwIfAborted()
    options?.signal?.throwIfAborted()
    if (!credentials) {
      throw new ChatGptOAuthError('not_connected', '尚未登录 ChatGPT 账号，请先在「模型与服务商」设置中登录。')
    }
    if (!options?.forceRefresh && credentials.expiresAt - this.now() > REFRESH_SKEW_MS) {
      return credentials.accessToken
    }
    const refreshed = await this.refreshSingleFlight(credentials, options?.signal)
    session.throwIfAborted()
    return refreshed.accessToken
  }

  async startLogin(options?: { signal?: AbortSignal }): Promise<ChatGptOAuthStatus> {
    options?.signal?.throwIfAborted()
    this.cancelLogin()
    const login = new AbortController()
    this.pendingLogin = login
    const signal = options?.signal ? AbortSignal.any([login.signal, options.signal]) : login.signal
    try {
      return await this.login(signal)
    } catch (error) {
      if (signal.aborted) throw new ChatGptOAuthError('cancelled', '已取消 ChatGPT 登录。')
      if (error instanceof InvalidRegistrationError) await this.clearCredentials()
      throw error
    } finally {
      if (this.pendingLogin === login) this.pendingLogin = undefined
    }
  }

  private async login(signal: AbortSignal): Promise<ChatGptOAuthStatus> {
    const endpoints = await this.discoverEndpoints(signal)
    signal.throwIfAborted()
    const existing = await this.loadCached().catch(() => undefined)
    const hostId = await this.store.getOrCreateHostId()
    signal.throwIfAborted()
    const { verifier, challenge } = createPkcePair()
    const state = base64UrlEncode(randomBytes(24))
    const nonce = base64UrlEncode(randomBytes(24))
    const useDynamic = !existing?.clientId || existing.clientId === CHATGPT_OAUTH_DYNAMIC_CLIENT_ID

    const callback = await this.waitForCallback(
      endpoints,
      {
        clientId: useDynamic ? CHATGPT_OAUTH_DYNAMIC_CLIENT_ID : existing!.clientId,
        useDynamic,
        hostId,
        challenge,
        state,
        nonce,
      },
      signal,
    )

    signal.throwIfAborted()
    const exchangeClientId = callback.clientId
      ?? (useDynamic ? CHATGPT_OAUTH_DYNAMIC_CLIENT_ID : existing!.clientId)
    const tokenBody = await this.exchangeAuthorizationCode(
      endpoints.tokenEndpoint,
      {
        clientId: exchangeClientId,
        code: callback.code,
        verifier,
        redirectUri: callback.redirectUri,
      },
      signal,
    )

    const credentials = this.buildStoredCredentials(tokenBody, {
      expectedIssuer: endpoints.issuer,
      expectedNonce: nonce,
      callbackClientId: callback.clientId,
      previousClientId: useDynamic ? undefined : existing?.clientId,
    })

    return this.withCredentials(async () => {
      signal.throwIfAborted()
      await this.store.save(credentials)
      // Atomic file replacement may have finished while the login was being cancelled.
      if (signal.aborted) {
        if (this.cached) await this.store.save(this.cached)
        else await this.store.clear()
        signal.throwIfAborted()
      }
      this.endSession()
      this.setCached(credentials)
      return toStatus(credentials)
    })
  }

  private async discoverEndpoints(signal?: AbortSignal): Promise<OidcEndpoints> {
    if (this.discoveredEndpoints) return this.discoveredEndpoints
    const fallback: OidcEndpoints = {
      issuer: this.issuer,
      authorizationEndpoint: this.issuer === CHATGPT_OAUTH_ISSUER
        ? DEFAULT_AUTHORIZATION_ENDPOINT
        : `${this.issuer}/api/accounts/authorize`,
      tokenEndpoint: this.issuer === CHATGPT_OAUTH_ISSUER
        ? DEFAULT_TOKEN_ENDPOINT
        : `${this.issuer}/api/accounts/oauth/token`,
    }
    try {
      const response = await this.fetchImpl(`${this.issuer}/.well-known/openid-configuration`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        ...(signal ? { signal } : {}),
      })
      if (!response.ok) return fallback
      const doc = await response.json() as {
        issuer?: unknown
        authorization_endpoint?: unknown
        token_endpoint?: unknown
      }
      if (
        typeof doc.authorization_endpoint === 'string'
        && typeof doc.token_endpoint === 'string'
      ) {
        this.discoveredEndpoints = {
          issuer: typeof doc.issuer === 'string' ? doc.issuer.replace(/\/+$/, '') : this.issuer,
          authorizationEndpoint: doc.authorization_endpoint,
          tokenEndpoint: doc.token_endpoint,
        }
        return this.discoveredEndpoints
      }
    } catch {
      // Discovery failure falls back to the known production endpoints.
    }
    return fallback
  }

  private waitForCallback(
    endpoints: OidcEndpoints,
    params: {
      clientId: string
      useDynamic: boolean
      hostId: string
      challenge: string
      state: string
      nonce: string
    },
    signal: AbortSignal,
  ): Promise<{ code: string; clientId?: string; redirectUri: string }> {
    return new Promise((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let closeServer: (() => void) | undefined
      let redirectUri = ''

      const cleanup = (): void => {
        if (timer) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        closeServer?.()
        closeServer = undefined
      }

      const finishOk = (value: { code: string; clientId?: string; redirectUri: string }): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }

      const finishError = (error: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }

      const onAbort = (): void => {
        finishError(new ChatGptOAuthError('cancelled', '已取消 ChatGPT 登录。'))
      }

      signal.addEventListener('abort', onAbort, { once: true })

      const handleRequest = (req: { method?: string; url?: string }) => {
        if (!req.url) {
          return { status: 400, body: 'Bad Request' }
        }
        const url = new URL(req.url, 'http://127.0.0.1')
        if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH) {
          return { status: 404, body: 'Not Found' }
        }

        const returnedState = url.searchParams.get('state')
        const errorParam = url.searchParams.get('error')
        const errorDesc = url.searchParams.get('error_description')
        if (returnedState === params.state && errorParam) {
          const message = errorDesc ? `${errorParam}: ${errorDesc}` : errorParam
          const detail = `ChatGPT 授权失败：${message}`
          const revoked = !params.useDynamic && (errorParam === 'invalid_client' || errorParam === 'unauthorized_client')
          finishError(revoked
            ? new InvalidRegistrationError('oauth_error', detail)
            : new ChatGptOAuthError(errorParam === 'access_denied' ? 'cancelled' : 'oauth_error', detail))
          return {
            status: 400,
            headers: { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' },
            body: callbackHtmlPage('ChatGPT 登录未完成', message, false),
          }
        }

        const code = url.searchParams.get('code')
        if (!returnedState || returnedState !== params.state || !code) {
          finishError(new ChatGptOAuthError('oauth_error', 'OAuth 回调校验失败（state 或 code 无效）。'))
          return {
            status: 400,
            headers: { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' },
            body: callbackHtmlPage('登录校验失败', '回调参数无效或 state 不匹配，请回到 Hanekawa 重试。', false),
          }
        }

        const issuedClientId = url.searchParams.get('client_id') ?? undefined
        finishOk({
          code,
          ...(issuedClientId ? { clientId: issuedClientId } : {}),
          redirectUri,
        })
        return {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' },
          body: callbackHtmlPage('ChatGPT 登录成功', '可以关闭这个标签页，返回 Hanekawa 继续使用。', true),
        }
      }

      this.callbackListener.listen(handleRequest).then((bound) => {
        if (settled) {
          bound.close()
          return
        }
        redirectUri = bound.redirectUri
        closeServer = bound.close

        const authorizeUrl = new URL(endpoints.authorizationEndpoint)
        authorizeUrl.searchParams.set('client_id', params.clientId)
        if (params.useDynamic) {
          authorizeUrl.searchParams.set('agent_name_hint', CHATGPT_OAUTH_AGENT_NAME)
          authorizeUrl.searchParams.set('ext_agent_host_id', params.hostId)
        }
        authorizeUrl.searchParams.set('response_type', 'code')
        authorizeUrl.searchParams.set('scope', CHATGPT_OAUTH_SCOPES.join(' '))
        authorizeUrl.searchParams.set('resource', CHATGPT_OAUTH_API_BASE_URL)
        authorizeUrl.searchParams.set('redirect_uri', redirectUri)
        authorizeUrl.searchParams.set('code_challenge', params.challenge)
        authorizeUrl.searchParams.set('code_challenge_method', 'S256')
        authorizeUrl.searchParams.set('state', params.state)
        authorizeUrl.searchParams.set('nonce', params.nonce)

        timer = setTimeout(() => {
          finishError(new ChatGptOAuthError('timeout', 'ChatGPT 登录超时，请重试。'))
        }, this.loginTimeoutMs)

        Promise.resolve(this.openExternal(authorizeUrl.toString())).catch((error) => {
          finishError(new ChatGptOAuthError(
            'network',
            `无法打开浏览器完成登录：${error instanceof Error ? error.message : String(error)}`,
            error,
          ))
        })
      }).catch((error) => {
        finishError(new ChatGptOAuthError(
          'network',
          `无法启动本地登录回调服务：${error instanceof Error ? error.message : String(error)}`,
          error,
        ))
      })
    })
  }

  private async exchangeAuthorizationCode(
    tokenEndpoint: string,
    params: { clientId: string; code: string; verifier: string; redirectUri: string },
    signal?: AbortSignal,
  ): Promise<TokenResponseBody> {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: params.clientId,
      code: params.code,
      code_verifier: params.verifier,
      redirect_uri: params.redirectUri,
      resource: CHATGPT_OAUTH_API_BASE_URL,
    })
    return this.postTokenRequest(tokenEndpoint, form, '换取访问令牌失败', signal)
  }

  private async refreshSingleFlight(
    current: StoredChatGptCredentials,
    signal?: AbortSignal,
  ): Promise<StoredChatGptCredentials> {
    if (!this.inFlightRefresh) {
      const session = this.session.signal
      this.inFlightRefresh = this.performRefresh(current, session).finally(() => {
        if (!session.aborted) this.inFlightRefresh = undefined
      })
    }
    if (!signal) return this.inFlightRefresh
    return new Promise<StoredChatGptCredentials>((resolve, reject) => {
      const onAbort = (): void => reject(new DOMException('The operation was aborted.', 'AbortError'))
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.inFlightRefresh!.then(
        (result) => {
          signal.removeEventListener('abort', onAbort)
          resolve(result)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  private async performRefresh(current: StoredChatGptCredentials, session: AbortSignal): Promise<StoredChatGptCredentials> {
    if (!current.refreshToken) {
      throw new ChatGptOAuthError('reauth_required', 'ChatGPT 登录已过期且缺少刷新令牌，请到设置页重新登录。')
    }
    const endpoints = await this.discoverEndpoints(session)
    session.throwIfAborted()
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: current.clientId,
      refresh_token: current.refreshToken,
      resource: CHATGPT_OAUTH_API_BASE_URL,
    })
    const body = await this.postTokenRequest(endpoints.tokenEndpoint, form, '刷新 ChatGPT 令牌失败', session)

    const claims = body.id_token ? decodeJwtPayload(body.id_token) : undefined
    const authClaim = claims?.['https://api.openai.com/auth']
    const expiresInSec = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600
    const next: StoredChatGptCredentials = {
      ...current,
      clientId: extractIssuedClientId(undefined, body.client_id, current.clientId, claims) ?? current.clientId,
      accessToken: body.access_token!,
      refreshToken: body.refresh_token ?? current.refreshToken,
      idToken: body.id_token ?? current.idToken,
      expiresAt: this.now() + expiresInSec * 1000,
      scope: body.scope ?? current.scope,
      email: claims?.email ?? current.email,
      name: claims?.name ?? current.name,
      planType: authClaim?.chatgpt_plan_type ?? current.planType,
      accountId: authClaim?.chatgpt_account_id ?? claims?.sub ?? current.accountId,
      updatedAt: this.now(),
    }
    return this.withCredentials(async () => {
      session.throwIfAborted()
      await this.store.save(next)
      session.throwIfAborted()
      this.setCached(next)
      return next
    })
  }

  private async postTokenRequest(
    tokenEndpoint: string,
    form: URLSearchParams,
    failurePrefix: string,
    signal?: AbortSignal,
  ): Promise<TokenResponseBody> {
    let response: Response
    try {
      response = await this.fetchImpl(tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if (signal?.aborted) throw new ChatGptOAuthError('cancelled', '已取消 ChatGPT 登录。', error)
      throw new ChatGptOAuthError(
        'network',
        `${failurePrefix}：${error instanceof Error ? error.message : String(error)}`,
        error,
      )
    }

    let body: TokenResponseBody = {}
    try {
      body = (await response.json()) as TokenResponseBody
    } catch {
      // Non-JSON error body handled below.
    }

    if (!response.ok) {
      const detail = body.error_description ?? body.error ?? `HTTP ${response.status}`
      if (
        response.status === 400
        || response.status === 401
        || body.error === 'invalid_grant'
        || body.error === 'unauthorized_client'
      ) {
        if (form.get('grant_type') === 'refresh_token') {
          throw new ChatGptOAuthError(
            'reauth_required',
            `ChatGPT 登录已失效（${detail}），请到「模型与服务商」设置中重新登录。`,
          )
        }
      }
      throw new ChatGptOAuthError('oauth_error', `${failurePrefix}（${detail}）。`)
    }

    if (typeof body.access_token !== 'string' || body.access_token.trim() === '') {
      throw new ChatGptOAuthError('oauth_error', `${failurePrefix}：响应中缺少 access_token。`)
    }
    return body
  }

  private buildStoredCredentials(
    body: TokenResponseBody,
    ctx: {
      expectedIssuer: string
      expectedNonce: string
      callbackClientId?: string
      previousClientId?: string
    },
  ): StoredChatGptCredentials {
    const claims = body.id_token ? decodeJwtPayload(body.id_token) : undefined
    if (claims) {
      if (claims.iss && claims.iss.replace(/\/+$/, '') !== ctx.expectedIssuer) {
        throw new ChatGptOAuthError('oauth_error', `ID Token 签发者不匹配：${claims.iss}`)
      }
      if (claims.nonce && claims.nonce !== ctx.expectedNonce) {
        throw new ChatGptOAuthError('oauth_error', 'ID Token nonce 校验失败。')
      }
      if (typeof claims.exp === 'number' && claims.exp * 1000 <= this.now()) {
        throw new ChatGptOAuthError('oauth_error', 'ID Token 已过期。')
      }
    }

    const issuedClientId = extractIssuedClientId(
      ctx.callbackClientId,
      body.client_id,
      ctx.previousClientId,
      claims,
    )
    if (!issuedClientId) {
      throw new ChatGptOAuthError('oauth_error', '未能从 OpenAI 授权响应中获取已签发的 client_id。')
    }

    const authClaim = claims?.['https://api.openai.com/auth']
    const expiresInSec = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600
    return {
      version: 1,
      clientId: issuedClientId,
      accessToken: body.access_token!,
      ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
      ...(body.id_token ? { idToken: body.id_token } : {}),
      expiresAt: this.now() + expiresInSec * 1000,
      ...(body.scope ? { scope: body.scope } : {}),
      ...(claims?.email ? { email: claims.email } : {}),
      ...(claims?.name ? { name: claims.name } : {}),
      ...(authClaim?.chatgpt_plan_type ? { planType: authClaim.chatgpt_plan_type } : {}),
      ...(authClaim?.chatgpt_account_id ?? claims?.sub ? { accountId: authClaim?.chatgpt_account_id ?? claims?.sub } : {}),
      updatedAt: this.now(),
    }
  }
}

function createLoopbackCallbackListener(): OAuthCallbackListener {
  return {
    listen(onRequest) {
      return new Promise((resolve, reject) => {
        let closing = false
        const server = http.createServer((req, res) => {
          const reply = onRequest({ method: req.method, url: req.url })
          res.writeHead(reply.status, reply.headers)
          res.end(reply.body, () => {
            if (closing) server.closeAllConnections?.()
          })
        })
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject)
          const address = server.address() as AddressInfo | null
          if (!address || typeof address.port !== 'number') {
            server.close()
            reject(new Error('无法分配本地回调端口'))
            return
          }
          resolve({
            redirectUri: `http://127.0.0.1:${address.port}${CALLBACK_PATH}`,
            close: () => {
              closing = true
              server.close()
              server.closeIdleConnections?.()
            },
          })
        })
      })
    },
  }
}
