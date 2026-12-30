import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { connectorIdSchema, connectorStateSchema, type ConnectorId, type ConnectorState } from '../../shared/connectors'
import type { CustomMcpSummary } from '../../shared/custom-mcp'
import type { StandaloneSkillItem } from '../../shared/standalone-skill'

const PIN_STORAGE_PREFIX = 'csep:slash-pins:v1:'
const MAX_PINNED_KEYS = 40
const MAX_PIN_KEY_LENGTH = 160
const SKILL_CACHE_TTL_MS = 30_000
const CONNECTOR_CACHE_TTL_MS = 8_000

function normalizeScope(scopeKey?: string): string {
  return scopeKey?.trim() || 'default'
}

function browserStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

// ── Pin persistence (per user scope) ───────────────────────────────────────

export function slashPinsStorageKey(scopeKey?: string): string {
  return PIN_STORAGE_PREFIX + normalizeScope(scopeKey)
}

export function readPinnedSlashKeys(storage: Pick<Storage, 'getItem'> | null, scopeKey?: string): string[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(slashPinsStorageKey(scopeKey))
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const result: string[] = []
    for (const item of parsed) {
      if (typeof item !== 'string' || !item || item.length > MAX_PIN_KEY_LENGTH || seen.has(item)) continue
      seen.add(item)
      result.push(item)
      if (result.length >= MAX_PINNED_KEYS) break
    }
    return result
  } catch {
    return []
  }
}

export function writePinnedSlashKeys(
  storage: Pick<Storage, 'setItem'> | null,
  scopeKey: string | undefined,
  keys: readonly string[],
): string[] {
  const seen = new Set<string>()
  const next: string[] = []
  for (const key of keys) {
    if (!key || key.length > MAX_PIN_KEY_LENGTH || seen.has(key)) continue
    seen.add(key)
    next.push(key)
    if (next.length >= MAX_PINNED_KEYS) break
  }
  try {
    storage?.setItem(slashPinsStorageKey(scopeKey), JSON.stringify(next))
  } catch {
    // Ignore storage quota or private-mode failures.
  }
  return next
}

export function togglePinnedSlashKey(keys: readonly string[], key: string): string[] {
  if (!key || key.length > MAX_PIN_KEY_LENGTH) return [...keys]
  if (keys.includes(key)) return keys.filter(item => item !== key)
  return [key, ...keys].slice(0, MAX_PINNED_KEYS)
}

const pinSnapshots = new Map<string, readonly string[]>()
const pinListeners = new Set<() => void>()

function currentPins(scopeKey?: string): readonly string[] {
  const scope = normalizeScope(scopeKey)
  let cached = pinSnapshots.get(scope)
  if (!cached) {
    cached = readPinnedSlashKeys(browserStorage(), scope)
    pinSnapshots.set(scope, cached)
  }
  return cached
}

function subscribePins(listener: () => void): () => void {
  pinListeners.add(listener)
  return () => { pinListeners.delete(listener) }
}

export function usePinnedSlashKeys(scopeKey?: string): {
  pinnedKeys: ReadonlySet<string>
  togglePin: (key: string) => void
} {
  const scope = normalizeScope(scopeKey)
  const list = useSyncExternalStore(
    subscribePins,
    () => currentPins(scope),
    () => EMPTY_STRING_ARRAY,
  )
  const togglePin = useCallback((key: string) => {
    const next = writePinnedSlashKeys(browserStorage(), scope, togglePinnedSlashKey(currentPins(scope), key))
    pinSnapshots.set(scope, next)
    pinListeners.forEach(listener => listener())
  }, [scope])
  const pinnedKeys = useMemo(() => new Set(list), [list])
  return { pinnedKeys, togglePin }
}

const EMPTY_STRING_ARRAY: readonly string[] = []

// ── Shared standalone skill metadata cache (per user scope) ────────────────

interface ScopedSkillCache {
  known: Map<string, StandaloneSkillItem>
  pageItems: StandaloneSkillItem[]
  total: number
  fetchedAt: number
}

const EMPTY_SKILL_MAP: ReadonlyMap<string, StandaloneSkillItem> = new Map()
const skillCaches = new Map<string, ScopedSkillCache>()
const skillSnapshots = new Map<string, ReadonlyMap<string, StandaloneSkillItem>>()
const skillListeners = new Set<() => void>()

function ensureSkillCache(scopeKey?: string): ScopedSkillCache {
  const scope = normalizeScope(scopeKey)
  let cache = skillCaches.get(scope)
  if (!cache) {
    cache = { known: new Map(), pageItems: [], total: 0, fetchedAt: 0 }
    skillCaches.set(scope, cache)
  }
  return cache
}

export function recordStandaloneSkills(scopeKey: string | undefined, items: readonly StandaloneSkillItem[]): void {
  if (!items.length) return
  const scope = normalizeScope(scopeKey)
  const cache = ensureSkillCache(scope)
  let changed = false
  for (const item of items) {
    const prev = cache.known.get(item.id)
    if (!prev || prev.name !== item.name || prev.description !== item.description || prev.usableRevision !== item.usableRevision) {
      cache.known.set(item.id, item)
      changed = true
    }
  }
  if (changed) {
    skillSnapshots.set(scope, new Map(cache.known))
    skillListeners.forEach(listener => listener())
  }
}

export function clearSlashCatalogCache(scopeKey?: string): void {
  if (scopeKey === undefined) {
    skillCaches.clear()
    skillSnapshots.clear()
    connectorCaches.clear()
  } else {
    const scope = normalizeScope(scopeKey)
    skillCaches.delete(scope)
    skillSnapshots.delete(scope)
    connectorCaches.delete(scope)
  }
  skillListeners.forEach(listener => listener())
}

function subscribeSkills(listener: () => void): () => void {
  skillListeners.add(listener)
  return () => { skillListeners.delete(listener) }
}

export function useKnownStandaloneSkills(scopeKey?: string): ReadonlyMap<string, StandaloneSkillItem> {
  const scope = normalizeScope(scopeKey)
  return useSyncExternalStore(
    subscribeSkills,
    () => skillSnapshots.get(scope) ?? EMPTY_SKILL_MAP,
    () => EMPTY_SKILL_MAP,
  )
}

export interface SlashSkillsState {
  available: boolean
  items: StandaloneSkillItem[]
  total: number
  loading: boolean
  searching: boolean
  error: string
  retry: () => void
}

export function useSlashSkills(scopeKey: string | undefined, enabled: boolean, query: string): SlashSkillsState {
  const available = typeof window !== 'undefined' && typeof window.electronAPI?.standaloneSkill === 'function'
  const scope = normalizeScope(scopeKey)
  const [items, setItems] = useState<StandaloneSkillItem[]>(() => skillCaches.get(scope)?.pageItems ?? [])
  const [total, setTotal] = useState<number>(() => skillCaches.get(scope)?.total ?? 0)
  const [searchItems, setSearchItems] = useState<StandaloneSkillItem[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const cached = skillCaches.get(scope)
    setItems(cached?.pageItems ?? [])
    setTotal(cached?.total ?? 0)
    setSearchItems(null)
    setError('')
  }, [scope])

  // Fetch initial page lazily when `/` opens (or refresh if cache is stale / retried).
  useEffect(() => {
    if (!enabled || !available) return
    const cache = ensureSkillCache(scope)
    const fresh = cache.fetchedAt > 0 && Date.now() - cache.fetchedAt < SKILL_CACHE_TTL_MS && attempt === 0
    if (fresh) {
      setItems(cache.pageItems)
      setTotal(cache.total)
      setError('')
      return
    }
    const api = window.electronAPI
    const operationId = crypto.randomUUID()
    let active = true
    let finished = false
    setLoading(true)
    setError('')
    void api.standaloneSkill({ action: 'list', collection: 'available', operationId, page: 1, q: '' }).then(result => {
      if (!active) return
      if (!result.success) {
        setError(result.error.message || '无法加载可用技能。')
        return
      }
      if (result.data.kind !== 'list') {
        setError('未返回可用技能列表。')
        return
      }
      const usable = result.data.data.items.filter(item => item.canUse && item.usableRevision !== null)
      cache.pageItems = usable
      cache.total = result.data.data.total
      cache.fetchedAt = Date.now()
      recordStandaloneSkills(scope, usable)
      setItems(usable)
      setTotal(result.data.data.total)
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : '无法加载可用技能。')
    }).finally(() => {
      finished = true
      if (active) setLoading(false)
    })
    return () => {
      active = false
      if (!finished) void api.standaloneSkill({ action: 'cancel', operationId }).catch(() => undefined)
    }
  }, [attempt, available, enabled, scope])

  // When server has more skills than page 1 and user types a query, fetch matching skills from SEP.
  const trimmedQuery = query.trim()
  const needsRemoteSearch = enabled && available && trimmedQuery.length > 0 && total > items.length
  useEffect(() => {
    if (!needsRemoteSearch) {
      setSearchItems(null)
      setSearching(false)
      return
    }
    const api = window.electronAPI
    let active = true
    let operationId: string | null = null
    let finished = false
    setSearching(true)
    const timer = window.setTimeout(() => {
      operationId = crypto.randomUUID()
      void api.standaloneSkill({ action: 'list', collection: 'available', operationId, page: 1, q: trimmedQuery }).then(result => {
        if (!active) return
        if (result.success && result.data.kind === 'list') {
          const usable = result.data.data.items.filter(item => item.canUse && item.usableRevision !== null)
          recordStandaloneSkills(scope, usable)
          setSearchItems(usable)
        }
      }).catch(() => undefined).finally(() => {
        finished = true
        if (active) setSearching(false)
      })
    }, 180)
    return () => {
      active = false
      window.clearTimeout(timer)
      if (operationId && !finished) void api.standaloneSkill({ action: 'cancel', operationId }).catch(() => undefined)
    }
  }, [available, needsRemoteSearch, scope, trimmedQuery])

  const mergedItems = searchItems
    ? [...new Map([...items, ...searchItems].map(item => [item.id, item])).values()]
    : items

  const retry = useCallback(() => {
    const cache = skillCaches.get(scope)
    if (cache) cache.fetchedAt = 0
    setAttempt(value => value + 1)
  }, [scope])

  return { available, items: mergedItems, total, loading, searching, error, retry }
}

// ── Lazy connector & custom MCP status loader (per user scope) ─────────────

interface ScopedConnectorCache {
  states: Map<ConnectorId, ConnectorState>
  customMcps: CustomMcpSummary[]
  fetchedAt: number
}

const connectorCaches = new Map<string, ScopedConnectorCache>()

export interface SlashToolsState {
  available: boolean
  connectorStates: ReadonlyMap<ConnectorId, ConnectorState>
  customMcps: readonly CustomMcpSummary[]
  loading: boolean
  error: string
  enablingMcpId?: string
  connectingId?: ConnectorId
  enableCustomMcp: (id: string) => Promise<CustomMcpSummary | null>
  connectBuiltIn: (id: ConnectorId) => Promise<boolean>
  refresh: () => void
}

export function useSlashTools(
  scopeKey: string | undefined,
  enabled: boolean,
  allowCustomMcp: boolean,
): SlashToolsState {
  const canReadConnectors = typeof window !== 'undefined' && typeof window.electronAPI?.getConnectorState === 'function'
  const canReadCustomMcp = allowCustomMcp && typeof window !== 'undefined' && typeof window.electronAPI?.manageCustomMcp === 'function'
  const scope = normalizeScope(scopeKey)
  const [connectorStates, setConnectorStates] = useState<ReadonlyMap<ConnectorId, ConnectorState>>(
    () => new Map(connectorCaches.get(scope)?.states),
  )
  const [customMcps, setCustomMcps] = useState<readonly CustomMcpSummary[]>(
    () => connectorCaches.get(scope)?.customMcps ?? [],
  )
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [enablingMcpId, setEnablingMcpId] = useState<string>()
  const [connectingId, setConnectingId] = useState<ConnectorId>()
  const [attempt, setAttempt] = useState(0)
  const activeScope = useRef(scope)
  activeScope.current = scope

  useEffect(() => {
    const cached = connectorCaches.get(scope)
    setConnectorStates(new Map(cached?.states))
    setCustomMcps(cached?.customMcps ?? [])
    setError('')
  }, [scope])

  useEffect(() => {
    if (!enabled || (!canReadConnectors && !canReadCustomMcp)) return
    const cached = connectorCaches.get(scope)
    if (cached && Date.now() - cached.fetchedAt < CONNECTOR_CACHE_TTL_MS && attempt === 0) {
      setConnectorStates(new Map(cached.states))
      setCustomMcps(allowCustomMcp ? cached.customMcps : [])
      return
    }
    let active = true
    setLoading(true)
    setError('')
    const loadConnectors = canReadConnectors
      ? Promise.all(connectorIdSchema.options.map(async id => {
          try {
            const result = await window.electronAPI.getConnectorState(id)
            if (result.success && result.data) {
              const parsed = connectorStateSchema.safeParse(result.data)
              if (parsed.success && parsed.data.id === id) return [id, parsed.data] as const
            }
          } catch {
            // Keep individual connector failure isolated.
          }
          return [id, { id, status: 'disconnected' } as ConnectorState] as const
        }))
      : Promise.resolve([] as Array<readonly [ConnectorId, ConnectorState]>)

    const loadMcps = canReadCustomMcp
      ? window.electronAPI.manageCustomMcp({ action: 'list' })
          .then(result => result.success && result.data ? { ok: true as const, data: result.data } : { ok: false as const, message: result.error?.message })
          .catch(() => ({ ok: false as const, message: undefined }))
      : Promise.resolve({ ok: true as const, data: [] as CustomMcpSummary[] })

    void Promise.all([loadConnectors, loadMcps]).then(([entries, mcpResult]) => {
      if (!active) return
      const nextStates = new Map(entries)
      const nextMcps = mcpResult.ok ? mcpResult.data : (connectorCaches.get(scope)?.customMcps ?? [])
      connectorCaches.set(scope, { states: nextStates, customMcps: nextMcps, fetchedAt: Date.now() })
      setConnectorStates(nextStates)
      setCustomMcps(allowCustomMcp ? nextMcps : [])
      if (!mcpResult.ok && mcpResult.message) setError(mcpResult.message)
    }).finally(() => {
      if (active) setLoading(false)
    })

    return () => { active = false }
  }, [allowCustomMcp, attempt, canReadConnectors, canReadCustomMcp, enabled, scope])

  const enableCustomMcp = useCallback(async (id: string): Promise<CustomMcpSummary | null> => {
    if (!canReadCustomMcp) return null
    setError('')
    setEnablingMcpId(id)
    try {
      const result = await window.electronAPI.manageCustomMcp({ action: 'toggle', id, enabled: true })
      if (activeScope.current !== scope) return null
      if (result.success && result.data) {
        const prev = connectorCaches.get(scope)
        connectorCaches.set(scope, { states: prev?.states ?? new Map(), customMcps: result.data, fetchedAt: Date.now() })
        setCustomMcps(result.data)
        return result.data.find(item => item.id === id && item.enabled) ?? null
      }
      setError(result.error?.message || '启用自定义 MCP 失败，请重试。')
      return null
    } catch {
      if (activeScope.current === scope) setError('启用自定义 MCP 失败，请重试。')
      return null
    } finally {
      if (activeScope.current === scope) setEnablingMcpId(undefined)
    }
  }, [canReadCustomMcp, scope])

  const connectBuiltIn = useCallback(async (id: ConnectorId): Promise<boolean> => {
    if (!canReadConnectors || typeof window.electronAPI?.connectConnector !== 'function') return false
    setError('')
    setConnectingId(id)
    try {
      const result = await window.electronAPI.connectConnector(id)
      if (activeScope.current !== scope) return false
      if (!result.success) {
        setError(result.error?.message || '连接失败，请重试。')
        return false
      }
      const stateResult = await window.electronAPI.getConnectorState(id)
      if (activeScope.current !== scope) return false
      if (stateResult.success && stateResult.data) {
        const parsed = connectorStateSchema.safeParse(stateResult.data)
        if (parsed.success && parsed.data.id === id) {
          const prev = connectorCaches.get(scope)
          const nextStates = new Map(prev?.states)
          nextStates.set(id, parsed.data)
          connectorCaches.set(scope, { states: nextStates, customMcps: prev?.customMcps ?? [], fetchedAt: Date.now() })
          setConnectorStates(nextStates)
          return parsed.data.status === 'connected'
        }
      }
      return false
    } catch {
      if (activeScope.current === scope) setError('连接失败，请重试。')
      return false
    } finally {
      if (activeScope.current === scope) setConnectingId(undefined)
    }
  }, [canReadConnectors, scope])

  const refresh = useCallback(() => {
    const prev = connectorCaches.get(scope)
    if (prev) prev.fetchedAt = 0
    setAttempt(value => value + 1)
  }, [scope])

  return {
    available: canReadConnectors || canReadCustomMcp,
    connectorStates,
    customMcps: allowCustomMcp ? customMcps : [],
    loading,
    error,
    enablingMcpId,
    connectingId,
    enableCustomMcp,
    connectBuiltIn,
    refresh,
  }
}
