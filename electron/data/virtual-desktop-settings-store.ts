import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import {
  defaultVirtualDesktopConfig,
  virtualDesktopConfigSchema,
  type VirtualDesktopConfig,
} from '../../src/shared/virtual-desktop'
import type { StoredVirtualDesktopSettings, VirtualDesktopSettingsPort } from '../domain/virtual-desktop'

const persistedFileSchema = z.object({
  version: z.literal(1),
  config: virtualDesktopConfigSchema,
  encryptedCredential: z.string().max(4096).optional(),
}).strict()

type PersistedFile = z.infer<typeof persistedFileSchema>

export interface CredentialCipher {
  isAvailable(): boolean
  encrypt(plainText: string): Buffer
  decrypt(cipherText: Buffer): string
}

export class VirtualDesktopSettingsStore implements VirtualDesktopSettingsPort {
  private readonly filePath: string
  private writeChain: Promise<void> = Promise.resolve()

  constructor(
    userDataDir: string,
    private readonly cipher: CredentialCipher,
  ) {
    this.filePath = join(userDataDir, 'virtual-desktop-settings.json')
  }

  private async readRaw(): Promise<PersistedFile> {
    try {
      const text = await readFile(this.filePath, 'utf8')
      const parsed = persistedFileSchema.safeParse(JSON.parse(text))
      if (parsed.success) return parsed.data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Fall back to defaults on corrupted file without throwing into startup.
      }
    }
    return { version: 1, config: defaultVirtualDesktopConfig() }
  }

  private async saveRaw(next: PersistedFile): Promise<void> {
    const dir = dirname(this.filePath)
    await mkdir(dir, { recursive: true })
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      await rename(tmp, this.filePath)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private serializeWrite<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(work, work)
    this.writeChain = next.then(() => undefined, () => undefined)
    return next
  }

  async read(): Promise<StoredVirtualDesktopSettings> {
    const raw = await this.readRaw()
    return {
      config: raw.config,
      hasSavedCredential: typeof raw.encryptedCredential === 'string' && raw.encryptedCredential.length > 0,
    }
  }

  async writeConfig(config: VirtualDesktopConfig): Promise<void> {
    const validated = virtualDesktopConfigSchema.parse(config)
    await this.serializeWrite(async () => {
      const current = await this.readRaw()
      await this.saveRaw({ ...current, config: validated })
    })
  }

  async readCredential(): Promise<string | undefined> {
    const current = await this.readRaw()
    if (!current.encryptedCredential) return undefined
    if (!this.cipher.isAvailable()) return undefined
    try {
      return this.cipher.decrypt(Buffer.from(current.encryptedCredential, 'base64'))
    } catch {
      return undefined
    }
  }

  async writeCredential(secret: string): Promise<void> {
    if (!this.cipher.isAvailable()) {
      throw new Error('当前系统安全存储不可用，无法加密保存本地凭据。')
    }
    const encrypted = this.cipher.encrypt(secret).toString('base64')
    await this.serializeWrite(async () => {
      const current = await this.readRaw()
      await this.saveRaw({ ...current, encryptedCredential: encrypted })
    })
  }

  async clearCredential(): Promise<void> {
    await this.serializeWrite(async () => {
      const current = await this.readRaw()
      const { encryptedCredential: _removed, ...rest } = current
      await this.saveRaw(rest)
    })
  }
}
