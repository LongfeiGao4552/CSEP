import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import {
  standaloneAvailableDetail, standaloneItem, standaloneList, standaloneSaveReceipt, standaloneSubmitReceipt,
  type StandaloneSkillCommand, type StandaloneSkillData, type StandaloneSkillItem,
} from '../../src/shared/standalone-skill'
import type { StandaloneSkillApi } from '../common/platform/standalone-skill-api'
import { rateLimitRetryDelay, waitForRetry, type RateLimitWait } from '../common/rate-limit-retry'
import { logger } from '../common/logger'
import type { TaskOwnerScope } from '../data/scope-path'
import { readStandaloneArchive, type PendingStandaloneSkill, type StandaloneSkillStore } from '../data/standalone-skill-store'
import { AppError } from '../errors/app-error'
import { requireScope, type ScopeSource } from './scope-guard'

const client = '/client/standalone-skills'
const enterprise = '/enterprise/standalone-skills'
const archivePattern = /\.(zip|tar|tar\.gz|tgz)$/i
type Saved = Extract<StandaloneSkillData, { kind: 'saved' }>
type SaveCommand = Extract<StandaloneSkillCommand, { action: 'save' }>
type Generated = { bytes: Buffer; onConfirmed(receipt: Saved): Promise<void> }
const log = logger.child('standalone-skill')

export class StandaloneSkillService {
  private readonly files = new Map<string, { path: string; name: string; sessionRevision: number }>()
  private readonly active = new Map<string, { controller: AbortController; wait?: RateLimitWait }>()
  private session = new AbortController()
  constructor(private readonly scope: ScopeSource, private readonly sessionRevision: () => number,
    private readonly api: StandaloneSkillApi, private readonly store: StandaloneSkillStore) {}

  clear(): void {
    this.session.abort()
    this.session = new AbortController()
    this.files.clear()
    this.active.clear()
  }

  private capture() {
    const owner = requireScope(this.scope)
    const revision = this.sessionRevision()
    const signal = this.session.signal
    const assertCurrent = () => {
      const current = this.scope.currentScope()
      if (signal.aborted || revision !== this.sessionRevision() || current?.memberId !== owner.memberId
        || current.enterpriseId !== owner.enterpriseId) throw new AppError('AUTH_REQUIRED')
    }
    return { owner, signal, assertCurrent }
  }

  async pick(select: () => Promise<string | undefined>): Promise<StandaloneSkillData> {
    const { assertCurrent } = this.capture()
    const path = await select()
    assertCurrent()
    if (!path) return { kind: 'picked' }
    const name = basename(path)
    if (!archivePattern.test(name)) throw new AppError('INVALID_ARGUMENT', { message: '请选择 ZIP、TAR、TAR.GZ 或 TGZ 压缩包。' })
    const id = randomUUID()
    if (this.files.size >= 32) this.files.delete(this.files.keys().next().value!)
    this.files.set(id, { path, name, sessionRevision: this.sessionRevision() })
    return { kind: 'picked', file: { id, name } }
  }

  saveGenerated(operationId: string, fields: SaveCommand['fields'], target: SaveCommand['target'],
    bytes: Buffer, onConfirmed: Generated['onConfirmed']): Promise<StandaloneSkillData> {
    return this.execute({ action: 'save', operationId, fileId: operationId, fields, target }, { bytes, onConfirmed })
  }

  generatedProgress(operationId: string): number | undefined { return this.active.get(operationId)?.wait?.retryAt }

  async discardGenerated(operationId: string): Promise<void> {
    const { owner, assertCurrent } = this.capture()
    const entry = await this.store.get(owner, operationId)
    assertCurrent()
    if (entry?.kind === 'save' && entry.generated) await this.store.remove(owner, operationId)
  }

  async execute(command: Exclude<StandaloneSkillCommand, { action: 'pick' }>, generated?: Generated): Promise<StandaloneSkillData> {
    const context = this.capture()
    const { owner, assertCurrent } = context
    if (command.action === 'pending') {
      const entries = await this.store.list(owner)
      assertCurrent()
      return { kind: 'pending', operations: entries.filter(entry => entry.kind !== 'save' || !entry.generated).map(entry => entry.kind === 'save'
        ? { operationId: entry.operationId, kind: entry.kind, filename: entry.filename, fields: entry.fields, target: entry.target }
        : { operationId: entry.operationId, kind: entry.kind, target: entry.target }) }
    }
    const { operationId } = command
    const active = this.active.get(operationId)
    if (command.action === 'progress') return { kind: 'progress', retryAt: active?.wait?.retryAt, diagnostic: active?.wait?.diagnostic }
    if (command.action === 'cancel') {
      active?.controller.abort(new AppError('INVALID_STATE', { message: '已停止等待。若请求已经发出，可重试原操作确认结果。', diagnostic: active.wait?.diagnostic }))
      return { kind: 'done' }
    }
    if (active) throw new AppError('INVALID_STATE', { message: '此 Skill 操作正在进行。' })
    const operation: { controller: AbortController; wait?: RateLimitWait } = { controller: new AbortController() }
    const signal = AbortSignal.any([operation.controller.signal, context.signal])
    const onWait = (wait: RateLimitWait | undefined) => { operation.wait = wait }
    this.active.set(operationId, operation)
    try {
      if (command.action === 'list') {
        const query = new URLSearchParams({ page: String(command.page), limit: '20' })
        if (command.q.trim()) query.set('q', command.q.trim())
        const path = client + (command.collection === 'available' ? '/available' : '') + '?' + query
        const data = await this.api.json(path, {}, standaloneList, signal, assertCurrent, onWait)
        const items = await Promise.all(data.items.map(item => this.withInstallation(owner, item)))
        assertCurrent()
        return { kind: 'list', data: { ...data, items } }
      }
      if (command.action === 'detail') {
        const path = client + (command.collection === 'available' ? '/available/' : '/') + encodeURIComponent(command.id)
        const data = await this.api.json(path, {}, standaloneItem, signal, assertCurrent, onWait)
        if (data.id !== command.id) throw new AppError('SERVICE_UNAVAILABLE', { message: 'SEP 返回的 Skill 编号与请求不匹配。' })
        const item = await this.withInstallation(owner, data)
        assertCurrent()
        return { kind: 'detail', data: item }
      }
      if (command.action === 'discard') {
        const entry = await this.store.get(owner, operationId)
        if (entry?.kind === 'save' && entry.generated) throw new AppError('INVALID_STATE')
        await this.store.remove(owner, operationId)
        return { kind: 'done' }
      }
      let entry = await this.store.get(owner, operationId)
      if (entry?.kind === 'save' && Boolean(entry.generated) !== Boolean(generated)) throw new AppError('INVALID_STATE')
      if (entry && !generated && command.action !== 'resume') throw new AppError('INVALID_STATE', { message: '此操作已保存，请使用重试原操作。' })
      if (!entry && command.action === 'save') {
        const file = this.files.get(command.fileId)
        if (!generated && (!file || file.sessionRevision !== this.sessionRevision())) throw new AppError('INVALID_ARGUMENT', { message: '选中的压缩包已失效，请重新选择。' })
        const bytes = generated?.bytes ?? await readStandaloneArchive(file!.path).catch((cause: unknown) => {
          const code = (cause as NodeJS.ErrnoException).code
          throw new AppError('INVALID_ARGUMENT', { message: code === 'ENOENT' ? '找不到选中的压缩包，请重新选择。'
            : code ? '无法读取选中的压缩包，请检查文件访问权限。'
              : cause instanceof Error ? cause.message : '无法读取选中的压缩包。', cause })
        })
        assertCurrent()
        signal.throwIfAborted()
        entry = { kind: 'save', operationId, filename: generated ? 'skill.zip' : file!.name, fields: command.fields, target: command.target,
          ...(generated ? { generated: true as const } : {}),
          sha256: createHash('sha256').update(bytes).digest('hex') }
        await this.store.create(owner, entry, bytes)
      } else if (!entry && command.action === 'submit') {
        entry = { kind: 'submit', operationId, target: command.target }
        assertCurrent()
        signal.throwIfAborted()
        await this.store.create(owner, entry)
      }
      if (!entry) throw new AppError('NOT_FOUND', { message: '本机没有这项待重试的 Skill 操作。' })
      const retryAt = await this.store.retryAt(owner, operationId)
      if (retryAt && retryAt > Date.now()) {
        onWait({ retryAt, diagnostic: { operation: 'standalone-skill', httpStatus: 429 } })
        await waitForRetry(Math.max(0, retryAt - Date.now()), signal)
        onWait(undefined)
      }
      let result: StandaloneSkillData
      try {
        result = await this.mutate(owner, entry, signal, assertCurrent, async wait => {
          if (wait) await this.store.defer(owner, operationId, wait.retryAt)
          onWait(wait)
        })
      } catch (error) {
        if (!signal.aborted && error instanceof AppError && error.diagnostic?.httpStatus === 429) {
          const delay = rateLimitRetryDelay(error.diagnostic)
          if (delay !== undefined && Number.isSafeInteger(Date.now() + delay)) await this.store.defer(owner, operationId, Date.now() + delay)
        }
        throw error
      }
      if (generated && result.kind === 'saved') await generated.onConfirmed(result)
      try { await this.store.remove(owner, operationId) } catch (error) {
        // The remote receipt is confirmed. A leftover operation can safely replay.
        log.warn('could not remove confirmed Skill operation', { operationId, error })
      }
      assertCurrent()
      return result
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      if (this.active.get(operationId) === operation) this.active.delete(operationId)
    }
  }

  private async mutate(owner: TaskOwnerScope, entry: PendingStandaloneSkill, signal: AbortSignal, current: () => void,
    onWait: (wait: RateLimitWait | undefined) => void | Promise<void>): Promise<StandaloneSkillData> {
    current()
    signal.throwIfAborted()
    if (entry.kind === 'submit') {
      const { id, expectedRevision } = entry.target
      const data = await this.api.json(client + '/' + encodeURIComponent(id) + '/submit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision }),
      }, standaloneSubmitReceipt, signal, current, onWait)
      if (data.id !== id || data.submissionReceipt.revision !== expectedRevision) throw new AppError('SERVICE_UNAVAILABLE', { message: 'SEP 提交回执的 Skill 编号或版本与请求不匹配。' })
      return { kind: 'submitted', id, revision: data.submissionReceipt.revision, replayed: data.replayed }
    }
    const bytes = await this.store.archive(owner, entry)
    const form = new FormData()
    form.set('name', entry.fields.name)
    if (entry.fields.description !== undefined) form.set('description', entry.fields.description)
    if (entry.target) form.set('expectedRevision', String(entry.target.expectedRevision))
    form.set('file', new Blob([new Uint8Array(bytes)]), entry.filename)
    const data = await this.api.json(enterprise + (entry.target ? '/' + encodeURIComponent(entry.target.id) : ''), {
      method: entry.target ? 'PUT' : 'POST', headers: { 'Idempotency-Key': entry.operationId }, body: form,
    }, standaloneSaveReceipt, signal, current, onWait)
    if (entry.target && (data.id !== entry.target.id || data.savedRevision !== entry.target.expectedRevision + 1)) {
      throw new AppError('SERVICE_UNAVAILABLE', { message: 'SEP 保存回执的 Skill 编号或版本与请求不匹配。' })
    }
    return { kind: 'saved', id: data.id, revision: data.savedRevision, replayed: data.replayed,
      canSubmit: data.currentRevision === data.savedRevision && (data.submittedRevision ?? 0) < data.savedRevision }
  }

  async authorizeUse(id: string, operationSignal: AbortSignal) {
    const { owner, signal, assertCurrent } = this.capture()
    const control = AbortSignal.any([signal, operationSignal])
    const detail = await this.api.json(client + '/available/' + encodeURIComponent(id), {}, standaloneAvailableDetail, control, assertCurrent)
    if (detail.id !== id || !detail.canUse || detail.usableRevision === null) {
      throw new AppError('PERMISSION_DENIED', { message: '此 Skill 当前没有可使用的版本。' })
    }
    const packageSha256 = detail.revisions?.find(item => item.revision === detail.usableRevision)?.packageSha256.toLowerCase()
    return { owner, revision: detail.usableRevision, packageSha256, name: detail.name, description: detail.description ?? '',
      download: () => this.api.artifact(id, control, assertCurrent), assertCurrent: () => {
      control.throwIfAborted()
      assertCurrent()
    } }
  }

  private async withInstallation(owner: TaskOwnerScope, item: StandaloneSkillItem): Promise<StandaloneSkillItem> {
    const installedRevision = await this.store.installed(owner, item.id).catch(error => {
      log.warn('could not read local Skill installation', { error })
      return undefined
    })
    return { ...item, installedRevision }
  }

  async recordInstallation(owner: TaskOwnerScope, id: string, revision: number): Promise<void> {
    await this.store.markInstalled(owner, id, revision).catch(error => {
      log.warn('could not record verified Skill installation', { error })
    })
  }
}
