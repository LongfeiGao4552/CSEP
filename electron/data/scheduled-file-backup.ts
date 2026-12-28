import { constants } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { chmod, link, lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { z } from 'zod'
import { writeJsonAtomic } from './atomic-file'
import { WriteChain } from './write-chain'
import { resolveUnlinkedChild, resolveUnlinkedDirectory } from './workspace-result-path'
import { ResultFilePathError } from '../errors/result-file-path-error'

const noFollow = constants.O_NOFOLLOW ?? 0
const backupPrefix = 'CSEP-备份-'
const writes = new WriteChain()
const recordSchema = z.object({
  version: z.literal(1),
  target: z.string(),
  backup: z.object({ name: z.string(), fingerprint: z.string(), sha256: z.string() }).strict().optional(),
  current: z.string().optional(),
  pending: z.object({ from: z.string().nullable(), to: z.string() }).strict().optional(),
}).strict()
type BackupRecord = z.infer<typeof recordSchema>
export type ScheduledFileVersion = Pick<import('node:fs').BigIntStats, 'dev' | 'ino' | 'birthtimeNs' | 'size' | 'mtimeNs' | 'ctimeNs'>
type FileVersion = ScheduledFileVersion & { fingerprint: string; sha256: string; mode: bigint }

function recordPath(directory: string, target: string) {
  return join(directory, createHash('sha256').update(target).digest('hex').slice(0, 24) + '.json')
}
function versionOf(info: ScheduledFileVersion, sha256: string): string {
  return `${info.dev}:${info.ino}:${info.birthtimeNs}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${sha256}`
}
function publishedIdentity(file: FileVersion) {
  return `${file.dev}:${file.ino}:${file.birthtimeNs}:${file.sha256}`
}
async function snapshot(path: string): Promise<FileVersion | undefined> {
  let before
  try { before = await lstat(path, { bigint: true }) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  if (!before.isFile() || before.isSymbolicLink() || before.ino === 0n || before.nlink !== 1n) throw new Error('Scheduled output must be a regular unlinked file.')
  const handle = await open(path, constants.O_RDONLY | noFollow)
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.nlink !== 1n) throw new Error('Scheduled output changed.')
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ autoClose: false, start: 0 })) hash.update(chunk)
    const after = await handle.stat({ bigint: true })
    if (after.dev !== info.dev || after.ino !== info.ino || after.size !== info.size || after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs) throw new Error('Scheduled output changed.')
    const sha256 = hash.digest('hex')
    return Object.assign(after, { fingerprint: versionOf(after, sha256), sha256 })
  } finally { await handle.close() }
}
async function readRecord(path: string, target: string): Promise<BackupRecord | undefined> {
  let raw: string
  try {
    await resolveUnlinkedChild(dirname(path), basename(path), 'file')
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const parsed = recordSchema.safeParse(JSON.parse(raw))
  if (!parsed.success || parsed.data.target !== target) throw new Error('Scheduled backup record is invalid.')
  return parsed.data
}
async function copyBackup(directory: string, target: string, expected: FileVersion, assertCurrent?: () => void | Promise<void>): Promise<string> {
  const suffix = extname(basename(target))
  const extension = [...suffix].length <= 16 ? suffix : ''
  const stem = [...(extension ? basename(target, extension) : basename(target))].slice(0, 48).join('') || 'file'
  for (let attempt = 0; attempt < 12; attempt++) {
    const id = randomBytes(2).toString('hex')
    const name = `${backupPrefix}${stem}-${id}${extension}`
    const temporary = join(directory, `.csep-backup-${id}-${randomBytes(2).toString('hex')}.tmp`)
    const destination = join(directory, name)
    const output = await open(temporary, 'wx', 0o600)
    try {
      const source = await open(target, constants.O_RDONLY | noFollow)
      try {
        const info = await source.stat({ bigint: true })
        if (versionOf(info, expected.sha256) !== expected.fingerprint) throw new ResultFilePathError('changed')
        let size = 0n
        const hash = createHash('sha256')
        for await (const chunk of source.createReadStream({ autoClose: false, start: 0 })) {
          await assertCurrent?.()
          size += BigInt(chunk.length)
          hash.update(chunk)
          await output.writeFile(chunk)
        }
        await output.sync()
        const after = await source.stat({ bigint: true })
        if (size !== expected.size || hash.digest('hex') !== expected.sha256 || versionOf(after, expected.sha256) !== expected.fingerprint) throw new ResultFilePathError('changed')
      } finally { await source.close() }
      await output.close()
      try { await link(temporary, destination) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue; throw error }
      await unlink(temporary)
      const verified = await snapshot(destination)
      if (!verified || verified.sha256 !== expected.sha256 || verified.size !== expected.size) { await unlink(destination).catch(() => undefined); throw new Error('Scheduled backup verification failed.') }
      return name
    } finally { await output.close().catch(() => undefined); await unlink(temporary).catch(() => undefined) }
  }
  throw new Error('Could not allocate a unique scheduled backup name.')
}

/** Atomically publish a staged scheduled file and retain the first version of each target in the occurrence backup directory. */
export async function replaceScheduledFile(input: {
  backupDirectory: string; target: string; staged: string; expected?: ScheduledFileVersion | null
  assertCurrent?: () => unknown | Promise<unknown>; beforeCommit?: () => Promise<void>; forcePublish?: boolean
}): Promise<ScheduledFileVersion> {
  const staged = resolve(input.staged)
  const requestedParent = dirname(resolve(input.target))
  const parent = await resolveUnlinkedDirectory(requestedParent)
  const parentInfo = await lstat(parent, { bigint: true })
  return writes.run(parent, async () => {
    await input.assertCurrent?.()
    const requestedBackup = resolve(input.backupDirectory)
    await mkdir(requestedBackup, { recursive: true })
    const backupDirectory = await resolveUnlinkedDirectory(requestedBackup)
    const backupInfo = await lstat(backupDirectory, { bigint: true })
    const assertDirectory = async (requested: string, canonical: string, expected: typeof backupInfo) => {
      const actual = await lstat(canonical, { bigint: true })
      if (!actual.isDirectory() || !expected.isDirectory() || actual.ino === 0n || actual.dev !== expected.dev ||
          actual.ino !== expected.ino || actual.birthtimeNs !== expected.birthtimeNs ||
          await realpath(requested) !== canonical) throw new ResultFilePathError('changed')
    }
    const assertCurrent = async () => {
      await input.assertCurrent?.()
      await assertDirectory(requestedParent, parent, parentInfo)
      await assertDirectory(requestedBackup, backupDirectory, backupInfo)
    }
    await assertCurrent()
    const name = basename(input.target)
    const existing = await resolveUnlinkedChild(parent, name, 'file').catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return undefined
    })
    const target = existing?.path ?? join(parent, name)
    const stagedVersion = await snapshot(staged)
    if (!stagedVersion) throw new Error('Scheduled staged output is missing.')
    const manifest = recordPath(backupDirectory, target)
    const record: BackupRecord = await readRecord(manifest, target) ?? { version: 1, target }
    const current = await snapshot(target)
    if (input.expected !== undefined && (input.expected === null ? !!current :
        !current || current.fingerprint !== versionOf(input.expected, current.sha256))) throw new ResultFilePathError('changed')
    if (record.backup) {
      const saved = await resolveUnlinkedChild(backupDirectory, record.backup.name, 'file')
      const backup = await snapshot(saved.path)
      if (!backup || backup.sha256 !== record.backup.sha256) throw new Error('Scheduled original backup was changed.')
    }
    if (current) {
      const owned = record.current === current.fingerprint || record.pending?.to === publishedIdentity(current)
      if (owned && !input.forcePublish && current.sha256 === stagedVersion.sha256) return current
      if (!owned && record.backup?.fingerprint !== current.fingerprint) {
        if (record.backup || record.current || record.pending && record.pending.from !== current.fingerprint) throw new ResultFilePathError('changed')
        const name = await copyBackup(backupDirectory, target, current, assertCurrent)
        record.backup = { name, fingerprint: current.fingerprint, sha256: current.sha256 }
      }
      await chmod(staged, Number(current.mode & 0o777n))
    }
    await assertCurrent()
    record.pending = { from: current?.fingerprint ?? null, to: publishedIdentity(stagedVersion) }
    await writeJsonAtomic(manifest, record, { backup: false, durable: true })
    await input.beforeCommit?.()
    const ready = await snapshot(staged)
    const latest = await snapshot(target)
    if (!ready || publishedIdentity(ready) !== record.pending.to || latest?.fingerprint !== current?.fingerprint) throw new ResultFilePathError('changed')
    await assertCurrent()
    if (current) await rename(staged, target)
    else {
      await link(staged, target)
      await unlink(staged)
    }
    const published = await snapshot(target)
    if (!published || publishedIdentity(published) !== record.pending.to) throw new Error('Scheduled output publication could not be verified.')
    record.current = published.fingerprint
    delete record.pending
    await writeJsonAtomic(manifest, record, { backup: false, durable: true })
    return published
  })
}
