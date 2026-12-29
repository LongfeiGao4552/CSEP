import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, toNamespacedPath } from 'node:path'
import type { ApprovedSkillReadPath } from '../../pi-extension/guard'
import type { ScopePath, TaskOwnerScope } from '../data/scope-path'
import { AppError } from '../errors/app-error'
import { assertSkillPathParents, packageCache, packageManifestName, packageSha256, readStandaloneSkillZip, verifyPackageCache } from '../pi/sdk/skill-package-zip'
import { validatedSkillMarkdown } from '../pi/sdk/skill-package-parser'
import { assertSkillFilePaths } from '../pi/sdk/skill-file-paths'
import { logger } from '../common/logger'

const log = logger.child('standalone-skill-install')

export interface InstalledStandaloneSkill {
  revision: number
  artifactSha256: string
  directory: string
  grant: ApprovedSkillReadPath
}

export async function installStandaloneSkill(paths: ScopePath, input: {
  owner: TaskOwnerScope; id: string; name: string; description: string
  artifact: { revision: number; sha256: string; bytes: Buffer }
  assertCurrent(): void
}): Promise<InstalledStandaloneSkill> {
  const { id, owner, name, description, artifact, assertCurrent } = input
  const key = createHash('sha256').update(JSON.stringify([id, artifact.revision, artifact.sha256])).digest('hex')
  const root = paths.standaloneSkillInstallRoot(owner)
  const destination = join(root, key)
  const stage = join(root, '.stage-' + randomUUID())
  let staged = false
  try {
    assertCurrent()
    const { entry, files } = readStandaloneSkillZip(artifact.bytes, artifact.sha256, names =>
      assertSkillFilePaths([destination, stage], names.flatMap(path => [path,
        ...(path.split('/').at(-1)?.toLowerCase() === 'skill.md' ? [path.replace(/[^/]+$/, packageManifestName)] : [])])))
    entry.path = entry.path.replace(/[^/]+$/, 'SKILL.md')
    if (!validatedSkillMarkdown(new TextDecoder('utf-8', { fatal: true }).decode(entry.bytes), { name, description }).body.trim()) {
      throw new Error('Empty Skill instructions')
    }
    const manifest = Buffer.from(JSON.stringify(packageCache(files, entry.path)))
    function verify(directory: string): void { verifyPackageCache(join(directory, entry.path), manifest) }
    const entryFile = join(destination, entry.path)
    assertSkillPathParents(destination)
    const cached = await readFile(toNamespacedPath(join(dirname(entryFile), packageManifestName))).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (cached) {
      if (!cached.equals(manifest)) throw new Error('Skill manifest mismatch')
      verify(destination)
    } else {
      await mkdir(root, { recursive: true, mode: 0o700 })
      await mkdir(stage, { mode: 0o700 })
      staged = true
      for (const file of files) {
        assertCurrent()
        const path = toNamespacedPath(join(stage, file.path))
        if (file.directory) await mkdir(path, { recursive: true, mode: 0o700 })
        else {
          await mkdir(dirname(path), { recursive: true, mode: 0o700 })
          await writeFile(path, file.bytes, { flag: 'wx', mode: 0o600 })
        }
      }
      await writeFile(toNamespacedPath(join(dirname(join(stage, entry.path)), packageManifestName)), manifest, { flag: 'wx', mode: 0o600 })
      verify(stage)
      assertCurrent()
      try { await rename(stage, destination); staged = false }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        verify(destination)
      }
    }
    const canonicalRoot = await realpath(destination)
    const entryPath = await realpath(entryFile)
    assertCurrent()
    return { revision: artifact.revision, artifactSha256: artifact.sha256, directory: dirname(entryPath),
      grant: { entryPath, packageRoot: canonicalRoot, sha256: packageSha256(entry.bytes), packageManifestSha256: packageSha256(manifest), standalone: true, label: { name, description } } }
  } catch (error) {
    assertCurrent()
    if (error instanceof AppError) throw error
    const storageCode = (error as NodeJS.ErrnoException).code
    throw new AppError('SKILL_CONTENT_MISMATCH', { message: storageCode === 'ENOSPC' ? '本机磁盘空间不足，无法安装此 Skill。'
      : storageCode === 'EPERM' || storageCode === 'EACCES' ? '本机拒绝写入 Skill 安装目录。'
      : 'Skill ZIP 的结构、内容或 SHA256 校验未通过，无法用于对话。', cause: error })
  } finally {
    if (staged) await rm(stage, { recursive: true, force: true }).catch(error => log.warn('could not remove Skill staging directory', { error }))
  }
}

export class StandaloneSkillInstaller {
  private readonly verified = new Map<string, InstalledStandaloneSkill>()
  constructor(private readonly paths: ScopePath) {}

  async prepare(input: Omit<Parameters<typeof installStandaloneSkill>[1], 'artifact'> & {
    revision: number; packageSha256?: string
    download(): Promise<Parameters<typeof installStandaloneSkill>[1]['artifact']>
  }): Promise<InstalledStandaloneSkill> {
    input.assertCurrent()
    const key = JSON.stringify([this.paths.scopeKey(input.owner), input.id])
    const cached = this.verified.get(key)
    if (cached && cached.revision === input.revision && cached.artifactSha256 === input.packageSha256) {
      try {
        const { entryPath, packageManifestSha256 } = cached.grant
        assertSkillPathParents(entryPath)
        const manifest = await readFile(toNamespacedPath(join(dirname(entryPath), packageManifestName)))
        if (packageSha256(manifest) !== packageManifestSha256) throw new Error('Skill manifest mismatch')
        verifyPackageCache(entryPath, manifest)
        input.assertCurrent()
        return cached
      } catch (error) {
        input.assertCurrent()
        this.verified.delete(key)
        throw new AppError('SKILL_CONTENT_MISMATCH', { message: '本机 Skill 文件与已验证的版本不一致。', cause: error })
      }
    }
    const artifact = await input.download()
    input.assertCurrent()
    const installed = await installStandaloneSkill(this.paths, { ...input, artifact })
    this.verified.delete(key)
    if (this.verified.size >= 16) this.verified.delete(this.verified.keys().next().value!)
    this.verified.set(key, installed)
    return installed
  }
}
