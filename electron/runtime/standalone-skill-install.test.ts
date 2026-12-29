import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DefaultResourceLoader, loadSkills, SettingsManager } from '@earendil-works/pi-coding-agent'
import { ScopePath } from '../data/scope-path'
import { employeeSkillLoaderOptions } from '../pi/sdk/employee-skill-loader'
import { zipFixture } from '../pi/sdk/skill-package-zip.fixture'
import { packageSha256 } from '../pi/sdk/skill-package-zip'
import { installStandaloneSkill, StandaloneSkillInstaller } from './standalone-skill-install'
import { TaskManager } from './task-manager'
import { TaskRuntime } from './task-runtime'
import { TaskRunStore } from '../data/task-run-store'
import { WorkPlanStore } from '../data/work-plan-store'
import { effectivePermissionPolicy } from '../domain/arrangement-plan'
import { AppError } from '../errors/app-error'
import { TaskStatus, type ClientTask } from '../../src/shared/types'

test('the SDK loads just the verified entry and a bad update leaves the previous install intact', async t => {
  const root = await mkdtemp(join(tmpdir(), 'standalone-install-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const paths = new ScopePath(root)
  const cwd = join(root, 'workspace')
  const agentDir = join(root, 'agent')
  await mkdir(cwd)
  await mkdir(join(agentDir, 'skills', 'private'), { recursive: true })
  await writeFile(join(agentDir, 'skills', 'private', 'SKILL.md'), '---\nname: private\ndescription: Unselected\n---\nPrivate')
  const instructions = Buffer.from('---\nname: orders\ndescription: Orders\n---\nUse the orders guide.')
  const bytes = zipFixture([{ path: 'orders/skill.md', bytes: instructions },
    { path: 'orders/references/guide.md', bytes: Buffer.from('Guide') },
    { path: 'orders/extra/SKILL.md', bytes: Buffer.from('---\nname: extra\ndescription: Unselected\n---\nExtra') }], { deflate: true })
  const input = { owner: { memberId: 'member', enterpriseId: 'enterprise' }, id: 'skill', name: 'Orders',
    description: 'Orders', assertCurrent() {} }
  const artifact = { revision: 2, sha256: packageSha256(bytes), bytes }
  const installer = new StandaloneSkillInstaller(paths)
  let downloads = 0
  const authorized = { ...input, revision: 2, packageSha256: artifact.sha256, async download() { downloads++; return artifact } }
  const installed = await installer.prepare(authorized)
  const second = await installer.prepare({ ...authorized, id: 'second', name: 'Second' })
  assert.equal(await installer.prepare(authorized), installed)
  assert.equal(downloads, 2)
  const employeeSkill = join(root, 'employee-skill')
  await mkdir(employeeSkill)
  await writeFile(join(employeeSkill, 'SKILL.md'), '---\nname: employee-skill\ndescription: Employee instructions\n---\nEmployee')
  const loader = new DefaultResourceLoader({ cwd, agentDir, noExtensions: true, noContextFiles: true, noThemes: true,
    settingsManager: SettingsManager.inMemory(), additionalSkillPaths: [employeeSkill, installed.grant.entryPath],
    ...employeeSkillLoaderOptions(cwd, agentDir, [employeeSkill, installed.directory], loadSkills, [], new Set([installed.grant.entryPath])) })
  await loader.reload()
  assert.deepEqual(loader.getSkills().skills.map(skill => skill.name), ['employee-skill', 'orders'])
  assert.equal(await readFile(join(installed.directory, 'references', 'guide.md'), 'utf8'), 'Guide')
  await assert.rejects(installStandaloneSkill(paths, { ...input, artifact: { ...artifact, revision: 3, sha256: '0'.repeat(64) } }),
    { code: 'SKILL_CONTENT_MISMATCH' })
  assert.deepEqual(await readFile(installed.grant.entryPath), instructions)

  const manager = new TaskManager(root)
  const runs = new TaskRunStore(root)
  const workPlanStore = new WorkPlanStore(root)
  let ran = 0
  let available = false
  const runtime = new TaskRuntime({
    taskManager: manager, taskRunStore: runs, workPlanStore,
    getRefreshToken: () => 'fixture', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {},
    resolveEmployee: subscriptionId => ({ subscriptionId, modelId: 'model', gatewayUrl: 'http://unused' }),
    authorizeModel: async modelId => ({ subscriptionId: 'sub', modelId, gatewayUrl: 'http://unused' }),
    prepareStandaloneSkill: async id => {
      if (!available) throw new AppError('NOT_FOUND', { message: '该 Skill 当前未获授权。' })
      assert.ok([input.id, 'second'].includes(id))
      return id === input.id ? installed : second
    },
    createWorker: ({ context, onSessionCreated }) => ({
      async run(prompt, turnContext) {
        assert.equal(context.employeeProfile, undefined)
        if (ran === 0) {
          assert.equal(context.disableSkills, false)
          assert.deepEqual(context.additionalSkillPaths, [installed.directory, second.directory])
          assert.deepEqual(context.toolPolicy?.approvedSkillPaths, [installed.grant, second.grant])
          assert.doesNotMatch(prompt, /已选择的 Skill/)
          assert.match(turnContext ?? '', /已选择的 Skill/)
          await mkdir(context.sessionDir, { recursive: true })
          const sessionFile = join(context.sessionDir, 'session.jsonl')
          await writeFile(sessionFile, '{}\n')
          await onSessionCreated?.({ sessionId: 'skill-session', sessionFile })
        } else {
          assert.equal(context.disableSkills, true)
          assert.deepEqual(context.additionalSkillPaths, [])
          assert.ok(!context.toolPolicy?.approvedSkillPaths?.some(grant => grant.standalone))
          assert.doesNotMatch(prompt, /已选择的 Skill/)
          assert.doesNotMatch(turnContext ?? '', /已选择的 Skill/)
        }
        ran++
      },
      async abort() {}, async dispose() {},
    }),
  })
  try {
    await manager.initialize()
    await manager.setCurrentUser(input.owner.memberId, input.owner.enterpriseId)
    const task = await manager.createTask('Orders', 'Summarize orders', cwd, 'sub')
    await workPlanStore.save(input.owner, {
      id: task.id, schemaVersion: 1, sourceDraftId: 'draft', sourceDraftRevision: 1,
      owner: input.owner, mode: 'conversation', title: 'Orders', goal: 'Summarize orders',
      standaloneSkillIds: [input.id, 'second'],
      conversation: { kind: 'general', modelId: 'model',
        participants: [{ subscriptionId: 'sub', modelId: 'model' }], activeSubscriptionId: 'sub' },
      nodes: [], workspace: { mode: 'shared', path: cwd }, permissions: effectivePermissionPolicy({ preset: 'workspace-edit' }),
      confirmedInputs: [], planHash: 'fixture', createdAt: Date.now(),
    })
    async function waitForStatus(status: ClientTask['status']) {
      for (let i = 0; i < 250; i++) {
        if ((await manager.getTask(task.id))?.status === status && !runtime.hasConversationRun(task.id)) return
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.fail('Conversation did not settle')
    }
    await runtime.executeTask(task.id, { conversation: true })
    await waitForStatus(TaskStatus.FAILED)
    assert.equal(ran, 0)
    const lastRunId = (await manager.getTask(task.id))?.lastRunId
    assert.ok(lastRunId)
    const failed = await runs.get(input.owner, task.id, lastRunId)
    assert.ok(failed)
    const events = await runs.events.getTimeline(input.owner, task.id, failed.id)
    assert.deepEqual(events.find(event => event.type === 'run_failed')?.data, {
      error: '该 Skill 当前未获授权。', standaloneSkillFailure: true,
    })
    available = true
    await runtime.retryTask(task.id, { conversation: true })
    await waitForStatus(TaskStatus.COMPLETED)
    assert.equal(ran, 1)
    const [run] = await runs.list(input.owner, task.id)
    assert.deepEqual(run?.standaloneSkills, [{ id: input.id, revision: 2 }, { id: 'second', revision: 2 }])
    assert.equal(run?.outcome, 'completed')
    await runtime.continueConversation(task.id, 'Follow up', { standaloneSkillIds: [] })
    await waitForStatus(TaskStatus.COMPLETED)
    assert.equal(ran, 2)
  } finally { await runtime.stopAll() }
})
