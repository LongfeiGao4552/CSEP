import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { MAX_CUSTOM_MCP_SERVERS, customMcpEditDocumentSchema, customMcpNameKey, customMcpOAuthSchema, customMcpServerSchema,
  customMcpSummarySchema, parseCustomMcpConfig, parseCustomMcpJson,
  type ConversationMcpCreatedServer, type CustomMcpAction, type CustomMcpEditSnapshot, type CustomMcpOAuth, type CustomMcpRuntimeBinding, type CustomMcpSummary } from '../../src/shared/custom-mcp'
import type { ConnectorStore } from '../data/connector-store'
import type { TaskOwnerScope } from '../data/scope-path'
import { WriteChain } from '../data/write-chain'
import { appError, isAppError } from '../errors/app-error'
import { requireScope, type ScopeSource } from './scope-guard'

const recordsSchema = z.array(customMcpSummarySchema.omit({ origin: true }).extend({
  config: customMcpServerSchema, revision: z.uuid(), oauth: customMcpOAuthSchema.optional(), redactUrlPath: z.literal(true).optional(),
  confirmToolCalls: z.literal(true).optional(),
})).max(MAX_CUSTOM_MCP_SERVERS)
type Record = z.infer<typeof recordsSchema>[number]
type Server = Pick<Record, 'id' | 'config' | 'redactUrlPath'>
type Inspect = (server: Server, accessToken?: string, signal?: AbortSignal) => Promise<string[]>
type ManagementAction = Exclude<CustomMcpAction, { action: 'read-config' }>
interface ConversationSave {
  owner: TaskOwnerScope
  assertActive(): void
  signal?: AbortSignal
  created(records: readonly Record[]): void
}
interface RegistryConnection {
  inspect(server: Server, signal: AbortSignal, open?: (url: string) => Promise<void>): Promise<{ tools: string[]; oauth?: CustomMcpOAuth }>
  open(url: string): Promise<void>
  refresh(url: string, oauth: CustomMcpOAuth, signal: AbortSignal): Promise<CustomMcpOAuth>
}
const ownerKey = (owner: TaskOwnerScope) => JSON.stringify([owner.enterpriseId, owner.memberId])
const oauthExpired = (oauth: CustomMcpOAuth) => oauth.expiresAt !== undefined &&
  oauth.expiresAt <= Date.now() + (oauth.refreshToken ? 15_000 : 0)

function summaries(records: Record[]): CustomMcpSummary[] {
  return records.map(({ id, name, enabled, tools, config }) => ({ id, name, enabled, tools, origin: new URL(config.url).origin }))
}

function publicConfigUrl(record: Record): string {
  const url = new URL(record.config.url)
  if (record.redactUrlPath) return url.origin
  if (url.search) return url.origin + url.pathname
  return record.config.url
}

function resolveConfigEdit(text: string, record: Record): ReturnType<typeof parseCustomMcpConfig> {
  const raw = parseCustomMcpJson(text)
  if (!raw.success) return raw
  const draft = customMcpEditDocumentSchema.safeParse(raw.data)
  if (!draft.success) return parseCustomMcpConfig(text)
  const [name, config] = Object.entries(draft.data.mcpServers)[0]
  const shownUrl = publicConfigUrl(record)
  const url = new URL(config.url).href === new URL(shownUrl).href ? record.config.url : config.url
  const sameEndpoint = new URL(url).href === new URL(record.config.url).href
  const priorHeaders = new Map(Object.entries(record.config.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
  const headers: [string, string][] = []
  for (const [key, value] of Object.entries(config.headers ?? {})) {
    const resolved = value === null && sameEndpoint ? priorHeaders.get(key.toLowerCase()) : value
    if (typeof resolved !== 'string') return { success: false,
      message: '只有原连接地址可沿用已保存的请求头。请填写请求头的新值，或删除对应条目。' }
    headers.push([key, resolved])
  }
  return parseCustomMcpConfig(JSON.stringify({ mcpServers: {
    [name]: { ...config, url, headers: config.headers === undefined ? undefined : Object.fromEntries(headers) },
  } }))
}

export class CustomMcpService {
  private readonly writes = new WriteChain()
  private readonly registryRequests = new Map<string, { owner: string; controller: AbortController }>()

  constructor(private readonly source: ScopeSource, private readonly revision: () => number,
    private readonly store: Pick<ConnectorStore, 'read' | 'write'>, private readonly inspect: Inspect,
    private readonly registry?: RegistryConnection) {}

  cancelRegistryRequests(): void {
    for (const request of this.registryRequests.values()) request.controller.abort()
  }

  async readConfig(id: string): Promise<CustomMcpEditSnapshot> {
    const owner = requireScope(this.source)
    const isCurrent = this.scopeGuard(owner)
    const record = (await this.read(owner)).find(item => item.id === id)
    if (!isCurrent()) throw appError('AUTH_REQUIRED')
    if (!record) throw appError('NOT_FOUND', { message: '这项自定义连接器已不存在，请刷新列表。' })
    const { type, url, headers } = record.config
    const visibleUrl = publicConfigUrl(record)
    return {
      revision: record.revision, hiddenUrl: visibleUrl !== url, hasOAuth: !!record.oauth,
      document: { mcpServers: { [record.name]: {
        type, url: visibleUrl, disabled: !record.enabled,
        headers: headers && Object.fromEntries(Object.keys(headers).map(name => [name, null])),
      } } },
    }
  }

  manage(input: ManagementAction): Promise<CustomMcpSummary[]> {
    return this.applyAction(input)
  }

  async createFromConversation(owner: TaskOwnerScope, json: string, assertActive: () => void, signal?: AbortSignal): Promise<readonly ConversationMcpCreatedServer[]> {
    let created: ConversationMcpCreatedServer[] = []
    await this.applyAction({ action: 'save', json }, {
      owner, assertActive, signal,
      created: records => { created = records.map(({ id, name, tools, revision }) => ({ id, name, tools, revision })) },
    })
    return created
  }

  private async applyAction(input: ManagementAction, conversation?: ConversationSave): Promise<CustomMcpSummary[]> {
    const owner = requireScope(this.source)
    const key = ownerKey(owner)
    if (conversation && key !== ownerKey(conversation.owner)) throw appError('AUTH_REQUIRED')
    if (input.action === 'cancel-registry') {
      const request = this.registryRequests.get(input.requestId)
      if (request?.owner === key) request.controller.abort()
      return []
    }
    const isCurrent = this.scopeGuard(owner)
    const assertCurrent = () => { if (!isCurrent()) throw appError('AUTH_REQUIRED') }
    if (input.action === 'list') {
      const records = await this.read(owner)
      assertCurrent()
      return summaries(records)
    }
    const registry = input.action === 'save' ? input.registry : undefined
    const requestId = registry?.requestId
    if (requestId && this.registryRequests.has(requestId)) throw appError('CONFLICT')
    const controller = requestId ? new AbortController() : undefined
    const signal = controller ? AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]) : conversation?.signal
    const assertPending = () => {
      if (controller && signal?.aborted) throw appError('MCP_OAUTH_FAILED', { message: '已取消连接或等待超时。请重新发起连接。' })
      if (conversation) {
        signal?.throwIfAborted()
        conversation.assertActive()
      }
      assertCurrent()
    }
    if (requestId && controller) this.registryRequests.set(requestId, { owner: key, controller })
    try {
      return await this.writes.run(key, async () => {
        assertPending()
        const records = await this.read(owner)
        assertPending()
        const prior = input.id ? records.find(record => record.id === input.id) : undefined
        if (input.id && !prior) throw appError('NOT_FOUND', { message: '这项自定义连接器已不存在，请刷新列表。' })
        const remaining = records.filter(record => record.id !== input.id)
        let updated = remaining
        if (input.action === 'save') {
          if (input.editRevision && input.editRevision !== prior?.revision) {
            throw appError('CONFLICT', { message: '连接器配置已更新。请取消并重新打开「配置」后再保存。' })
          }
          const parsed = prior && input.editRevision && !registry ? resolveConfigEdit(input.json, prior) : parseCustomMcpConfig(input.json)
          if (!parsed.success) throw appError('INVALID_ARGUMENT', { message: parsed.message })
          const entries = Object.entries(parsed.data.mcpServers)
          if (conversation && entries.some(([, config]) => config.disabled)) {
            throw appError('INVALID_ARGUMENT', { message: '在会话中添加的自定义 MCP 须启用。' })
          }
          if (registry && (entries.length !== 1 || entries[0][1].disabled || !this.registry || !signal)) {
            throw appError('INVALID_ARGUMENT', { message: 'Registry 导入须验证一项可连接的 Streamable HTTP 服务。请重新导入。' })
          }
          if (prior && entries.length !== 1) throw appError('INVALID_ARGUMENT', { message: '修改配置时请只填写一个连接器。' })
          if (remaining.length + entries.length > MAX_CUSTOM_MCP_SERVERS) {
            throw appError('INVALID_ARGUMENT', { message: `最多可保存 ${MAX_CUSTOM_MCP_SERVERS} 项自定义连接器。` })
          }
          const names = [...remaining.map(record => record.name), ...entries.map(([name]) => name)]
          if (new Set(names.map(customMcpNameKey)).size !== names.length) {
            throw appError('INVALID_ARGUMENT', { message: '自定义连接器名称已存在。' })
          }
          const next = await Promise.all(entries.map(async ([name, config]) => {
            const id = prior?.id ?? randomUUID()
            const enabled = registry ? true : config.disabled === undefined ? prior?.enabled ?? true : !config.disabled
            const sameEndpoint = prior && new URL(config.url).href === new URL(prior.config.url).href
            const reuseOAuth = prior?.oauth && input.editRevision && sameEndpoint &&
              !Object.keys(config.headers ?? {}).some(key => key.toLowerCase() === 'authorization')
            const server = { id, config, redactUrlPath: registry ? registry.redactUrlPath : prior?.redactUrlPath }
            const open = registry?.authorize ? (url: string) => { assertPending(); return this.registry!.open(url) } : undefined
            const discovered = registry && this.registry && signal ? await this.registry.inspect(server, signal, open)
              : await this.inspectEdit(server, enabled, reuseOAuth ? prior : undefined, conversation?.signal)
            const confirmToolCalls = conversation ? true : prior?.confirmToolCalls
            return { ...server, name, enabled, ...discovered, confirmToolCalls, revision: randomUUID() }
          }))
          updated = [...remaining, ...next]
        } else if (input.action === 'toggle' && prior) {
          const enabling = input.enabled && !prior.enabled
          const oauth = enabling && prior.oauth && oauthExpired(prior.oauth)
            ? await this.refreshOAuth(prior, AbortSignal.timeout(8000)) : prior.oauth
          const tools = enabling ? await this.inspectTools(prior, oauth?.accessToken) : prior.tools
          updated = records.map(record => record.id === prior.id
            ? { ...record, enabled: input.enabled, tools, oauth, revision: randomUUID() } : record)
        }
        assertPending()
        try { await this.store.write(owner, updated) }
        catch { throw appError('INVALID_STATE', { message: '无法保存自定义连接器，请检查系统安全存储。' }) }
        conversation?.created(updated.slice(records.length))
        assertCurrent()
        return summaries(updated)
      })
    } catch (error) {
      assertPending()
      if (isAppError(error)) throw error
      if (registry) throw appError('INVALID_ARGUMENT', { message: '无法连接 Registry 服务。请检查服务地址、网络和请求头后重试。' })
      throw error
    } finally {
      if (requestId) this.registryRequests.delete(requestId)
    }
  }

  private async inspectEdit(server: Server, enabled: boolean, prior?: Record, signal?: AbortSignal) {
    let oauth = prior?.oauth
    if (enabled && prior && oauth && oauthExpired(oauth)) oauth = await this.refreshOAuth(prior, AbortSignal.timeout(8000))
    return { tools: enabled ? await this.inspectTools(server, oauth?.accessToken, signal) : [], oauth }
  }

  async binding(owner: TaskOwnerScope): Promise<CustomMcpRuntimeBinding | undefined> {
    const isCurrent = this.scopeGuard(owner)
    if (!isCurrent()) return undefined
    const records = await this.read(owner).catch(() => [])
    const servers = records.filter(record => record.enabled).map(({ id, name, config, revision, redactUrlPath, confirmToolCalls }) =>
      ({ id, name, config, revision, redactUrlPath, confirmToolCalls }))
    if (!isCurrent() || !records.length) return undefined
    return {
      servers, savedNames: records.map(record => record.name),
      oauthAccessToken: (id, revision, signal) => {
        const record = records.find(item => item.id === id && item.revision === revision)
        return record?.oauth ? this.accessToken(owner, id, revision, isCurrent, signal) : Promise.resolve(undefined)
      },
      isCurrent: async (id, revision) => {
        if (!isCurrent()) return false
        const latest = await this.read(owner).catch(() => [])
        return isCurrent() && latest.some(record => record.id === id && record.revision === revision && record.enabled)
      },
    }
  }

  private async refreshOAuth(record: Record, signal: AbortSignal): Promise<CustomMcpOAuth> {
    if (!record.oauth || !this.registry) throw appError('MCP_OAUTH_FAILED')
    return this.registry.refresh(record.config.url, record.oauth, signal)
  }

  private accessToken(owner: TaskOwnerScope, id: string, revision: string, isCurrent: () => boolean,
    signal = AbortSignal.timeout(8000)): Promise<string> {
    return this.writes.run(ownerKey(owner), async () => {
      signal.throwIfAborted()
      if (!isCurrent()) throw appError('AUTH_REQUIRED')
      const records = await this.read(owner)
      const record = records.find(item => item.id === id && item.revision === revision && item.enabled)
      if (!record?.oauth || !isCurrent()) throw appError('MCP_OAUTH_FAILED')
      if (!oauthExpired(record.oauth)) return record.oauth.accessToken
      const oauth = await this.refreshOAuth(record, signal)
      signal.throwIfAborted()
      if (!isCurrent()) throw appError('AUTH_REQUIRED')
      try { await this.store.write(owner, records.map(item => item.id === id ? { ...item, oauth } : item)) }
      catch { throw appError('INVALID_STATE', { message: '无法保存新的 MCP OAuth 凭据，请检查系统安全存储。' }) }
      if (!isCurrent()) throw appError('AUTH_REQUIRED')
      return oauth.accessToken
    })
  }

  private scopeGuard(owner: TaskOwnerScope): () => boolean {
    const revision = this.revision()
    return () => {
      const current = this.source.currentScope()
      return current?.enterpriseId === owner.enterpriseId && current.memberId === owner.memberId && this.revision() === revision
    }
  }

  private async read(owner: TaskOwnerScope): Promise<Record[]> {
    try { return recordsSchema.parse(await this.store.read(owner) ?? []) }
    catch { throw appError('INVALID_STATE', { message: '无法读取自定义连接器，请检查系统安全存储。' }) }
  }

  private async inspectTools(server: Server, accessToken?: string, signal?: AbortSignal): Promise<string[]> {
    try { return await this.inspect(server, accessToken, signal) }
    catch (error) {
      signal?.throwIfAborted()
      if (accessToken && isAppError(error)) throw error
      throw appError('INVALID_ARGUMENT', { message: '无法获取 MCP 工具，请检查服务地址、请求头和网络。' })
    }
  }
}
