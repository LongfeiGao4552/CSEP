import { randomUUID } from 'node:crypto'
import type { ReferenceAttachmentSelection, ReferenceMaterials } from '../../src/shared/attachment-contracts'
import type { SkillCreationCommand, SkillCreationData, SkillDraftFile, SkillDraftReply, SkillDraftState } from '../../src/shared/skill-creation'
import type { SkillCreationStore } from '../data/skill-creation-store'
import type { TaskOwnerScope } from '../data/scope-path'
import type { SkillCreationRuntimePort } from '../domain/skill-creation'
import { AppError } from '../errors/app-error'
import { requireScope, type ScopeSource } from './scope-guard'
import type { StandaloneSkillService } from './standalone-skill-service'

export function applySkillDraftChanges(previous: SkillDraftFile[], reply: SkillDraftReply): SkillDraftFile[] {
  const files = new Map(previous.map(file => [file.path, file]))
  const touched = new Set<string>()
  for (const change of reply.changes) {
    if (touched.has(change.path)) throw new AppError('INVALID_ARGUMENT', { message: '模型对同一个技能文件返回了多项冲突操作，请重试。' })
    touched.add(change.path)
    if (change.kind === 'remove') files.delete(change.path)
    else files.set(change.path, change)
  }
  return [...files.values()]
}

interface Options {
  scope: ScopeSource
  sessionRevision(): number
  store: SkillCreationStore
  standalone: Pick<StandaloneSkillService, 'saveGenerated' | 'discardGenerated' | 'generatedProgress'>
  authorizeModel(modelId: string): Promise<{ subscriptionId: string } | null>
  referenceMaterials(owner: TaskOwnerScope, selection: ReferenceAttachmentSelection): Promise<ReferenceMaterials>
  runtime(): Promise<SkillCreationRuntimePort>
}

export class SkillCreationService {
  private readonly active = new Map<string, { operationId?: string; controller: AbortController; retryAt?: number }>()
  constructor(private readonly options: Options) {}

  clear(): void {
    for (const { controller } of this.active.values()) controller.abort(new AppError('AUTH_REQUIRED'))
    this.active.clear()
  }

  async execute(command: SkillCreationCommand): Promise<SkillCreationData> {
    const owner = requireScope(this.options.scope)
    const sessionRevision = this.options.sessionRevision()
    const assertScope = () => {
      const current = this.options.scope.currentScope()
      if (current?.enterpriseId !== owner.enterpriseId || current.memberId !== owner.memberId ||
        sessionRevision !== this.options.sessionRevision()) throw new AppError('AUTH_REQUIRED')
    }
    const { store } = this.options
    if (command.action === 'list') {
      const drafts = await store.list(owner)
      assertScope()
      return { kind: 'list', drafts }
    }
    const view = async (state: SkillDraftState, files?: SkillDraftFile[]): Promise<SkillCreationData> => {
      const { sessionFile: _session, entries: _entries, ...draft } = state
      const contents = files ?? await store.readFiles(owner, state)
      assertScope()
      return { kind: 'draft', draft: { ...draft, files: contents } }
    }
    if (command.action === 'new') return view(await store.create(owner))
    const { draftId } = command
    const key = JSON.stringify([owner.enterpriseId, owner.memberId, draftId])
    const running = this.active.get(key)
    if (command.action === 'cancel') {
      if (running?.operationId === command.operationId) {
        running.controller.abort(new AppError('INVALID_STATE', { message: '已停止生成，之前的技能草稿仍保留。' }))
      }
      return { kind: 'done' }
    }
    const get = async () => {
      const state = await store.get(owner, draftId)
      assertScope()
      if (!state) throw new AppError('NOT_FOUND', { message: '找不到这份本地技能草稿。' })
      return state
    }
    if (command.action === 'progress') {
      if (running?.operationId) return { kind: 'progress', retryAt: running.retryAt }
      const state = await get()
      return { kind: 'progress', retryAt: state.pending && this.options.standalone.generatedProgress(state.pending.operationId) }
    }
    if (running) throw new AppError('INVALID_STATE', { message: '这份技能草稿正在处理，请等待当前操作完成。' })
    const operation = { retryAt: undefined as number | undefined, operationId: command.action === 'generate' ? command.operationId : undefined, controller: new AbortController() }
    this.active.set(key, operation)
    const { signal } = operation.controller
    const assertCurrent = () => { assertScope(); signal.throwIfAborted() }
    try {
      const state = await get()
      assertCurrent()
      if (command.action === 'open') return await view(state)
      if (command.revision !== state.revision) throw new AppError('INVALID_STATE', { message: '本地草稿已更新，请重新打开。' })
      const files = await store.readFiles(owner, state)
      if (command.action === 'generate') {
        if (state.pending) throw new AppError('INVALID_STATE', { message: '请先确认上次上传结果，再继续修改这份草稿。' })
        const grant = await this.options.authorizeModel(command.modelId)
        assertCurrent()
        if (!grant) throw new AppError('MODEL_NOT_ALLOWED')
        const references = command.referenceFiles && await this.options.referenceMaterials(owner, command.referenceFiles)
        const runtime = await this.options.runtime()
        assertCurrent()
        const result = await runtime.generate({ ...command, subscriptionId: grant.subscriptionId, references,
          files, state, sessionDir: store.sessionDir(owner, draftId), onRateLimit: retryAt => { operation.retryAt = retryAt } }, signal)
        assertCurrent()
        const nextFiles = applySkillDraftChanges(files, result.reply)
        const nextRevision = state.revision + 1
        const next = { ...state, revision: nextRevision, updatedAt: Date.now(), fields: result.reply.fields ?? state.fields,
          entries: nextFiles.map(({ path, kind }) => ({ path, kind })), sessionFile: result.sessionFile,
          messages: [...state.messages, { role: 'user' as const, text: command.prompt }, { role: 'assistant' as const, text: result.reply.message }],
          verification: result.verification ? { ...result.verification, draftRevision: nextRevision } : undefined }
        runtime.validate(nextFiles, store.filesDir(owner, draftId, next.revision))
        await store.commit(owner, state, next, nextFiles, assertCurrent)
        return await view(next, nextFiles)
      }
      if (state.saved?.draftRevision === state.revision && !state.pending) return await view(state, files)
      if (!state.fields) throw new AppError('INVALID_ARGUMENT', { message: '请先生成技能名称和内容。' })
      const runtime = await this.options.runtime()
      assertCurrent()
      const bytes = runtime.pack(files, store.filesDir(owner, draftId, state.revision))
      const pending = state.pending ?? { operationId: randomUUID(), target: state.saved && { id: state.saved.id, expectedRevision: state.saved.revision } }
      if (!state.pending) await store.save(owner, { ...state, pending })
      let saved: SkillDraftState | undefined
      try {
        await this.options.standalone.saveGenerated(pending.operationId, state.fields, pending.target, bytes, async receipt => {
          assertCurrent()
          saved = { ...state, pending: undefined, updatedAt: Date.now(),
            saved: { id: receipt.id, revision: receipt.revision, draftRevision: state.revision } }
          await store.save(owner, saved)
        })
      } catch (error) {
        assertCurrent()
        // A definite validation rejection lets the user correct the same local draft.
        if (error instanceof AppError && [400, 413, 415, 422].includes(error.diagnostic?.httpStatus ?? 0)) {
          await this.options.standalone.discardGenerated(pending.operationId)
          await store.save(owner, { ...state, pending: undefined })
        }
        throw error
      }
      if (!saved) throw new AppError('INVALID_STATE', { message: '尚未确认技能保存结果，请重试原上传。' })
      return await view(saved, files)
    } finally {
      if (this.active.get(key) === operation) this.active.delete(key)
    }
  }
}
