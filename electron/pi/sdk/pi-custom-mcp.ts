import type { CustomMcpOAuth, CustomMcpRuntimeBinding, CustomMcpServer } from '../../../src/shared/custom-mcp'
import { appError, isAppError } from '../../errors/app-error'
import type { McpServerConfig } from './pi-agent-runtime'
import { authorizeCustomMcp, discoverCustomMcpResource } from './pi-custom-mcp-oauth'
import { createMcpRuntime, CustomMcpOAuthChallenge, discoverMcpServerTools, type McpRuntime } from './pi-mcp-client'

const DISCOVERY_TIMEOUT_MS = 8_000

export const customMcpServerName = (id: string): string => `custom-${id.replaceAll('-', '').slice(0, 13)}`

type CustomServer = { id: string; config: CustomMcpServer; redactUrlPath?: true }

function serverConfig({ id, config, redactUrlPath }: CustomServer, accessToken?: string): McpServerConfig {
  return {
    name: customMcpServerName(id),
    transport: { type: 'streamable-http', url: config.url,
      headers: accessToken ? { ...config.headers, Authorization: 'Bearer ' + accessToken } : config.headers },
    redactUrlPath,
  }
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
