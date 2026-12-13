import { homedir } from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { CallToolRequest, ListToolsRequest } from '@modelcontextprotocol/sdk/types.js'
import type { McpServerConfig } from './types.js'

const DEFAULT_MCP_TIMEOUT_MS = 60_000
const DEFAULT_RECONNECT_ATTEMPTS = 5
const DEFAULT_RECONNECT_BASE_DELAY_MS = 500
const DEFAULT_RECONNECT_MAX_DELAY_MS = 8_000
type ListedMcpTool = Awaited<ReturnType<Client['listTools']>>['tools'][number]

export interface ManagedMcpClientOptions {
  onClose?(): void
  onReconnect?(client: Client): Promise<void> | void
  onReconnectFailed?(error: Error): Promise<void> | void
  onToolsChanged?(client: Client, tools: ListedMcpTool[]): Promise<void> | void
  reconnectAttempts?: number
  reconnectBaseDelayMs?: number
  reconnectMaxDelayMs?: number
}

export interface McpToolClient {
  callTool: Client['callTool']
}

export function getMcpTimeoutMs(config: McpServerConfig): number {
  if (config.timeoutMs === undefined) return DEFAULT_MCP_TIMEOUT_MS
  if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1) {
    throw new Error('"timeoutMs" must be a positive integer')
  }
  return config.timeoutMs
}

/**
 * Connects one server, trying each transport the config allows in order.
 *
 * Remote servers get two attempts: Streamable HTTP first, then the older SSE
 * transport, which is the only way to tell the two apart — a server that speaks
 * just SSE rejects the initial POST. Every attempt needs its own `Client`; the
 * SDK's is single-use once `connect` has failed.
 */
export async function connectMcpServer(config: McpServerConfig, options: ManagedMcpClientOptions = {}): Promise<Client> {
  const timeoutMs = getMcpTimeoutMs(config)
  const factories = transportFactories(config)
  let lastError: unknown
  for (const makeTransport of factories) {
    const client = newClient(options)
    try {
      await client.connect(makeTransport(), { timeout: timeoutMs })
      return client
    } catch (error) {
      client.onclose = undefined
      await client.close().catch(() => {})
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/** The transports to try, in order. Throws when the config cannot make one. */
function transportFactories(config: McpServerConfig): (() => Transport)[] {
  if (config.transport === 'stdio') {
    if (!config.command) {
      throw new Error('stdio transport requires "command"')
    }
    if (config.args !== undefined && (!Array.isArray(config.args) || config.args.some((arg) => typeof arg !== 'string'))) {
      throw new Error('stdio transport "args" must be an array of strings')
    }

    let env: Record<string, string> | undefined
    if (config.env || config.envPassthrough?.length) {
      env = { ...getDefaultEnvironment() }
      if (config.envPassthrough) {
        for (const key of config.envPassthrough) {
          const trimmed = key.trim()
          if (trimmed && process.env[trimmed] !== undefined) {
            env[trimmed] = process.env[trimmed]!
          }
        }
      }
      if (config.env) {
        for (const [k, v] of Object.entries(config.env)) {
          if (k.trim()) env[k.trim()] = v
        }
      }
    }

    let cwd: string | undefined = config.cwd?.trim()
    if (cwd) {
      if (cwd === '~') {
        cwd = homedir()
      } else if (cwd.startsWith('~/') || cwd.startsWith('~\\')) {
        cwd = path.join(homedir(), cwd.slice(2))
      }
    }

    const command = config.command
    const args = config.args
    return [
      () =>
        new StdioClientTransport({
          command,
          args,
          ...(env ? { env } : {}),
          ...(cwd ? { cwd } : {}),
        }),
    ]
  }

  if (config.transport === 'sse') {
    if (!config.url) {
      throw new Error('sse transport requires "url"')
    }
    let url: URL
    try {
      url = new URL(config.url)
    } catch {
      throw new Error(`sse transport "url" is not a valid URL: ${config.url}`)
    }
    // `new URL` accepts anything with a scheme — `localhost:3000` parses, and the
    // transport then fails deep inside `fetch` with "unknown scheme".
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`sse transport "url" must be http or https: ${config.url}`)
    }
    const headers = config.headers && Object.keys(config.headers).length > 0 ? { ...config.headers } : undefined
    const init = headers ? { requestInit: { headers } } : {}
    return [
      () => new StreamableHTTPClientTransport(url, init),
      () => new SSEClientTransport(url, init),
    ]
  }

  throw new Error(`Unsupported transport: ${config.transport}`)
}

/** One client, wired to the caller's callbacks. */
function newClient(options: ManagedMcpClientOptions): Client {
  const client: Client = new Client({ name: 'hanekawa', version: '0.1.0' }, {
    listChanged: options.onToolsChanged
      ? {
          tools: {
            autoRefresh: true,
            debounceMs: 100,
            onChanged: (error, tools) => {
              if (error) {
                void options.onReconnectFailed?.(error)
                return
              }
              if (tools) void options.onToolsChanged?.(client, tools)
            },
          },
        }
      : undefined,
  })
  client.onclose = () => {
    options.onClose?.()
  }
  return client
}

export async function disconnectMcpServer(client: Client): Promise<void> {
  await client.close()
}

export class ManagedMcpClient implements McpToolClient {
  private client: Client | undefined
  private connecting: Promise<Client> | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private intentionalClose = false

  constructor(
    private readonly config: McpServerConfig,
    private readonly options: ManagedMcpClientOptions = {},
    private readonly establish: typeof connectMcpServer = connectMcpServer,
  ) {}

  async connect(): Promise<Client> {
    // Only an explicit connect can start a new lifetime after close.
    if (!this.connecting) this.intentionalClose = false
    return this.acquire()
  }

  private cancelRetry(): void {
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
  }

  async close(): Promise<void> {
    this.intentionalClose = true
    this.cancelRetry()
    const current = this.client
    this.client = undefined
    if (current) await this.dispose(current)
    // The connection owner disposes any arrival after close, exactly once.
    await this.connecting?.catch(() => {})
  }

  private async dispose(client: Client): Promise<void> {
    client.onclose = undefined
    await client.close().catch(() => {})
  }

  async callTool(
    params: CallToolRequest['params'],
    resultSchema?: Parameters<Client['callTool']>[1],
    options?: Parameters<Client['callTool']>[2],
  ): ReturnType<Client['callTool']> {
    const current = await this.acquire(0)
    try {
      return await current.callTool(params, resultSchema, options)
    } catch (error) {
      if (!isMcpSessionExpiredError(error)) throw error
      // Another call may already have replaced this specific session.
      const client = await this.acquire(0, current)
      return client.callTool(params, resultSchema, options)
    }
  }

  async listTools(
    params?: ListToolsRequest['params'],
    options?: Parameters<Client['listTools']>[1],
  ): ReturnType<Client['listTools']> {
    const client = await this.acquire(0)
    return client.listTools(params, options)
  }

  /** Initial handshake (no attempt), demand (0), and retries (1+) share one flight. */
  private async acquire(attempt?: number, expired?: Client): Promise<Client> {
    if (this.intentionalClose) throw new Error('Cannot reconnect: client was intentionally closed')
    if (this.connecting) return this.connecting
    if (this.client && this.client !== expired) return this.client

    this.cancelRetry()
    const stale = this.client
    this.client = undefined
    this.connecting = this.open(stale, attempt !== undefined)
    try {
      return await this.connecting
    } catch (error) {
      if (attempt !== undefined && !this.intentionalClose) {
        this.scheduleReconnect(attempt + 1)
        void this.options.onReconnectFailed?.(error instanceof Error ? error : new Error(String(error)))
      }
      throw error
    } finally {
      this.connecting = undefined
    }
  }

  private async open(stale: Client | undefined, recovering: boolean): Promise<Client> {
    if (stale) await this.dispose(stale)
    if (this.intentionalClose) throw new Error('Closed before reconnect')
    const client = await this.establish(this.config, {
      ...this.options,
      // A failed transport handshake never owned the live session.
      onClose: undefined,
      onToolsChanged: this.options.onToolsChanged && ((source, tools) => {
        if (this.client === source) return this.options.onToolsChanged?.(source, tools)
      }),
    })
    let disconnected = false
    client.onclose = () => {
      disconnected = true
      if (this.client !== client) return
      this.client = undefined
      this.options.onClose?.()
      this.scheduleReconnect(1)
    }
    try {
      if (!this.intentionalClose && recovering) await this.options.onReconnect?.(client)
      if (this.intentionalClose || disconnected) throw new Error('Connection closed during setup')
      this.client = client
      return client
    } catch (error) {
      await this.dispose(client)
      throw error
    }
  }

  private scheduleReconnect(attempt: number): void {
    if (this.intentionalClose || this.client || this.reconnectTimer !== undefined) return
    const maxAttempts = this.options.reconnectAttempts ?? DEFAULT_RECONNECT_ATTEMPTS
    if (attempt > maxAttempts) return

    const baseDelay = this.options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS
    const maxDelay = this.options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS
    const delay = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1))
    const timer = setTimeout(() => {
      // A cancelled callback may already be queued. Only this generation owns it.
      if (this.reconnectTimer !== timer) return
      this.reconnectTimer = undefined
      if (this.intentionalClose || this.client || this.connecting) return
      // acquire owns reporting and backoff, also when a demand beat the timer.
      void this.acquire(attempt).catch(() => {})
    }, delay)
    this.reconnectTimer = timer
  }
}

export async function connectManagedMcpServer(
  config: McpServerConfig,
  options: ManagedMcpClientOptions = {},
): Promise<ManagedMcpClient> {
  const manager = new ManagedMcpClient(config, options)
  await manager.connect()
  return manager
}

export function isMcpSessionExpiredError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  const code = record.code
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()

  // Match MCP session-level errors that are transient and recoverable by
  // reconnecting. Deliberately do NOT match generic 'unauthorized' (401)
  // which indicates a credentials problem that reconnecting won't fix.
  return code === -32000
    || (code === -32001 && message.includes('session'))
    || message.includes('connection closed')
    || message.includes('session not found')
    || message.includes('session expired')
    || message.includes('mcp-session-id')
}
