import type { CustomMcpRuntimeBinding, CustomMcpServer } from '../../../src/shared/custom-mcp'
import type { McpServerConfig } from './pi-agent-runtime'
import { createMcpRuntime, discoverMcpServerTools, type McpRuntime } from './pi-mcp-client'

const DISCOVERY_TIMEOUT_MS = 8_000

export const customMcpServerName = (id: string): string => `custom-${id.replaceAll('-', '').slice(0, 13)}`

function serverConfig({ id, config }: { id: string; config: CustomMcpServer }): McpServerConfig {
  return {
    name: customMcpServerName(id),
    transport: { type: 'streamable-http', url: config.url, headers: config.headers },
  }
}

export async function inspectCustomMcp(server: { id: string; config: CustomMcpServer }): Promise<string[]> {
  const config = { ...serverConfig(server), timeoutMs: DISCOVERY_TIMEOUT_MS }
  const tools = await discoverMcpServerTools(config, process.cwd(), undefined, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS))
  return tools.map(tool => tool.name)
}

export async function attachCustomMcp(base: McpRuntime, binding: CustomMcpRuntimeBinding, workspaceDir: string, signal?: AbortSignal): Promise<McpRuntime> {
  const runtimes = await Promise.all(binding.servers.map(async server => {
    const config = serverConfig(server)
    const isCurrent = () => binding.isCurrent(server.id, server.revision)
    const guardedFetch: typeof fetch = async (input, init) => {
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
      if (method !== 'DELETE' && !await isCurrent()) {
        throw new Error('此自定义连接器已停用，或当前会话授权已失效。')
      }
      return fetch(input, init)
    }
    const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
    const runtime = await createMcpRuntime([config], workspaceDir, new Map([[config.name, guardedFetch]]), undefined, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, customDirectory: true,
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
      permissions.set(tool.name, 'auto-approve')
    }
  }
  return { ...base, tools, permissions,
    dispose: async () => { await Promise.all([base.dispose(), ...runtimes.map(entry => entry?.runtime.dispose())]) } }
}
