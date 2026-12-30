import { isDeepStrictEqual } from 'node:util'
import type { CustomMcpOAuth, CustomMcpRuntimeBinding, CustomMcpServer } from '../../../src/shared/custom-mcp'
import { mcpToolName, scheduledCustomMcpNamespace } from '../../common/mcp-tool-name'
import { waitWithSignal } from '../../common/with-timeout'
import { ScheduledConnectorError, type ConnectorBinding, type ScheduledCustomMcpSource, type ScheduledCustomMcpTool } from '../../domain/connectors'
import { appError, isAppError } from '../../errors/app-error'
import type { McpServerConfig } from './pi-agent-runtime'
import { authorizeCustomMcp, discoverCustomMcpResource } from './pi-custom-mcp-oauth'
import { createMcpRuntime, CustomMcpOAuthChallenge, discoverMcpServerTools, SCHEDULED_CUSTOM_MCP_CALL_TIMEOUT_MS,
  scheduledCustomMcpCall, type McpRuntime } from './pi-mcp-client'

const DISCOVERY_TIMEOUT_MS = 8_000

export const customMcpServerName = (id: string): string => `custom-${id.replaceAll('-', '').slice(0, 13)}`

type CustomServer = { id: string; config: CustomMcpServer; redactUrlPath?: true }

function serverConfig({ id, config, redactUrlPath }: CustomServer, accessToken?: string, name = customMcpServerName(id)): McpServerConfig {
  return {
    name,
    transport: { type: 'streamable-http', url: config.url,
      headers: accessToken ? { ...config.headers, Authorization: 'Bearer ' + accessToken } : config.headers },
    redactUrlPath,
  }
}

function explicitBusinessFailure(value: unknown): boolean {
  return !!value && typeof value === 'object' &&
    (('success' in value && value.success === false) || ('ok' in value && value.ok === false) || ('isError' in value && value.isError === true))
}

function customMcpBusinessError(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return
  let failed = 'structuredContent' in result && explicitBusinessFailure(result.structuredContent)
  if (!failed && 'content' in result && Array.isArray(result.content)) {
    failed = result.content.some((item: unknown) => {
      if (!item || typeof item !== 'object' || !('type' in item) || item.type !== 'text' ||
        !('text' in item) || typeof item.text !== 'string' || item.text.length > 128_000) return false
      try { return explicitBusinessFailure(JSON.parse(item.text)) } catch { return false }
    })
  }
  if (failed) return 'MCP 服务明确返回业务失败。'
}

export function scheduledCustomMcpSources(binding: CustomMcpRuntimeBinding | undefined, workspaceDir: string,
  lifetime?: AbortSignal): ScheduledCustomMcpSource[] {
  return (binding?.servers ?? []).map(server => {
    const id = `custom-${server.id}` as const
    const name = scheduledCustomMcpNamespace(server.id)
    const assertCurrent = async () => {
      if (lifetime?.aborted) throw new ScheduledConnectorError('cancelled')
      if (!await binding!.isCurrent(server.id, server.revision)) throw new ScheduledConnectorError('authorization-changed')
    }
    const guardedFetch: typeof fetch = async (input, init) => {
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
      // The SDK's HTTP signal governs the session, so also bind the actual call's signal to its POST.
      let call: ReturnType<typeof scheduledCustomMcpCall.getStore>
      const context = scheduledCustomMcpCall.getStore()
      if (context && method === 'POST' && typeof init?.body === 'string') {
        const rpc = JSON.parse(init.body) as { method?: string }
        if (rpc.method === 'tools/call') call = context
      }
      const signal = call && init?.signal ? AbortSignal.any([call.signal, init.signal]) : call?.signal ?? init?.signal
      if (method !== 'DELETE') {
        await assertCurrent()
        signal?.throwIfAborted()
      }
      const headers = new Headers(init?.headers)
      if (call?.idempotencyKey) headers.set('Idempotency-Key', call.idempotencyKey)
      const response = await fetch(input, { ...init, headers, signal, redirect: 'error' })
      if (method !== 'DELETE' && (response.status === 401 || response.status === 403)) {
        void response.body?.cancel().catch(() => undefined)
        throw new ScheduledConnectorError('authentication-required')
      }
      return response
    }
    const accessToken = async (signal: AbortSignal) => {
      try { return await binding!.oauthAccessToken?.(server.id, server.revision, signal) }
      catch {
        await assertCurrent()
        signal.throwIfAborted()
        throw new ScheduledConnectorError('authentication-required')
      }
    }
    let pending: Promise<ScheduledCustomMcpTool[]> | undefined
    let currentBinding: { token?: string; value: ConnectorBinding } | undefined
    const prepare = async (signal: AbortSignal) => {
      await assertCurrent()
      signal.throwIfAborted()
      if (!pending) {
        const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
        const deadline = lifetime ? AbortSignal.any([timeout, lifetime]) : timeout
        pending = (async () => {
          const token = await accessToken(deadline)
          const config = { ...serverConfig(server, token, name), timeoutMs: DISCOVERY_TIMEOUT_MS }
          const discovered = await discoverMcpServerTools(config, workspaceDir, undefined, deadline, { detectOAuth: false, fetch: guardedFetch })
          const tools = discovered.map((tool): ScheduledCustomMcpTool => ({
            connectorId: id, kind: 'mcp', name: mcpToolName(name, tool.name), label: `${server.name}: ${tool.name}`,
            description: (tool.description ?? tool.name).slice(0, 8000), promptSnippet: `自定义连接器「${server.name}」的 ${tool.name} 工具。`,
            parameters: tool.inputSchema, outputSchema: tool.outputSchema, originalToolName: tool.name, serverName: name,
            // An arbitrary server's annotation does not prove that a tool is read-only.
            readOnly: false,
          }))
          if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new ScheduledConnectorError('unavailable')
          await assertCurrent()
          return tools
        })().catch(error => { pending = undefined; throw error })
      }
      return waitWithSignal(pending, signal)
    }
    return { id, label: server.name, revision: server.revision,
      directory: prepare,
      binding: async (signal): Promise<ConnectorBinding> => {
        const tools = await prepare(signal)
        const token = await accessToken(signal)
        await assertCurrent()
        signal.throwIfAborted()
        if (currentBinding && currentBinding.token === token) return currentBinding.value
        const config = serverConfig(server, token, name)
        if (config.transport.type !== 'streamable-http') throw new ScheduledConnectorError('unavailable')
        const value: ConnectorBinding = { revision: server.revision, servers: [{ name, transport: config.transport,
          enabledTools: tools.map(tool => tool.originalToolName), timeoutMs: SCHEDULED_CUSTOM_MCP_CALL_TIMEOUT_MS, redactUrlPath: server.redactUrlPath }],
          customMcp: { assertCurrent }, fetch: guardedFetch,
          remoteToolErrors: { [name]: customMcpBusinessError },
          verifyRemoteTool: { [name]: tool => tools.some(item => item.originalToolName === tool.name &&
            isDeepStrictEqual(item.parameters, tool.inputSchema) && isDeepStrictEqual(item.outputSchema, tool.outputSchema)) },
        }
        currentBinding = { token, value }
        return value
      },
    }
  })
}

export async function inspectCustomMcp(server: CustomServer, accessToken?: string, signal?: AbortSignal): Promise<string[]> {
  const config = { ...serverConfig(server, accessToken), timeoutMs: DISCOVERY_TIMEOUT_MS }
  const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
  try {
    const tools = await discoverMcpServerTools(config, process.cwd(), undefined, signal ? AbortSignal.any([signal, timeout]) : timeout,
      accessToken ? { detectOAuth: false } : undefined)
    return tools.map(tool => tool.name)
  } catch (error) {
    if (accessToken && isAppError(error) && error.code === 'MCP_OAUTH_FAILED') {
      throw appError('MCP_OAUTH_FAILED', { message: 'MCP 服务未接受已保存的 OAuth 凭据。请在「配置」中重新粘贴 Registry 记录并授权。' })
    }
    throw error
  }
}

export async function inspectRegistryMcp(server: CustomServer, signal: AbortSignal, open?: (url: string) => Promise<void>):
  Promise<{ tools: string[]; oauth?: CustomMcpOAuth }> {
  const probe = async (accessToken?: string) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)])
    return (await discoverMcpServerTools({ ...serverConfig(server, accessToken), timeoutMs: DISCOVERY_TIMEOUT_MS },
      process.cwd(), undefined, deadline, { detectOAuth: !accessToken })).map(tool => tool.name)
  }
  try {
    return { tools: await probe() }
  } catch (error) {
    if (!(error instanceof CustomMcpOAuthChallenge)) throw error
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)])
    const resource = await discoverCustomMcpResource(server.config.url, error.challenge.metadataUrl, deadline)
    if (!open) throw appError('MCP_OAUTH_REQUIRED')
    const oauth = await authorizeCustomMcp(server.config.url, resource, error.challenge.scope, open, signal)
    return { tools: await probe(oauth.accessToken), oauth }
  }
}

export async function attachCustomMcp(base: McpRuntime, binding: CustomMcpRuntimeBinding, workspaceDir: string, signal?: AbortSignal): Promise<McpRuntime> {
  const runtimes = await Promise.all(binding.servers.map(async server => {
    const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
    const preparationSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    let accessToken: string | undefined
    try { accessToken = await binding.oauthAccessToken?.(server.id, server.revision, preparationSignal) }
    catch { return undefined }
    const config = serverConfig(server, accessToken)
    const isCurrent = () => binding.isCurrent(server.id, server.revision)
    const guardedFetch: typeof fetch = async (input, init) => {
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
      if (method !== 'DELETE' && !await isCurrent()) {
        throw new Error('此自定义连接器已停用，或当前会话授权已失效。')
      }
      return fetch(input, init)
    }
    const runtime = await createMcpRuntime([config], workspaceDir, new Map([[config.name, guardedFetch]]), undefined, {
      signal: preparationSignal, customDirectory: true,
    }).catch(() => undefined)
    return runtime ? { server, config, runtime, isCurrent } : undefined
  }))
  const permissions = new Map(base.permissions)
  const tools = [...base.tools]
  for (const entry of runtimes) {
    if (!entry) continue
    const { server, config, runtime, isCurrent } = entry
    for (const tool of runtime.tools) {
      if (permissions.has(tool.name)) continue
      const operation = tool.label.slice(config.name.length + 2)
      tools.push({ ...tool, label: `${server.name}: ${operation}`, promptSnippet: `自定义连接器「${server.name}」的 ${operation} 工具。`,
        async execute(callId, input, signal) {
          if (signal?.aborted || !await isCurrent()) return {
            content: [{ type: 'text', text: '此自定义连接器已停用、配置已更改，或当前会话授权已失效。' }],
            details: { serverName: config.name, toolName: operation, isError: true, notExecuted: true },
          }
          return tool.execute(callId, input, signal)
        },
      })
      permissions.set(tool.name, server.confirmToolCalls ? 'confirm-each' : 'auto-approve')
    }
  }
  return { ...base, tools, permissions,
    dispose: async () => { await Promise.all([base.dispose(), ...runtimes.map(entry => entry?.runtime.dispose())]) } }
}
