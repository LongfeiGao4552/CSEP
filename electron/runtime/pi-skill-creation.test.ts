import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mockResponse } from '../../scripts/responses-test-fixture'
import { StandaloneSkillApi } from '../common/platform/standalone-skill-api'
import { RefreshTokenRotationQueue, registerSharedRefreshTokenRotation } from '../common/platform/refresh-token-rotation'
import { ScopePath } from '../data/scope-path'
import { SkillCreationStore } from '../data/skill-creation-store'
import { StandaloneSkillStore } from '../data/standalone-skill-store'
import { SkillCreationService } from '../service/skill-creation-service'
import { StandaloneSkillService } from '../service/standalone-skill-service'
import { PiSkillCreation, packSkillDraft } from './pi-skill-creation'
import { packageSha256, readStandaloneSkillZip } from '../pi/sdk/skill-package-zip'

const content = '---\nname: sales-report\ndescription: Makes a sales report.\n---\n\nUse the sales data.'
const owner = { memberId: 'member', enterpriseId: 'enterprise' }

test('a real Pi session resumes a persisted draft and uploads the exact ZIP again after connection loss', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-skill-creation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const modelRequests: string[] = []
  let beginStop!: () => void
  const stopStarted = new Promise<void>(resolve => { beginStop = resolve })
  const guidePath = join(process.cwd(), 'resources', 'skill-creator', 'SKILL.md')
  registerSharedRefreshTokenRotation(new RefreshTokenRotationQueue(() => 'test-refresh', () => {}))
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.endsWith('/client/auth/token')) return Response.json({ employmentToken: 'test-token', refreshToken: 'rotated', expiresIn: 3600 })
    assert.equal(url, 'https://example.invalid/gateway/v1/responses')
    const body = String(init?.body)
    const request = JSON.parse(body)
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-token')
    if (body.includes('Skill 文件：')) {
      assert.ok(Array.isArray(request.tools) && request.tools.length > 0, 'verification model should have file tools')
      assert.match(body, /writing-skills/)
      return mockResponse('fixture-model', 'verification', { content: JSON.stringify({ status: 'passed', summary: '真实任务可以按说明完成。', findings: [] }) })
    }
    assert.ok(!request.tools?.length, 'model must not have execution tools')
    assert.match(body, /skill-creator/)
    if (body.includes('Stop this turn')) {
      beginStop()
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) reject(init.signal.reason)
        else init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    }
    modelRequests.push(body)
    const reply = modelRequests.length === 1 ? { message: 'Draft ready', fields: { name: 'Sales report', description: 'A report' }, changes: [
      { kind: 'file', path: 'SKILL.md', content },
      { kind: 'file', path: 'scripts/report.py', content: 'print("draft")' },
      { kind: 'directory', path: 'assets' },
    ] } : { message: 'Updated draft', changes: [{ kind: 'file', path: 'references/metrics.md', content: 'Refund rate' }] }
    return mockResponse('fixture-model', String(modelRequests.length), { content: JSON.stringify(reply) })
  })
  let current = owner
  const scope = { currentScope: () => current }
  const store = new SkillCreationStore(root)
  const posts: Array<{ key: string | null; bytes: Buffer }> = []
  const newService = () => new SkillCreationService({
    scope, sessionRevision: () => 1, store,
    standalone: new StandaloneSkillService(scope, () => 1, new StandaloneSkillApi(async () => 'test-access', async (_url, init) => {
      const file = (init?.body as FormData).get('file')
      assert.ok(file && typeof file !== 'string')
      posts.push({ key: new Headers(init?.headers).get('Idempotency-Key'), bytes: Buffer.from(await file.arrayBuffer()) })
      if (posts.length === 1) throw new TypeError('fetch failed')
      return Response.json({ id: 'skill-result', status: 'SAVED_NOT_SUBMITTED', savedRevision: 1, currentRevision: 1, submittedRevision: null, adoptedRevision: null,
        hasUnsubmittedChanges: true, hasPendingAdoption: false, replayed: true })
    }, 'https://example.invalid/api'), new StandaloneSkillStore(new ScopePath(root))),
    authorizeModel: async model => model === 'fixture-model' ? { subscriptionId: 'sub' } : null,
    referenceMaterials: async () => [{ name: 'metrics.txt', text: 'Refund rate input', truncated: false }],
    runtime: async () => new PiSkillCreation({ guidePath, gatewayUrl: 'https://example.invalid/gateway/v1',
      getRefreshToken: () => 'test-refresh', onAuthenticationRequired: () => assert.fail('Unexpected authentication failure') }),
  })
  let service = newService()
  const created = await service.execute({ action: 'new' })
  assert.equal(created.kind, 'draft')
  if (created.kind !== 'draft') return
  const draftId = created.draft.id
  const generate = (revision: number, prompt: string, modelId = 'fixture-model') => service.execute({ action: 'generate', draftId, operationId: randomUUID(), revision, prompt, modelId })
  await assert.rejects(generate(0, 'Create the first draft', 'unauthorized'), { code: 'MODEL_NOT_ALLOWED' })
  const first = await generate(0, 'Create the first draft')
  assert.equal(first.kind, 'draft')
  assert.equal((await store.get(owner, draftId))?.verification?.status, 'passed')
  const state = await store.get(owner, draftId)
  assert.ok(state?.sessionFile)
  assert.equal((await stat(join(store.filesDir(owner, draftId, 1), 'assets'))).isDirectory(), true)
  assert.equal(await readFile(join(store.filesDir(owner, draftId, 1), 'SKILL.md'), 'utf8'), content)
  current = { ...owner, memberId: 'different-member' }
  await assert.rejects(service.execute({ action: 'open', draftId }), { code: 'NOT_FOUND' })
  current = owner
  service = newService()
  const next = await generate(1, 'Add a metric definition')
  assert.equal(next.kind, 'draft')
  assert.match(modelRequests[1], /Create the first draft/)
  assert.equal(next.kind === 'draft' && next.draft.files.length, 4)
  const stopId = randomUUID()
  const stopping = assert.rejects(service.execute({ action: 'generate', draftId, revision: 2, operationId: stopId,
    modelId: 'fixture-model', prompt: 'Stop this turn' }), /已停止生成/)
  await stopStarted
  await service.execute({ action: 'cancel', draftId, operationId: stopId })
  await stopping
  assert.equal((await store.get(owner, draftId))?.revision, 2)
  assert.equal((await store.get(owner, draftId))?.messages.length, 4)
  await assert.rejects(service.execute({ action: 'save', draftId, revision: 2 }), { code: 'NETWORK_ERROR' })
  service = newService()
  const restored = await service.execute({ action: 'open', draftId })
  assert.ok(restored.kind === 'draft' && restored.draft.pending)
  const saved = await service.execute({ action: 'save', draftId, revision: 2 })
  assert.ok(saved.kind === 'draft' && saved.draft.saved?.id === 'skill-result' && !saved.draft.pending)
  assert.equal(posts[0].key, posts[1].key)
  assert.deepEqual(posts[0].bytes, posts[1].bytes)
  const zip = readStandaloneSkillZip(posts[1].bytes, packageSha256(posts[1].bytes))
  assert.ok(zip.files.some(file => file.path === 'assets' && file.directory))
  assert.ok(zip.files.some(file => file.path === 'references/metrics.md'))
})

test('ZIP validation catches conflicting and unsupported paths before upload', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-skill-package-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'files'))
  const entry = { kind: 'file' as const, path: 'SKILL.md', content }
  assert.throws(() => packSkillDraft([entry, { ...entry, path: '../escape' }], root), /不支持的文件名或路径/)
  assert.throws(() => packSkillDraft([entry, { ...entry, path: 'skill.md' }], root), /重名/)
  assert.throws(() => packSkillDraft([entry, { ...entry, path: 'scripts' }, { ...entry, path: 'scripts/report.py' }], root), /冲突/)
})
