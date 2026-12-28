import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { CUSTOM_MCP_CONFIG_INVALID, MAX_CUSTOM_MCP_SERVERS, customMcpNameKey, customMcpDocumentSchema, customMcpServerSchema, customMcpSummarySchema,
  type CustomMcpAction, type CustomMcpRuntimeBinding, type CustomMcpSummary } from '../../src/shared/custom-mcp'
import type { ConnectorStore } from '../data/connector-store'
import type { TaskOwnerScope } from '../data/scope-path'
import { WriteChain } from '../data/write-chain'
import { appError } from '../errors/app-error'
import { requireScope, type ScopeSource } from './scope-guard'

const recordsSchema = z.array(customMcpSummarySchema.omit({ origin: true }).extend({
  config: customMcpServerSchema, revision: z.uuid(),
})).max(MAX_CUSTOM_MCP_SERVERS)
type Record = z.infer<typeof recordsSchema>[number]
type Inspect = (server: Pick<Record, 'id' | 'config'>) => Promise<string[]>

function summaries(records: Record[]): CustomMcpSummary[] {
  return records.map(({ id, name, enabled, tools, config }) => ({ id, name, enabled, tools, origin: new URL(config.url).origin }))
}

export class CustomMcpService {
  private readonly writes = new WriteChain()

  constructor(private readonly source: ScopeSource, private readonly revision: () => number,
    private readonly store: Pick<ConnectorStore, 'read' | 'write'>, private readonly inspect: Inspect) {}

  async manage(input: CustomMcpAction): Promise<CustomMcpSummary[]> {
    const owner = requireScope(this.source)
    const isCurrent = this.scopeGuard(owner)
    const assertCurrent = () => { if (!isCurrent()) throw appError('AUTH_REQUIRED') }
    if (input.action === 'list') {
      const records = await this.read(owner)
      assertCurrent()
      return summaries(records)
    }
    return this.writes.run(JSON.stringify([owner.enterpriseId, owner.memberId]), async () => {
      assertCurrent()
      const records = await this.read(owner)
      assertCurrent()
      const prior = input.id ? records.find(record => record.id === input.id) : undefined
      if (input.id && !prior) throw appError('NOT_FOUND', { message: '这项自定义连接器已不存在，请刷新列表。' })
      const remaining = records.filter(record => record.id !== input.id)
      let updated = remaining
      if (input.action === 'save') {
        let json: unknown
        try { json = JSON.parse(input.json) } catch { throw appError('INVALID_ARGUMENT', { message: CUSTOM_MCP_CONFIG_INVALID }) }
        const parsed = customMcpDocumentSchema.safeParse(json)
        if (!parsed.success) throw appError('INVALID_ARGUMENT', { message: CUSTOM_MCP_CONFIG_INVALID })
        const entries = Object.entries(parsed.data.mcpServers)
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
          const enabled = config.disabled === undefined ? prior?.enabled ?? true : !config.disabled
          const tools = enabled ? await this.inspectTools({ id, config }) : []
          return { id, name, config, enabled, tools, revision: randomUUID() }
        }))
        updated = [...remaining, ...next]
      } else if (input.action === 'toggle' && prior) {
        const tools = input.enabled && !prior.enabled ? await this.inspectTools(prior) : prior.tools
        updated = records.map(record => record.id === prior.id
          ? { ...record, enabled: input.enabled, tools, revision: randomUUID() } : record)
      }
      assertCurrent()
      try { await this.store.write(owner, updated) }
      catch { throw appError('INVALID_STATE', { message: '无法保存自定义连接器，请检查系统安全存储。' }) }
      assertCurrent()
      return summaries(updated)
    })
  }

  async binding(owner: TaskOwnerScope): Promise<CustomMcpRuntimeBinding | undefined> {
    const isCurrent = this.scopeGuard(owner)
    if (!isCurrent()) return undefined
    const records = await this.read(owner).catch(() => [])
    const servers = records.filter(record => record.enabled)
    if (!isCurrent() || !records.length) return undefined
    return {
      servers, savedNames: records.map(record => record.name),
      isCurrent: async (id, revision) => {
        if (!isCurrent()) return false
        const latest = await this.read(owner).catch(() => [])
        return isCurrent() && latest.some(record => record.id === id && record.revision === revision && record.enabled)
      },
    }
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

  private async inspectTools(server: Pick<Record, 'id' | 'config'>): Promise<string[]> {
    try { return await this.inspect(server) }
    catch { throw appError('INVALID_ARGUMENT', { message: '无法获取 MCP 工具，请检查服务地址、请求头和网络。' }) }
  }
}
