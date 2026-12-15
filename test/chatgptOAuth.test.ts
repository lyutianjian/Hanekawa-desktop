import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  CHATGPT_OAUTH_API_BASE_URL,
  CHATGPT_OAUTH_DYNAMIC_CLIENT_ID,
  ChatGptOAuthError,
  ChatGptOAuthService,
  type ChatGptOAuthTokenProvider,
  type OAuthCallbackListener,
  type SecretCipher,
} from '../src/config/oauth/index.js'
import { ConfigService } from '../src/config/service.js'
import { pingEndpoint } from '../src/config/endpointPing.js'
import { ResponsesProvider } from '../src/config/providers/responsesProvider.js'
import { classifyProbeError, probeEndpoint } from '../src/config/providers/probe.js'
import { createActiveModelRuntimeFactory } from '../src/runtime/createRuntime.js'
import { classifyError } from '../src/config/retry.js'
import { classifyTurnFailure, turnFailureCard } from '../src/desktop/renderer/model/turnFailure.js'
import {
  applySettingsIntent,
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

function barrier() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  return { wait, release }
}

// A delayed response can already be buffered when abort fires. Deliver it anyway
// so the test exercises the credential commit, independently of fetch cancellation.
function loginFixture(authDir: string, cipher = createMemoryCipher()) {
  const callback = createInMemoryCallbackHarness()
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
      cb.searchParams.set('client_id', 'oaiapp_test')
      callback.deliver(cb)
    },
    fetchImpl: async (_input: unknown, init?: RequestInit) => {
      const stage = new URLSearchParams(String(init?.body ?? '')).get('grant_type') ?? 'discovery'
      const gate = pauses.get(stage)
      if (gate) {
        pauses.delete(stage)
        gate.entered.release()
        await gate.resume.wait
      }
      if (stage === 'discovery') return new Response(null, { status: 404 })
      const token = stage === 'refresh_token' ? `refresh-${++refreshCount}` : `login-${++loginCount}`
      return Response.json({ access_token: token, refresh_token: 'refresh', expires_in: 3600 })
    },
  }
  const reopen = () => new ChatGptOAuthService(options)
  return { service: reopen(), reopen, pause }
}

describe('ChatGptOAuthService', () => {
  it('does not restore credentials when a refresh finishes after disconnect', async () => {
    await withTempDir(async (dir) => {
      const { service, reopen, pause } = loginFixture(dir)
      await service.startLogin()
      const gate = pause('refresh_token')
      const refresh = service.getAccessToken({ forceRefresh: true })
      await gate.entered.wait
      await service.disconnect()
      gate.resume.release()
      await assert.rejects(refresh, { code: 'cancelled' })
      assert.deepEqual(service.getActiveSecrets(), [])
      assert.equal((await reopen().getStatus()).connected, false)
    })
  })

  it('keeps a replacement login and its shared refresh independent of the previous session', async () => {
    await withTempDir(async (dir) => {
      const { service, reopen, pause } = loginFixture(dir)
      await service.startLogin()
      const old = pause('refresh_token')
      const stale = service.getAccessToken({ forceRefresh: true })
      await old.entered.wait
      await service.startLogin()
      const next = pause('refresh_token')
      const first = service.getAccessToken({ forceRefresh: true })
      await next.entered.wait
      old.resume.release()
      await assert.rejects(stale, { code: 'cancelled' })
      assert.equal(await reopen().getAccessToken(), 'login-2')
      const second = service.getAccessToken({ forceRefresh: true })
      await service.getStatus()
      next.resume.release()
      assert.deepEqual(await Promise.all([first, second]), ['refresh-2', 'refresh-2'])
    })
  })

  for (const stage of ['discovery', 'authorization_code']) {
    it(`cancels a login during ${stage} without persisting its late response`, async () => {
      await withTempDir(async (dir) => {
        const { service, reopen, pause } = loginFixture(dir)
        const gate = pause(stage)
        const login = service.startLogin()
        await gate.entered.wait
        service.cancelLogin()
        gate.resume.release()
        await assert.rejects(login, { code: 'cancelled' })
        assert.equal((await reopen().getStatus()).connected, false)
      })
    })
  }

  it('orders disconnect after an already started credential write', async () => {
    await withTempDir(async (dir) => {
      const cipher = createMemoryCipher()
      const { service, reopen } = loginFixture(dir, cipher)
      await service.startLogin()
      const encrypt = cipher.encrypt
      let disconnected: Promise<void> | undefined
      cipher.encrypt = (plaintext) => {
        disconnected = service.disconnect()
        return encrypt(plaintext)
      }
      await assert.rejects(service.getAccessToken({ forceRefresh: true }), { code: 'cancelled' })
      await disconnected
      assert.equal((await reopen().getStatus()).connected, false)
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
      assert.equal(await service.getAccessToken(), 'login-1')
      assert.equal(await reopen().getAccessToken(), 'login-1')
    })
  })

  it('completes dynamic registration OAuth login, stores encrypted credentials, and reuses issued client_id', async () => {
    await withTempDir(async (authDir) => {
      let nowMs = 1_700_000_000_000
      const issuer = 'https://auth.example.test'
      const authorizeRequests: URL[] = []
      const tokenForms: URLSearchParams[] = []
      let expectedChallenge = ''
      let lastNonce = ''
      const issuedClientId = 'oaiapp_test_12345'
      const callback = createInMemoryCallbackHarness()

      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === `${issuer}/.well-known/openid-configuration`) {
          return new Response(JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/api/accounts/authorize`,
            token_endpoint: `${issuer}/api/accounts/oauth/token`,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        if (url === `${issuer}/api/accounts/oauth/token` && init?.method === 'POST') {
          const form = new URLSearchParams(String(init.body ?? ''))
          tokenForms.push(form)
          if (form.get('grant_type') === 'authorization_code') {
            const verifier = form.get('code_verifier') ?? ''
            const actualChallenge = createHash('sha256').update(verifier).digest().toString('base64url')
            assert.equal(actualChallenge, expectedChallenge)
            assert.equal(form.get('client_id'), issuedClientId)
            assert.equal(form.get('resource'), CHATGPT_OAUTH_API_BASE_URL)
            return new Response(JSON.stringify({
              access_token: 'oa_access_initial_secret',
              refresh_token: 'oa_refresh_initial_secret',
              expires_in: 3600,
              id_token: makeFakeJwt({
                iss: issuer,
                sub: 'user-sub-1',
                aud: [CHATGPT_OAUTH_API_BASE_URL, issuedClientId],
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
          if (url.searchParams.get('client_id') === CHATGPT_OAUTH_DYNAMIC_CLIENT_ID) {
            redirectUri.searchParams.set('client_id', issuedClientId)
          }
          const cbRes = callback.deliver(redirectUri)
          assert.equal(cbRes.status, 200)
        },
      })

      // First login uses dynamic_agent_client + hostId + agent_name_hint.
      const status = await service.startLogin()
      assert.equal(status.connected, true)
      assert.equal(status.email, 'alice@example.com')
      assert.equal(status.planType, 'plus')
      assert.equal(status.accountId, 'acct-1')
      assert.equal(authorizeRequests[0]?.searchParams.get('client_id'), CHATGPT_OAUTH_DYNAMIC_CLIENT_ID)
      assert.equal(authorizeRequests[0]?.searchParams.get('agent_name_hint'), 'Hanekawa')
      const hostId1 = authorizeRequests[0]?.searchParams.get('ext_agent_host_id')
      assert.ok(hostId1?.startsWith('urn:uuid:'))

      // Credentials on disk are encrypted (no plaintext access token).
      const onDisk = await readFile(path.join(authDir, 'chatgpt-oauth.enc'), 'utf8')
      assert.equal(onDisk.includes('oa_access_initial_secret'), false)

      // Active secrets are exposed for redaction.
      assert.deepEqual(service.getActiveSecrets(), ['oa_access_initial_secret', 'oa_refresh_initial_secret'])

      // Re-login reuses the issued client_id instead of dynamic_agent_client.
      await service.startLogin()
      assert.equal(authorizeRequests[1]?.searchParams.get('client_id'), issuedClientId)
      assert.equal(authorizeRequests[1]?.searchParams.get('ext_agent_host_id'), null)

      // Disconnect clears credentials but preserves persistent hostId.
      await service.disconnect()
      assert.equal((await service.getStatus()).connected, false)
      assert.deepEqual(service.getActiveSecrets(), [])

      await service.startLogin()
      assert.equal(authorizeRequests[2]?.searchParams.get('client_id'), CHATGPT_OAUTH_DYNAMIC_CLIENT_ID)
      assert.equal(authorizeRequests[2]?.searchParams.get('ext_agent_host_id'), hostId1)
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
        if (url === `${issuer}/.well-known/openid-configuration`) {
          return new Response(JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/oauth/token`,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        if (url === `${issuer}/oauth/token` && init?.method === 'POST') {
          const form = new URLSearchParams(String(init.body ?? ''))
          if (form.get('grant_type') === 'authorization_code') {
            return new Response(JSON.stringify({
              access_token: 'tok-v1',
              refresh_token: 'ref-v1',
              expires_in: 300,
              client_id: 'oaiapp_singleflight',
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
          cb.searchParams.set('client_id', 'oaiapp_singleflight')
          callback.deliver(cb)
        },
      })

      await service.startLogin()
      assert.equal(await service.getAccessToken(), 'tok-v1')

      // Move within refresh skew window; 5 concurrent callers trigger 1 refresh.
      nowMs += 250_000
      const tokens = await Promise.all([
        service.getAccessToken(),
        service.getAccessToken(),
        service.getAccessToken(),
        service.getAccessToken(),
        service.getAccessToken(),
      ])
      assert.deepEqual(tokens, ['tok-v2', 'tok-v2', 'tok-v2', 'tok-v2', 'tok-v2'])
      assert.equal(refreshCount, 1)

      // Revoked refresh token yields reauth_required (classified as non-retryable auth).
      failRefresh = true
      await assert.rejects(
        () => service.getAccessToken({ forceRefresh: true }),
        (error: unknown) => {
          assert.ok(error instanceof ChatGptOAuthError)
          assert.equal(error.code, 'reauth_required')
          assert.equal(classifyError(error), 'auth')
          return true
        },
      )
    })
  })

  it('refuses plaintext credential persistence when OS encryption is unavailable', async () => {
    await withTempDir(async (authDir) => {
      const issuer = 'https://auth.example.test'
      const callback = createInMemoryCallbackHarness()

      const fetchImpl: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === `${issuer}/.well-known/openid-configuration`) {
          return new Response(JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/oauth/token`,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        if (url === `${issuer}/oauth/token`) {
          return new Response(JSON.stringify({
            access_token: 'tok-secret',
            refresh_token: 'ref-secret',
            expires_in: 3600,
            client_id: 'oaiapp_enc',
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
          cb.searchParams.set('client_id', 'oaiapp_enc')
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
      auth: { type: 'chatgpt-oauth' },
      baseUrl: 'https://custom.example.test/v1',
    } as const
    const oauthTokenProvider = { getAccessToken: async () => 'test-bearer', getActiveSecrets: () => [] }
    const requests: Array<[string, string | null, string | undefined]> = []
    t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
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
    assert.deepEqual(requests, ['models', 'models', 'responses'].map((route) =>
      [`https://api.openai.com/v1/${route}`, 'Bearer test-bearer', 'error']))
  })

  it('injects dynamic Bearer token, omits Codex spoofing headers, and refreshes once on 401', async () => {
    const seenHeaders: Array<Record<string, string> | undefined> = []
    let tokenVersion = 1
    let forceRefreshCalls = 0
    const tokenProvider: ChatGptOAuthTokenProvider = {
      getAccessToken: async (options) => {
        if (options?.forceRefresh) {
          forceRefreshCalls += 1
          tokenVersion = 2
        }
        return `oauth-token-v${tokenVersion}`
      },
      getActiveSecrets: () => [`oauth-token-v${tokenVersion}`],
    }

    const provider = new ResponsesProvider(
      {
        provider: 'openai-responses',
        model: 'gpt-5',
        auth: { type: 'chatgpt-oauth' },
      },
      { oauthTokenProvider: tokenProvider },
    )

    // Verify the underlying OpenAI client does NOT spoof Codex headers and targets official v1 URL.
    const internalClient = (provider as unknown as {
      client: { baseURL: string; _options?: { defaultHeaders?: Record<string, string> } }
    }).client
    assert.equal(internalClient.baseURL, CHATGPT_OAUTH_API_BASE_URL)
    assert.equal(internalClient._options?.defaultHeaders?.originator, undefined)
    assert.equal(internalClient._options?.defaultHeaders?.['User-Agent'], undefined)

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
    assert.equal(seenHeaders[0]?.['session-id'], undefined)
    assert.equal(seenHeaders[0]?.['thread-id'], undefined)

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
        auth: { type: 'chatgpt-oauth' },
        oauthTokenProvider: tokenProvider,
      })
      assert.equal(probed.ok, true)
      if (probed.ok) {
        assert.deepEqual(probed.models, [
          { id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 272_000 },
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
      chatGptOAuth: { connected: false },
      ...partial,
    }
  }

  it('switches a custom endpoint to OAuth without offering or using its API key address', () => {
    const endpoint = { name: 'gateway', provider: 'openai', baseUrl: 'https://custom.example.test/v1', apiKey: 'key' }
    const snapshot = snapshotWith({ endpoints: [endpoint] })
    const editing = applySettingsIntent({ ...createSettingsState(), open: true, category: 'provider', snapshot },
      { kind: 'edit-endpoint', name: endpoint.name })
    const oauth = applySettingsIntent(editing.state, { kind: 'draft-field', field: 'authMode', value: 'chatgpt-oauth' })
    const started = applySettingsIntent(oauth.state, { kind: 'chatgpt-oauth-login' })
    const connected = applySettingsIntent(started.state, {
      kind: 'chatgpt-oauth-result', action: 'login', result: { status: { connected: true } },
    })
    assert.equal(connected.probe?.baseUrl, CHATGPT_OAUTH_API_BASE_URL)
    assert.equal(connected.probe?.apiKey, undefined)
    const form = settingsView(connected.state).form
    assert.ok(form?.kind === 'provider')
    assert.ok(!form.fields.some((field) => field.id === 'baseUrl' || field.id === 'apiKey'))
    assert.deepEqual(draftToChanges(connected.state.draft!, connected.state.snapshot!), [{
      scope: 'provider', kind: 'set-endpoint', name: endpoint.name, provider: 'openai-responses',
      auth: { type: 'chatgpt-oauth' }, baseUrl: CHATGPT_OAUTH_API_BASE_URL,
    }])
    const back = applySettingsIntent(connected.state, { kind: 'draft-field', field: 'authMode', value: 'api-key' })
    assert.deepEqual(back.state.draft, editing.state.draft)
  })

  it('starts browser login on new-chatgpt-oauth-endpoint, auto-probes on success, and saves OAuth endpoint', () => {
    const base: SettingsState = {
      ...createSettingsState(),
      open: true,
      category: 'provider',
      projectRoot: '/tmp/p',
      snapshot: snapshotWith(),
    }

    const started = applySettingsIntent(base, { kind: 'new-chatgpt-oauth-endpoint' })
    assert.deepEqual(started.oauthAction, { kind: 'start' })
    assert.equal(started.state.chatGptOAuthBusy, 'login')
    assert.equal(started.state.draft?.kind, 'endpoint')
    if (started.state.draft?.kind === 'endpoint') {
      assert.equal(started.state.draft.authMode, 'chatgpt-oauth')
      assert.equal(started.state.draft.provider, 'openai-responses')
      // Cannot save before login completes.
      const blocked = draftToChanges(
        { ...started.state.draft, models: [{ rowId: 'r1', model: 'gpt-5', displayName: '', contextWindow: '', maxOutputTokens: '', supportedEfforts: [], thinkingOff: false, inputPrice: '', outputPrice: '', cacheWritePrice: '', cacheReadPrice: '', currency: 'USD' }] },
        started.state.snapshot!,
      )
      assert.ok('error' in blocked)
    }

    // Login succeeds -> automatically triggers model list probe.
    const loggedIn = applySettingsIntent(started.state, {
      kind: 'chatgpt-oauth-result',
      action: 'login',
      result: {
        status: { connected: true, email: 'bob@example.com', planType: 'pro', accountId: 'acct-bob' },
        settings: snapshotWith({
          chatGptOAuth: { connected: true, email: 'bob@example.com', planType: 'pro', accountId: 'acct-bob' },
        }),
      },
    })
    assert.equal(loggedIn.state.chatGptOAuthBusy, undefined)
    assert.deepEqual(loggedIn.probe, {
      seq: 1,
      provider: 'openai-responses',
      baseUrl: CHATGPT_OAUTH_API_BASE_URL,
      auth: { type: 'chatgpt-oauth' },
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
