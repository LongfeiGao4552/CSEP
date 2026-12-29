import { z } from 'zod'

export const MAX_CUSTOM_MCP_SERVERS = 8
export const MAX_CUSTOM_MCP_CONFIG_CHARS = 65_536
export const CUSTOM_MCP_CONFIG_INVALID = '请检查 MCP JSON 格式。每项连接器需要名称和 HTTPS 地址，本机服务可以使用 HTTP。'
export const customMcpIdSchema = z.uuid()

const headerValue = z.string().max(4096)
const headerName = z.string().max(128).regex(/^[!#$%&'*+.^_`|~0-9a-z-]+$/i)
const reservedHeaders = /^(?:host|content-length|transfer-encoding|connection|upgrade|expect|mcp-session-id|mcp-protocol-version|last-event-id)$/i
const headersSchema = z.record(headerName, headerValue).refine(headers => {
  const entries = Object.entries(headers)
  if (entries.length > 24 || new Set(entries.map(([key]) => key.toLowerCase())).size !== entries.length) return false
  try {
    new Headers(entries)
    return entries.every(([key, value]) => !reservedHeaders.test(key) && !/[\r\n\0]/.test(value))
  } catch { return false }
})

const endpoint = z.string().max(2048).refine(value => {
  if (!URL.canParse(value) || /[\s\\]/u.test(value)) return false
  const url = new URL(value)
  return url.origin.length <= 300 && !url.username && !url.password && !url.hash &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
})
export const customMcpNameSchema = z.string().min(1).max(64).refine(value => value === value.trim() && !/[\p{Cc}\p{Bidi_Control}]/u.test(value))
export const customMcpNameKey = (name: string): string => name.normalize('NFC').toLowerCase()
export const customMcpSearchName = (name: string): string => customMcpNameKey(name).replace(/[ _-]+/g, ' ')
export function findCustomMcpByName<T extends { name: string }>(records: readonly T[], name: string): T | undefined {
  const exact = records.find(record => customMcpNameKey(record.name) === customMcpNameKey(name))
  if (exact) return exact
  const aliases = records.filter(record => customMcpSearchName(record.name) === customMcpSearchName(name))
  return aliases.length === 1 ? aliases[0] : undefined
}
export const customMcpServerSchema = z.strictObject({
  type: z.enum(['http', 'streamable-http']).default('http'),
  url: endpoint,
  headers: headersSchema.optional(),
  disabled: z.boolean().optional(),
})
export type CustomMcpServer = z.output<typeof customMcpServerSchema>

export const customMcpDocumentSchema = z.strictObject({
  mcpServers: z.record(customMcpNameSchema, customMcpServerSchema).refine(servers => {
    const count = Object.keys(servers).length
    return count >= 1 && count <= MAX_CUSTOM_MCP_SERVERS
  }),
})

export const customMcpEditDocumentSchema = z.strictObject({
  mcpServers: z.record(customMcpNameSchema, customMcpServerSchema.extend({
    headers: z.record(headerName, headerValue.nullable()).optional(),
  })).refine(servers => Object.keys(servers).length === 1),
})
export const customMcpEditSnapshotSchema = z.strictObject({
  document: customMcpEditDocumentSchema,
  revision: z.uuid(),
  hiddenUrl: z.boolean(),
  hasOAuth: z.boolean(),
})
export type CustomMcpEditSnapshot = z.infer<typeof customMcpEditSnapshotSchema>

export function parseCustomMcpJson(text: string): { success: true; data: unknown } | { success: false; message: string } {
  const input = text.trim()
  const fail = (message: string) => ({ success: false as const, message })
  if (!input) return fail('请粘贴 MCP JSON 配置。')
  if (input.length > MAX_CUSTOM_MCP_CONFIG_CHARS) return fail('MCP JSON 超出长度限制，请拆成多个配置分别添加。')
  try { return { success: true, data: JSON.parse(input) } }
  catch {
    if (input.startsWith('```')) return fail('请只粘贴代码块中的 JSON，去掉开头和结尾的反引号。')
    return fail('MCP JSON 语法有误，请检查引号、逗号和复制时带入的转义字符。')
  }
}

export function parseCustomMcpConfig(text: string):
  { success: true; data: z.output<typeof customMcpDocumentSchema> } | { success: false; message: string } {
  const json = parseCustomMcpJson(text)
  if (!json.success) return json
  const raw = json.data
  const fail = (message: string) => ({ success: false as const, message })
  const result = customMcpDocumentSchema.safeParse(raw)
  if (result.success) return result
  if (raw && typeof raw === 'object' && ('server' in raw || 'remotes' in raw) && !('mcpServers' in raw)) {
    return fail('这是 MCP Registry 的服务信息。请在「添加 MCP」中导入完整的 Registry 服务记录。')
  }
  const issue = result.error.issues[0]
  if (issue?.path[0] !== 'mcpServers') return fail('配置最外层应是包含 mcpServers 的 JSON 对象。')
  if (issue.path.length === 1) return fail(`mcpServers 应是包含 1 到 ${MAX_CUSTOM_MCP_SERVERS} 项服务的对象。`)
  const field = issue.path[2]
  if (field === 'type') return fail('type 仅支持 http 或 streamable-http。请使用服务商提供的 Streamable HTTP 地址。')
  if (field === 'url') return fail('url 必须是完整的 MCP 服务地址。远程服务使用 HTTPS，本机可用 HTTP，地址中不能带用户名、密码或片段。')
  if (field === 'headers') return fail('headers 应是请求头名称到单行字符串的映射，请检查重复名称和保留请求头。')
  if (field === 'disabled') return fail('disabled 只能填 true 或 false。')
  if (issue.code === 'invalid_key') return fail('MCP 服务名称须为 1 至 64 个字符，首尾不能有空白。')
  return fail('每项 MCP 服务应是对象，仅支持 type、url、headers 和 disabled 字段。')
}

export const customMcpActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('read-config'), id: customMcpIdSchema }),
  z.strictObject({ action: z.literal('save'), id: customMcpIdSchema.optional(), json: z.string().min(1).max(MAX_CUSTOM_MCP_CONFIG_CHARS),
    editRevision: z.uuid().optional(),
    registry: z.strictObject({ requestId: z.uuid(), authorize: z.literal(true).optional(), redactUrlPath: z.literal(true).optional() }).optional() }),
  z.strictObject({ action: z.literal('cancel-registry'), requestId: z.uuid() }),
  z.strictObject({ action: z.literal('toggle'), id: customMcpIdSchema, enabled: z.boolean() }),
  z.strictObject({ action: z.literal('delete'), id: customMcpIdSchema }),
])
export type CustomMcpAction = z.input<typeof customMcpActionSchema>

export const customMcpSummarySchema = z.strictObject({
  id: customMcpIdSchema,
  name: customMcpNameSchema,
  origin: z.string().max(2048),
  enabled: z.boolean(),
  tools: z.array(z.string().min(1).max(128)).max(128),
})
export type CustomMcpSummary = z.infer<typeof customMcpSummarySchema>

export const SUBMITTED_MCP_CONFIG = '【已提交自定义 MCP 配置】'
export const HIDDEN_MCP_CONFIG = '【自定义 MCP 配置】'
export const hasCustomMcpConfigText = (text: string): boolean => /"mcpServers"\s*:/u.test(text)

export interface ConversationMcpCreation {
  create(signal?: AbortSignal): Promise<readonly ConversationMcpCreatedServer[]>
}

export type ConversationMcpCreatedServer = Pick<CustomMcpSummary, 'id' | 'name' | 'tools'> & { revision: string }

// Main-process storage only. Neither credentials nor OAuth discovery URLs cross IPC.
export const customMcpOAuthSchema = z.strictObject({
  clientId: z.string().min(1).max(4096),
  clientSecret: z.string().min(1).max(8192).optional(),
  clientAuthMethod: z.enum(['none', 'client_secret_basic', 'client_secret_post']).optional(),
  issuer: z.string().url().max(2048),
  tokenEndpoint: z.string().url().max(2048),
  resource: z.string().url().max(2048),
  accessToken: z.string().min(1).max(16_384).regex(/^[A-Za-z0-9._~+/-]+=*$/),
  refreshToken: z.string().min(1).max(16_384).optional(),
  expiresAt: z.number().positive().optional(),
})
export type CustomMcpOAuth = z.infer<typeof customMcpOAuthSchema>

export interface CustomMcpRuntimeBinding {
  readonly savedNames?: readonly string[]
  readonly servers: readonly {
    id: string
    name: string
    config: CustomMcpServer
    revision: string
    redactUrlPath?: true
    confirmToolCalls?: true
  }[]
  oauthAccessToken?(id: string, revision: string, signal?: AbortSignal): Promise<string | undefined>
  isCurrent(id: string, revision: string): Promise<boolean>
}
