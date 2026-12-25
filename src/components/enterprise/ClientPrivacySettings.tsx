import { useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowLeft, ChevronLeft, ChevronRight, Lock, LockOpen, RefreshCw, Search, Trash2, X } from 'lucide-react'
import { CLIENT_PRIVACY_TYPES, DEFAULT_CLIENT_PRIVACY_TYPES, isClientPrivacyCredentialAlias, type ClientPrivacyCommand, type ClientPrivacyMapping, type ClientPrivacyPreferences, type ClientPrivacyType } from '../../shared/ipc'

const hidePrivacyAliases = 'csep:hide-privacy-aliases'

export function PrivacyAlias({ alias, showPair = false }: { alias: string; showPair?: boolean }) {
  const [original, setOriginal] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const generation = useRef(0)
  const credential = isClientPrivacyCredentialAlias(alias)
  useEffect(() => {
    const hide = () => { generation.current++; setOriginal(undefined); setError(''); setBusy(false) }
    window.addEventListener('blur', hide)
    window.addEventListener(hidePrivacyAliases, hide)
    return () => {
      generation.current++
      window.removeEventListener('blur', hide)
      window.removeEventListener(hidePrivacyAliases, hide)
    }
  }, [])
  useEffect(() => {
    if (original === undefined) return
    const timer = window.setTimeout(() => setOriginal(undefined), 30_000)
    return () => window.clearTimeout(timer)
  }, [original])
  const toggle = async (trigger: HTMLButtonElement) => {
    if (busy) return
    if (original !== undefined) { setOriginal(undefined); return }
    const version = ++generation.current
    setBusy(true)
    setError('')
    try {
      const region = credential ? trigger.closest('.ent-privacy-manager, .ent-chat-panel, .ent-drawer, .conversation-panel, .skill-chat-panel') : null
      const rect = region?.getBoundingClientRect()
      const left = Math.max(0, rect?.left ?? 0), right = Math.min(window.innerWidth, rect?.right ?? 0)
      const top = Math.max(0, rect?.top ?? 0), bottom = Math.min(window.innerHeight, rect?.bottom ?? 0)
      const anchor = right > left && bottom > top
        ? { x: (left + right) / (2 * window.innerWidth), y: (top + bottom) / (2 * window.innerHeight) } : undefined
      const result = await window.electronAPI.clientPrivacy({ type: 'reveal', alias, ...(anchor ? { anchor } : {}) })
      if (version !== generation.current) return
      if (!result.success || !result.data) throw Error()
      const { original: value, revealStatus } = result.data
      if (revealStatus === 'missing') setError('本机没有这条原值记录（可能未保存、已删除或已不在保留范围内）')
      else if (revealStatus === 'storage-unavailable') setError('本机安全存储不可用，无法查看原值')
      else if (credential && revealStatus === 'shown-locally') return
      else if (!credential && typeof value === 'string') setOriginal(value)
      else throw Error()
    } catch { if (version === generation.current) setError('暂时无法查看原值，请重试') }
    finally { if (version === generation.current) setBusy(false) }
  }
  return <span className="ent-privacy-alias"><button type="button" className="ent-btn sm ent-privacy-alias-button"
    aria-haspopup={credential ? 'dialog' : undefined} aria-expanded={credential ? undefined : original !== undefined}
    aria-label={`${original === undefined ? '查看原值' : '隐藏原值'}：${alias}`} disabled={busy}
    onClick={event => void toggle(event.currentTarget)}>{original === undefined ? <Lock size={13} aria-hidden="true" /> : <LockOpen size={13} aria-hidden="true" />} <code>{showPair ? alias : original ?? alias}</code></button>
    {showPair && original !== undefined && <small>原值：<code>{original}</code></small>}
    {error && <small role="status">{error}</small>}</span>
}

const pageSizes = [10, 20, 50] as const

export function privacyMappingPage(rows: readonly ClientPrivacyMapping[], query: string, category: string, page: number, pageSize: number) {
  const keyword = query.trim().toLowerCase()
  const matches = rows.filter(row => (!category || row.category === category) && `${row.category} ${row.alias}`.toLowerCase().includes(keyword))
  const pages = Math.max(1, Math.ceil(matches.length / pageSize))
  const current = Math.max(1, Math.min(page, pages))
  return { total: matches.length, pages, current, rows: matches.slice((current - 1) * pageSize, current * pageSize) }
}

async function loadMappings() {
  const result = await window.electronAPI.clientPrivacy({ type: 'list-mappings' })
  if (!result.success || !result.data?.mappings) throw Error()
  return result.data.mappings
}

function PrivacyMappingsPanel({ available }: { available: boolean }) {
  const [mappings, setMappings] = useState<ClientPrivacyMapping[]>([])
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(pageSizes[0])
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(available)
  const [saving, setSaving] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<string>()
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false)
  const [error, setError] = useState('')
  const cancelDelete = useRef<HTMLButtonElement>(null)
  const deleteTrigger = useRef<HTMLButtonElement | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const filtered = privacyMappingPage(mappings, query, category, page, pageSize)
  const categories = [...new Set(mappings.map(row => row.category))].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const busy = loading || saving

  useEffect(() => {
    if (!available) return
    let active = true
    setLoading(true)
    setError('')
    void loadMappings().then(rows => {
      if (!active) return
      setMappings(rows)
      setCategory(previous => rows.some(row => row.category === previous) ? previous : '')
    }).catch(() => { if (active) setError('无法读取本机敏感映射，请重试。') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [available, refresh])
  useEffect(() => { if (page !== filtered.current) setPage(filtered.current) }, [page, filtered.current])
  useEffect(() => { if (list.current) list.current.scrollTop = 0 }, [filtered.current, pageSize, query, category])
  useEffect(() => { if (pendingDelete) cancelDelete.current?.focus() }, [pendingDelete])

  const cancelRemoval = () => {
    setPendingDelete(undefined)
    // Keep keyboard focus inside the management dialog.
    if (deleteTrigger.current?.isConnected) deleteTrigger.current.focus()
    else list.current?.focus()
    deleteTrigger.current = null
  }
  const remove = async (alias: string) => {
    if (busy || pendingBulkDelete) return
    setSaving(true)
    setError('')
    try {
      const result = await window.electronAPI.clientPrivacy({ type: 'delete-mapping', alias })
      if (!result.success) throw Error()
      window.dispatchEvent(new Event(hidePrivacyAliases))
      setMappings(rows => rows.filter(row => row.alias !== alias))
      setPendingDelete(undefined)
      deleteTrigger.current = null
      list.current?.focus({ preventScroll: true })
    } catch { setError('无法删除敏感映射，请重试。') }
    finally { setSaving(false) }
  }

  const pageAliases = filtered.rows.map(row => row.alias)
  const allPageSelected = pageAliases.length > 0 && pageAliases.every(alias => selected.has(alias))
  const toggleSelected = (alias: string) => setSelected(previous => {
    const next = new Set(previous); if (next.has(alias)) next.delete(alias); else next.add(alias); return next
  })
  const togglePage = () => setSelected(previous => {
    const next = new Set(previous)
    if (allPageSelected) pageAliases.forEach(alias => next.delete(alias)); else pageAliases.forEach(alias => next.add(alias))
    return next
  })
  const changingListDisabled = busy || pendingDelete !== undefined || pendingBulkDelete
  const bulkRemove = async () => {
    const aliases = [...selected]
    if (!aliases.length || busy) return
    setPendingBulkDelete(true); setSaving(true); setError('')
    const removed = new Set<string>()
    let failureMessage = ''
    try {
      // Use the established single-delete IPC for each selected row. This remains compatible
      // with clients whose main process has not yet registered the newer bulk command.
      for (const alias of aliases) {
        const result = await window.electronAPI.clientPrivacy({ type: 'delete-mapping', alias })
        if (!result.success) {
          failureMessage = result.error?.message ?? '本机存储未确认删除。'
          break
        }
        removed.add(alias)
      }
      if (removed.size) {
        window.dispatchEvent(new Event(hidePrivacyAliases))
        setMappings(rows => rows.filter(row => !removed.has(row.alias)))
        setSelected(previous => new Set([...previous].filter(alias => !removed.has(alias))))
      }
      if (failureMessage) setError(removed.size
        ? `已删除 ${removed.size} 条，剩余项目未删除：${failureMessage}`
        : `无法删除敏感映射：${failureMessage}`)
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : '本机存储未确认删除。'
      if (removed.size) {
        window.dispatchEvent(new Event(hidePrivacyAliases))
        setMappings(rows => rows.filter(row => !removed.has(row.alias)))
        setSelected(previous => new Set([...previous].filter(alias => !removed.has(alias))))
        setError(`已删除 ${removed.size} 条，剩余项目未删除：${message}`)
      } else setError(`无法删除敏感映射：${message}`)
    } finally { setSaving(false); setPendingBulkDelete(false) }
  }
  return <Dialog.Content ref={content} className="ent-privacy-manager" onEscapeKeyDown={event => {
    if (pendingBulkDelete) { event.preventDefault(); if (!saving) setPendingBulkDelete(false); return }
    if (pendingDelete) {
      event.preventDefault()
      if (!saving) cancelRemoval()
    }
  }} onOpenAutoFocus={event => {
    event.preventDefault(); (search.current ?? content.current)?.focus()
  }} onKeyDown={event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault(); event.stopPropagation(); search.current?.focus()
    }
  }}>
    <header className="ent-privacy-manager-head">
      <Dialog.Close className="ent-btn sm" aria-label="返回隐私保护"><ArrowLeft size={17} aria-hidden /></Dialog.Close>
      <Dialog.Title>敏感数据管理</Dialog.Title>
      <Dialog.Close className="ent-btn sm" aria-label="关闭敏感数据管理"><X size={17} aria-hidden /></Dialog.Close>
    </header>
    <Dialog.Description className="ent-privacy-manager-description">管理当前账号在本机生成的敏感映射。点击替代值可在本机查看原值。</Dialog.Description>
    {available && <div className="ent-privacy-manager-toolbar">
      <button type="button" className="ent-btn sm" aria-label="全选当前页" disabled={changingListDisabled || loading || !filtered.rows.length}
        onClick={togglePage}>{allPageSelected ? '取消选中本页' : '全选本页'}</button>
      {selected.size > 0 && <button type="button" className="ent-btn sm danger" disabled={changingListDisabled} onClick={() => { setError(''); setPendingBulkDelete(true); window.dispatchEvent(new Event(hidePrivacyAliases)) }}>
        <Trash2 size={15} aria-hidden /> 批量删除（{selected.size}）
      </button>}
      <select className="ent-account-input" aria-label="按敏感类型筛选" value={category} disabled={changingListDisabled} onChange={e => { setCategory(e.target.value); setPage(1) }}>
        <option value="">全部类型</option>{categories.map(value => <option key={value}>{value}</option>)}
      </select>
      <div className="ent-privacy-manager-search">
        <Search size={16} aria-hidden />
        <input ref={search} className="ent-account-input" type="search" aria-label="搜索类型或替代值" placeholder="搜索类型或替代值" value={query}
          disabled={pendingDelete !== undefined} onChange={e => { setQuery(e.target.value); setPage(1) }} />
      </div>
      <button type="button" className="ent-btn sm" disabled={changingListDisabled} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15} aria-hidden /> 刷新</button>
    </div>}
    <div ref={list} className="ent-privacy-manager-scroll" role="region" aria-label="敏感数据列表" tabIndex={0} aria-busy={loading}>
      {error && <p className="ent-profile-error" role="alert">{error}</p>}
      {!available ? <p role="status">系统安全存储不可用，无法保存或查看原值；脱敏仍然有效。</p>
        : loading ? <p role="status">正在读取敏感映射…</p>
        : !filtered.total ? !error && <p role="status">{mappings.length ? '没有符合条件的映射。' : '当前账号暂无敏感映射。'}</p>
        : <><label className="ent-privacy-select-page"><input type="checkbox" aria-label="全选当前页敏感映射"
          checked={allPageSelected} disabled={changingListDisabled} onChange={togglePage} /> 全选当前页</label>
        <ul className="ent-privacy-mappings">{filtered.rows.map(row => <li key={row.alias}>
          <div className="ent-privacy-mapping-value">
            <input type="checkbox" aria-label={`选择映射：${row.alias}`} checked={selected.has(row.alias)} disabled={changingListDisabled}
              onChange={() => toggleSelected(row.alias)} />
            <strong>{row.category}</strong>
            <PrivacyAlias alias={row.alias} showPair />
          </div>
          <div className="ent-privacy-mapping-actions">
            <button type="button" className="ent-btn sm danger" aria-label={`删除映射：${row.alias}`}
              aria-expanded={pendingDelete === row.alias} disabled={busy || (pendingDelete !== undefined && pendingDelete !== row.alias)}
              onClick={e => { deleteTrigger.current = e.currentTarget; setError(''); setPendingDelete(row.alias); window.dispatchEvent(new Event(hidePrivacyAliases)) }}>
              <Trash2 size={15} aria-hidden /> 删除
            </button>
          </div>
          {pendingDelete === row.alias && <div className="ent-privacy-delete-confirm" role="group" aria-label="确认删除敏感映射">
            <p>删除后，这条映射及其历史替代值均无法查看原值。聊天记录和出站脱敏不受影响。此操作无法撤销。</p>
            <button ref={cancelDelete} type="button" className="ent-btn sm" disabled={saving} onClick={cancelRemoval}>取消</button>
            <button type="button" className="ent-btn sm danger" disabled={saving} onClick={() => void remove(row.alias)}>{saving ? '正在删除…' : '确认删除'}</button>
          </div>}
        </li>)}</ul></>}
    </div>
    {pendingBulkDelete && <div className="ent-privacy-delete-confirm" role="group" aria-label="确认批量删除敏感映射">
      <p>确定删除选中的 {selected.size} 条敏感映射及其历史替代值吗？删除后无法查看原值，此操作无法撤销。</p>
      <button type="button" className="ent-btn sm" disabled={saving} onClick={() => setPendingBulkDelete(false)}>取消</button>
      <button type="button" className="ent-btn sm danger" disabled={saving} onClick={() => void bulkRemove()}>{saving ? '正在删除…' : `确认删除 ${selected.size} 条`}</button>
    </div>}
    {available && <footer className="ent-privacy-manager-footer">
      <span role="status">共 {filtered.total} 条</span>
      <label>每页 <select value={pageSize} disabled={changingListDisabled} onChange={e => { setPageSize(Number(e.target.value)); setPage(1) }}>
        {pageSizes.map(size => <option key={size}>{size}</option>)}
      </select> 条</label>
      <nav aria-label="敏感数据分页">
        <button type="button" className="ent-btn sm" aria-label="上一页" disabled={changingListDisabled || filtered.current <= 1} onClick={() => setPage(filtered.current - 1)}><ChevronLeft size={16} aria-hidden /></button>
        <span>第 {filtered.current} / {filtered.pages} 页</span>
        <button type="button" className="ent-btn sm" aria-label="下一页" disabled={changingListDisabled || filtered.current >= filtered.pages} onClick={() => setPage(filtered.current + 1)}><ChevronRight size={16} aria-hidden /></button>
      </nav>
    </footer>}
  </Dialog.Content>
}

const privacyTypeDetails: Record<ClientPrivacyType, readonly [string, string]> = {
  person: ['姓名', '联系人、收件人等个人姓名'],
  phone: ['手机号', '个人联系或收件号码'],
  identity: ['身份证号', '居民身份证号码'],
  email: ['邮箱', '个人或联系邮箱'],
  address: ['详细住址', '街道、门牌和房号，保留可识别的行政区'],
  bank: ['金融账号', '个人银行卡和银行账号'],
  account: ['个人账号', '个人登录账号或用户名'],
  credential: ['密钥与令牌', '密码、API 密钥和访问令牌'],
  ip_address: ['个人 IP', '个人设备的 IP 地址'],
  url: ['私人链接', '私人分享或个人资料链接'],
  private_date: ['个人日期时间', '出生日期、个人预约时间等'],
}
const privacyGroups: readonly { title: string; types: readonly ClientPrivacyType[] }[] = [
  { title: '身份与联系', types: ['person', 'phone', 'identity', 'email', 'address'] },
  { title: '账号与凭证', types: ['bank', 'account', 'credential'] },
  { title: '其他个人信息', types: ['ip_address', 'url', 'private_date'] },
]

export function ClientPrivacySettings() {
  const [open, setOpen] = useState(false)
  const [scopeOpen, setScopeOpen] = useState(false)
  const [prefs, setPrefs] = useState<ClientPrivacyPreferences>()
  const [draft, setDraft] = useState<ClientPrivacyType[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const scopeTitle = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    let active = true
    void window.electronAPI.clientPrivacy({ type: 'get' }).then(result => {
      if (!result.success || !result.data?.preferences) throw Error()
      if (active) { setPrefs(result.data.preferences); setDraft(result.data.preferences.types) }
    }).catch(() => { if (active) setError('无法读取本机隐私设置。') })
    return () => { active = false }
  }, [])

  const save = async (command: Extract<ClientPrivacyCommand, { type: 'set' | 'ner' | 'scope' }>) => {
    setBusy(true)
    setError('')
    try {
      const result = await window.electronAPI.clientPrivacy(command)
      if (!result.success || !result.data?.preferences) throw Error()
      setPrefs(result.data.preferences)
      if (command.type === 'scope') { setDraft(result.data.preferences.types); setScopeOpen(false) }
    } catch { setError('无法保存本机隐私设置，请重试。') }
    finally { setBusy(false) }
  }
  const changed = !!prefs && CLIENT_PRIVACY_TYPES.some(type => draft.includes(type) !== prefs.types.includes(type))
  const updateDraft = (types: ClientPrivacyType[]) => { setDraft(types); setError('') }
  const changeScopeOpen = (next: boolean) => {
    if (busy || !prefs) return
    setDraft(prefs.types)
    setError('')
    setScopeOpen(next)
  }
  return <div className="ent-privacy-settings">
    <div className="ent-privacy-setting-row">
      <label><input type="checkbox" role="switch" checked={prefs?.enabled ?? false} disabled={!prefs || busy}
        onChange={e => void save({ type: 'set', enabled: e.target.checked })} /> 隐私保护</label>
      <small>控制对话、发给模型的工具结果和知识库脱敏预览中的敏感信息替换。</small>
    </div>
    <div className="ent-privacy-setting-row" data-privacy-disabled={!prefs?.enabled || undefined}>
      <label><input type="checkbox" role="switch" checked={!!prefs?.enabled && prefs.nerEnabled} disabled={!prefs?.enabled || busy}
        onChange={e => void save({ type: 'ner', nerEnabled: e.target.checked })} /> 本机智能识别（NER）</label>
      <small>{prefs?.enabled ? '和规则一起识别已选类型；关闭 NER 后只使用规则。' : '开启隐私保护后可设置。'}</small>
    </div>
    {prefs?.enabled && prefs.nerEnabled && (prefs.nerStatus === 'missing' || prefs.nerStatus === 'failed') &&
      <p role="status" className="ent-privacy-scope-note">本机智能识别不可用。对话仍使用规则；知识库脱敏预览会提示失败，不会自动上传。</p>}
    <div className="ent-privacy-settings-entries">
      <Dialog.Root open={scopeOpen} onOpenChange={changeScopeOpen}>
        <Dialog.Trigger className="ent-btn" disabled={!prefs || (busy && !scopeOpen)}>
          脱敏范围{prefs && <span className="ent-privacy-entry-count">{prefs.types.length} / {CLIENT_PRIVACY_TYPES.length} 类</span>}
          <ChevronRight size={16} aria-hidden />
        </Dialog.Trigger>
        {scopeOpen && prefs && <Dialog.Portal>
          <Dialog.Overlay className="ent-privacy-manager-overlay" />
          <Dialog.Content className="ent-privacy-manager ent-privacy-scope-dialog" aria-busy={busy}
            onOpenAutoFocus={event => { event.preventDefault(); scopeTitle.current?.focus() }}
            onPointerDownOutside={event => event.preventDefault()}
            onEscapeKeyDown={event => { if (busy) event.preventDefault() }}>
            <header className="ent-privacy-manager-head">
              <Dialog.Close className="ent-btn sm" aria-label="返回隐私保护" disabled={busy}><ArrowLeft size={17} aria-hidden /></Dialog.Close>
              <Dialog.Title ref={scopeTitle} tabIndex={-1}>脱敏范围</Dialog.Title>
              <Dialog.Close className="ent-btn sm" aria-label="关闭脱敏范围" disabled={busy}><X size={17} aria-hidden /></Dialog.Close>
            </header>
            <Dialog.Description className="ent-privacy-manager-description">对话、发给模型的工具结果和知识库脱敏预览共用此设置。仅固定状态回执可跳过工具结果脱敏。</Dialog.Description>
            <div className="ent-privacy-manager-scroll ent-privacy-scope" role="region" aria-label="可选脱敏类型" tabIndex={0}>
              {privacyGroups.map(group => <fieldset className="ent-privacy-type-group" key={group.title} disabled={busy}>
                <legend>{group.title}</legend>
                <div className="ent-privacy-type-grid">{group.types.map(type => <label key={type}>
                  <input type="checkbox" checked={draft.includes(type)} onChange={event => updateDraft(event.target.checked
                    ? [...draft, type] : draft.filter(item => item !== type))} />
                  <span><strong>{privacyTypeDetails[type][0]}</strong><small>{privacyTypeDetails[type][1]}</small></span>
                </label>)}</div>
              </fieldset>)}
              <p className="ent-privacy-scope-note">{!draft.length ? '未选择任何类型。保存后不会自动替换敏感信息。' : '未选的类型不会自动替换。设置仅影响后续处理，不改动历史对话或已上传文档。'}</p>
            </div>
            {error && <p className="ent-profile-error ent-privacy-scope-error" role="alert">{error}</p>}
            <footer className="ent-privacy-manager-footer ent-privacy-scope-actions">
              <span role="status">已选 {draft.length} / {CLIENT_PRIVACY_TYPES.length} 类{changed ? ' · 未保存' : ''}</span>
              <button type="button" className="ent-btn" disabled={busy} onClick={() => updateDraft([...DEFAULT_CLIENT_PRIVACY_TYPES])}>恢复默认</button>
              <Dialog.Close className="ent-btn" disabled={busy}>取消</Dialog.Close>
              <button type="button" className="ent-btn primary" disabled={busy || !changed}
                onClick={() => void save({ type: 'scope', types: draft })}>{busy ? '正在保存…' : '保存范围'}</button>
            </footer>
          </Dialog.Content>
        </Dialog.Portal>}
      </Dialog.Root>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Trigger className="ent-btn" disabled={!prefs}>敏感数据管理 <ChevronRight size={16} aria-hidden /></Dialog.Trigger>
        {open && <Dialog.Portal>
          <Dialog.Overlay className="ent-privacy-manager-overlay" />
          <PrivacyMappingsPanel available={prefs?.mappingAvailable === true} />
        </Dialog.Portal>}
      </Dialog.Root>
    </div>
    {error && !scopeOpen && <p className="ent-profile-error" role="alert">{error}</p>}
  </div>
}
