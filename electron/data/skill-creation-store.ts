import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join, toNamespacedPath } from 'node:path'
import { skillDraftId, skillDraftState, type SkillDraftFile, type SkillDraftState, type SkillDraftSummary } from '../../src/shared/skill-creation'
import { isSafeSkillPathComponent } from '../common/platform/skill-artifact-contract'
import { writeJsonAtomic } from './atomic-file'
import type { TaskOwnerScope } from './scope-path'

export class SkillCreationStore {
  constructor(private readonly userDataDir: string) {}

  private scopeDir(owner: TaskOwnerScope): string {
    const key = createHash('sha256').update(JSON.stringify([owner.enterpriseId, owner.memberId])).digest('hex')
    return join(this.userDataDir, 'skill-creation-drafts', key)
  }

  private directory(owner: TaskOwnerScope, id: string): string {
    return join(this.scopeDir(owner), skillDraftId.parse(id))
  }

  sessionDir(owner: TaskOwnerScope, id: string): string {
    return join(this.directory(owner, id), 'session')
  }

  filesDir(owner: TaskOwnerScope, id: string, revision: number): string {
    return join(this.directory(owner, id), 'revisions', String(revision), 'files')
  }

  async create(owner: TaskOwnerScope): Promise<SkillDraftState> {
    const state = { id: randomUUID(), revision: 0, updatedAt: Date.now(), entries: [], messages: [] }
    await this.save(owner, state)
    return state
  }

  async get(owner: TaskOwnerScope, id: string): Promise<SkillDraftState | undefined> {
    try {
      const state = skillDraftState.parse(JSON.parse(await readFile(join(this.directory(owner, id), 'draft.json'), 'utf8')))
      if (state.id !== id) throw new Error('Skill draft identifier mismatch.')
      return state
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  async list(owner: TaskOwnerScope): Promise<SkillDraftSummary[]> {
    const names = await readdir(this.scopeDir(owner)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const items = await Promise.all(names.filter(name => skillDraftId.safeParse(name).success).map(id => this.get(owner, id)))
    return items.flatMap(state => state ? [{
      id: state.id, updatedAt: state.updatedAt, fields: state.fields, saved: state.saved, pending: state.pending,
      verification: state.verification,
    }] : []).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  private entryPath(root: string, path: string): string {
    const parts = path.split('/')
    if (!parts.every(isSafeSkillPathComponent)) throw new Error('Invalid skill draft path.')
    return toNamespacedPath(join(root, ...parts))
  }

  async readFiles(owner: TaskOwnerScope, state: SkillDraftState): Promise<SkillDraftFile[]> {
    const root = this.filesDir(owner, state.id, state.revision)
    if (!state.entries.length) return []
    const canonical = await realpath(root)
    return Promise.all(state.entries.map(async ({ path, kind }) => {
      const target = this.entryPath(root, path)
      const info = await lstat(target)
      if (info.isSymbolicLink() || (kind === 'file' ? !info.isFile() : !info.isDirectory()) ||
        toNamespacedPath(await realpath(target)) !== toNamespacedPath(join(canonical, ...path.split('/')))) {
        throw new Error('Skill draft file or directory changed.')
      }
      return kind === 'directory' ? { path, kind }
        : { path, kind, content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(target)) }
    }))
  }

  async save(owner: TaskOwnerScope, state: SkillDraftState): Promise<void> {
    await writeJsonAtomic(join(this.directory(owner, state.id), 'draft.json'), state, { backup: false, durable: true })
  }

  async commit(owner: TaskOwnerScope, previous: SkillDraftState, next: SkillDraftState, files: SkillDraftFile[], assertCurrent: () => void): Promise<void> {
    const root = this.filesDir(owner, next.id, next.revision)
    // An interrupted write can leave an unpublished revision. The state pointer is authoritative.
    await rm(toNamespacedPath(join(root, '..')), { recursive: true, force: true })
    try {
      await mkdir(root, { recursive: true, mode: 0o700 })
      for (const file of files) {
        assertCurrent()
        const target = this.entryPath(root, file.path)
        if (file.kind === 'directory') await mkdir(target, { recursive: true, mode: 0o700 })
        else {
          await mkdir(dirname(target), { recursive: true, mode: 0o700 })
          await writeFile(target, file.content, { flag: 'wx', mode: 0o600 })
        }
      }
      assertCurrent()
      await this.save(owner, next)
    } catch (error) {
      await rm(toNamespacedPath(join(root, '..')), { recursive: true, force: true }).catch(() => {})
      throw error
    }
    if (previous.revision > 0) await rm(toNamespacedPath(join(this.filesDir(owner, previous.id, previous.revision), '..')),
      { recursive: true, force: true }).catch(() => {})
    const previousAttempt = previous.sessionFile?.split('/')[0]
    if (previousAttempt && skillDraftId.safeParse(previousAttempt).success && previousAttempt !== next.sessionFile?.split('/')[0]) {
      await rm(join(this.sessionDir(owner, previous.id), previousAttempt), { recursive: true, force: true }).catch(() => {})
    }
  }
}
