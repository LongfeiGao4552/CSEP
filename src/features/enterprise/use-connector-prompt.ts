import { useCallback, useEffect, useRef, useState } from 'react'
import type { ConnectorId } from '../../shared/connectors'
import { requiredConnectors } from './composer-connectors'

export interface ConnectorRequest {
  running?: boolean
  id: ConnectorId
  finish: (connected: boolean) => void
}

export function useConnectorPrompt() {
  const [request, setRequest] = useState<ConnectorRequest>()
  const pending = useRef<ConnectorRequest | undefined>(undefined)
  useEffect(() => () => {
    pending.current?.finish(false)
  }, [])

  const waitForConnections = useCallback(async (ids: ConnectorId[]): Promise<boolean> => {

    for (const id of ids) {
      if (pending.current) return false
      const ready = await new Promise<boolean>(resolve => {
        const next: ConnectorRequest = {
          id,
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
  const ensureConnected = useCallback((text: string): true | Promise<boolean> => {
    const ids = requiredConnectors(text)
    if (!ids.length || !window.electronAPI?.getConnectorState) return true
    return waitForConnections(ids)
  }, [waitForConnections])
  return { request, ensureConnected }
}