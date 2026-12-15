import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod/v3'
import { withFileLock } from '../../sessions/fileLock.js'
import { getGlobalHanekawaDir } from '../../utils/paths.js'
import { ChatGptOAuthError, type SecretCipher } from './types.js'

/** Encrypted payload stored on disk. Never written to `config.json`. */
const credentialsSchema = z.object({
  version: z.literal(1),
  clientId: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().optional(),
  idToken: z.string().optional(),
  expiresAt: z.number(),
  scope: z.string().optional(),
  email: z.string().optional(),
  name: z.string().optional(),
  planType: z.string().optional(),
  accountId: z.string().min(1),
  updatedAt: z.number(),
})

const accountsSchema = z.object({
  version: z.literal(2),
  legacyAccountId: z.string().optional(),
  // A v1 workspace-only key must keep pointing at its original user after sign-out.
  legacyIdentity: z.string().optional(),
  accounts: z.array(credentialsSchema),
})

// The original single login could lack identity claims. Give it a stable
// local key so opening the settings dialog never needs to rewrite the file.
const storedSchema = z.union([
  accountsSchema,
  credentialsSchema.extend({ accountId: z.string().default('legacy') })
    .transform(account => ({ version: 2 as const, legacyAccountId: account.accountId, accounts: [account] })),
])

export type StoredChatGptCredentials = z.infer<typeof credentialsSchema>
export type StoredChatGptAccounts = z.infer<typeof accountsSchema>

export interface ChatGptSecretStoreOptions {
  /** Override `~/.hanekawa/auth` directory (for tests). */
  authDir?: string
  cipher: SecretCipher
}

const CREDENTIALS_FILE = 'chatgpt-oauth.enc'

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
 * (Electron `safeStorage` in desktop).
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

  async load(): Promise<StoredChatGptAccounts> {
    const filePath = this.credentialsPath()
    let ciphertext: Buffer
    try {
      ciphertext = await readFile(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 2, accounts: [] }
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
      return storedSchema.parse(JSON.parse(plaintext))
    } catch (error) {
      throw new ChatGptOAuthError('storage_unavailable', '无法读取本机 ChatGPT 账号，已保留原有凭据。', error)
    }
  }

  async save(credentials: StoredChatGptAccounts): Promise<void> {
    if (!credentials.accounts.length && !credentials.legacyAccountId) {
      await rm(this.credentialsPath(), { force: true })
      return
    }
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
}
