import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, ChevronRight, CircleCheck, Plug, Plus, Search, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { customMcpDocumentSchema, customMcpSearchName, findCustomMcpByName, CUSTOM_MCP_CONFIG_INVALID, MAX_CUSTOM_MCP_CONFIG_CHARS, type CustomMcpAction, type CustomMcpSummary } from '../../shared/custom-mcp'
import { createRegistryConfig, readRegistryImport, registryFields, registryRemoteLabel, type RegistryImport } from '../../shared/mcp-registry-import'
import type { CustomMcpEditSnapshot } from '../../shared/custom-mcp'
import '../feedback/feedback.css'

const operationFailed = '自定义连接器操作失败，请联系平台管理员。'

export function useCustomMcpConnectors() {
  const available = typeof window.electronAPI?.manageCustomMcp === 'function'
  const [connectors, setConnectors] = useState<CustomMcpSummary[]>([])
  const [busy, setBusy] = useState(available)
  const [loadError, setLoadError] = useState<string>()
  const current = useRef(0)
  const mounted = useRef(false)
  const inFlight = useRef(false)
  const manage = useCallback(async (input: CustomMcpAction): Promise<{ success: boolean; message?: string; code?: string }> => {
    if (!available || !mounted.current || inFlight.current) return { success: false }
    const request = ++current.current
    inFlight.current = true
    setBusy(true)
    let message = operationFailed
    let code: string | undefined
    try {
      const result = await window.electronAPI.manageCustomMcp(input)
      if (request !== current.current) return { success: false }
      if (result.success && result.data) {
        setConnectors(result.data)
        setLoadError(undefined)
        return { success: true }
      }
      message = result.error?.message ?? operationFailed
      code = result.error?.code
    } catch {
      if (request !== current.current) return { success: false }
    } finally {
      if (request === current.current) {
        inFlight.current = false
        setBusy(false)
      }
    }
    if (input.action === 'list') setLoadError(message)
    return { success: false, message, code }
  }, [available])
  useEffect(() => {
    mounted.current = true
    if (available) void manage({ action: 'list' })
    return () => { mounted.current = false; current.current++; inFlight.current = false }
  }, [available, manage])
  return { available, busy, connectors, loadError, manage }
}

export function CustomMcpCard({ connector, onManage }: {
  connector: CustomMcpSummary
  onManage(button: HTMLButtonElement): void
}): React.JSX.Element {
  return <article className="connector-card custom-mcp-card">
    <header className="connector-card-heading">
      <span className="connector-logo"><Plug size={24} aria-hidden /></span>
      <div><h3>{connector.name}</h3><span>自定义 MCP</span></div>
      <span className={connector.enabled ? 'connector-status connected' : 'connector-status'}>
        {connector.enabled && <CircleCheck size={14} aria-hidden />}{connector.enabled ? '已启用' : '已停用'}
      </span>
    </header>
    <p className="connector-card-description">{connector.origin}</p>
    <footer>
      <span>{connector.tools.length} 个工具</span>
      <button type="button" className="ent-btn ghost" onClick={event => onManage(event.currentTarget)}
        aria-label={'管理 ' + connector.name}>管理</button>
    </footer>
  </article>
}

const jsonSample = JSON.stringify({
  mcpServers: { 'my-service': { type: 'http', url: 'https://example.com/mcp', headers: {} } },
}, null, 2)

export function CustomMcpConnectionPrompt({ name, finish }: { name: string; finish(connected: boolean): void }): React.JSX.Element {
  const { available, busy, connectors, loadError, manage } = useCustomMcpConnectors()
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState<string>()
  const json = useRef<HTMLTextAreaElement>(null)
  const completed = useRef(false)
  const connector = findCustomMcpByName(connectors, name)
  const ready = !!connector?.enabled && !loadError && !busy
  useEffect(() => {
    if (!ready || completed.current) return
    completed.current = true
    finish(true)
  }, [ready, finish])
  useEffect(() => {
    const cancel = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('[aria-modal="true"], [role="dialog"]')) finish(false)
    }
    window.addEventListener('keydown', cancel)
    return () => window.removeEventListener('keydown', cancel)
  }, [finish])
  useLayoutEffect(() => { if (editing) json.current?.focus({ preventScroll: true }) }, [editing])

  const connect = async (input: CustomMcpAction) => {
    setError(undefined)
    const result = await manage(input)
    if (result.message) setError(result.message)
  }
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const value = json.current?.value ?? ''
    let raw: unknown
    try { raw = JSON.parse(value) } catch { setError(CUSTOM_MCP_CONFIG_INVALID); return }
    const parsed = customMcpDocumentSchema.safeParse(raw)
    if (!parsed.success) { setError(CUSTOM_MCP_CONFIG_INVALID); return }
    const entries = Object.entries(parsed.data.mcpServers)
    if (entries.length !== 1 || customMcpSearchName(entries[0][0]) !== customMcpSearchName(name) || entries[0][1].disabled) {
      setError('请填写「' + name + '」这一项已启用服务的 MCP JSON。')
      return
    }
    void connect({ action: 'save', json: value })
  }
  return <>
    <article className="connector-card custom-mcp-connection-card" aria-label={name + '连接器'}>
      <header className="connector-card-heading">
        <span className="connector-logo"><Plug size={24} aria-hidden /></span>
        <div><h3>{name}</h3><span>{connector?.origin ?? '自定义 MCP'}</span></div>
      </header>
      {(!editing || loadError) && <footer>
        <div className="connector-actions">
          {loadError ? <button type="button" className="ent-btn ghost" disabled={busy}
            onClick={() => { void manage({ action: 'list' }) }}>重试</button>
            : !editing && <button type="button" className="ent-btn" disabled={busy || !available || ready}
              onClick={() => connector ? void connect({ action: 'toggle', id: connector.id, enabled: true }) : setEditing(true)}>
              {busy ? '正在连接…' : connector ? '连接' : '添加 MCP'}
            </button>}
        </div>
      </footer>}
      {(loadError || error) && <div className="connector-error" role="alert">{loadError ?? error}</div>}
    </article>
    {editing && <form className="custom-mcp-connection-form" aria-busy={busy} onSubmit={submit}>
      <label className="feedback-field">MCP JSON
        <textarea ref={json} rows={5} required maxLength={MAX_CUSTOM_MCP_CONFIG_CHARS} spellCheck={false}
          autoCapitalize="off" autoComplete="off" placeholder={jsonSample} disabled={busy}
          aria-invalid={!!error} onChange={() => setError(undefined)} />
      </label>
      <button type="submit" className="ent-btn primary" disabled={busy}>{busy ? '正在验证…' : '保存并连接'}</button>
    </form>}
  </>
}

type ManagementView = { kind: 'add' } | { kind: 'edit' | 'delete'; connector: CustomMcpSummary }

type RegistryDraft = { record: RegistryImport; remote: number }
type RegistryAuth = 'MCP_OAUTH_REQUIRED' | 'MCP_CREDENTIALS_REQUIRED' | 'MCP_OAUTH_FAILED'
type RegistryRequest = { id: string; cancelled: boolean }

function cancelRegistryRequest(id: string) {
  return window.electronAPI.manageCustomMcp({ action: 'cancel-registry', requestId: id })
}

function RegistryFields({ draft, authError, busy, onSelect }: {
  draft: RegistryDraft; authError?: RegistryAuth; busy: boolean; onSelect(remote: number): void
}) {
  const remote = draft.record.remotes[draft.remote]
  const fields = remote ? registryFields(remote) : []
  const hasAuthorization = fields.some(field => /^authorization(?: · |$)/i.test(field.label))
  return <div className="custom-mcp-registry-fields">
    <p className="custom-mcp-registry-name"><strong>{draft.record.name}</strong> · Streamable HTTP</p>
    {draft.record.remotes.length > 1 && <label className="feedback-field">Streamable HTTP 远端
      <select data-registry-focus required value={draft.remote < 0 ? '' : draft.remote} disabled={busy}
        onChange={event => onSelect(Number(event.target.value))}>
        <option value="" disabled>请选择远端</option>
        {draft.record.remotes.map((item, index) => <option key={index} value={index}>{registryRemoteLabel(item, index)}</option>)}
      </select>
    </label>}
    <div key={draft.remote} className="custom-mcp-registry-fields">
      {fields.map(field => {
        const options = field.choices ?? (field.format === 'boolean' ? ['true', 'false'] : undefined)
        return <label className="feedback-field" key={field.key}>
          <span>{field.label}{field.required ? '（必填）' : '（选填）'}</span>
          {field.description && <span className="custom-mcp-registry-hint">{field.description}</span>}
          {options && !field.secret ? <select data-registry-focus name={field.key} required={field.required}
            defaultValue={field.default ?? ''} disabled={busy}>
            <option value="">请选择</option>
            {options.map(value => <option key={value} value={value}>{value}</option>)}
          </select> : <input data-registry-focus name={field.key} type={field.secret ? 'password' : 'text'}
            inputMode={field.format === 'number' ? 'decimal' : undefined} defaultValue={field.default}
            required={field.required} maxLength={4096} placeholder={field.secret ? undefined : field.placeholder}
            autoComplete="off" spellCheck={false} disabled={busy} />}
        </label>
      })}
      {authError && !hasAuthorization && <>
        <label className="feedback-field">补充请求头名称
          <input name="manualHeader" defaultValue="Authorization" maxLength={128} autoComplete="off" spellCheck={false} disabled={busy} />
        </label>
        <label className="feedback-field">补充请求头值
          <input data-registry-focus name="manualAuthorization" type="password" maxLength={4096} autoComplete="off"
            disabled={busy} placeholder="Authorization 示例：Bearer 加空格和令牌" />
        </label>
      </>}
    </div>
  </div>
}

export function CustomMcpManagementDialog({ custom, selectedId, onClose, restoreFocus }: {
  custom: ReturnType<typeof useCustomMcpConnectors>
  selectedId?: string
  onClose(): void
  restoreFocus(): void
}): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [expandedId, setExpandedId] = useState(selectedId)
  const [view, setView] = useState<ManagementView>()
  const [pendingToggle, setPendingToggle] = useState<string>()
  const [toggleError, setToggleError] = useState<string>()
  const [formError, setFormError] = useState<string>()
  const [savedConfig, setSavedConfig] = useState<CustomMcpEditSnapshot>()
  const [configError, setConfigError] = useState<string>()
  const [configAttempt, setConfigAttempt] = useState(0)
  const [registry, setRegistry] = useState<RegistryDraft>()
  const [registryAuth, setRegistryAuth] = useState<RegistryAuth>()
  const [waitingForOAuth, setWaitingForOAuth] = useState(false)
  const [cancellingRegistry, setCancellingRegistry] = useState(false)
  const registryRequest = useRef<RegistryRequest | undefined>(undefined)
  const form = useRef<HTMLFormElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const json = useRef<HTMLTextAreaElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const previousControl = useRef<HTMLButtonElement | null>(null)
  const saving = useRef(false)
  const { connectors, busy, loadError, manage } = custom
  const keyword = query.trim().toLowerCase()
  const matching = connectors.filter(({ name, origin }) => (name + ' ' + origin).toLowerCase().includes(keyword))
  const enabledCount = connectors.filter(connector => connector.enabled).length
  const deleting = view?.kind === 'delete'
  const editing = view?.kind === 'edit'
  const editId = editing ? view.connector.id : undefined
  const loadingConfig = editing && !savedConfig && !configError
  const hasRegistry = registry !== undefined
  const title = deleting ? '删除 MCP' : editing ? '配置 ' + view.connector.name : view ? '添加 MCP' : 'MCP 服务管理'
  const description = deleting ? '删除「' + view.connector.name + '」？此连接器的配置将从本机移除。'
    : registry ? '选择服务地址并填写连接所需的信息。'
    : editing ? '直接修改当前配置，也可以粘贴完整的 MCP JSON 或 Registry 服务记录。'
    : view ? '直接修改下方 JSON 模板，或粘贴 MCP Hub 的 Registry 服务记录。支持 Streamable HTTP。'
    : '安装 MCP 服务，为 AI 扩展更多工具。'

  useLayoutEffect(() => {
    if (view) {
      const target = json.current ?? cancel.current
      target?.focus()
    } else if (previousControl.current) {
      const control = previousControl.current
      previousControl.current = null
      const target = control.isConnected && control.getClientRects().length ? control : search.current
      target?.focus()
    }
  }, [view])

  useLayoutEffect(() => {
    if (hasRegistry) (form.current?.querySelector<HTMLElement>('[data-registry-focus]:not(:disabled)') ?? cancel.current)?.focus()
    else if (json.current && !json.current.closest('[hidden]')) json.current.focus()
  }, [hasRegistry, registryAuth, savedConfig])

  useEffect(() => {
    if (!editId) return
    let active = true
    const readConfig = async () => {
      try {
        const result = await window.electronAPI.manageCustomMcp({ action: 'read-config', id: editId })
        if (!active) return
        if (result.success && result.configuration) setSavedConfig(result.configuration)
        else setConfigError(result.error?.message ?? '无法读取当前 MCP 配置，请重试。')
      } catch {
        if (active) setConfigError('无法读取当前 MCP 配置，请重试。')
      }
    }
    void readConfig()
    return () => { active = false }
  }, [editId, configAttempt])

  useEffect(() => () => {
    if (registryRequest.current) void cancelRegistryRequest(registryRequest.current.id).catch(() => undefined)
  }, [])

  const closeView = () => {
    setRegistry(undefined)
    setRegistryAuth(undefined)
    setSavedConfig(undefined)
    setConfigError(undefined)
    setView(undefined)
  }
  const cancelView = () => {
    const request = registryRequest.current
    if (!request && !saving.current) { closeView(); return }
    if (!request || request.cancelled) return
    request.cancelled = true
    setCancellingRegistry(true)
    void cancelRegistryRequest(request.id).then(result => {
      if (result.success || registryRequest.current !== request) return
      throw new Error('Registry cancellation failed')
    }).catch(() => {
      if (registryRequest.current !== request) return
      request.cancelled = false
      setCancellingRegistry(false)
      setFormError('暂时无法取消连接。请重试取消，或等待本次连接结束。')
    })
  }
  const openView = (next: ManagementView, trigger: HTMLButtonElement) => {
    if (busy) return
    previousControl.current = trigger
    setFormError(undefined)
    setView(next)
  }
  const setEnabled = async (connector: CustomMcpSummary) => {
    if (busy) return
    setToggleError(undefined)
    setPendingToggle(connector.id)
    const result = await manage({ action: 'toggle', id: connector.id, enabled: !connector.enabled })
    setPendingToggle(undefined)
    if (result.message) setToggleError(result.message)
  }
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!view || busy || saving.current || editing && !savedConfig) return
    const value = json.current?.value ?? ''
    if (view.kind === 'add' && value.trim() === jsonSample) {
      setFormError('请将示例中的服务名称和地址改成你的 MCP 配置。')
      return
    }
    let draft = registry
    if (view.kind !== 'delete' && !draft) {
      const parsed = readRegistryImport(value)
      if (!parsed.success) { setFormError(parsed.message); return }
      if (parsed.data) {
        draft = { record: parsed.data, remote: parsed.data.remotes.length === 1 ? 0 : -1 }
        setRegistry(draft)
        setFormError(undefined)
        if (draft.remote < 0 || registryFields(draft.record.remotes[0]).length) return
      }
    }
    const browser = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('data-oauth') === 'true'
    const fields = new FormData(event.currentTarget)
    const manualHeader = fields.get('manualHeader')
    const manualValue = fields.get('manualAuthorization')
    const extraHeader = !browser && typeof manualHeader === 'string' && typeof manualValue === 'string'
      ? { name: manualHeader, value: manualValue } : undefined
    const converted = draft && createRegistryConfig(draft.record, draft.remote, Object.fromEntries(fields) as Record<string, string>,
      extraHeader)
    if (converted && !converted.success) { setFormError(converted.message); return }
    let request: RegistryRequest | undefined
    if (converted) {
      request = { id: crypto.randomUUID(), cancelled: false }
      registryRequest.current = request
    }
    const input: CustomMcpAction = view.kind === 'delete' ? { action: 'delete', id: view.connector.id } : {
      action: 'save', id: view.kind === 'edit' ? view.connector.id : undefined, json: converted ? converted.json : value,
      ...(savedConfig && { editRevision: savedConfig.revision }),
      ...(request && converted ? { registry: { requestId: request.id, authorize: browser ? true : undefined, redactUrlPath: converted.redactUrlPath } } : {}),
    }
    setFormError(undefined)
    saving.current = true
    setWaitingForOAuth(browser)
    try {
      const result = await manage(input)
      if (result.success) {
        if (input.action === 'save') setQuery('')
        closeView()
      } else if (request?.cancelled) closeView()
      else if (result.message) {
        setFormError(result.message)
        if (draft && (result.code === 'MCP_OAUTH_REQUIRED' || result.code === 'MCP_CREDENTIALS_REQUIRED' || result.code === 'MCP_OAUTH_FAILED')) {
          setRegistryAuth(result.code)
        }
      }
    } finally {
      saving.current = false
      registryRequest.current = undefined
      setWaitingForOAuth(false)
      setCancellingRegistry(false)
    }
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !saving.current) onClose() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="feedback-overlay custom-mcp-overlay" />
      <Dialog.Content className={view ? 'feedback-dialog custom-mcp-manager custom-mcp-manager-form' : 'feedback-dialog custom-mcp-manager'}
        onInteractOutside={event => event.preventDefault()}
        onEscapeKeyDown={event => {
          if (view || saving.current) event.preventDefault()
          if (view) cancelView()
        }}
        onOpenAutoFocus={event => { event.preventDefault(); search.current?.focus() }}
        onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}>
        <header className="custom-mcp-manager-header">
          <div>
            <Dialog.Title className="feedback-title">{title}</Dialog.Title>
            <Dialog.Description className="feedback-description">{description}</Dialog.Description>
          </div>
          <div className="custom-mcp-manager-actions">
            <button type="button" className="custom-mcp-button" hidden={!!view} aria-disabled={busy}
              onClick={event => openView({ kind: 'add' }, event.currentTarget)}><Plus size={16} aria-hidden />添加 MCP</button>
            <Dialog.Close asChild><button type="button" className="feedback-corner-close" aria-label="关闭 MCP 服务管理"
              disabled={!!view && busy}><X size={17} aria-hidden /></button></Dialog.Close>
          </div>
        </header>
        <div className="custom-mcp-manager-body" hidden={!!view}>
          <div className="custom-mcp-manager-toolbar">
            <label className="feedback-field custom-mcp-search">
              <Search size={17} aria-hidden />
              <input ref={search} type="search" aria-label="搜索 MCP" placeholder="搜索 MCP" value={query} onChange={event => setQuery(event.target.value)} />
            </label>
            <a className="custom-mcp-button" href="https://mcpmarket.cn/" target="_blank" rel="noreferrer">
              <ArrowUpRight size={17} aria-hidden />MCP Hub
            </a>
          </div>
          <div className="custom-mcp-manager-count">
            <h3>我的 MCP ({connectors.length})</h3>
            <span role="status">{enabledCount} 已启用</span>
          </div>
          {loadError && <div className="custom-mcp-list-feedback">
            <p className="feedback-validation" role="alert">{loadError}</p>
            <button type="button" className="custom-mcp-button" aria-disabled={busy} onClick={() => { void manage({ action: 'list' }) }}>重试</button>
          </div>}
          {toggleError && <p className="feedback-validation" role="alert">{toggleError}</p>}
          {!loadError && !matching.length && <p className="custom-mcp-list-empty" role="status">
            {busy && !connectors.length ? '正在加载 MCP 服务…' : keyword ? '没有找到匹配的 MCP 服务' : '还没有 MCP 服务。点击「添加 MCP」导入配置。'}
          </p>}
          <ul className="custom-mcp-list">{matching.map(connector => {
            const expanded = connector.id === expandedId
            const detailsId = 'mcp-details-' + connector.id
            return <li key={connector.id}>
              <div className="custom-mcp-row">
                <button type="button" className="custom-mcp-expand" aria-expanded={expanded} aria-controls={detailsId}
                  onClick={() => setExpandedId(expanded ? undefined : connector.id)}>
                  <ChevronRight className="custom-mcp-chevron" size={16} aria-hidden />
                  <span className="custom-mcp-logo" aria-hidden>{Array.from(connector.name)[0]?.toUpperCase()}</span>
                  <span className="custom-mcp-row-label">
                    <strong>{connector.name}</strong>
                    <span>{connector.tools.length} 个工具</span>
                  </span>
                </button>
                <button type="button" className="custom-mcp-row-delete" aria-label={`删除 ${connector.name}`}
                  title="删除" aria-disabled={busy} onClick={event => openView({ kind: 'delete', connector }, event.currentTarget)}>
                  <Trash2 size={16} aria-hidden />
                </button>
                <span className="custom-mcp-row-state">
                  {pendingToggle === connector.id ? (connector.enabled ? '正在停用…' : '正在启用…') : connector.enabled ? '已启用' : '已停用'}
                </span>
                <button type="button" role="switch" className="custom-mcp-switch" aria-checked={connector.enabled}
                  aria-label={connector.name + ' 启停'} aria-disabled={busy} onClick={() => { void setEnabled(connector) }} />
              </div>
              <div id={detailsId} className="custom-mcp-row-details" hidden={!expanded}>
                <p>{connector.origin}</p>
                {connector.tools.length > 0 ? <ul className="custom-mcp-tools">{connector.tools.map(tool => <li key={tool}>{tool}</li>)}</ul>
                  : <p>启用服务后可查看发现的工具。</p>}
                <div className="custom-mcp-row-actions">
                  <button type="button" className="custom-mcp-button" aria-disabled={busy}
                    onClick={event => openView({ kind: 'edit', connector }, event.currentTarget)}>配置</button>
                  <button type="button" className="custom-mcp-button" aria-disabled={busy}
                    onClick={event => openView({ kind: 'delete', connector }, event.currentTarget)}>删除</button>
                </div>
              </div>
            </li>
          })}</ul>
        </div>
        {view && <form ref={form} className="custom-mcp-form" aria-busy={busy || loadingConfig} onSubmit={event => { void submit(event) }}>
          <div className="feedback-copy">
            {loadingConfig && <p role="status">正在读取 MCP 配置…</p>}
            {configError && <p className="feedback-validation" role="alert">{configError}</p>}
            {!deleting && (!editing || savedConfig) && <label className="feedback-field" hidden={!!registry}>MCP JSON
              <textarea ref={json} rows={10} required={!registry} maxLength={MAX_CUSTOM_MCP_CONFIG_CHARS} spellCheck={false}
                autoCapitalize="off" autoComplete="off"
                defaultValue={savedConfig ? JSON.stringify(savedConfig.document, null, 2) : jsonSample} disabled={busy}
                aria-invalid={!!formError} onChange={() => setFormError(undefined)} />
            </label>}
            {!registry && savedConfig && <div className="custom-mcp-registry-hint">
              {Object.values(savedConfig.document.mcpServers).some(config => Object.values(config.headers ?? {}).includes(null)) &&
                <p>请求头中的 null 表示沿用已保存的值。可填入新值，或删除该请求头。</p>}
              {savedConfig.hiddenUrl && <p>地址中的敏感部分已隐藏。保留当前地址可沿用完整地址。</p>}
              {savedConfig.hasOAuth && <p>当前服务已保存 OAuth 授权。重新授权时可粘贴服务的 Registry 记录。</p>}
            </div>}
            {registry && <RegistryFields draft={registry} authError={registryAuth} busy={busy} onSelect={remote => {
              setRegistry({ ...registry, remote }); setRegistryAuth(undefined); setFormError(undefined)
            }} />}
            {waitingForOAuth && <p className="custom-mcp-registry-hint" role="status">请在系统浏览器完成授权，然后返回 CSEP。</p>}
            {formError && <p className="feedback-validation" role="alert">{formError}</p>}
          </div>
          <div className="feedback-actions">
            <button ref={cancel} type="button" disabled={cancellingRegistry || busy && !registry} onClick={cancelView}>
              {cancellingRegistry ? '正在取消…' : '取消'}
            </button>
            {registry && <button type="button" disabled={busy} onClick={() => {
              setRegistry(undefined); setRegistryAuth(undefined); setFormError(undefined)
            }}>编辑 JSON</button>}
            {configError && <button className="feedback-primary" type="button" onClick={() => {
              setConfigError(undefined)
              cancel.current?.focus()
              setConfigAttempt(previous => previous + 1)
            }}>重试</button>}
            {!configError && <button className="feedback-primary" type="submit" disabled={busy || loadingConfig}>
              {deleting ? (busy ? '正在删除…' : '删除') : busy ? '正在验证…' : registry ? '保存并连接' : '保存'}
            </button>}
            {registry && (registryAuth === 'MCP_OAUTH_REQUIRED' || registryAuth === 'MCP_OAUTH_FAILED') &&
              <button className="feedback-primary" type="submit" data-oauth="true" disabled={busy}>浏览器授权</button>}
          </div>
        </form>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
