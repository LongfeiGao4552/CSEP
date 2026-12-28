import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { replaceScheduledFile } from './scheduled-file-backup'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scheduled-file-backup-')))
  roots.push(root); t.after(async () => { const index = roots.indexOf(root); if (index >= 0) roots.splice(index, 1); await rm(root, { recursive: true, force: true }) })
  const taskDirectory = join(root, 'task'), workspace = join(root, 'workspace')
  await mkdir(taskDirectory); await mkdir(workspace)
  return { root, taskDirectory, workspace, backups: join(taskDirectory, 'backups') }
}
async function stage(path: string, content: string, name: string) { const staged = join(path, name); await writeFile(staged, content); return staged }

test('scheduled replacement backs up the first version once and edits the target directly afterward', async t => {
  const { taskDirectory, workspace, backups } = await fixture(t)
  const target = join(workspace, '周报.md')
  await writeFile(target, '原始内容')
  await replaceScheduledFile({ backupDirectory: backups, target, staged: await stage(taskDirectory, '第一次更新', 'first') })
  await replaceScheduledFile({ backupDirectory: backups, target, staged: await stage(taskDirectory, '第二次更新', 'second') })
  assert.equal(await readFile(target, 'utf8'), '第二次更新')
  const names = (await readdir(backups)).filter(name => name.startsWith('CSEP-备份-'))
  assert.equal(names.length, 1)
  assert.match(names[0]!, /^CSEP-备份-周报-[a-f0-9]{4}\.md$/u)
  assert.equal(await readFile(join(backups, names[0]!), 'utf8'), '原始内容')
})

test('same-name files from different source directories keep separate backups in one task directory', async t => {
  const { taskDirectory, workspace, backups } = await fixture(t)
  const other = join(workspace, 'other'); await mkdir(other)
  const first = join(workspace, '日报.txt'), second = join(other, '日报.txt')
  await writeFile(first, '甲原件'); await writeFile(second, '乙原件')
  await replaceScheduledFile({ backupDirectory: backups, target: first, staged: await stage(taskDirectory, '甲新内容', 'first') })
  await replaceScheduledFile({ backupDirectory: backups, target: second, staged: await stage(taskDirectory, '乙新内容', 'second') })
  const names = (await readdir(backups)).filter(name => name.startsWith('CSEP-备份-'))
  assert.equal(names.length, 2)
  assert.deepEqual(new Set(await Promise.all(names.map(name => readFile(join(backups, name), 'utf8')))), new Set(['甲原件', '乙原件']))
})

test('concurrent replacements serialize and retain one original backup', async t => {
  const { taskDirectory, workspace, backups } = await fixture(t)
  const target = join(workspace, '数据.txt')
  await writeFile(target, '原始')
  const staged = await Promise.all(['版本甲', '版本乙'].map((content, index) => stage(taskDirectory, content, `stage-${index}`)))
  await Promise.all(staged.map(path => replaceScheduledFile({ backupDirectory: backups, target, staged: path })))
  assert.ok(['版本甲', '版本乙'].includes(await readFile(target, 'utf8')))
  assert.equal((await readdir(backups)).filter(name => name.startsWith('CSEP-备份-')).length, 1)
  assert.equal((await readdir(backups)).filter(name => name.endsWith('.json')).length, 1)
})

test('backup-directory failure preserves the original target', async t => {
  const { taskDirectory, workspace } = await fixture(t)
  const target = join(workspace, '保留.txt'), backups = join(taskDirectory, 'backups')
  await writeFile(target, '原始')
  await writeFile(backups, 'not a directory')
  await assert.rejects(replaceScheduledFile({ backupDirectory: backups, target, staged: await stage(taskDirectory, '新内容', 'new') }))
  assert.equal(await readFile(target, 'utf8'), '原始')
})

test('a retry after interrupted intent reuses the original backup', async t => {
  const { taskDirectory, workspace, backups } = await fixture(t)
  const target = join(workspace, 'report.txt')
  await writeFile(target, 'original')
  await assert.rejects(replaceScheduledFile({
    backupDirectory: backups, target, staged: await stage(taskDirectory, 'interrupted output', 'first'),
    beforeCommit: async () => { throw new Error('interrupted before replacement') },
  }), /interrupted before replacement/)
  assert.equal(await readFile(target, 'utf8'), 'original')
  await replaceScheduledFile({ backupDirectory: backups, target, staged: await stage(taskDirectory, 'new output', 'second') })
  const names = (await readdir(backups)).filter(name => name.startsWith('CSEP-备份-'))
  assert.equal(names.length, 1)
  assert.equal(await readFile(join(backups, names[0]!), 'utf8'), 'original')
  assert.equal(await readFile(target, 'utf8'), 'new output')
})

test('changed staged output or a corrupt existing backup does not overwrite the target', async t => {
  const { taskDirectory, workspace, backups } = await fixture(t)
  const target = join(workspace, 'report.txt')
  const staged = await stage(taskDirectory, 'new output', 'first')
  await writeFile(target, 'original')
  await assert.rejects(replaceScheduledFile({
    backupDirectory: backups, target, staged,
    beforeCommit: () => writeFile(staged, 'a different output'),
  }))
  assert.equal(await readFile(target, 'utf8'), 'original')
  const [backup] = (await readdir(backups)).filter(name => name.startsWith('CSEP-备份-'))
  await writeFile(join(backups, backup!), 'corrupt backup')
  await assert.rejects(replaceScheduledFile({ backupDirectory: backups, target, staged }), /backup was changed/)
  assert.equal(await readFile(target, 'utf8'), 'original')
})
