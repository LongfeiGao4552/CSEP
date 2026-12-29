import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StandaloneSkillApi } from '../common/platform/standalone-skill-api'
import { ScopePath } from '../data/scope-path'
import { StandaloneSkillStore } from '../data/standalone-skill-store'
import { toEnvelope } from '../errors/error-mapper'
import { StandaloneSkillService } from './standalone-skill-service'

const owner = { enterpriseId: 'enterprise', memberId: 'member' }
const receipt = { id: 'skill', status: 'SUBMITTED', currentRevision: 5, savedRevision: 2,
  submittedRevision: 4, adoptedRevision: 3, replayed: true }

test('a save replays original bytes and revision after a lost response and restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'standalone-replay-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'skill.tar.gz')
  await writeFile(source, 'original bytes')
  const operationId = randomUUID()
  let calls = 0
  const service = () => new StandaloneSkillService({ currentScope: () => owner }, () => 1,
    new StandaloneSkillApi(async () => 'fixture-token', async (url, init) => {
      assert.equal(url, 'https://example.invalid/api/enterprise/standalone-skills/skill')
      assert.ok(init)
      assert.equal(init.method, 'PUT')
      assert.equal(new Headers(init.headers).get('Idempotency-Key'), operationId)
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture-token')
      const form = init.body as FormData
      assert.equal(form.get('expectedRevision'), '1')
      assert.equal(form.get('name'), 'Skill')
      assert.equal(form.get('description'), 'Original description')
      const file = form.get('file')
      assert.ok(file && typeof file !== 'string')
      assert.equal(file.name, 'skill.tar.gz')
      assert.equal(await file.text(), 'original bytes')
      if (++calls === 1) throw new TypeError('fetch failed')
      return Response.json(receipt)
    }, 'https://example.invalid/api'), new StandaloneSkillStore(new ScopePath(root)))
  const client = service()
  const picked = await client.pick(async () => source)
  assert.ok(picked.kind === 'picked' && picked.file)
  await assert.rejects(client.execute({ action: 'save', operationId, fileId: picked.file.id,
    fields: { name: 'Skill', description: 'Original description' }, target: { id: 'skill', expectedRevision: 1 } }), { code: 'NETWORK_ERROR' })
  await writeFile(source, 'replacement bytes')
  const restarted = service()
  assert.deepEqual(await restarted.execute({ action: 'resume', operationId }), { kind: 'saved', id: 'skill', revision: 2, replayed: true, canSubmit: false })
  assert.deepEqual(await restarted.execute({ action: 'pending' }), { kind: 'pending', operations: [] })
  assert.equal(calls, 2)
})

test('429 exposes its reason and cancellation retains the original submit operation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'standalone-limit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let calls = 0
  const client = new StandaloneSkillService({ currentScope: () => owner }, () => 1,
    new StandaloneSkillApi(async () => 'fixture-secret-token', async () => {
      calls++
      return Response.json({ code: 'LIMITED', message: 'Wait for SEP', reason: 'Skill quota',
        details: { token: 'fixture-secret-token', allowed: 1 }, requestId: 'request-1' }, { status: 429, headers: { 'Retry-After': '30' } })
    }, 'https://example.invalid/api'), new StandaloneSkillStore(new ScopePath(root)))
  const operationId = randomUUID()
  const operation = client.execute({ action: 'submit', operationId, target: { id: 'skill', expectedRevision: 2 } })
  const rejected = assert.rejects(operation, (error: unknown) => {
    const result = toEnvelope(error)
    assert.equal(result.statusCode, 429)
    assert.equal(result.requestId, 'request-1')
    assert.equal(result.diagnostic?.code, 'LIMITED')
    assert.match(result.diagnostic?.message ?? '', /Skill quota/)
    assert.doesNotMatch(JSON.stringify(result), /fixture-secret-token/)
    return true
  })
  let progress = await client.execute({ action: 'progress', operationId })
  for (let i = 0; i < 100 && progress.kind === 'progress' && !progress.retryAt; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
    progress = await client.execute({ action: 'progress', operationId })
  }
  assert.ok(progress.kind === 'progress' && progress.retryAt && progress.retryAt > Date.now())
  await client.execute({ action: 'cancel', operationId })
  await rejected
  const pending = await client.execute({ action: 'pending' })
  assert.ok(pending.kind === 'pending' && pending.operations[0]?.operationId === operationId)
  const restarted = new StandaloneSkillService({ currentScope: () => owner }, () => 2,
    new StandaloneSkillApi(async () => 'fixture-token', async () => { calls++; throw new Error('Retried too early') }),
    new StandaloneSkillStore(new ScopePath(root)))
  const resumed = restarted.execute({ action: 'resume', operationId })
  const stopped = assert.rejects(resumed, /已停止等待/)
  let restartProgress = await restarted.execute({ action: 'progress', operationId })
  for (let i = 0; i < 100 && restartProgress.kind === 'progress' && !restartProgress.retryAt; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
    restartProgress = await restarted.execute({ action: 'progress', operationId })
  }
  assert.ok(restartProgress.kind === 'progress' && restartProgress.retryAt === progress.retryAt)
  await restarted.execute({ action: 'cancel', operationId })
  await stopped
  assert.equal(calls, 1)
})
