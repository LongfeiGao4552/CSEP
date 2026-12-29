import { createHash, createHmac, randomBytes } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { CLIENT_PRIVACY_ALIAS, CLIENT_PRIVACY_CATEGORIES, isClientPrivacyCredentialAlias, type ClientPrivacyMapping } from '../../src/shared/ipc'
import { writeJsonAtomic } from './atomic-file'
import { ScopePath, type TaskOwnerScope } from './scope-path'
import { WriteChain } from './write-chain'

export type PrivacyVaultCipher = { available(): boolean; encrypt(value: string): Buffer; decrypt(value: Buffer): string }
const maxEntries = 1000
const maxFileBytes = 40_000_000
const alias = new RegExp(`^(?:${CLIENT_PRIVACY_ALIAS})$`)
const row = z.object({ alias: z.string().regex(alias), category: z.enum(CLIENT_PRIVACY_CATEGORIES), original: z.string().min(1).max(4096),
  at: z.number().int().nonnegative() }).strict()
// Old vaults may contain a per-entry reveal switch. Read it for compatibility, but no longer use it.
const vaultSchema = z.object({
  owner: z.string(),
  aliasKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  legacyAliases: z.record(z.string().regex(alias), z.string().regex(alias)).default({}),
  entries: z.array(row.extend({ revealEnabled: z.boolean().optional() })
    .refine(entry => (entry.category === '凭证') === isClientPrivacyCredentialAlias(entry.alias))
    .transform(({ alias, category, original, at }) => ({ alias, category, original, at }))).max(maxEntries),
  deletedAliases: z.array(z.string().regex(alias)).default([]),
}).strict()
type Mapping = z.infer<typeof row>
type Vault = Pick<z.infer<typeof vaultSchema>, 'aliasKey' | 'deletedAliases' | 'legacyAliases'> & { entries: Mapping[] }
export type PrivacyAliasFactory = (kind: string, original: string) => string
type Current = () => boolean
const summary = ({ alias, category, at }: Mapping): ClientPrivacyMapping => ({ alias, category, at })
const mappingKey = ({ category, original }: Mapping) => JSON.stringify([category, original])
const aliasKind = (value: string) => value.replace(/^\[\[SEP_(.+)_[a-f0-9]{16}_[a-f0-9]{12}\]\]$/, '$1').toLowerCase()

export function privacyAliasFactory(key: Buffer): PrivacyAliasFactory {
  return (kind, original) => {
    const id = createHmac('sha256', key).update(JSON.stringify(['client-privacy-alias-v1', kind, original])).digest('hex')
    return `[[SEP_${kind.toUpperCase()}_${id.slice(0, 16)}_${id.slice(16, 28)}]]`
  }
}

export class ClientPrivacyMappingStore {
  private readonly scopes: ScopePath
  private readonly writes = new WriteChain()
  constructor(private readonly dir: string, private readonly cipher: PrivacyVaultCipher) { this.scopes = new ScopePath(dir) }
  available() { try { return this.cipher.available() } catch { return false } }
  private file(scope: TaskOwnerScope) {
    const key = createHash('sha256').update(this.scopes.scopeKey(scope)).digest('hex')
    return join(this.dir, `privacy-mappings-v1-${key}.json`)
  }
  private async load(file: string, scope: TaskOwnerScope): Promise<Vault> {
    if (!this.available()) throw Error('系统安全存储不可用')
    let stored: string
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.nlink !== 1 || info.size > maxFileBytes ||
        (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw Error('敏感映射存储不可用')
      stored = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], deletedAliases: [], legacyAliases: {} }
      throw error
    }
    try {
      const encoded = z.object({ encrypted: z.string().min(1).max(maxFileBytes) }).strict().parse(JSON.parse(stored))
      const data = vaultSchema.parse(JSON.parse(this.cipher.decrypt(Buffer.from(encoded.encrypted, 'base64'))))
      if (data.owner !== this.scopes.scopeKey(scope)) throw Error('记录归属不匹配')
      return { entries: data.entries, deletedAliases: data.deletedAliases, aliasKey: data.aliasKey, legacyAliases: data.legacyAliases }
    } catch {
      // Parsing errors can quote decrypted text. Never attach their original cause.
      throw Error('无法读取当前账号的敏感映射')
    }
  }
  private async save(file: string, scope: TaskOwnerScope, vault: Vault) {
    if (!this.available()) throw Error('系统安全存储不可用')
    const encrypted = this.cipher.encrypt(JSON.stringify({ owner: this.scopes.scopeKey(scope), ...vault })).toString('base64')
    if (Buffer.byteLength(encrypted) + 32 > maxFileBytes) throw Error('敏感映射存储超出上限')
    await writeJsonAtomic(file, { encrypted }, { backup: false })
  }
  private preferred(vault: Vault): Map<string, Mapping> {
    const byValue = new Map<string, Mapping>()
    const stable = vault.aliasKey && privacyAliasFactory(Buffer.from(vault.aliasKey, 'hex'))
    for (const entry of vault.entries) {
      const key = mappingKey(entry)
      const prior = byValue.get(key)
      const minted = stable && stable(aliasKind(entry.alias), entry.original)
      const canonical = minted && (vault.legacyAliases[minted] ?? minted)
      if (!prior || entry.alias === canonical || (prior.alias !== canonical &&
        (entry.at < prior.at || (entry.at === prior.at && entry.alias < prior.alias)))) byValue.set(key, entry)
    }
    return byValue
  }
  private initializeAliases(vault: Vault): string {
    if (vault.aliasKey) return vault.aliasKey
    const key = randomBytes(32).toString('hex')
    const stable = privacyAliasFactory(Buffer.from(key, 'hex'))
    for (const entry of this.preferred(vault).values()) {
      vault.legacyAliases[stable(aliasKind(entry.alias), entry.original)] = entry.alias
    }
    vault.aliasKey = key
    return key
  }
  aliasFactory(scope: TaskOwnerScope, current: Current): Promise<PrivacyAliasFactory> {
    const file = this.file(scope)
    return this.writes.run(file, async () => {
      if (!current()) throw Error('登录状态已变更')
      const vault = await this.load(file, scope)
      if (!current()) throw Error('登录状态已变更')
      const initialized = !!vault.aliasKey
      const key = this.initializeAliases(vault)
      // Write the per-account key before use so concurrent requests and restarts agree.
      if (!initialized) await this.save(file, scope, vault)
      const stable = privacyAliasFactory(Buffer.from(key, 'hex'))
      const legacy = vault.legacyAliases
      return (kind, original) => {
        const minted = stable(kind, original)
        return legacy[minted] ?? minted
      }
    })
  }
  list(scope: TaskOwnerScope) {
    const file = this.file(scope)
    return this.writes.run(file, async () => [...this.preferred(await this.load(file, scope)).values()]
      .sort((a, b) => b.at - a.at).map(summary))
  }
  reveal(scope: TaskOwnerScope, key: string) {
    const file = this.file(scope)
    return this.writes.run(file, async () => (await this.load(file, scope)).entries.find(entry => entry.alias === key)?.original)
  }
  remove(scope: TaskOwnerScope, key: string, current: Current) {
    return this.removeMany(scope, [key], current)
  }
  removeMany(scope: TaskOwnerScope, keys: readonly string[], current: Current) {
    const file = this.file(scope)
    return this.writes.run(file, async () => {
      if (!current()) throw Error('登录状态已变更')
      const vault = await this.load(file, scope)
      const wanted = new Set(keys)
      if (!wanted.size) return
      const matches = vault.entries.filter(entry => wanted.has(entry.alias))
      if (!matches.length) return
      const deleted = new Set(vault.deletedAliases)
      const values = new Set(matches.map(mappingKey))
      const entries = vault.entries.filter(entry => {
        if (!values.has(mappingKey(entry))) return true
        deleted.add(entry.alias)
        return false
      })
      if (!current()) throw Error('登录状态已变更')
      const stable = privacyAliasFactory(Buffer.from(this.initializeAliases(vault), 'hex'))
      for (const match of matches) {
        const minted = stable(aliasKind(match.alias), match.original)
        deleted.add(minted)
        deleted.add(vault.legacyAliases[minted] ?? minted)
      }
      // Keep only aliases as tombstones, never the original or a reverse lookup for it.
      await this.save(file, scope, { ...vault, entries, deletedAliases: [...deleted] })
    })
  }
  remember(scope: TaskOwnerScope, additions: Mapping[], current: Current) {
    const file = this.file(scope)
    return this.writes.run(file, async () => {
      if (!current() || !this.available() || !additions.length) return
      const vault = await this.load(file, scope)
      const byAlias = new Set([...vault.deletedAliases, ...vault.entries.map(entry => entry.alias)])
      const fresh: Mapping[] = []
      for (const item of additions.slice(-maxEntries)) {
        if (byAlias.has(item.alias) || (item.category === '凭证') !== isClientPrivacyCredentialAlias(item.alias)) continue
        const entry = row.safeParse(item)
        if (!entry.success) continue
        fresh.push(entry.data)
        byAlias.add(item.alias)
      }
      if (fresh.length && current()) await this.save(file, scope, { ...vault, entries: [...fresh.reverse(), ...vault.entries].slice(0, maxEntries) })
    })
  }
}
