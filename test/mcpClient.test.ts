import test from 'node:test'
import assert from 'node:assert/strict'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { ManagedMcpClient, connectMcpServer, isMcpSessionExpiredError } from '../src/services/mcp/client.js'

test('isMcpSessionExpiredError detects closed and expired MCP sessions', () => {
  assert.equal(isMcpSessionExpiredError(Object.assign(new Error('Connection closed'), { code: -32000 })), true)
  assert.equal(isMcpSessionExpiredError(Object.assign(new Error('Session not found'), { code: -32001 })), true)
  assert.equal(isMcpSessionExpiredError(new Error('Bad Request: Mcp-Session-Id header is required')), true)
  // Generic 'Unauthorized' is NOT a session expiry — it's a credentials issue
  // that reconnecting won't fix.
  assert.equal(isMcpSessionExpiredError(Object.assign(new Error('Unauthorized'), { name: 'UnauthorizedError' })), false)
})

test('a remote server config is rejected before any connection is attempted', async () => {
  await assert.rejects(
    connectMcpServer({ transport: 'sse' }),
    /sse transport requires "url"/,
  )
  await assert.rejects(
    // Parses as a URL — scheme `localhost:` — but would fail deep inside `fetch`.
    connectMcpServer({ transport: 'sse', url: 'localhost:3000' }),
    /must be http or https/,
  )
})

test('isMcpSessionExpiredError ignores unrelated request failures', () => {
  assert.equal(isMcpSessionExpiredError(Object.assign(new Error('Method not found'), { code: -32601 })), false)
  assert.equal(isMcpSessionExpiredError(new Error('Tool failed')), false)
  assert.equal(isMcpSessionExpiredError(null), false)
})

const settled = () => new Promise<void>((resolve) => setImmediate(resolve))

/** Fake only the transport boundary. The manager owns all timers and callbacks. */
function connections() {
  let attempts = 0
  let refreshes = 0
  const failures: string[] = []
  const clients: Client[] = []
  const closed: number[] = []
  const io = {
    beforeConnect: async () => {},
    beforeRefresh: async () => {},
    call: async (_id: number) => {},
  }
  const manager = new ManagedMcpClient({ transport: 'stdio' }, {
    reconnectBaseDelayMs: 30,
    reconnectAttempts: 2,
    onReconnect: async () => { refreshes++; await io.beforeRefresh() },
    onReconnectFailed: (error) => { failures.push(error.message) },
  }, async () => {
    const id = ++attempts
    await io.beforeConnect()
    const client = {
      close: async () => { closed.push(id) },
      listTools: async () => ({ tools: [{ name: String(id), inputSchema: { type: 'object' } }] }),
      callTool: async () => { await io.call(id); return { content: [] } },
    } as unknown as Client
    clients.push(client)
    return client
  })
  return { manager, io, clients, closed, failures, counts: () => ({ attempts, refreshes }) }
}

test('demand cancels the old timer and shares one recovery; a stale close cannot retire the new client', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { manager, clients, closed, counts } = connections()
  const old = await manager.connect()
  const disconnected = old.onclose!
  disconnected()
  const [one, two] = await Promise.all([manager.listTools(), manager.listTools()])
  assert.equal(one.tools[0]?.name, '2')
  assert.deepEqual(one, two)
  disconnected()
  t.mock.timers.tick(300)
  await settled()
  assert.equal(await manager.connect(), clients[1])
  assert.deepEqual(counts(), { attempts: 2, refreshes: 1 })
  assert.deepEqual(closed, [])
  await manager.close()
})

test('failed demand keeps bounded backoff; demand during the timed handshake joins that flight', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { manager, io, failures, counts } = connections()
  ;(await manager.connect()).onclose!()
  io.beforeConnect = async () => { throw new Error('offline') }
  await assert.rejects(manager.listTools(), /offline/)
  t.mock.timers.tick(30)
  await settled()
  assert.deepEqual(failures, ['offline', 'offline'])
  let finish!: () => void
  io.beforeConnect = () => new Promise<void>((resolve) => { finish = resolve })
  t.mock.timers.tick(59)
  assert.equal(counts().attempts, 3)
  t.mock.timers.tick(1)
  const waiting = manager.listTools()
  finish()
  assert.equal((await waiting).tools[0]?.name, '4')
  t.mock.timers.tick(600)
  assert.deepEqual(counts(), { attempts: 4, refreshes: 1 })
  await manager.close()
})

test('session expiry really replaces a live client; late expiry from that old client reuses the replacement', async () => {
  const { manager, io, closed, counts } = connections()
  await manager.connect()
  let rejectLate!: (error: Error) => void
  let late = true
  io.call = async (id) => {
    if (id !== 1) return
    if (!late) throw new Error('Session expired')
    late = false
    return new Promise<void>((_, reject) => { rejectLate = reject })
  }
  const first = manager.callTool({ name: 'read' })
  await settled()
  await manager.callTool({ name: 'read' })
  rejectLate(new Error('Session expired'))
  await first
  assert.deepEqual(closed, [1])
  assert.deepEqual(counts(), { attempts: 2, refreshes: 1 })
  await manager.close()
})

test('close cancels scheduled recovery and owns an in-flight arrival without publishing it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const inFlight of [false, true]) {
    const { manager, io, failures, closed, counts } = connections()
    ;(await manager.connect()).onclose!()
    let finish!: () => void
    io.beforeConnect = () => new Promise<void>((resolve) => { finish = resolve })
    if (inFlight) t.mock.timers.tick(30)
    const stopped = manager.close()
    if (inFlight) finish()
    await stopped
    t.mock.timers.tick(300)
    await settled()
    await assert.rejects(manager.listTools(), /intentionally closed/)
    assert.deepEqual(failures, [])
    assert.deepEqual(counts(), { attempts: inFlight ? 2 : 1, refreshes: 0 })
    assert.deepEqual(closed, inFlight ? [2] : [])
  }
})

test('a failed tool refresh disposes the candidate, then retries instead of sharing half-ready tools', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { manager, io, closed, counts } = connections()
  ;(await manager.connect()).onclose!()
  io.beforeRefresh = async () => { throw new Error('refresh failed') }
  await assert.rejects(manager.listTools(), /refresh failed/)
  assert.deepEqual(closed, [2])
  io.beforeRefresh = async () => {}
  t.mock.timers.tick(30)
  await settled()
  assert.equal((await manager.listTools()).tools[0]?.name, '3')
  assert.deepEqual(counts(), { attempts: 3, refreshes: 2 })
  await manager.close()
})
