import { createHash } from 'node:crypto'
import { mkdir, open, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { standaloneFields, standaloneRevision, standaloneSkillId } from '../../src/shared/standalone-skill'
import { writeJsonAtomic } from './atomic-file'
import type { ScopePath, TaskOwnerScope } from './scope-path'

const id = z.string().uuid()
const target = z.object({ id: standaloneSkillId, expectedRevision: standaloneRevision })
const save = z.object({ kind: z.literal('save'), operationId: id, filename: z.string(), fields: standaloneFields,
  target: target.optional(), generated: z.literal(true).optional(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
const pending = z.discriminatedUnion('kind', [save, z.object({ kind: z.literal('submit'), operationId: id, target })])
export type PendingStandaloneSkill = z.infer<typeof pending>
export const MAX_SKILL_UPLOAD = 100 * 1024 * 1024

export class StandaloneSkillStore {
  constructor(private readonly paths: ScopePath) {}
  private root(scope: TaskOwnerScope): string {
    return join(this.paths.standaloneSkillInstallRoot(scope), 'pending-v1')
  }
  private dir(scope: TaskOwnerScope, operationId: string): string {
    return join(this.root(scope), id.parse(operationId).toLowerCase())
  }
  private installedFile(scope: TaskOwnerScope, skillId: string): string {
    const key = createHash('sha256').update(skillId).digest('hex')
    return join(this.paths.standaloneSkillInstallRoot(scope), 'installed', key + '.json')
  }
  async installed(scope: TaskOwnerScope, skillId: string): Promise<number | undefined> {
    try { return standaloneRevision.parse(JSON.parse(await readFile(this.installedFile(scope, skillId), 'utf8'))) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  async markInstalled(scope: TaskOwnerScope, skillId: string, revision: number): Promise<void> {
    await writeJsonAtomic(this.installedFile(scope, skillId), revision, { backup: false })
  }
  async retryAt(scope: TaskOwnerScope, operationId: string): Promise<number | undefined> {
    try {
      return z.number().int().nonnegative().safe().parse(JSON.parse(await readFile(join(this.dir(scope, operationId), 'retry.json'), 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  async defer(scope: TaskOwnerScope, operationId: string, retryAt: number): Promise<void> {
    await writeJsonAtomic(join(this.dir(scope, operationId), 'retry.json'), retryAt, { backup: false, durable: true })
  }
  async create(scope: TaskOwnerScope, entry: PendingStandaloneSkill, bytes?: Buffer): Promise<void> {
    const directory = this.dir(scope, entry.operationId)
    await mkdir(this.root(scope), { recursive: true, mode: 0o700 })
    await mkdir(directory, { mode: 0o700 })
    try {
      if (bytes) {
        const file = await open(join(directory, 'archive'), 'wx', 0o600)
        try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
      }
      await writeJsonAtomic(join(directory, 'operation.json'), entry, { backup: false, durable: true })
    } catch (error) {
      await this.remove(scope, entry.operationId)
      throw error
    }
  }
  async get(scope: TaskOwnerScope, operationId: string): Promise<PendingStandaloneSkill | undefined> {
    try {
      const entry = pending.parse(JSON.parse(await readFile(join(this.dir(scope, operationId), 'operation.json'), 'utf8')))
      if (entry.operationId !== operationId) throw new Error('本地 Skill 重试记录编号不匹配')
      return entry
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  async list(scope: TaskOwnerScope): Promise<PendingStandaloneSkill[]> {
    const names = await readdir(this.root(scope)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const entries = await Promise.all(names.filter(name => id.safeParse(name).success).map(name => this.get(scope, name)))
    return entries.filter(entry => entry !== undefined)
  }
  async archive(scope: TaskOwnerScope, entry: z.infer<typeof save>): Promise<Buffer> {
    const bytes = await readStandaloneArchive(join(this.dir(scope, entry.operationId), 'archive'))
    if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error('本地待重试压缩包校验失败')
    return bytes
  }
  async remove(scope: TaskOwnerScope, operationId: string): Promise<void> {
    await rm(this.dir(scope, operationId), { recursive: true, force: true })
  }
}

export async function readStandaloneArchive(path: string): Promise<Buffer> {
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size || stat.size > MAX_SKILL_UPLOAD) throw new Error('Skill 压缩包必须是 100 MiB 以内的非空文件')
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const part = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!part.bytesRead) throw new Error('读取时 Skill 压缩包发生变化，请重新选择')
      offset += part.bytesRead
    }
    const after = await file.stat()
    if (after.mtimeMs !== stat.mtimeMs || after.size !== stat.size) {
      throw new Error('读取时 Skill 压缩包发生变化，请重新选择')
    }
    return bytes
  } finally { await file.close() }
}
