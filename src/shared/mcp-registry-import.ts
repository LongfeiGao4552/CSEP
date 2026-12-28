import { z } from 'zod'
import { customMcpNameSchema, parseCustomMcpConfig, parseCustomMcpJson } from './custom-mcp'

const input = z.object({
  description: z.string().max(2048).optional(),
  placeholder: z.string().max(512).optional(),
  value: z.string().max(4096).optional(),
  default: z.string().max(4096).optional(),
  choices: z.array(z.string().max(4096)).max(64).optional(),
  format: z.enum(['string', 'number', 'boolean', 'filepath']).optional(),
  isRequired: z.boolean().optional(),
  isSecret: z.boolean().optional(),
})
const variables = z.record(z.string().min(1).max(128), input)
const remote = z.object({
  type: z.literal('streamable-http'),
  url: z.string().max(2048).regex(/^https?:\/\/[^\s]+$/),
  variables: variables.optional(),
  headers: z.array(input.extend({ name: z.string().max(128).regex(/^[!#$%&'*+.^_`|~0-9a-z-]+$/i), variables: variables.optional() })).max(24).optional(),
})
type Input = z.infer<typeof input>
type Remote = z.infer<typeof remote>
export type RegistryField = Input & { key: string; label: string; required: boolean; secret: boolean }
export interface RegistryImport { name: string; remotes: Remote[] }
type Failure = { success: false; message: string }
const fail = (message: string): Failure => ({ success: false, message })
const placeholder = /\{([^{}]+)\}/g
const references = (template: string) => [...new Set(Array.from(template.matchAll(placeholder), match => match[1]))]
const headerSecret = /authorization|cookie|key|secret|token|password/i
const ownInput = (values: Record<string, Input> | undefined, key: string) => values && Object.hasOwn(values, key) ? values[key] : undefined

export function readRegistryImport(text: string): { success: true; data: RegistryImport | undefined } | Failure {
  const result = parseCustomMcpJson(text)
  if (!result.success) return result
  const parsed = result.data
  if (!parsed || typeof parsed !== 'object' || 'mcpServers' in parsed || !('server' in parsed)) return { success: true, data: undefined }
  const record = z.object({ name: z.string().min(1), title: z.string().optional(), remotes: z.array(z.unknown()).max(64).optional() }).safeParse(parsed.server)
  if (!record.success) return fail('Registry 服务记录格式有误。请从 MCP Hub 重新复制完整的服务记录。')
  const name = record.data.title?.trim() || record.data.name
  if (!customMcpNameSchema.safeParse(name).success) return fail('Registry 服务名称必须为 1 至 64 个字符。请缩短 title 后重试。')
  const supported = (record.data.remotes ?? []).filter(item =>
    item && typeof item === 'object' && 'type' in item && item.type === 'streamable-http')
  if (!supported.length) return fail('此 Registry 服务没有 CSEP 支持的 Streamable HTTP 远端。请向服务商获取 Streamable HTTP 地址。')
  const remotes = supported.map(item => remote.safeParse(item))
  if (remotes.some(item => !item.success)) return fail('Registry 的 Streamable HTTP 地址、变量或请求头格式有误。请核对 MCP Hub 记录。')
  return { success: true, data: { name, remotes: remotes.flatMap(item => item.success ? [item.data] : []) } }
}

function variableFields(template: string, variables: Remote['variables'], prefix: string, label: string, secret = false): RegistryField[] {
  return references(template).flatMap(name => {
    const spec = ownInput(variables, name)
    return spec && spec.value === undefined ? [{ ...spec, key: prefix + name, label: label + name, required: true, secret: secret || !!spec.isSecret }] : []
  })
}

export function registryFields(remote: Remote): RegistryField[] {
  return [
    ...variableFields(remote.url, remote.variables, 'url:', 'URL 变量 '),
    ...remote.headers?.flatMap(({ name, variables, ...spec }, index) => {
      const secret = !!spec.isSecret || headerSecret.test(name)
      return spec.value === undefined
        ? [{ ...spec, key: 'header:' + index, label: name, required: !!spec.isRequired, secret }]
        : variableFields(spec.value, variables, 'header:' + index + ':', name + ' · ', secret)
    }) ?? [],
  ]
}

export function registryRemoteLabel(remote: Remote, index: number): string {
  const [, authority, path] = /^https?:\/\/([^/?#]+)([^?#]*)/i.exec(remote.url) ?? []
  const endpoint = authority && !authority.includes('@') ? authority + path : undefined
  return '远端 ' + (index + 1) + (endpoint ? ' · ' + endpoint : '') +
    (remote.headers?.length ? ' · ' + remote.headers.length + ' 个请求头' : '')
}

function fieldValue(field: Input, value: string | undefined): string | undefined {
  return field.value ?? (value === '' || value === undefined ? field.default : value)
}

function validInput(field: Input, value: string): boolean {
  if (field.choices && !field.choices.includes(value)) return false
  if (field.format === 'number') return /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)
  if (field.format === 'boolean') return value === 'true' || value === 'false'
  return true
}

export function createRegistryConfig(record: RegistryImport, index: number, values: Record<string, string>, extraHeader?: { name: string; value: string }):
  { success: true; json: string; redactUrlPath?: true } | Failure {
  const remote = record.remotes[index]
  if (!remote) return fail('请选择要连接的 Streamable HTTP 远端。')
  const fields = registryFields(remote)
  for (const field of fields) {
    const value = fieldValue(field, values[field.key])
    if ((value === undefined || value === '') && field.required) return fail('请补齐所有必填的 URL 变量和请求头。')
    if (value !== undefined && !validInput(field, value)) return fail('请检查变量或请求头的格式，并从列表中选择有效值。')
  }
  let missingVariable = false
  let secretInOrigin = false
  let redactUrlPath: true | undefined
  const originEnd = remote.url.indexOf('://') + 3
  const relativeBoundary = remote.url.slice(originEnd).search(/[/?#]/)
  const authorityEnd = relativeBoundary < 0 ? remote.url.length : originEnd + relativeBoundary
  const queryStart = remote.url.indexOf('?')
  const resolve = (template: string, map: Remote['variables'], prefix: string, url = false) => template.replace(placeholder, (literal, name: string, offset: number) => {
    const spec = ownInput(map, name)
    if (!spec && !url) return literal
    const value = spec && fieldValue(spec, values[prefix + name])
    if (value === undefined || value === '' || !spec || !validInput(spec, value)) {
      missingVariable = true
      return literal
    }
    if (!url) return value
    if (offset < authorityEnd) {
      if (spec.isSecret) secretInOrigin = true
      if (!/^[A-Za-z0-9.-]+$/.test(value)) missingVariable = true
      return value
    }
    if (spec.isSecret && (queryStart < 0 || offset < queryStart)) redactUrlPath = true
    try { return encodeURIComponent(value) }
    catch { missingVariable = true; return literal }
  })
  const url = resolve(remote.url, remote.variables, 'url:', true)
  const headers: Array<[string, string]> = []
  for (const [index, { name, variables, ...spec }] of (remote.headers ?? []).entries()) {
    const value = spec.value === undefined ? fieldValue(spec, values['header:' + index]) : resolve(spec.value, variables, 'header:' + index + ':')
    if (value !== undefined && (value || spec.value === '')) headers.push([name, value])
  }
  if (secretInOrigin) return fail('URL 的域名或端口不能放入敏感变量。请向服务商索取使用请求头认证的地址。')
  if (missingVariable) return fail('Registry 地址或请求头引用了缺失或无效的变量。请补齐变量，或重新复制完整的服务记录。')
  if (new Set(headers.map(([name]) => name.toLowerCase())).size !== headers.length) return fail('Registry 声明了重复的请求头。请检查服务记录。')
  if (extraHeader?.value.trim()) {
    const name = extraHeader.name.trim()
    if (!name) return fail('请填写补充请求头的名称，例如 Authorization 或 X-API-Key。')
    const existing = headers.findIndex(([key]) => key.toLowerCase() === name.toLowerCase())
    if (existing >= 0) headers.splice(existing, 1)
    headers.push([name, extraHeader.value.trim()])
  }
  const json = JSON.stringify({ mcpServers: { [record.name]: { type: 'streamable-http', url, ...(headers.length ? { headers: Object.fromEntries(headers) } : {}) } } })
  const result = parseCustomMcpConfig(json)
  return result.success ? { success: true, json, redactUrlPath } : result
}
