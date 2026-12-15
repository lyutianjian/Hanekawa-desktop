import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import { CODEX_ORIGINATOR } from '../../utils/userAgent.js'
import { codexHeaders, parseCodexQuota, quotaFromHeaders } from './codex.js'
import { ChatGptSecretStore, type StoredChatGptAccounts, type StoredChatGptCredentials } from './secretStore.js'
import {
  CODEX_CLIENT_ID,
  CHATGPT_OAUTH_ISSUER,
  CHATGPT_OAUTH_SCOPES,
  ChatGptOAuthError,
  type ChatGptOAuthAccount,
  type ChatGptOAuthController,
  type ChatGptOAuthStatus,
  type CodexQuota,
  type CodexAuthorization,
  type SecretCipher,
} from './types.js'

const CALLBACK_PORT = 1455
const REFRESH_SKEW_MS = 120_000
const LOGIN_TIMEOUT_MS = 5 * 60_000
const CALLBACK_PATH = '/auth/callback'

interface TokenResponseBody {
  access_token?: string
  refresh_token?: string
  id_token?: string
  expires_in?: number
  scope?: string
  error?: string
  error_description?: string
}

interface DecodedIdTokenClaims {
  iss?: string
  sub?: string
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
  /** Override issuer (for tests). */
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

// Two people can share a workspace, and one person can have several workspaces.
function identityKey(claims?: DecodedIdTokenClaims): string | undefined {
  const auth = claims?.['https://api.openai.com/auth']
  const workspace = auth?.chatgpt_account_id
  const user = claims?.sub ?? auth?.chatgpt_user_id
  return workspace && user ? `${workspace}:${user}` : workspace ?? user
}

function publicAccount({ accountId, email, name, planType, expiresAt, clientId }: StoredChatGptCredentials): ChatGptOAuthAccount {
  return { accountId, email, name, planType, expiresAt, ...(clientId !== CODEX_CLIENT_ID ? { needsLogin: true } : {}) }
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

  private cached?: StoredChatGptAccounts
  private credentialQueue = Promise.resolve()
  private pendingLogin: AbortController | undefined
  private readonly quotas = new WeakMap<StoredChatGptCredentials, CodexQuota>()
  private readonly refreshes = new Map<string, {
    controller: AbortController
    result: Promise<StoredChatGptCredentials>
  }>()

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
    return this.cached?.accounts.flatMap(({ accessToken, refreshToken, idToken }) =>
      [accessToken, refreshToken, idToken].filter((token): token is string => !!token)) ?? []
  }

  // Only serialize disk and cache access. A slow network request must never hold up sign-out.
  private withCredentials<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.credentialQueue.then(operation)
    this.credentialQueue = result.then(() => undefined, () => undefined)
    return result
  }

  // Called only inside withCredentials. All network calls run outside the queue.
  private async loadCached(): Promise<StoredChatGptAccounts> {
    if (this.cached) return this.cached
    const stored = await this.store.load()
    const legacy = stored.accounts.find(account => account.accountId === stored.legacyAccountId)
    if (legacy?.idToken && !stored.legacyIdentity) {
      const identity = identityKey(decodeJwtPayload(legacy.idToken))
      if (identity && identity !== legacy.accountId) stored.legacyIdentity = identity
    }
    this.cached = stored
    return stored
  }

  private async save(next: StoredChatGptAccounts, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    await this.store.save(next)
    if (signal?.aborted) {
      // Cancellation can race the atomic file replacement.
      await this.store.save(this.cached!)
      signal.throwIfAborted()
    }
    this.cached = next
    this.onCredentialsChanged?.()
  }

  observeQuota(accessToken: string, headers: Headers): void {
    const account = this.cached?.accounts.find(entry => entry.accessToken === accessToken)
    if (!account) return
    const quota = quotaFromHeaders(headers, this.now(), this.quotas.get(account))
    if (quota) this.quotas.set(account, quota)
  }

  async refreshQuota(accountId: string): Promise<CodexQuota> {
    const signal = AbortSignal.timeout(15_000)
    for (const forceRefresh of [false, true]) {
      const auth = await this.getAuthorization({ accountId, forceRefresh, signal })
      const account = this.cached?.accounts.find(entry => entry.accountId === accountId)
      if (!account || account.accessToken !== auth.accessToken) break
      const previous = this.quotas.get(account)
      const response = await this.fetchImpl('https://chatgpt.com/backend-api/wham/usage', {
        headers: codexHeaders(auth), redirect: 'error', signal,
      })
      if (response.status === 401 && !forceRefresh) continue
      if (!response.ok) throw new Error(`Codex 额度查询失败（HTTP ${response.status}）`)
      const quota = parseCodexQuota(await response.json(), this.now())
      if (!this.cached?.accounts.includes(account)) break
      // A model response may have supplied newer usage while the GET was pending.
      const latest = this.quotas.get(account)
      if (latest && latest !== previous) quota.windows = latest.windows
      this.quotas.set(account, quota)
      return quota
    }
    throw new ChatGptOAuthError('cancelled', 'ChatGPT 登录状态已更改。')
  }

  async getStatus(): Promise<ChatGptOAuthStatus> {
    try {
      const { accounts, legacyAccountId } = await this.withCredentials(() => this.loadCached())
      return {
        accounts: accounts.map(account => {
          const quota = this.quotas.get(account)
          return quota ? { ...publicAccount(account), quota } : publicAccount(account)
        }),
        legacyAccountId,
      }
    } catch (error) {
      // A locked keychain must not block unrelated settings.
      return { accounts: [], error: error instanceof ChatGptOAuthError ? error.message : '无法读取本机 ChatGPT 账号。' }
    }
  }

  cancelLogin(): void {
    this.pendingLogin?.abort(new ChatGptOAuthError('cancelled', '已取消 ChatGPT 登录。'))
  }

  private cancelRefresh(accountId: string): void {
    const refresh = this.refreshes.get(accountId)
    if (!refresh) return
    this.refreshes.delete(accountId)
    refresh.controller.abort(new ChatGptOAuthError('cancelled', 'ChatGPT 登录状态已更改。'))
  }

  disconnect(accountId: string): Promise<void> {
    this.cancelLogin()
    this.cancelRefresh(accountId)
    return this.withCredentials(async () => {
      const current = await this.loadCached()
      const accounts = current.accounts.filter(account => account.accountId !== accountId)
      if (accounts.length === current.accounts.length) return
      await this.save({ ...current, accounts })
    })
  }

  async getAuthorization(options?: { accountId?: string; forceRefresh?: boolean; signal?: AbortSignal }): Promise<CodexAuthorization> {
    options?.signal?.throwIfAborted()
    const credentials = await this.withCredentials(async () => {
      const current = await this.loadCached()
      return current.accounts.find(account => account.accountId === (options?.accountId ?? current.legacyAccountId))
    })
    options?.signal?.throwIfAborted()
    if (!credentials) {
      throw new ChatGptOAuthError('not_connected', '该服务商绑定的 ChatGPT 账号未登录，请在「模型与服务商」中重新登录或选择账号。')
    }
    if (credentials.clientId !== CODEX_CLIENT_ID) {
      throw new ChatGptOAuthError('reauth_required', '已切换到 Codex OAuth，请在「模型与服务商」中重新登录 ChatGPT。')
    }
    const current = options?.forceRefresh || credentials.expiresAt - this.now() <= REFRESH_SKEW_MS
      ? await this.refreshSingleFlight(credentials, options?.signal)
      : credentials
    const claims = current.idToken ? decodeJwtPayload(current.idToken) : undefined
    const workspaceId = claims?.['https://api.openai.com/auth']?.chatgpt_account_id
    return { accessToken: current.accessToken, workspaceId }
  }

  async startLogin(options?: { accountId?: string; signal?: AbortSignal }): Promise<ChatGptOAuthAccount> {
    options?.signal?.throwIfAborted()
    this.cancelLogin()
    const login = new AbortController()
    this.pendingLogin = login
    const signal = options?.signal ? AbortSignal.any([login.signal, options.signal]) : login.signal
    try {
      return await this.login(signal, options?.accountId)
    } catch (error) {
      if (signal.aborted) throw new ChatGptOAuthError('cancelled', '已取消 ChatGPT 登录。')
      throw error
    } finally {
      if (this.pendingLogin === login) this.pendingLogin = undefined
    }
  }

  private async login(signal: AbortSignal, accountId?: string): Promise<ChatGptOAuthAccount> {
    const { accounts } = await this.withCredentials(() => this.loadCached())
    const existing = accounts.find(account => account.accountId === accountId)
    if (accountId && !existing) {
      throw new ChatGptOAuthError('not_connected', '所选 ChatGPT 账号已断开，请重新添加。')
    }
    signal.throwIfAborted()
    const { verifier, challenge } = createPkcePair()
    const state = base64UrlEncode(randomBytes(24))
    const nonce = base64UrlEncode(randomBytes(24))
    const callback = await this.waitForCallback(
      {
        selectAccount: !existing && accounts.length > 0,
        challenge,
        state,
        nonce,
      },
      signal,
    )

    signal.throwIfAborted()
    const tokenBody = await this.exchangeAuthorizationCode({ ...callback, verifier }, signal)
    const credentials = this.buildStoredCredentials(tokenBody, nonce)

    return this.withCredentials(async () => {
      const current = await this.loadCached()
      if (current.legacyIdentity && current.legacyAccountId) {
        if (credentials.accountId === current.legacyAccountId) {
          throw new ChatGptOAuthError('oauth_error', '授权响应缺少区分工作区成员所需的账号信息。')
        }
        if (credentials.accountId === current.legacyIdentity) credentials.accountId = current.legacyAccountId
      }
      const previous = current.accounts.find(account => account.accountId === credentials.accountId)
      if (existing && credentials.accountId !== existing.accountId) {
        throw new ChatGptOAuthError('oauth_error', '登录的账号与所选账号不一致。要使用新账号，请从「添加服务商」进入。')
      }
      const accounts = previous
        ? current.accounts.map(account => account === previous ? credentials : account)
        : [...current.accounts, credentials]
      await this.save({
        ...current,
        legacyAccountId: current.legacyAccountId ?? credentials.accountId,
        accounts,
      }, signal)
      this.cancelRefresh(credentials.accountId)
      return publicAccount(credentials)
    })
  }

  private waitForCallback(
    params: {
      selectAccount: boolean
      challenge: string
      state: string
      nonce: string
    },
    signal: AbortSignal,
  ): Promise<{ code: string; redirectUri: string }> {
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

      const finishOk = (value: { code: string; redirectUri: string }): void => {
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
          finishError(new ChatGptOAuthError(errorParam === 'access_denied' ? 'cancelled' : 'oauth_error', detail))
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

        finishOk({ code, redirectUri })
        return {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' },
          body: callbackHtmlPage('已收到 ChatGPT 授权', '可以关闭这个标签页，返回 Hanekawa 查看登录结果。', true),
        }
      }

      this.callbackListener.listen(handleRequest).then((bound) => {
        if (settled) {
          bound.close()
          return
        }
        redirectUri = bound.redirectUri
        closeServer = bound.close

        const authorizeUrl = new URL(`${this.issuer}/oauth/authorize`)
        authorizeUrl.searchParams.set('client_id', CODEX_CLIENT_ID)
        authorizeUrl.searchParams.set('id_token_add_organizations', 'true')
        authorizeUrl.searchParams.set('codex_cli_simplified_flow', 'true')
        authorizeUrl.searchParams.set('originator', CODEX_ORIGINATOR)
        if (params.selectAccount) authorizeUrl.searchParams.set('prompt', 'select_account')
        authorizeUrl.searchParams.set('response_type', 'code')
        authorizeUrl.searchParams.set('scope', CHATGPT_OAUTH_SCOPES.join(' '))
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
    params: { code: string; verifier: string; redirectUri: string },
    signal?: AbortSignal,
  ): Promise<TokenResponseBody> {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CODEX_CLIENT_ID,
      code: params.code,
      code_verifier: params.verifier,
      redirect_uri: params.redirectUri,
    })
    return this.postTokenRequest(form, '换取访问令牌失败', signal)
  }

  private async refreshSingleFlight(
    current: StoredChatGptCredentials,
    signal?: AbortSignal,
  ): Promise<StoredChatGptCredentials> {
    const { accountId } = current
    let refresh = this.refreshes.get(accountId)
    if (!refresh) {
      const controller = new AbortController()
      const result = this.performRefresh(current, controller.signal).finally(() => {
        if (!controller.signal.aborted) this.refreshes.delete(accountId)
      })
      refresh = { controller, result }
      this.refreshes.set(accountId, refresh)
    }
    const { result } = refresh
    if (!signal) return result
    return new Promise<StoredChatGptCredentials>((resolve, reject) => {
      const onAbort = (): void => reject(new DOMException('The operation was aborted.', 'AbortError'))
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      result.then(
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
    session.throwIfAborted()
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: current.clientId,
      refresh_token: current.refreshToken,
      scope: 'openid profile email',
    })
    const body = await this.postTokenRequest(form, '刷新 ChatGPT 令牌失败', session)

    const claims = body.id_token ? decodeJwtPayload(body.id_token) : undefined
    const authClaim = claims?.['https://api.openai.com/auth']
    const expiresInSec = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600
    if (claims && current.idToken) {
      const previous = decodeJwtPayload(current.idToken)
      const workspace = previous?.['https://api.openai.com/auth']?.chatgpt_account_id
      if ((previous?.sub && claims.sub && previous.sub !== claims.sub)
        || (workspace && authClaim?.chatgpt_account_id && workspace !== authClaim.chatgpt_account_id)) {
        throw new ChatGptOAuthError('reauth_required', '刷新返回了不同的 ChatGPT 账号，请重新登录。')
      }
    }
    const next: StoredChatGptCredentials = {
      ...current,
      accessToken: body.access_token!,
      refreshToken: body.refresh_token ?? current.refreshToken,
      idToken: body.id_token ?? current.idToken,
      expiresAt: this.now() + expiresInSec * 1000,
      scope: body.scope ?? current.scope,
      email: claims?.email ?? current.email,
      name: claims?.name ?? current.name,
      planType: authClaim?.chatgpt_plan_type ?? current.planType,
      updatedAt: this.now(),
    }
    return this.withCredentials(async () => {
      session.throwIfAborted()
      const stored = await this.loadCached()
      if (!stored.accounts.includes(current)) throw new ChatGptOAuthError('cancelled', 'ChatGPT 登录状态已更改。')
      await this.save({
        ...stored,
        accounts: stored.accounts.map(account => account === current ? next : account),
      }, session)
      const quota = this.quotas.get(current)
      if (quota) this.quotas.set(next, quota)
      return next
    })
  }

  private async postTokenRequest(
    form: URLSearchParams,
    failurePrefix: string,
    signal?: AbortSignal,
  ): Promise<TokenResponseBody> {
    let response: Response
    try {
      response = await this.fetchImpl(`${this.issuer}/oauth/token`, {
        redirect: 'error',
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
    expectedNonce: string,
  ): StoredChatGptCredentials {
    const claims = body.id_token ? decodeJwtPayload(body.id_token) : undefined
    if (claims) {
      if (claims.iss && claims.iss.replace(/\/+$/, '') !== this.issuer) {
        throw new ChatGptOAuthError('oauth_error', `ID Token 签发者不匹配：${claims.iss}`)
      }
      if (claims.nonce && claims.nonce !== expectedNonce) {
        throw new ChatGptOAuthError('oauth_error', 'ID Token nonce 校验失败。')
      }
      if (typeof claims.exp === 'number' && claims.exp * 1000 <= this.now()) {
        throw new ChatGptOAuthError('oauth_error', 'ID Token 已过期。')
      }
    }

    const accountId = identityKey(claims)
    if (!accountId) throw new ChatGptOAuthError('oauth_error', 'Codex 登录响应缺少账号信息。')
    const authClaim = claims?.['https://api.openai.com/auth']
    const expiresInSec = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600
    return {
      version: 1,
      clientId: CODEX_CLIENT_ID,
      accessToken: body.access_token!,
      ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
      ...(body.id_token ? { idToken: body.id_token } : {}),
      expiresAt: this.now() + expiresInSec * 1000,
      ...(body.scope ? { scope: body.scope } : {}),
      ...(claims?.email ? { email: claims.email } : {}),
      ...(claims?.name ? { name: claims.name } : {}),
      ...(authClaim?.chatgpt_plan_type ? { planType: authClaim.chatgpt_plan_type } : {}),
      accountId,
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
        server.once('error', (error: NodeJS.ErrnoException) => {
          reject(error.code === 'EADDRINUSE' ? new Error('登录端口 1455 已被占用，请结束其他 Codex 登录后重试。') : error)
        })
        server.listen(CALLBACK_PORT, '127.0.0.1', () => {
          resolve({
            redirectUri: `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`,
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
