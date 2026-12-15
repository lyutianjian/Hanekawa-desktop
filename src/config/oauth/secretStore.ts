import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { withFileLock } from '../../sessions/fileLock.js'
import { getGlobalHanekawaDir } from '../../utils/paths.js'
import { ChatGptOAuthError, type SecretCipher } from './types.js'

/** Encrypted payload stored on disk. Never written to `config.json`. */
export interface StoredChatGptCredentials {
  version: 1
  /** Issued client_id (`oaiapp_...`), never `dynamic_agent_client`. */
  clientId: string
  accessToken: string
  refreshToken?: string
  idToken?: string
  /** Epoch milliseconds when `accessToken` expires. */
  expiresAt: number
  scope?: string
  email?: string
  name?: string
  planType?: string
  accountId?: string
  updatedAt: number
}

interface StoredHostIdentity {
  version: 1
  hostId: string
}

export interface ChatGptSecretStoreOptions {
  /** Override `~/.hanekawa/auth` directory (for tests). */
  authDir?: string
  cipher: SecretCipher
}

const CREDENTIALS_FILE = 'chatgpt-oauth.enc'
const HOST_FILE = 'chatgpt-host.json'

function defaultAuthDir(): string {
  return path.join(getGlobalHanekawaDir(), 'auth')
}

async function atomicWrite(targetPath: string, data: Buffer | string): Promise<void> {
  const dir = path.dirname(targetPath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tempPath, data, { mode: 0o600 })
  await rename(tempPath, targetPath)
}

/**
 * Persists ChatGPT OAuth credentials encrypted at rest through `SecretCipher`
 * (Electron `safeStorage` in desktop) and keeps a stable non-secret
 * `ext_agent_host_id` across restarts and logouts.
 */
export class ChatGptSecretStore {
  private readonly resolveAuthDir: () => string
  private readonly cipher: SecretCipher

  constructor(options: ChatGptSecretStoreOptions) {
    this.resolveAuthDir = () => options.authDir ?? defaultAuthDir()
    this.cipher = options.cipher
  }

  private credentialsPath(): string {
    return path.join(this.resolveAuthDir(), CREDENTIALS_FILE)
  }

  private hostPath(): string {
    return path.join(this.resolveAuthDir(), HOST_FILE)
  }

  /** Stable `urn:uuid:...` identifying this machine across restarts and sign-outs. */
  async getOrCreateHostId(): Promise<string> {
    const filePath = this.hostPath()
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
    return withFileLock(`${filePath}.lock`, async () => {
      try {
        const raw = await readFile(filePath, 'utf8')
        const parsed = JSON.parse(raw) as Partial<StoredHostIdentity>
        if (typeof parsed.hostId === 'string' && parsed.hostId.trim() !== '') {
          return parsed.hostId
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          // Corrupt host file: regenerate a fresh identifier below.
        }
      }
      const hostId = `urn:uuid:${randomUUID()}`
      const payload: StoredHostIdentity = { version: 1, hostId }
      await atomicWrite(filePath, `${JSON.stringify(payload, null, 2)}\n`)
      return hostId
    }, { requireLock: true })
  }

  async load(): Promise<StoredChatGptCredentials | undefined> {
    const filePath = this.credentialsPath()
    let ciphertext: Buffer
    try {
      ciphertext = await readFile(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    if (!this.cipher.isAvailable) {
      throw new ChatGptOAuthError(
        'storage_unavailable',
        '系统加密存储（Keychain / DPAPI）当前不可用，无法读取已保存的 ChatGPT 登录凭据。',
      )
    }
    try {
      const plaintext = this.cipher.decrypt(ciphertext)
      const parsed = JSON.parse(plaintext) as Partial<StoredChatGptCredentials>
      if (
        parsed.version !== 1
        || typeof parsed.clientId !== 'string'
        || !parsed.clientId
        || typeof parsed.accessToken !== 'string'
        || !parsed.accessToken
        || typeof parsed.expiresAt !== 'number'
      ) {
        return undefined
      }
      return parsed as StoredChatGptCredentials
    } catch {
      // Encrypted blob cannot be decrypted (e.g. keychain reset); treat as signed out.
      return undefined
    }
  }

  async save(credentials: StoredChatGptCredentials): Promise<void> {
    if (!this.cipher.isAvailable) {
      throw new ChatGptOAuthError(
        'storage_unavailable',
        '系统加密存储（Keychain / DPAPI）当前不可用，已拒绝以明文保存 ChatGPT 登录凭据。',
      )
    }
    const filePath = this.credentialsPath()
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const encrypted = this.cipher.encrypt(JSON.stringify(credentials))
    await withFileLock(`${filePath}.lock`, async () => {
      await atomicWrite(filePath, encrypted)
    }, { requireLock: true })
  }

  async clear(): Promise<void> {
    const filePath = this.credentialsPath()
    await rm(filePath, { force: true })
  }
}
