import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { TaskConnectorTarget } from '../../shared/tool-approval'
import { customMcpConnectorIntent, requiredConnectors, requiredCustomMcps } from './composer-connectors'

export interface ConnectorRequest {
  running?: boolean
  target: TaskConnectorTarget
  finish: (connected: boolean) => void
}

export function useConnectorPrompt(scope: string) {
  const scopeToken = useMemo(() => ({ scope }), [scope])
  const activeScope = useRef<typeof scopeToken | undefined>(scopeToken)
  const [request, setRequest] = useState<ConnectorRequest>()
  const pending = useRef<ConnectorRequest | undefined>(undefined)
  useEffect(() => {
    activeScope.current = scopeToken
    return () => {
      activeScope.current = undefined
      pending.current?.finish(false)
    }
  }, [scopeToken])

  const waitForConnections = useCallback(async (targets: TaskConnectorTarget[], startedIn: typeof scopeToken): Promise<boolean> => {
    for (const target of targets) {
      if (pending.current || activeScope.current !== startedIn) return false
      const ready = await new Promise<boolean>(resolve => {
        const next: ConnectorRequest = {
          target,
          finish(connected) {
            if (pending.current !== next) return
            pending.current = undefined
            setRequest(undefined)
            resolve(connected)
          },
        }
        pending.current = next
        setRequest(next)
      })
      if (!ready) return false
    }
    return true
  }, [])
  const ensureConnected = useCallback((text: string, mode?: 'conversation' | 'custom-mcp'): true | Promise<boolean> => {
    const api = window.electronAPI
    const targets = mode !== 'custom-mcp' && typeof api?.getConnectorState === 'function' ? requiredConnectors(text).map(connectorId => ({ connectorId })) : []
    if (!mode || !api?.manageCustomMcp || !customMcpConnectorIntent(text)) {
      return targets.length ? waitForConnections(targets, scopeToken) : true
    }
    return api.manageCustomMcp({ action: 'list' }).then(response => {
      if (activeScope.current !== scopeToken) return false
      const custom = response.success ? requiredCustomMcps(text, response.data ?? []) : []
      return waitForConnections([...targets, ...custom.map(customMcpName => ({ customMcpName }))], scopeToken)
    }, () => activeScope.current === scopeToken && waitForConnections(targets, scopeToken))
  }, [scopeToken, waitForConnections])
  return { request, ensureConnected }
}