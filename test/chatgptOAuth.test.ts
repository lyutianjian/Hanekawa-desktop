import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  CHATGPT_OAUTH_API_BASE_URL,
  CODEX_CLIENT_ID,
  ChatGptOAuthError,
  ChatGptOAuthService,
  type ChatGptOAuthTokenProvider,
  type OAuthCallbackListener,
  type SecretCipher,
} from '../src/config/oauth/index.js'
import { parseCodexQuota, quotaFromHeaders } from '../src/config/oauth/codex.js'
import { ConfigService } from '../src/config/service.js'
import { pingEndpoint } from '../src/config/endpointPing.js'
import { ResponsesProvider } from '../src/config/providers/responsesProvider.js'
import { classifyProbeError, probeEndpoint } from '../src/config/providers/probe.js'
import { createActiveModelRuntimeFactory } from '../src/runtime/createRuntime.js'
import { classifyError } from '../src/config/retry.js'
import { classifyTurnFailure, turnFailureCard } from '../src/desktop/renderer/model/turnFailure.js'
import {
  applySettingsIntent,
  codexQuotaTargets,
  withCodexQuota,
  createSettingsState,
  draftToChanges,
  settingsView,
  type SettingsState,
} from '../src/desktop/renderer/model/settings.js'
import type { WireSettingsSnapshot } from '../src/desktop/shellProtocol.js'

function createMemoryCipher(available = true): SecretCipher {
  const prefix = Buffer.from('ENCv1:')
  return {
    get isAvailable() {
      return available
    },
    encrypt(plaintext: string): Buffer {
      return Buffer.concat([prefix, Buffer.from(plaintext, 'utf8').reverse()])
    },
    decrypt(ciphertext: Buffer): string {
      assert.equal(ciphertext.subarray(0, prefix.length).toString('utf8'), 'ENCv1:')
      return ciphertext.subarray(prefix.length).reverse().toString('utf8')
    },
  }
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.fake-sig`
}

function createInMemoryCallbackHarness(): {
  listener: OAuthCallbackListener
  deliver: (callbackUrl: URL) => { status: number; body: string }
} {
  let handler: ((req: { method?: string; url?: string }) => { status: number; body: string }) | undefined
  const listener: OAuthCallbackListener = {
    listen: async (onRequest) => {
      handler = onRequest
      return {
        redirectUri: 'http://127.0.0.1:43210/auth/callback',
        close: () => {
          handler = undefined
        },
      }
    },
  }
  return {
    listener,
    deliver: (callbackUrl: URL) => {
      assert.ok(handler, 'callback listener should be active')
      return handler({ method: 'GET', url: `${callbackUrl.pathname}${callbackUrl.search}` })
    },
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hanekawa-oauth-test-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function tokenFor(service: ChatGptOAuthService, options?: Parameters<ChatGptOAuthService['getAuthorization']>[0]) {
  return (await service.getAuthorization(options)).accessToken
}

function barrier() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  return { wait, release }
}

// A delayed response can already be buffered when abort fires. Deliver it anyway
// so the test exercises the credential commit, independently of fetch cancellation.
function loginFixture(authDir: string, cipher = createMemoryCipher(), usage?: (headers: Headers) => Response | Promise<Response>) {
  const callback = createInMemoryCallbackHarness()
  let subject = 'alice'
  let workspace: string | undefined
  let loginCount = 0
  let refreshCount = 0
  const pauses = new Map<string, ReturnType<typeof pause>>()
  function pause(stage: string) {
    const entered = barrier()
    const resume = barrier()
    const gate = { entered, resume }
    pauses.set(stage, gate)
    return gate
  }
  const options = {
    authDir,
    cipher,
    callbackListener: callback.listener,
    openExternal(raw: string) {
      const url = new URL(raw)
      const cb = new URL(url.searchParams.get('redirect_uri')!)
      cb.searchParams.set('state', url.searchParams.get('state')!)
      cb.searchParams.set('code', 'code')
      callback.deliver(cb)
    },
    fetchImpl: async (_input: unknown, init?: RequestInit) => {
      if (init?.method !== 'POST') {
        assert.equal(_input, 'https://chatgpt.com/backend-api/wham/usage')
        assert.equal(init?.redirect, 'error')
        assert.ok(usage)
        return usage(new Headers(init.headers))
      }
      const stage = new URLSearchParams(String(init.body)).get('grant_type')!
      assert.equal(new URLSearchParams(String(init.body)).get('client_id'), CODEX_CLIENT_ID)
      const gate = pauses.get(stage)
      if (gate) {
        pauses.delete(stage)
        gate.entered.release()
        await gate.resume.wait
      }
      const token = stage === 'refresh_token' ? `refresh-${++refreshCount}` : `login-${++loginCount}`
      if (stage === 'refresh_token') return Response.json({ access_token: token, expires_in: 3600 })
      return Response.json({
        access_token: token, refresh_token: `refresh-${subject}`, expires_in: 3600,
        id_token: makeFakeJwt({
          sub: subject, email: `${subject}@example.com`,
          'https://api.openai.com/auth': { chatgpt_account_id: workspace },
        }),
      })
    },
  }
  const reopen = () => new ChatGptOAuthService(options)
  function setSubject(value: string, workspaceId?: string): void {
    subject = value
    workspace = workspaceId
  }
  return { service: reopen(), reopen, pause, setSubject }
}

describe('Codex quota', () => {
  it('uses actual window lengths, skips placeholder resets and merges partial headers', () => {
    const quota = parseCodexQuota({
      plan_type: 'plus', credits: { balance: '14.50' },
      rate_limit: {
        primary_window: { used_percent: 75, limit_window_seconds: 604800, reset_at: 9000 },
        secondary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1000 },
      },
    }, 100)
    assert.deepEqual(quota.windows, [
      { minutes: 300, usedPercent: 0 }, { minutes: 10080, usedPercent: 75, resetsAt: 9000000 },
    ])
    assert.equal(quota.credits, 14.5)
    const updated = quotaFromHeaders(new Headers({
      'x-codex-primary-used-percent': '97.5', 'x-codex-primary-window-minutes': '300',
      'x-codex-primary-reset-after-seconds': '400',
    }), 200, quota)
    assert.deepEqual(updated?.windows[0], { minutes: 300, usedPercent: 97.5, resetsAt: 400200 })
    assert.deepEqual(updated?.windows[1], quota.windows[1])
    assert.equal(quotaFromHeaders(new Headers(), 300, quota), undefined)
    assert.throws(() => parseCodexQuota({}, 100))
  })

  it('queries the chosen workspace, retries a 401 once and isolates account snapshots', async () => {
    await withTempDir(async dir => {
      const tokens: string[] = []
      const { service, setSubject } = loginFixture(dir, createMemoryCipher(), headers => {
        tokens.push(headers.get('authorization')!)
        assert.equal(headers.get('chatgpt-account-id'), 'workspace')
        if (tokens.length === 1) return new Response(null, { status: 401 })
        if (tokens.length > 2) return new Response(null, { status: 503 })
        return Response.json({ rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000 } } })
      })
      await service.startLogin()
      setSubject('bob', 'workspace')
      const bob = await service.startLogin()
      const quota = await service.refreshQuota(bob.accountId)
      assert.deepEqual(tokens, ['Bearer login-2', 'Bearer refresh-1'])
      await assert.rejects(service.refreshQuota(bob.accountId), /503/)
      const status = await service.getStatus()
      assert.equal(status.accounts[0]?.quota, undefined)
      assert.deepEqual(status.accounts[1]?.quota, quota)
      assert.ok(!JSON.stringify(status).includes('refresh-1'))
      await service.disconnect(bob.accountId)
      service.observeQuota('refresh-1', new Headers({ 'x-codex-primary-used-percent': '99', 'x-codex-primary-window-minutes': '300' }))
      assert.equal((await service.getStatus()).accounts[0]?.quota, undefined)
    })
  })
})

describe('ChatGptOAuthService', () => {
  it('keeps accounts separate across refresh, re-login, sign-out and restart', async () => {
    await withTempDir(async (dir) => {
      const { service, reopen, pause, setSubject } = loginFixture(dir)
      await service.startLogin()
      setSubject('bob')
      await service.startLogin()
      const alice = { accountId: 'alice' }
      const bob = { accountId: 'bob' }
      assert.equal(await tokenFor(service, alice), 'login-1')
      assert.equal(await tokenFor(service, bob), 'login-2')
      assert.equal(await tokenFor(service), 'login-1')
      const status = await service.getStatus()
      assert.deepEqual(status.accounts.map(account => account.email), ['alice@example.com', 'bob@example.com'])
      for (const secret of service.getActiveSecrets()) assert.ok(!JSON.stringify(status).includes(secret))
      assert.ok(service.getActiveSecrets().includes('refresh-alice'))
      assert.ok(service.getActiveSecrets().includes('refresh-bob'))
      await assert.rejects(service.startLogin(alice), { code: 'oauth_error' })
      assert.equal(await tokenFor(service, alice), 'login-1')
      await service.startLogin(bob)
      assert.equal((await service.getStatus()).accounts.length, 2)
      const gate = pause('refresh_token')
      const delayed = tokenFor(service, { ...alice, forceRefresh: true })
      await gate.entered.wait
      assert.equal(await tokenFor(service, { ...bob, forceRefresh: true }), 'refresh-1')
      assert.equal(await tokenFor(reopen(), alice), 'login-1')
      await service.disconnect(alice.accountId)
      gate.resume.release()
      await assert.rejects(delayed, { code: 'cancelled' })
      const restored = reopen()
      await assert.rejects(tokenFor(restored, alice), { code: 'not_connected' })
      await assert.rejects(tokenFor(restored), { code: 'not_connected' })
      assert.equal(await tokenFor(restored, bob), 'refresh-1')
      assert.ok(!restored.getActiveSecrets().includes('refresh-alice'))
    })
  })

  it('reads an encrypted single login and keeps its original endpoint key when adding a second account', async () => {
    await withTempDir(async (dir) => {
      const cipher = createMemoryCipher()
      const file = path.join(dir, 'chatgpt-oauth.enc')
      const old = cipher.encrypt(JSON.stringify({
        version: 1, accountId: 'workspace', clientId: 'oaiapp_old', accessToken: 'original',
        idToken: makeFakeJwt({ sub: 'alice', 'https://api.openai.com/auth': { chatgpt_account_id: 'workspace' } }),
        updatedAt: Date.now(), expiresAt: Date.now() + 3600000,
      }))
      await writeFile(file, old)
      const { service, reopen, setSubject } = loginFixture(dir, cipher)
      assert.equal((await service.getStatus()).accounts[0]?.needsLogin, true)
      await assert.rejects(service.getAuthorization(), { code: 'reauth_required' })
      assert.deepEqual(await readFile(file), old)
      setSubject('bob', 'workspace')
      const bob = await service.startLogin()
      const restored = reopen()
      await assert.rejects(restored.getAuthorization({ accountId: 'workspace' }), { code: 'reauth_required' })
      await assert.rejects(restored.getAuthorization(), { code: 'reauth_required' })
      assert.equal(await tokenFor(restored, { accountId: bob.accountId }), 'login-1')
      await restored.disconnect('workspace')
      const reconnected = reopen()
      setSubject('alice', 'workspace')
      assert.equal((await reconnected.startLogin()).accountId, 'workspace')
      assert.equal(await tokenFor(reconnected), 'login-2')
      assert.equal(await tokenFor(reconnected, { accountId: bob.accountId }), 'login-1')
    })
  })

  it('does not restore credentials when a refresh finishes after disconnect', async () => {
    await withTempDir(async (dir) => {
      const { service, reopen, pause } = loginFixture(dir)
      await service.startLogin()
      const gate = pause('refresh_token')
      const refresh = tokenFor(service, { forceRefresh: true })
      await gate.entered.wait
      await service.disconnect('alice')
      gate.resume.release()
      await assert.rejects(refresh, { code: 'cancelled' })
      assert.deepEqual(service.getActiveSecrets(), [])
      assert.equal((await reopen().getStatus()).accounts.length, 0)
    })
  })

  it('keeps a replacement login and its shared refresh independent of the previous session', async () => {
    await withTempDir(async (dir) => {
      const { service, reopen, pause } = loginFixture(dir)
      await service.startLogin()
      const old = pause('refresh_token')
      const stale = tokenFor(service, { forceRefresh: true })
      await old.entered.wait
      await service.startLogin()
      const next = pause('refresh_token')
      const first = tokenFor(service, { forceRefresh: true })
      await next.entered.wait
      old.resume.release()
      await assert.rejects(stale, { code: 'cancelled' })
      assert.equal(await tokenFor(reopen()), 'login-2')
      const second = tokenFor(service, { forceRefresh: true })
      await service.getStatus()
      next.resume.release()
      assert.deepEqual(await Promise.all([first, second]), ['refresh-2', 'refresh-2'])
    })
  })

  it('cancels a login during exchange without persisting a late response', async () => {
    await withTempDir(async (dir) => {
      const { service, reopen, pause } = loginFixture(dir)
      const gate = pause('authorization_code')
      const login = service.startLogin()
      await gate.entered.wait
      service.cancelLogin()
      gate.resume.release()
      await assert.rejects(login, { code: 'cancelled' })
      assert.equal((await reopen().getStatus()).accounts.length, 0)
    })
  })

  it('orders disconnect after an already started credential write', async () => {
    await withTempDir(async (dir) => {
      const cipher = createMemoryCipher()
      const { service, reopen } = loginFixture(dir, cipher)
      await service.startLogin()
      const encrypt = cipher.encrypt
      let disconnected: Promise<void> | undefined
      cipher.encrypt = (plaintext) => {
        disconnected = service.disconnect('alice')
        return encrypt(plaintext)
      }
      await assert.rejects(tokenFor(service, { forceRefresh: true }), { code: 'cancelled' })
      await disconnected
      assert.equal((await reopen().getStatus()).accounts.length, 0)
    })
  })

  it('preserves the current account if a replacement login is cancelled during the disk write', async () => {
    await withTempDir(async (dir) => {
      const cipher = createMemoryCipher()
      const { service, reopen } = loginFixture(dir, cipher)
      await service.startLogin()
      const encrypt = cipher.encrypt
      cipher.encrypt = (plaintext) => {
        cipher.encrypt = encrypt
        service.cancelLogin()
        return encrypt(plaintext)
      }
      await assert.rejects(service.startLogin(), { code: 'cancelled' })
      assert.equal(await tokenFor(service), 'login-1')
      assert.equal(await tokenFor(reopen()), 'login-1')
    })
  })

  it('uses Codex PKCE login and stores encrypted credentials', async () => {
    await withTempDir(async (authDir) => {
      let nowMs = 1_700_000_000_000
      const issuer = 'https://auth.example.test'
      const authorizeRequests: URL[] = []
      const tokenForms: URLSearchParams[] = []
      let expectedChallenge = ''
      let lastNonce = ''
      const callback = createInMemoryCallbackHarness()

      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === `${issuer}/oauth/token` && init?.method === 'POST') {
          const form = new URLSearchParams(String(init.body ?? ''))
          tokenForms.push(form)
          if (form.get('grant_type') === 'authorization_code') {
            const verifier = form.get('code_verifier') ?? ''
            const actualChallenge = createHash('sha256').update(verifier).digest().toString('base64url')
            assert.equal(actualChallenge, expectedChallenge)
            assert.equal(form.get('client_id'), CODEX_CLIENT_ID)
            assert.equal(form.has('resource'), false)
            return new Response(JSON.stringify({
              access_token: 'oa_access_initial_secret',
              refresh_token: 'oa_refresh_initial_secret',
              expires_in: 3600,
              id_token: makeFakeJwt({
                iss: issuer,
                sub: 'user-sub-1',
                aud: [CHATGPT_OAUTH_API_BASE_URL, CODEX_CLIENT_ID],
                nonce: lastNonce,
                exp: Math.floor((nowMs + 3_600_000) / 1000),
                email: 'alice@example.com',
                name: 'Alice',
                'https://api.openai.com/auth': {
                  chatgpt_plan_type: 'plus',
                  chatgpt_account_id: 'acct-1',
                },
              }),
            }), { status: 200, headers: { 'Content-Type': 'application/json' } })
          }
        }
        return new Response('not found', { status: 404 })
      }

      const service = new ChatGptOAuthService({
        authDir,
        cipher: createMemoryCipher(true),
        issuer,
        fetchImpl,
        callbackListener: callback.listener,
        now: () => nowMs,
        openExternal: (urlString) => {
          const url = new URL(urlString)
          authorizeRequests.push(url)
          expectedChallenge = url.searchParams.get('code_challenge') ?? ''
          lastNonce = url.searchParams.get('nonce') ?? ''
          const redirectUri = new URL(url.searchParams.get('redirect_uri')!)
          redirectUri.searchParams.set('code', 'auth-code-1')
          redirectUri.searchParams.set('state', url.searchParams.get('state')!)
          const cbRes = callback.deliver(redirectUri)
          assert.equal(cbRes.status, 200)
        },
      })

      const status = await service.startLogin()
      assert.equal(status.email, 'alice@example.com')
      assert.equal(status.planType, 'plus')
      assert.equal(status.accountId, 'acct-1:user-sub-1')
      assert.equal(authorizeRequests[0]?.searchParams.get('client_id'), CODEX_CLIENT_ID)
      assert.equal(authorizeRequests[0]?.pathname, '/oauth/authorize')
      assert.equal(authorizeRequests[0]?.searchParams.get('codex_cli_simplified_flow'), 'true')
      assert.equal(authorizeRequests[0]?.searchParams.get('scope'), 'openid profile email offline_access api.connectors.read api.connectors.invoke')
      assert.equal((await service.getAuthorization()).workspaceId, 'acct-1')

      // Credentials on disk are encrypted (no plaintext access token).
      const onDisk = await readFile(path.join(authDir, 'chatgpt-oauth.enc'), 'utf8')
      assert.equal(onDisk.includes('oa_access_initial_secret'), false)

      // Active secrets are exposed for redaction.
      assert.deepEqual(service.getActiveSecrets().slice(0, 2), ['oa_access_initial_secret', 'oa_refresh_initial_secret'])

      await service.startLogin({ accountId: status.accountId })
      assert.equal(authorizeRequests[1]?.searchParams.get('client_id'), CODEX_CLIENT_ID)
      assert.equal(authorizeRequests[1]?.searchParams.get('ext_agent_host_id'), null)

      await service.disconnect(status.accountId)
      assert.equal((await service.getStatus()).accounts.length, 0)
      assert.deepEqual(service.getActiveSecrets(), [])

      await service.startLogin()
      assert.equal(authorizeRequests[2]?.searchParams.get('client_id'), CODEX_CLIENT_ID)
    })
  })

  it('deduplicates concurrent token refreshes and throws reauth_required on invalid_grant', async () => {
    await withTempDir(async (authDir) => {
      let nowMs = 1_700_000_000_000
      const issuer = 'https://auth.example.test'
      let refreshCount = 0
      let failRefresh = false
      const callback = createInMemoryCallbackHarness()

      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === `${issuer}/oauth/token` && init?.method === 'POST') {
          const form = new URLSearchParams(String(init.body ?? ''))
          if (form.get('grant_type') === 'authorization_code') {
            return new Response(JSON.stringify({
              access_token: 'tok-v1',
              refresh_token: 'ref-v1',
              expires_in: 300,
              id_token: makeFakeJwt({ sub: 'alice' }),
            }), { status: 200, headers: { 'Content-Type': 'application/json' } })
          }
          if (form.get('grant_type') === 'refresh_token') {
            refreshCount += 1
            await new Promise((resolve) => setTimeout(resolve, 25))
            if (failRefresh) {
              return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'revoked' }), {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
              })
            }
            return new Response(JSON.stringify({
              access_token: 'tok-v2',
              refresh_token: 'ref-v2',
              expires_in: 3600,
            }), { status: 200, headers: { 'Content-Type': 'application/json' } })
          }
        }
        return new Response('not found', { status: 404 })
      }

      const service = new ChatGptOAuthService({
        authDir,
        cipher: createMemoryCipher(true),
        issuer,
        fetchImpl,
        callbackListener: callback.listener,
        now: () => nowMs,
        openExternal: (urlString) => {
          const url = new URL(urlString)
          const cb = new URL(url.searchParams.get('redirect_uri')!)
          cb.searchParams.set('code', 'c1')
          cb.searchParams.set('state', url.searchParams.get('state')!)
          callback.deliver(cb)
        },
      })

      await service.startLogin()
      assert.equal(await tokenFor(service), 'tok-v1')

      // Move within refresh skew window; 5 concurrent callers trigger 1 refresh.
      nowMs += 250_000
      const tokens = await Promise.all([
        tokenFor(service),
        tokenFor(service),
        tokenFor(service),
        tokenFor(service),
        tokenFor(service),
      ])
      assert.deepEqual(tokens, ['tok-v2', 'tok-v2', 'tok-v2', 'tok-v2', 'tok-v2'])
      assert.equal(refreshCount, 1)

      // Revoked refresh token yields reauth_required (classified as non-retryable auth).
      failRefresh = true
      await assert.rejects(
        () => tokenFor(service, { forceRefresh: true }),
        (error: unknown) => {
          assert.ok(error instanceof ChatGptOAuthError)
          assert.equal(error.code, 'reauth_required')
          assert.equal(classifyError(error), 'auth')
          return true
        },
      )
    })
  })

  it('reports a locked credential store without losing accounts or blocking other settings', async () => {
    await withTempDir(async dir => {
      await loginFixture(dir).service.startLogin()
      const file = path.join(dir, 'chatgpt-oauth.enc')
      const before = await readFile(file)
      const locked = loginFixture(dir, createMemoryCipher(false)).service
      const status = await locked.getStatus()
      assert.match(status.error ?? '', /加密存储/)
      assert.deepEqual(status.accounts, [])
      await assert.rejects(locked.startLogin(), { code: 'storage_unavailable' })
      assert.deepEqual(await readFile(file), before)
    })
  })

  it('refuses plaintext credential persistence when OS encryption is unavailable', async () => {
    await withTempDir(async (authDir) => {
      const issuer = 'https://auth.example.test'
      const callback = createInMemoryCallbackHarness()

      const fetchImpl: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === `${issuer}/oauth/token`) {
          return new Response(JSON.stringify({
            access_token: 'tok-secret',
            refresh_token: 'ref-secret',
            expires_in: 3600,
            id_token: makeFakeJwt({ sub: 'alice' }),
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        return new Response('not found', { status: 404 })
      }

      const service = new ChatGptOAuthService({
        authDir,
        cipher: createMemoryCipher(false),
        issuer,
        fetchImpl,
        callbackListener: callback.listener,
        openExternal: (urlString) => {
          const url = new URL(urlString)
          const cb = new URL(url.searchParams.get('redirect_uri')!)
          cb.searchParams.set('code', 'c1')
          cb.searchParams.set('state', url.searchParams.get('state')!)
          callback.deliver(cb)
        },
      })
      await assert.rejects(
        () => service.startLogin(),
        (error: unknown) => error instanceof ChatGptOAuthError && error.code === 'storage_unavailable',
      )
    })
  })
})

describe('ResponsesProvider & probeEndpoint with ChatGPT OAuth', () => {
  it('pins OAuth probe, ping and SDK traffic to OpenAI even with a custom URL in stored config', async (t) => {
    const endpoint = {
      provider: 'openai-responses',
      auth: { type: 'chatgpt-oauth', accountId: 'bob' },
      baseUrl: 'https://custom.example.test/v1',
    } as const
    const oauthTokenProvider: ChatGptOAuthTokenProvider = {
      getAuthorization: async options => ({ accessToken: options?.accountId === 'bob' ? 'test-bearer' : 'wrong-account', workspaceId: 'work' }),
      getActiveSecrets: () => [],
    }
    const requests: Array<[string, string | null, string | undefined]> = []
    t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
      assert.equal(new Headers(init.headers).get('chatgpt-account-id'), 'work')
      assert.equal(new Headers(init.headers).get('originator'), 'codex_cli_rs')
      requests.push([String(input), new Headers(init.headers).get('authorization'), init.redirect])
      if (init.method === 'POST') {
        const event = { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } }
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      }
      return Response.json({ models: [] })
    })
    await probeEndpoint({ ...endpoint, oauthTokenProvider })
    await pingEndpoint(endpoint, { oauthTokenProvider })
    const provider = new ResponsesProvider({ ...endpoint, model: 'gpt-5' }, { oauthTokenProvider })
    await provider.createMessage({
      model: 'gpt-5', messages: [], cacheSource: 'agent:oauth-destination', retry: { maxRetries: 0 },
    })
    assert.deepEqual(requests, ['models?client_version=0.177.3', 'models?client_version=0.177.3', 'responses'].map((route) =>
      [`https://chatgpt.com/backend-api/codex/${route}`, 'Bearer test-bearer', 'error']))
  })

  it('records Codex limit headers and stops retrying when the plan is exhausted', async (t) => {
    let calls = 0
    let used: string | null = null
    t.mock.method(globalThis, 'fetch', async () => {
      calls++
      return Response.json({ error: { type: 'usage_limit_reached', message: 'Plan limit' } }, {
        status: 429, headers: { 'x-codex-primary-used-percent': '100' },
      })
    })
    const provider = new ResponsesProvider({
      provider: 'openai-responses', model: 'gpt-5', auth: { type: 'chatgpt-oauth' },
    }, { oauthTokenProvider: {
      getAuthorization: async () => ({ accessToken: 'token' }),
      getActiveSecrets: () => [],
      observeQuota: (_, headers) => { used = headers.get('x-codex-primary-used-percent') },
    } })
    await assert.rejects(provider.createMessage({
      model: 'gpt-5', messages: [], cacheSource: 'agent:quota-error', retry: { maxRetries: 1 },
    }), { code: 'usage_limit_reached', status: 429 })
    assert.equal(used, '100')
    assert.equal(calls, 1)
    assert.equal(classifyTurnFailure({ code: 'usage_limit_reached', status: 429, error: 'Plan limit' }), 'quota')
  })

  it('shares one OAuth refresh across the field fallback of a logical request', async (t) => {
    const refreshes: boolean[] = []
    const requests: Array<{ include: boolean; authorization: string | null }> = []
    const statuses = [401, 400, 401, 401, 200]
    let tokenVersion = 0
    t.mock.method(globalThis, 'fetch', async (_input: string | URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      requests.push({ include: Object.hasOwn(body, 'include'), authorization: new Headers(init.headers).get('authorization') })
      const status = statuses.shift()
      assert.ok(status !== undefined, 'no unexpected SDK request')
      if (status === 200) {
        const event = { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } }
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      }
      return Response.json({ error: status === 400
        ? { message: 'Unsupported parameter: include', param: 'include', type: 'invalid_request_error' }
        : { message: 'unauthorized', type: 'invalid_request_error' },
      }, { status })
    })
    const model = 'oauth-field-refresh-limit'
    const provider = new ResponsesProvider({
      provider: 'openai-responses', model, auth: { type: 'chatgpt-oauth', accountId: 'fixture' },
    }, {
      oauthTokenProvider: {
        getAuthorization: async (options) => {
          refreshes.push(!!options?.forceRefresh)
          if (options?.forceRefresh) tokenVersion++
          return { accessToken: `fixture-${tokenVersion}`, workspaceId: 'fixture' }
        },
        getActiveSecrets: () => [],
      },
    })
    const request = { model, messages: [], cacheSource: 'agent:oauth-field-refresh-limit' as const, retry: { maxRetries: 0 } }
    await assert.rejects(provider.createMessage(request), { status: 401 })
    assert.deepEqual(refreshes, [false, true, false])
    assert.deepEqual(requests, [
      { include: true, authorization: 'Bearer fixture-0' },
      { include: true, authorization: 'Bearer fixture-1' },
      { include: false, authorization: 'Bearer fixture-1' },
    ])

    // A new logical request gets its own refresh budget, and the failed
    // fallback did not suppress include on that request.
    await provider.createMessage(request)
    assert.deepEqual(refreshes.slice(3), [false, true])
    assert.deepEqual(requests.slice(3), [
      { include: true, authorization: 'Bearer fixture-1' },
      { include: true, authorization: 'Bearer fixture-2' },
    ])
  })

  it('sends Codex conversation headers and refreshes once on 401', async () => {
    const seenHeaders: Array<Record<string, string> | undefined> = []
    let tokenVersion = 1
    let forceRefreshCalls = 0
    const tokenProvider: ChatGptOAuthTokenProvider = {
      getAuthorization: async (options) => {
        assert.equal(options?.accountId, 'alice')
        if (options?.forceRefresh) {
          forceRefreshCalls += 1
          tokenVersion = 2
        }
        return { accessToken: `oauth-token-v${tokenVersion}`, workspaceId: 'alice-workspace' }
      },
      getActiveSecrets: () => [`oauth-token-v${tokenVersion}`],
    }

    const provider = new ResponsesProvider(
      {
        provider: 'openai-responses',
        model: 'gpt-5',
        auth: { type: 'chatgpt-oauth', accountId: 'alice' },
      },
      { oauthTokenProvider: tokenProvider },
    )

    // Install stub responses.create that returns 401 on v1 token and succeeds on v2 token.
    ;(provider as unknown as { client: unknown }).client = {
      baseURL: CHATGPT_OAUTH_API_BASE_URL,
      responses: {
        create: (_payload: Record<string, unknown>, options?: { headers?: Record<string, string> }) => ({
          withResponse: async () => {
            seenHeaders.push(options?.headers)
            if (options?.headers?.Authorization !== 'Bearer oauth-token-v2') {
              throw Object.assign(new Error('token expired'), { status: 401 })
            }
            const completed = {
              type: 'response.completed',
              response: {
                id: 'resp_1',
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    role: 'assistant',
                    content: [{ type: 'output_text', text: 'hello from oauth' }],
                  },
                ],
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            }
            return {
              data: {
                controller: new AbortController(),
                async *[Symbol.asyncIterator]() {
                  yield completed
                },
              },
              response: new Response(null),
            }
          },
        }),
      },
    }

    const response = await provider.createMessage({
      model: 'gpt-5',
      messages: [{ id: 'u1', role: 'user', content: 'hi', createdAt: '2026-12-15T00:00:00.000Z' }],
      cacheSource: 'agent:oauth-responses-test',
      retry: { maxRetries: 0 },
    })
    assert.equal(response.content, 'hello from oauth')
    assert.equal(forceRefreshCalls, 1)
    assert.equal(seenHeaders[0]?.Authorization, 'Bearer oauth-token-v1')
    assert.equal(seenHeaders[1]?.Authorization, 'Bearer oauth-token-v2')
    assert.ok(seenHeaders[0]?.['session-id'])
    assert.equal(seenHeaders[0]?.['session-id'], seenHeaders[1]?.['thread-id'])
    assert.equal(seenHeaders[1]?.['ChatGPT-Account-Id'], 'alice-workspace')

    // Probe timeout from AbortSignal.timeout is classified as timeout, not other.
    assert.equal(classifyProbeError(new DOMException('timed out', 'TimeoutError')).reason, 'timeout')

    // Probe parses ChatGPT OAuth `{ models: [{ slug, display_name, visibility, supported_in_api }] }`
    // and refreshes once on 401.
    tokenVersion = 1
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (_input, init) => {
      const headers = new Headers(init?.headers)
      if (headers.get('authorization') !== 'Bearer oauth-token-v2') {
        return new Response(JSON.stringify({ error: { message: 'expired', code: 'invalid_api_key' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({
        models: [
          { slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list', supported_in_api: true, context_window: 272_000 },
          { slug: 'hidden-internal', display_name: 'Hidden', visibility: 'hide', supported_in_api: true },
          { slug: 'web-only-model', display_name: 'Web Only', visibility: 'list', supported_in_api: false },
        ],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch
    try {
      const probed = await probeEndpoint({
        provider: 'openai-responses',
        baseUrl: CHATGPT_OAUTH_API_BASE_URL,
        auth: { type: 'chatgpt-oauth', accountId: 'alice' },
        oauthTokenProvider: tokenProvider,
      })
      assert.equal(probed.ok, true)
      if (probed.ok) {
        assert.deepEqual(probed.models, [
          { id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 272_000 },
          { id: 'web-only-model', name: 'Web Only' },
        ])
      }
      assert.equal(forceRefreshCalls, 2)
    } finally {
      globalThis.fetch = originalFetch
    }

    // Active model runtime factory propagates oauthTokenProvider into ResponsesProvider.
    const cfg = new ConfigService('/tmp')
    cfg.setEndpoint('chatgpt', {
      provider: 'openai-responses',
      baseUrl: CHATGPT_OAUTH_API_BASE_URL,
      auth: { type: 'chatgpt-oauth' },
    })
    cfg.setModelConfig('gpt-5.4', {
      endpoint: 'chatgpt', model: 'gpt-5.4', baseUrl: 'https://old-gateway.example.test/v1',
    })
    assert.equal(cfg.resolveModel('gpt-5.4')?.baseUrl, CHATGPT_OAUTH_API_BASE_URL)
    const runtime = createActiveModelRuntimeFactory(cfg, undefined, tokenProvider)('gpt-5.4')
    assert.equal(runtime.providerName, 'openai-responses')
    assert.equal((runtime.provider as unknown as { oauthTokenProvider?: unknown }).oauthTokenProvider, tokenProvider)
  })

  it('redacts active OAuth secrets through ConfigService.redactToolOutput', () => {
    const config = new ConfigService('/tmp', {
      getDynamicSecrets: () => ['oa_live_secret_token_xyz'],
    })
    assert.equal(
      config.redactToolOutput('Authorization: Bearer oa_live_secret_token_xyz'),
      'Authorization: Bearer [REDACTED]',
    )
  })

  it('treats subscription_sharing_usage_limit_exceeded as non-retryable quota failure with App limits guidance', () => {
    const apiErr = Object.assign(new Error('You hit your subscription sharing limit.'), {
      status: 429,
      code: 'subscription_sharing_usage_limit_exceeded',
    })
    assert.equal(classifyError(apiErr), 'unknown')
    assert.equal(
      classifyTurnFailure({
        status: 429,
        code: 'subscription_sharing_usage_limit_exceeded',
        error: apiErr.message,
      }),
      'quota',
    )
    const card = turnFailureCard({
      type: 'turn_failure',
      id: 'f1',
      createdAt: '2026-12-15T00:00:00.000Z',
      userMessageId: 'u1',
      status: 429,
      code: 'subscription_sharing_usage_limit_exceeded',
      error: apiErr.message,
    })
    assert.equal(card.kind, 'quota')
    assert.match(card.hint, /App limits/)
  })
})

describe('Settings model ChatGPT OAuth flow', () => {
  const alice = { accountId: 'alice', email: 'alice@example.com', expiresAt: 123 }
  const bob = { accountId: 'acct-bob', email: 'bob@example.com', planType: 'pro', expiresAt: 456 }

  function snapshotWith(partial: Partial<WireSettingsSnapshot> = {}): WireSettingsSnapshot {
    return {
      projectRoot: '/tmp/p',
      projectName: 'p',
      saveTarget: '/tmp/config.json',
      endpoints: [],
      models: [],
      routing: {
        main: 'inherit',
        plan: 'inherit',
        compact: 'inherit',
        sessionTitle: 'off',
        subagent: [],
      },
      providers: ['anthropic', 'openai', 'openai-responses'],
      subagentTypes: ['general'],
      permissions: { localPath: '/tmp/settings.json', mode: 'default', groups: [] },
      skills: [],
      skillsDir: '/tmp/skills',
      sharedSkillsDir: '/tmp/shared-skills',
      mcpServers: [],
      contextManagement: {
        contextWindow: 200_000,
        summaryOutputTokens: 20_000,
        autoCompactReserveRatio: 0.083,
        manualCompactBufferTokens: 3_000,
        microCompactThresholdRatio: 0.9,
      },
      general: { settingsPath: '/tmp/settings.json' },
      coordination: { quietDays: 7, autoResolveDays: 30 },
      userInstructions: '',
      chatGptOAuth: { accounts: [] },
      ...partial,
    }
  }

  it('refreshes only the active accounts, deduplicates bindings and preserves the last reading on failure', () => {
    const state: SettingsState = {
      ...createSettingsState(), open: true, category: 'provider',
      snapshot: snapshotWith({
        chatGptOAuth: { accounts: [alice, bob] },
        endpoints: ['a', 'b'].map(name => ({ name, provider: 'openai-responses', auth: { type: 'chatgpt-oauth', accountId: 'alice' } })),
      }),
    }
    assert.deepEqual(codexQuotaTargets(state, 100), ['alice'])
    const updated = withCodexQuota(state, 'alice', { observedAt: 100, windows: [{ minutes: 300, usedPercent: 9 }] })
    assert.deepEqual(codexQuotaTargets(updated, 200), [])
    assert.deepEqual(codexQuotaTargets(updated, 300100), ['alice'])
    const failed = withCodexQuota(updated, 'alice', 'failed')
    assert.equal(failed.snapshot?.chatGptOAuth?.accounts[0]?.quota?.windows[0]?.usedPercent, 9)
  })

  it('binds each provider independently and discards late probe results after a switch', () => {
    const base: SettingsState = {
      ...createSettingsState(), open: true, category: 'provider',
      snapshot: snapshotWith({
        chatGptOAuth: { accounts: [alice, bob], legacyAccountId: alice.accountId },
        endpoints: [
          { name: 'chatgpt', provider: 'openai-responses', auth: { type: 'chatgpt-oauth' } },
          { name: 'work', provider: 'openai-responses', auth: { type: 'chatgpt-oauth', accountId: bob.accountId } },
        ],
        models: [{ key: 'gpt-5', model: 'gpt-5', endpoint: 'chatgpt', resolves: true }],
      }),
    }
    const edit = applySettingsIntent(base, { kind: 'edit-endpoint', name: 'work' })
    const form = settingsView(edit.state).form
    assert.ok(form?.kind === 'provider')
    assert.ok(!form.fields.some(field => field.id === 'accountId'))
    const removing = applySettingsIntent(base, { kind: 'request-remove', target: { kind: 'endpoint', name: 'chatgpt' } })
    assert.match(settingsView(removing.state).confirming?.message ?? '', /alice@example.com/)
    assert.deepEqual(applySettingsIntent(removing.state, { kind: 'confirm-remove' }).changes, [
      { scope: 'provider', kind: 'remove-endpoint', name: 'chatgpt', disconnectAccountId: 'alice' },
    ])
    assert.deepEqual(applySettingsIntent(edit.state, { kind: 'chatgpt-oauth-login', reconnect: true }).oauthAction,
      { kind: 'start', accountId: bob.accountId })
    const probe = applySettingsIntent(edit.state, { kind: 'test-endpoint' })
    assert.equal(probe.probe?.auth?.accountId, bob.accountId)
    const changed = applySettingsIntent(probe.state, { kind: 'draft-field', field: 'accountId', value: alice.accountId })
    assert.equal(changed.state, probe.state)
    const disconnect = applySettingsIntent(probe.state, { kind: 'chatgpt-oauth-disconnect' })
    assert.deepEqual(disconnect.oauthAction, { kind: 'disconnect', accountId: bob.accountId })
    const late = applySettingsIntent(disconnect.state, {
      kind: 'probe-result', seq: probe.probe!.seq, result: { ok: true, latencyMs: 1, models: [{ id: 'late' }] },
    })
    assert.equal(late.state, disconnect.state)
    const disconnected = applySettingsIntent(disconnect.state, {
      kind: 'chatgpt-oauth-result', action: 'disconnect', result: { status: { accounts: [alice], legacyAccountId: 'alice' } },
    })
    assert.ok('error' in draftToChanges(disconnected.state.draft!, disconnected.state.snapshot!))
    assert.equal(applySettingsIntent(disconnected.state, { kind: 'test-endpoint' }).probe, undefined)

    const adding = applySettingsIntent(base, { kind: 'new-endpoint' })
    const added = applySettingsIntent(adding.state, { kind: 'draft-field', field: 'authMode', value: 'chatgpt-oauth' })
    assert.equal(added.probe, undefined)
    const duplicate = applySettingsIntent(added.state, {
      kind: 'chatgpt-oauth-result', action: 'login', result: { accountId: bob.accountId, status: base.snapshot!.chatGptOAuth! },
    })
    assert.match(duplicate.state.chatGptOAuthError ?? '', /work/)
    assert.equal(duplicate.probe, undefined)
    const third = { accountId: 'third', expiresAt: 100 }
    const started = applySettingsIntent(added.state, {
      kind: 'chatgpt-oauth-result', action: 'login', result: { accountId: third.accountId, status: { accounts: [alice, bob, third], legacyAccountId: 'alice' } },
    })
    const listed = applySettingsIntent(started.state, {
      kind: 'probe-result', seq: started.probe!.seq, result: { ok: true, latencyMs: 1, models: [{ id: 'gpt-5' }] },
    })
    const picked = applySettingsIntent(listed.state, { kind: 'toggle-picked-model', id: 'gpt-5' })
    const saved = draftToChanges(picked.state.draft!, picked.state.snapshot!)
    assert.ok(Array.isArray(saved) && saved[1]?.kind === 'set-model')
    assert.equal(saved[1].model, 'gpt-5')
    assert.equal(saved[1].key, 'gpt-5 (chatgpt-2)')
  })

  it('switches a custom endpoint to OAuth without offering or using its API key address', () => {
    const endpoint = { name: 'gateway', provider: 'openai', baseUrl: 'https://custom.example.test/v1', apiKey: 'key' }
    const snapshot = snapshotWith({ endpoints: [endpoint] })
    const editing = applySettingsIntent({ ...createSettingsState(), open: true, category: 'provider', snapshot },
      { kind: 'edit-endpoint', name: endpoint.name })
    const oauth = applySettingsIntent(editing.state, { kind: 'draft-field', field: 'authMode', value: 'chatgpt-oauth' })
    const started = applySettingsIntent(oauth.state, { kind: 'chatgpt-oauth-login' })
    const connected = applySettingsIntent(started.state, {
      kind: 'chatgpt-oauth-result', action: 'login', result: { accountId: 'alice', status: { accounts: [alice] } },
    })
    assert.equal(connected.probe?.baseUrl, CHATGPT_OAUTH_API_BASE_URL)
    assert.equal(connected.probe?.apiKey, undefined)
    const form = settingsView(connected.state).form
    assert.ok(form?.kind === 'provider')
    assert.ok(!form.fields.some((field) => field.id === 'baseUrl' || field.id === 'apiKey'))
    assert.deepEqual(draftToChanges(connected.state.draft!, connected.state.snapshot!), [{
      scope: 'provider', kind: 'set-endpoint', name: endpoint.name, provider: 'openai-responses',
      auth: { type: 'chatgpt-oauth', accountId: 'alice' }, baseUrl: CHATGPT_OAUTH_API_BASE_URL,
    }])
    const back = applySettingsIntent(connected.state, { kind: 'draft-field', field: 'authMode', value: 'api-key' })
    assert.deepEqual(back.state.draft, editing.state.draft)
  })

  it('starts browser login from the provider form, auto-probes on success, and saves OAuth endpoint', () => {
    const base: SettingsState = {
      ...createSettingsState(),
      open: true,
      category: 'provider',
      projectRoot: '/tmp/p',
      snapshot: snapshotWith(),
    }

    const adding = applySettingsIntent(base, { kind: 'new-endpoint' })
    const oauth = applySettingsIntent(adding.state, { kind: 'draft-field', field: 'authMode', value: 'chatgpt-oauth' })
    assert.equal(oauth.oauthAction, undefined)
    const started = applySettingsIntent(oauth.state, { kind: 'chatgpt-oauth-login' })
    assert.deepEqual(started.oauthAction, { kind: 'start' })
    assert.equal(started.state.chatGptOAuthBusy, 'login')
    assert.equal(started.state.draft?.kind, 'endpoint')
    if (started.state.draft?.kind === 'endpoint') {
      assert.equal(started.state.draft.authMode, 'chatgpt-oauth')
      // Cannot save before login completes.
      const blocked = draftToChanges(
        { ...started.state.draft, models: [{ rowId: 'r1', model: 'gpt-5', displayName: '', contextWindow: '', maxOutputTokens: '', supportedEfforts: [], thinkingOff: false }] },
        started.state.snapshot!,
      )
      assert.ok('error' in blocked)
    }

    // Login succeeds -> automatically triggers model list probe.
    const loggedIn = applySettingsIntent(started.state, {
      kind: 'chatgpt-oauth-result',
      action: 'login',
      result: {
        accountId: bob.accountId,
        status: { accounts: [bob] },
      },
    })
    assert.equal(loggedIn.state.chatGptOAuthBusy, undefined)
    assert.deepEqual(loggedIn.probe, {
      seq: 1,
      provider: 'openai-responses',
      baseUrl: CHATGPT_OAUTH_API_BASE_URL,
      auth: { type: 'chatgpt-oauth', accountId: bob.accountId },
    })

    const view = settingsView(loggedIn.state)
    assert.equal(view.form?.kind, 'provider')
    if (view.form?.kind === 'provider') {
      assert.equal(view.form.oauth?.connected, true)
      assert.match(view.form.oauth?.summary ?? '', /bob@example\.com/)
      assert.equal(view.form.fields.some((f) => f.id === 'apiKey'), false)
    }

    // Adding a model and saving produces a ChatGPT OAuth set-endpoint change.
    const withModel = applySettingsIntent(loggedIn.state, {
      kind: 'probe-result',
      seq: 1,
      result: { ok: true, latencyMs: 42, models: [{ id: 'gpt-5' }] },
    })
    const picked = applySettingsIntent(withModel.state, { kind: 'toggle-picked-model', id: 'gpt-5' })
    const changes = draftToChanges(picked.state.draft!, picked.state.snapshot!)
    assert.ok(Array.isArray(changes))
    assert.deepEqual(changes[0], {
      scope: 'provider',
      kind: 'set-endpoint',
      name: 'chatgpt',
      provider: 'openai-responses',
      baseUrl: CHATGPT_OAUTH_API_BASE_URL,
      auth: { type: 'chatgpt-oauth', accountId: 'acct-bob' },
    })
  })
})
