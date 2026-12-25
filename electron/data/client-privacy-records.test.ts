import { strict as assert } from 'node:assert'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClientPrivacyMappingStore } from './client-privacy-records'

const owner = { enterpriseId: 'org', memberId: 'member' }
const row = { alias: '[[SEP_PHONE_0123456789abcdef_0123456789ab]]', category: '手机号' as const, original: 'synthetic-fixture-original', at: 1 }

test('uses the injected secure store, lists no originals, and refuses cross-account file swaps', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'privacy-vault-test-'))
  // Test double checks the storage boundary, not the security of OS encryption.
  const cipher = { available: () => true, encrypt: (v: string) => Buffer.from(v), decrypt: (v: Buffer) => v.toString() }
  const store = new ClientPrivacyMappingStore(folder, cipher)
  try {
    const credential = { ...row, alias: '[[SEP_CREDENTIAL_0123456789abcdef_0123456789ab]]', category: '凭证' as const, original: 'synthetic-credential-fixture' }
    await store.remember(owner, [row, credential, { ...credential, alias: '[[SEP_PHONE_3123456789abcdef_0123456789ab]]' }], () => true)
    assert.equal(await store.reveal(owner, credential.alias), credential.original)
    const [file] = await readdir(folder)
    assert.ok(file)
    assert.doesNotMatch(await readFile(join(folder, file), 'utf8'), /synthetic-fixture-original/)
    assert.equal(await store.reveal(owner, row.alias), row.original)
    assert.deepEqual((await store.list(owner)).sort((a, b) => a.alias.localeCompare(b.alias)),
      [credential, row].map(({ alias, category, at }) => ({ alias, category, at })))
    const another = { ...owner, enterpriseId: 'other' }
    assert.deepEqual(await store.list(another), [])
    await store.remember(another, [row], () => false)
    assert.deepEqual(await store.list(another), [])
    await store.remember(another, [row], () => true)
    const otherFile = (await readdir(folder)).find(name => name !== file)
    assert.ok(otherFile)
    await writeFile(join(folder, otherFile), await readFile(join(folder, file)))
    await assert.rejects(store.reveal(another, row.alias), /无法读取当前账号的敏感映射/)
    const locked = new ClientPrivacyMappingStore(folder, { ...cipher, available: () => false })
    await assert.rejects(locked.reveal(owner, row.alias))
  } finally { await rm(folder, { recursive: true, force: true }) }
})

test('deletes only the selected mapping and prevents that alias from being saved again after restart', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'privacy-vault-delete-test-'))
  const cipher = { available: () => true, encrypt: (v: string) => Buffer.from(v), decrypt: (v: Buffer) => v.toString() }
  const store = new ClientPrivacyMappingStore(folder, cipher)
  const other = { ...owner, memberId: 'other' }
  const retained = { ...row, alias: '[[SEP_PHONE_1123456789abcdef_0123456789ab]]', original: 'retained-fixture' }
  try {
    await store.remember(owner, [row, retained], () => true)
    const [file] = await readdir(folder)
    assert.ok(file)
    const path = join(folder, file)
    const readVault = async () => JSON.parse(cipher.decrypt(Buffer.from(JSON.parse(await readFile(path, 'utf8')).encrypted, 'base64')))
    const { owner: storedOwner, entries } = await readVault()
    const duplicate = { ...row, alias: '[[SEP_PHONE_2123456789abcdef_0123456789ab]]', at: 2, revealEnabled: false }
    // Simulate an old vault with two conversation aliases and the view switch turned off.
    const legacy = [duplicate, ...entries.map((entry: typeof row) => ({ ...entry, revealEnabled: false }))]
    await writeFile(path, JSON.stringify({ encrypted: cipher.encrypt(JSON.stringify({ owner: storedOwner, entries: legacy })).toString('base64') }))
    assert.equal((await store.aliasFactory(owner, () => true))('phone', row.original), row.alias)
    assert.deepEqual((await store.list(owner)).map(entry => entry.alias).sort(), [row.alias, retained.alias].sort())
    assert.equal(await store.reveal(owner, duplicate.alias), row.original)
    await store.remember(other, [row], () => true)
    await assert.rejects(store.remove(owner, row.alias, () => false), /登录状态已变更/)
    assert.equal(await store.reveal(owner, row.alias), row.original)
    await Promise.all([store.remove(owner, row.alias, () => true), store.remember(owner, [row], () => true)])
    const reopened = new ClientPrivacyMappingStore(folder, cipher)
    await reopened.removeMany(owner, [row.alias, duplicate.alias], () => true)
    await reopened.remember(owner, [row], () => true)
    assert.equal(await reopened.reveal(owner, row.alias), undefined)
    assert.equal(await reopened.reveal(owner, duplicate.alias), undefined)
    assert.deepEqual((await reopened.list(owner)).map(entry => entry.alias), [retained.alias])
    assert.equal(await reopened.reveal(other, row.alias), row.original)
    const deleted = await readVault()
    assert.doesNotMatch(JSON.stringify(deleted), /synthetic-fixture-original/)
    assert.ok(deleted.deletedAliases.includes(row.alias))
    assert.equal(deleted.deletedAliases.length, 3)
    assert.equal((await reopened.aliasFactory(owner, () => true))('phone', row.original), row.alias)
  } finally { await rm(folder, { recursive: true, force: true }) }
})
