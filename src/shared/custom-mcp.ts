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

export const customMcpActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('save'), id: customMcpIdSchema.optional(), json: z.string().min(1).max(MAX_CUSTOM_MCP_CONFIG_CHARS) }),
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

export interface CustomMcpRuntimeBinding {
  readonly savedNames?: readonly string[]
  readonly servers: readonly {
    id: string
    name: string
    config: CustomMcpServer
    revision: string
  }[]
  isCurrent(id: string, revision: string): Promise<boolean>
}
