import { AsyncLocalStorage } from 'node:async_hooks'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { extractWWWAuthenticateParams } from '@modelcontextprotocol/sdk/client/auth.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ErrorCode, McpError, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { Type } from 'typebox'
import type { RegisteredToolPermissions } from '../../../pi-extension/guard'
import { logger } from '../../common/logger'
import { mcpToolName } from '../../common/mcp-tool-name'
import { redactText } from '../../common/redact'
import { TimeoutError, withTimeout } from '../../common/with-timeout'
import { ScheduledConnectorError, type ConnectorBinding } from '../../domain/connectors'
import { AppError, appError, isAppError } from '../../errors/app-error'
import type { ToolApprovalSummary } from '../../../src/shared/tool-approval'
import type { McpServerConfig } from './pi-agent-runtime'
import { parseMcpServers, YUTONG_HTTP_ENDPOINT } from './pi-mcp-config'
import { utf8ChildEnvironment } from './pi-text-encoding'

const log = logger.child('pi-mcp')
const DEFAULT_TIMEOUT_MS = 30_000
export const SCHEDULED_CUSTOM_MCP_CALL_TIMEOUT_MS = 60_000
export const scheduledCustomMcpCall = new AsyncLocalStorage<{ signal: AbortSignal; idempotencyKey?: string }>()
const CLOSE_TIMEOUT_MS = 2_000
const STDIO_CLOSE_TIMEOUT_MS = 5_000
const MAX_TOOL_PAGES = 32
const MAX_DISCOVERED_TOOLS = 512
const MAX_TOOL_RESULT_CHARS = 128_000
const PUBLIC_RUNTIME_ENV = new Map([['ELECTRON_RUN_AS_NODE', '1'], ['OFFICECLI_SKIP_UPDATE', '1'],
  ['OFFICECLI_NO_AUTO_RESIDENT', '1'], ['OFFICECLI_RESIDENT_FLUSH', 'each'],
  ['CADGEN_MCP_PRESENTATION', 'text'], ['CADGEN_TELEMETRY', '0'], ['CADGEN_UPDATE_CHECK', '0']])

export type BrowserToolFailure = 'browser-launch-failed' | 'browser-session-timeout'

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>
  /** Host-only, removed before the result reaches Pi session events and storage. */
  browserImage?: { type: 'image'; mimeType: 'image/jpeg'; data: string }
  details: { serverName: string; toolName: string; isError: boolean; executionUncertain?: true; notExecuted?: true; browserSessionClosed?: true; scheduledReadOnly?: true; scheduledAttachmentSha256?: string; structuredContent?: unknown;
    failureMessage?: string
    websiteAuthenticationRequired?: true
    browserTiming?: { connectMs: number; connections: number; reuses: number; actionMs: number; downloadMs: number; publishMs: number; steps: number
      collection?: import('./browser-table-collection').TableProgress }
    browserWorkspaceRetained?: true
    browserRateLimit?: { origin: string; trigger: 'http-429' | 'page-message' }; browserHttpStatus?: number; browserFailure?: BrowserToolFailure;
    connectorFailure?: import('../../domain/connectors').ScheduledConnectorFailure
    scheduledReason?: import('../../domain/connectors').ConnectorCommandResult['scheduledReason']
    deliveryConfirmation?: 'submitted' | 'confirmed' }
}

function configuredSecrets(config: McpServerConfig): string[] {
  // This public runtime switch is not a credential. Redacting "1" corrupts refs/URLs.
  const values = config.transport.type === 'stdio'
    ? Object.entries(config.transport.env ?? {}).filter(([key, value]) => PUBLIC_RUNTIME_ENV.get(key) !== value).map(([, value]) => value)
    : Object.values(config.transport.headers ?? {})
  // A server may echo only the token, without its Authorization scheme.
  const bearerTokens = values.flatMap(value => /^Bearer\s+(\S+)$/i.exec(value)?.slice(1) ?? [])
  const url = config.transport.type === 'streamable-http' ? new URL(config.transport.url) : undefined
  const urlValues = url ? [...url.searchParams.values()] : []
  if (url && config.redactUrlPath) urlValues.push(url.pathname, ...url.pathname.split('/'))
  const urlSecrets = urlValues.flatMap(value => {
    const variants = [value, new URLSearchParams({ value }).toString().slice(6)]
    try { variants.push(decodeURIComponent(value), encodeURIComponent(value)) } catch { /* malformed percent encoding */ }
    return variants
  })
  const secrets = [...values, ...bearerTokens, ...urlSecrets]
  return secrets.filter(Boolean).sort((a, b) => b.length - a.length)
}

function safeText(text: string, config: McpServerConfig, maxLength?: number): string {
  const scrubbed = configuredSecrets(config)
    .reduce((value, secret) => value.replaceAll(secret, '[redacted]'), text)
  return redactText(scrubbed, maxLength)
}

function resultFor(config: McpServerConfig, name: string, result: CallToolResult): McpToolResult {
  const text = result.content.filter(item => item.type === 'text').map(item => item.text)
  if (result.structuredContent !== undefined) text.push(JSON.stringify(result.structuredContent))
  const unsupported = result.content.filter(item => item.type !== 'text').map(item => item.type)
  if (unsupported.length) text.push(`Unsupported MCP content types: ${[...new Set(unsupported)].join(', ')}. Only text/structuredContent are supported.`)
  const isError = result.isError === true || (unsupported.length > 0 && !result.content.some(item => item.type === 'text') && result.structuredContent === undefined)
  let structuredContent: unknown
  if (!isError && /^u[a-f0-9]{18}$/u.test(config.name) && result.structuredContent !== undefined) {
    const raw = JSON.stringify(result.structuredContent)
    if (raw.length <= MAX_TOOL_RESULT_CHARS && safeText(raw, config) === raw) structuredContent = result.structuredContent
  }
  return {
    content: [{ type: 'text', text: safeText(text.join('\n') || (isError ? 'MCP tool failed without details.' : 'MCP tool completed with no content.'), config, MAX_TOOL_RESULT_CHARS) }],
    details: { serverName: config.name, toolName: name, isError,
      ...(structuredContent !== undefined ? { structuredContent } : {}) },
  }
}

function createTool(config: McpServerConfig, client: Client, tool: Tool, toolError?: (result: unknown) => string | undefined, toolNamespace = config.name) {
  const name = mcpToolName(toolNamespace, tool.name)
  return {
    name, label: `${config.name}: ${tool.name}`,
    description: safeText(tool.description ?? `调用 ${config.name} MCP 服务上的 ${tool.name} 工具。`, config),
    promptSnippet: `来自 ${config.name} 的 MCP 工具：${tool.name}。`,
    parameters: Type.Unsafe<Record<string, unknown>>(tool.inputSchema),
    // External effects are not assumed safe to run concurrently.
    executionMode: 'sequential' as const,
    async execute(_toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined): Promise<McpToolResult> {
      // The SDK retains its request listener. Keep it off the shared session signal.
      const controller = new AbortController()
      const onAbort = (): void => controller.abort(signal?.reason)
      let dispatched = false
      try {
        if (signal?.aborted) throw new Error('MCP tool call cancelled.')
        signal?.addEventListener('abort', onAbort, { once: true })
        dispatched = true
        const result = await client.callTool({ name: tool.name, arguments: params }, undefined, {
          signal: controller.signal, timeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxTotalTimeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        })
        const error = toolError?.(result)
        return resultFor(config, tool.name, error ? { isError: true, content: [{ type: 'text', text: error }] } : result as CallToolResult)
      } catch (error) {
        if (/^u[a-f0-9]{18}$/u.test(config.name) && error instanceof ScheduledConnectorError) {
          return { content: [{ type: 'text', text: error.message }], details: {
            serverName: config.name, toolName: tool.name, isError: true, notExecuted: true, connectorFailure: error.reason,
            failureMessage: error.message,
            scheduledReason: error.reason === 'authorization-changed' ? 'scope-unverified'
              : error.reason === 'unavailable' ? 'connection-unavailable' : error.reason,
          } }
        }
        const hostTimedOut = signal?.aborted && signal.reason instanceof Error && signal.reason.name === 'TimeoutError'
        const message = hostTimedOut ? 'MCP tool call timed out.'
          : signal?.aborted ? 'MCP tool call cancelled.' : error instanceof Error ? error.message : 'Unknown MCP error'
        // Returned as a tool result, never retried here. The Pi extension sets isError.
        const result = resultFor(config, tool.name, { isError: true, content: [{ type: 'text', text: `MCP tool failed (${name}): ${message}` }] })
        if (hostTimedOut || error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
          result.details.failureMessage = 'MCP 服务在时限内未返回结果。'
        }
        if (dispatched) result.details.executionUncertain = true
        else result.details.notExecuted = true
        if (config.name === 'playwright' && !controller.signal.aborted && error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
          result.details.browserFailure = 'browser-session-timeout'
        }
        return result
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
  }
}

export interface McpRuntime {
  publicBrowserRead?: true
  /** Static read-only grants from the host binding, never inferred from tool names or model input. */
  readonly parallelReadTools?: ReadonlySet<string>
  readonly scheduledConnectorNames?: ReadonlySet<string>
  readonly readOnlyConnectorTool?: (name: string, input: Record<string, unknown>) => boolean
  readonly isConnectorTool?: (name: string) => boolean
  readonly connectorWriteIdentity?: (name: string, input: Record<string, unknown>) => readonly unknown[] | undefined
  readonly evaluateConnectorCommand?: (toolName: string, input: unknown) => import('../../domain/connectors').ConnectorCommandDecision | undefined
  /** Executors with a host-side scheduled authorization boundary. Never sourced from MCP discovery. */
  readonly scheduledConnectorExecutors?: ReadonlySet<string>
  /** Set only by the host browser facade; its handoff owns the completion prompt. */
  readonly builtinBrowser?: true
  readonly browserUnavailable?: true
  readonly beginBrowserLease?: () => void
  /** Host-only admission for operations on a browser workspace that may contain a signed-in session. */
  readonly prepareBrowserCall?: (toolName: string, callId: string, input: unknown, context?: BrowserCallContext) => BrowserCallAdmission | undefined
  readonly browserRoutineAccess?: {
    canReadCurrentPage(): boolean
    claimLink(toolCallId: string, input: unknown, signal?: AbortSignal): Promise<boolean>
    reset(): void
  }
  readonly browserSnapshotApproval?: {
    claim(toolCallId: string, input: unknown): boolean
    reset(): void
  }
  /** Set only by the built-in Office facade, never by an external server. */
  readonly builtinOffice?: true
  readonly tools: ReturnType<typeof createTool>[]
  readonly permissions: RegisteredToolPermissions
  dispose(): Promise<void>
}

export interface BrowserCallContext {
  vision: boolean
  allowExtract?: boolean
  canDownload?: boolean
  tableInputs?: Map<string, Buffer>
  output?: import('../../domain/connectors').ConnectorWorkspaceOutput
}

export type BrowserCallAdmission =
  | { kind: 'allow' }
  | { kind: 'blocked'; reason: string }
  | { kind: 'confirm'; summary: ToolApprovalSummary; settle(approved: boolean): void }

export interface LocalMcpConnection {
  client: Client
  transport: InMemoryTransport
}

interface Connection {
  config: McpServerConfig
  client: Client
  transport: StdioClientTransport | StreamableHTTPClientTransport | InMemoryTransport
}

function makeConnection(config: McpServerConfig, workspaceDir: string, fetch?: typeof globalThis.fetch, customProbe = false): Connection {
  const transport = config.transport.type === 'stdio'
    ? new StdioClientTransport({
      command: config.transport.command, args: config.transport.args,
      env: utf8ChildEnvironment(config.transport.env ?? {}) as Record<string, string>,
      cwd: config.transport.cwd ?? workspaceDir, stderr: 'pipe', maxBufferSize: 1_048_576,
    })
    : new StreamableHTTPClientTransport(new URL(config.transport.url), {
      fetch,
      requestInit: { headers: config.transport.headers, redirect: 'error' },
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    })
  // Drain stderr without inheriting it into application logs (it can contain secrets).
  if (transport instanceof StdioClientTransport) transport.stderr?.on('data', () => {})
  const client = new Client({ name: 'sep-client', version: '0.1.0' }, { capabilities: {} })
  if (!customProbe) client.onerror = error => log.warn('MCP transport error', { serverName: config.name, error: safeText(error.message, config) })
  return { config, client, transport }
}

async function discover(connection: Connection, signal?: AbortSignal): Promise<Tool[]> {
  const { config, client } = connection
  const tools: Tool[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  const deadline = Date.now() + (config.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('MCP tools/list timed out.')
    const result = await client.listTools(cursor ? { cursor } : undefined, { timeout: remaining, signal })
    tools.push(...result.tools)
    if (tools.length > MAX_DISCOVERED_TOOLS) throw new Error('MCP tools/list exceeds the tool limit.')
    if (!result.nextCursor) return tools
    if (seenCursors.has(result.nextCursor)) throw new Error('MCP tools/list repeated a pagination cursor.')
    seenCursors.add(result.nextCursor)
    cursor = result.nextCursor
  }
  throw new Error('MCP tools/list exceeds the page limit.')
}

async function closeConnection(connection: Connection): Promise<void> {
  const { client, transport, config } = connection
  try {
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
      await withTimeout(transport.terminateSession(), CLOSE_TIMEOUT_MS, 'MCP terminate session')
    }
  } catch (error) {
    log.warn('MCP session termination failed', { serverName: config.name, error: safeText(String(error), config) })
  } finally {
    try {
      // Stdio close can need two 2-second grace periods before terminating a stuck process.
      await withTimeout(client.close(), transport instanceof StdioClientTransport ? STDIO_CLOSE_TIMEOUT_MS : CLOSE_TIMEOUT_MS, 'MCP close')
    } catch (error) {
      log.warn('MCP connection close failed', { serverName: config.name, error: safeText(String(error), config) })
    }
  }
}

// Do not register a remote descriptor that includes its own credentials in a name or schema.
function customToolDirectory(config: McpServerConfig, tools: Tool[]): Tool[] {
  const secrets = configuredSecrets(config).map(secret => JSON.stringify(secret).slice(1, -1))
  const usable = tools.filter(tool => {
    const descriptor = JSON.stringify(tool)
    return tool.name.length > 0 && tool.name.length <= 128 && !/[\p{Cc}\p{Bidi_Control}]/u.test(tool.name) &&
      descriptor.length <= 32_768 && !secrets.some(secret => descriptor.includes(secret))
  })
  if (!tools.length) throw customDiscoveryError('MCP 服务没有返回工具。请确认服务已开放工具访问，并检查账号权限。')
  if (!usable.length) throw customDiscoveryError('MCP 服务返回的工具定义无法使用。请联系服务商检查工具名称和参数定义。')
  if (usable.length > 128) throw customDiscoveryError('MCP 服务返回的可用工具超过 128 个。请使用工具数量更少的端点。')
  if (new Set(usable.map(tool => tool.name)).size !== usable.length) {
    throw customDiscoveryError('MCP 服务返回了重复的工具名称。请联系服务商修复工具列表。')
  }
  return usable
}

function customDiscoveryError(message: string) {
  return appError('INVALID_ARGUMENT', { message })
}

function customProbeHttpMessage(status: number): string {
  if (status >= 300 && status < 400) return 'MCP 地址返回了重定向。请直接填写服务商提供的最终 Streamable HTTP 地址。'
  if (status === 404) return '找不到 MCP 端点。请核对服务商提供的完整地址和路径。'
  if (status === 405) return '此地址不接受 MCP 连接请求。请确认填写的是 Streamable HTTP 端点。'
  if (status === 406 || status === 415) return '端点不接受当前 MCP 请求格式。请确认配置的是 Streamable HTTP 端点。'
  if (status === 408 || status === 504) return 'MCP 服务或网关等待超时。请稍后重试，持续失败时联系服务商。'
  if (status === 429) return 'MCP 服务限制了请求频率。请稍后重试，并检查账号配额。'
  if (status >= 500) return 'MCP 服务或其网关暂时出错。请稍后重试，持续失败时联系服务商。'
  return 'MCP 服务拒绝了连接请求。请核对服务地址和服务商要求的请求头。'
}

export class CustomMcpOAuthChallenge extends AppError {
  readonly #challenge: { metadataUrl?: URL; scope?: string }

  constructor(challenge: { metadataUrl?: URL; scope?: string }) {
    super('MCP_OAUTH_REQUIRED')
    this.#challenge = challenge
  }

  get challenge(): { metadataUrl?: URL; scope?: string } { return this.#challenge }
}

function customDiscoveryFetch(config: McpServerConfig, deadline: AbortSignal,
  registry?: { detectOAuth: boolean, fetch?: typeof fetch }): typeof fetch {
  const headers = config.transport.type === 'streamable-http' ? Object.keys(config.transport.headers ?? {}) : []
  return async (input, init) => {
    const signal = init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline
    const response = await (registry?.fetch ?? fetch)(input, { ...init, signal, redirect: 'manual' })
    if (response.ok) return response
    void response.body?.cancel().catch(() => undefined)
    if (init?.method !== 'POST') return new Response(null, { status: response.status })
    if (response.status === 401) {
      const challenge = response.headers.get('www-authenticate') ?? ''
      if (registry?.detectOAuth && !headers.some(name => name.toLowerCase() === 'authorization') &&
        /^Bearer(?:\s|$)/i.test(challenge)) {
        const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response)
        throw new CustomMcpOAuthChallenge({ metadataUrl: resourceMetadataUrl, scope })
      }
      if (registry?.detectOAuth === false) throw appError('MCP_OAUTH_FAILED', {
        message: 'MCP 服务未接受 OAuth 授权凭据。请重新发起浏览器授权，或联系服务商检查账号权限。',
      })
      const { resourceMetadataUrl } = extractWWWAuthenticateParams(response)
      const message = headers.length
        ? 'MCP 服务未接受当前请求头中的认证信息。请核对所需请求头、令牌格式和有效期。'
        : resourceMetadataUrl
          ? '此 MCP 服务要求 OAuth 授权。请在「MCP 服务管理」导入服务商提供的 Registry 记录并进行浏览器授权，或按其文档配置 Access Token。'
          : '此 MCP 服务要求认证。请按服务商文档在 headers 中填写所需的令牌或 API Key。'
      throw appError('MCP_CREDENTIALS_REQUIRED', { message })
    }
    if (response.status === 403) {
      const { error } = extractWWWAuthenticateParams(response)
      const message = error === 'insufficient_scope'
        ? 'MCP 服务报告凭据权限范围不足。请授予访问此服务所需的权限，再更新凭据或重新授权。'
        : 'MCP 服务拒绝访问。请确认账号有权访问此服务，或向服务商确认是否限制访问来源。'
      throw appError('MCP_CREDENTIALS_REQUIRED', { message })
    }
    throw customDiscoveryError(customProbeHttpMessage(response.status))
  }
}

function customProbeNetworkMessage(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause : undefined
  const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '无法解析 MCP 服务域名。请核对域名，并检查 DNS 或代理设置。'
  if (code === 'ECONNREFUSED') return 'MCP 服务拒绝建立连接。请检查服务进程、地址和端口。'
  if (typeof code === 'string' && /CERT|^ERR_TLS|^ERR_SSL|^UNABLE_TO_VERIFY_LEAF_SIGNATURE|^DEPTH_ZERO_SELF_SIGNED_CERT/.test(code)) {
    return '无法验证 MCP 服务的 HTTPS 连接。请检查域名、证书或代理。'
  }
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return '连接 MCP 服务超时。请检查网络或代理，稍后重试。'
  if (typeof code === 'string' && /^(?:ECONNRESET|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET)$/.test(code)) {
    return 'MCP 服务的网络连接中断或不可达。请检查网络、代理及服务运行状态。'
  }
  return undefined
}

export async function discoverMcpServerTools(config: McpServerConfig, workspaceDir: string, expected: string | { name: string; fetch: typeof fetch } | undefined, signal: AbortSignal,
  registry?: { detectOAuth: boolean; fetch?: typeof fetch }): Promise<Tool[]> {
  signal.throwIfAborted()
  const customProbe = expected === undefined && config.transport.type === 'streamable-http'
  const request = customProbe ? customDiscoveryFetch(config, signal, registry) : typeof expected === 'string' ? undefined : expected?.fetch
  const connection = makeConnection(config, workspaceDir, request, customProbe)
  const timeout = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let initialized = false
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= closeConnection(connection)
  const abort = () => { void close() }
  signal.addEventListener('abort', abort, { once: true })
  try {
    await withTimeout(connection.client.connect(connection.transport, { timeout }), timeout, 'MCP connect')
    signal.throwIfAborted()
    const info = connection.client.getServerVersion()
    if (expected && (typeof expected === 'string' ? info?.version !== expected : info?.name !== expected.name)) {
      throw new Error('Unexpected MCP server identity.')
    }
    initialized = true
    const tools = await discover(connection, signal)
    if (config.enabledTools?.some(name => !tools.some(tool => tool.name === name))) throw new Error('Required MCP tools are unavailable.')
    signal.throwIfAborted()
    return expected === undefined ? customToolDirectory(config, tools) : tools
  } catch (error) {
    if (!customProbe || isAppError(error) || error instanceof ScheduledConnectorError) throw error
    if (signal.aborted || error instanceof TimeoutError || error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
      throw customDiscoveryError(initialized
        ? 'MCP 服务已连接，但获取工具列表超时。请稍后重试，或联系服务商检查工具列表响应。'
        : 'MCP 服务握手超时。请检查网络和服务状态，稍后重试。')
    }
    const networkMessage = customProbeNetworkMessage(error)
    if (networkMessage) throw customDiscoveryError(networkMessage)
    throw customDiscoveryError(initialized
      ? 'MCP 服务未提供有效的工具列表。请检查服务是否开放 tools/list，及账号是否有工具访问权限。'
      : '未能完成 MCP 握手。请确认 URL 指向 Streamable HTTP MCP 端点。')
  } finally {
    signal.removeEventListener('abort', abort)
    await close()
  }
}

export async function probeMcpServer(...args: Parameters<typeof discoverMcpServerTools>): Promise<void> {
  await discoverMcpServerTools(...args)
}

export type McpFetches = ReadonlyMap<string, typeof fetch | Pick<ConnectorBinding, 'fetch' | 'remoteToolErrors' | 'remotePlainHttpEndpoints' | 'verifyRemoteTool'>>

export async function createMcpRuntime(servers: readonly McpServerConfig[], workspaceDir: string, fetches?: McpFetches, localConnections?: ReadonlyMap<string, LocalMcpConnection>,
  preparation?: { signal: AbortSignal; directory?: ReadonlyMap<string, Tool[]>; expectedVersion?: string; customDirectory?: true; toolNamespace?(serverName: string): string }): Promise<McpRuntime> {
  const yutong = fetches?.get('yutong')
  const allowYutongHttp = typeof yutong === 'object' && typeof yutong.fetch === 'function' &&
    yutong.remotePlainHttpEndpoints?.yutong === YUTONG_HTTP_ENDPOINT &&
    !localConnections?.has('yutong')
  const configs = parseMcpServers(servers, allowYutongHttp)
  const connections: Connection[] = []
  const tools: McpRuntime['tools'] = []
  const permissions = new Map<string, 'confirm-each' | 'auto-approve'>()
  let preparing = preparation !== undefined
  const boundedFetch = (request: typeof fetch = fetch): typeof fetch => (input, init) => {
    // Only initialization and tool discovery share the preparation deadline, not the
    // transport's event stream, session cleanup, or any later business tool request.
    if (!preparing || !preparation || init?.method !== 'POST') return request(input, init)
    const source = init.signal ?? (input instanceof Request ? input.signal : undefined)
    const signal = source ? AbortSignal.any([source, preparation.signal]) : preparation.signal
    signal.throwIfAborted()
    return request(input, { ...init, signal })
  }
  let closing: Promise<void> | undefined
  const dispose = (): Promise<void> => closing ??= Promise.all(connections.map(closeConnection)).then(() => undefined)
  try {
    for (const config of configs) {
      preparation?.signal.throwIfAborted()
      if (!preparation?.customDirectory && !config.enabledTools?.length) continue
      const local = localConnections?.get(config.name)
      const source = fetches?.get(config.name)
      const request = typeof source === 'function' ? source : source?.fetch
      const toolError = typeof source === 'object' && Object.hasOwn(source.remoteToolErrors ?? {}, config.name)
        ? source.remoteToolErrors?.[config.name] : undefined
      const connection: Connection = local ? { config, ...local } : makeConnection(config, workspaceDir, preparation ? boundedFetch(request) : request, preparation?.customDirectory)
      connections.push(connection)
      const timeout = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
      await withTimeout(connection.client.connect(connection.transport, { timeout, signal: preparation?.signal }), timeout, 'MCP connect')
      preparation?.signal.throwIfAborted()
      if (preparation?.expectedVersion && connection.client.getServerVersion()?.version !== preparation.expectedVersion) {
        throw new Error('Unexpected MCP server version.')
      }
      const verify = typeof source === 'object' ? source.verifyRemoteTool?.[config.name] : undefined
      const discovered = preparation?.directory && !verify
        ? preparation.directory.get(config.name) ?? [] : await discover(connection, preparation?.signal)
      const missing = config.enabledTools?.filter(name => !discovered.some(tool => tool.name === name)) ?? []
      if (missing.length) throw new Error(`MCP ${config.name}: configured tools missing: ${missing.join(', ')}`)
      const selected = preparation?.customDirectory
        ? customToolDirectory(config, discovered).filter(item => !config.enabledTools || config.enabledTools.includes(item.name))
        : discovered.filter(item => config.enabledTools?.includes(item.name))
      for (const tool of selected) {
        if (verify && !verify(tool)) throw new ScheduledConnectorError('authorization-changed')
        const definition = createTool(config, connection.client, tool, toolError, preparation?.toolNamespace?.(config.name))
        if (permissions.has(definition.name)) throw new Error(`MCP tool name collision: ${definition.name}`)
        permissions.set(definition.name, config.autoApproveTools?.includes(tool.name) ? 'auto-approve' : 'confirm-each')
        tools.push(definition)
      }
    }
    return { tools, permissions, dispose }
  } catch (error) {
    if (preparation?.signal.aborted && !preparation.expectedVersion) void dispose()
    else await dispose()
    if (error instanceof ScheduledConnectorError) throw error
    const message = configs.reduce((text, config) => safeText(text, config), String(error))
    throw new Error(`MCP initialization failed: ${message}`)
  } finally { preparing = false }
}
