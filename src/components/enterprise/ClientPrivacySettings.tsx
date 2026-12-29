import { useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowLeft, ChevronLeft, ChevronRight, LoaderCircle, Lock, LockOpen, RefreshCw, Search, ShieldCheck, Trash2, X } from 'lucide-react'
import { CLIENT_PRIVACY_COLUMN_THRESHOLDS, CLIENT_PRIVACY_TYPES, DEFAULT_CLIENT_PRIVACY_COLUMN_THRESHOLD, DEFAULT_CLIENT_PRIVACY_TYPES, type ClientPrivacyCommand, type ClientPrivacyMapping, type ClientPrivacyPreferences, type ClientPrivacyType } from '../../shared/ipc'
import { useFeedback } from '../feedback/FeedbackProvider'

const hidePrivacyAliases = 'csep:hide-privacy-aliases'

export function PrivacyAlias({ alias }: { alias: string }) {
  const [previewId, setPreviewId] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const generation = useRef(0)
  useEffect(() => {
    const hide = () => { generation.current++; setPreviewId(undefined); setError(''); setBusy(false) }
    const onVisibility = () => { if (document.hidden) hide() }
    window.addEventListener(hidePrivacyAliases, hide)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      generation.current++
      window.removeEventListener(hidePrivacyAliases, hide)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])
  useEffect(() => {
    if (!previewId) return
    const timer = window.setTimeout(() => setPreviewId(undefined), 30_000)
    return () => {
      window.clearTimeout(timer)
      void window.electronAPI.clientPrivacy({ type: 'close-preview', previewId }).catch(() => {})
    }
  }, [previewId])
  const toggle = async (button: HTMLButtonElement) => {
    if (busy) return
    setError('')
    if (previewId) { setPreviewId(undefined); return }
    window.dispatchEvent(new Event(hidePrivacyAliases))
    const version = ++generation.current
    setBusy(true)
    try {
      const theme = getComputedStyle(button).colorScheme === 'dark' ? 'dark' : 'light'
      const result = await window.electronAPI.clientPrivacy({ type: 'reveal', alias, theme })
      const id = result.data?.previewId
      if (version !== generation.current) {
        if (id) void window.electronAPI.clientPrivacy({ type: 'close-preview', previewId: id }).catch(() => {})
        return
      }
      if (!result.success || !result.data) throw Error()
      if (result.data.revealStatus === 'missing') setError('本机没有这条原值记录（可能未保存、已删除或已不在保留范围内）')
      else if (result.data.revealStatus === 'storage-unavailable') setError('本机安全存储不可用，无法查看原值')
      else if (id) setPreviewId(id)
      else throw Error()
    } catch { if (version === generation.current) setError('暂时无法查看原值，请重试') }
    finally { if (version === generation.current) setBusy(false) }
  }
  const Icon = busy ? LoaderCircle : previewId ? LockOpen : Lock
  return <span className="ent-privacy-alias"><span className="ent-privacy-chip"><button type="button" className="ent-privacy-alias-button"
    aria-expanded={!!previewId} aria-busy={busy} aria-label={`${previewId ? '隐藏原值' : '查看原值'}：${alias}`} aria-disabled={busy || undefined}
    title={previewId ? '再次点击收起；按 Tab 可滚动查看完整原值' : undefined}
    onClick={event => void toggle(event.currentTarget)}><Icon size={14} aria-hidden="true" />
    <code aria-hidden={!!previewId} className={previewId ? 'ent-privacy-alias-placeholder' : undefined}>{alias}</code></button>
    {previewId && <iframe className="ent-privacy-inline-value" title="原值（聚焦后可滚动查看完整内容）" sandbox="" referrerPolicy="no-referrer" src={`sep-privacy-preview://local/${previewId}`} />}
    </span>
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
  const [confirming, setConfirming] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [error, setError] = useState('')
  const feedback = useFeedback()
  const list = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const filtered = privacyMappingPage(mappings, query, category, page, pageSize)
  const categories = [...new Set(mappings.map(row => row.category))].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const busy = loading || confirming
  const removalPending = useRef(false)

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
  const confirmRemoval = async (aliases: readonly string[], bulk: boolean, trigger: HTMLButtonElement) => {
    if (busy || removalPending.current || !aliases.length) return
    removalPending.current = true
    setConfirming(true)
    setError('')
    window.dispatchEvent(new Event(hidePrivacyAliases))
    const revision = feedback.getRevision()
    try {
      const removed = await feedback.confirm({
        title: bulk ? '批量删除敏感映射' : '删除敏感映射',
        message: `${bulk ? `将删除选中的 ${aliases.length} 条映射。` : '将删除这条映射。'}删除后，对应的历史替代值将无法查看原值。此操作不可撤销，不影响聊天记录和后续脱敏。`,
        actionLabel: '删除',
        busyLabel: '正在删除…',
        async onConfirm() {
          if (!content.current?.isConnected || feedback.getRevision() !== revision) return { success: false }
          try {
            const result = await window.electronAPI.clientPrivacy(bulk
              ? { type: 'delete-mappings', aliases: [...aliases] } : { type: 'delete-mapping', alias: aliases[0] })
            if (!result.success) return { success: false, message: result.error?.message || '无法删除敏感映射，请刷新后核对。' }
            if (content.current?.isConnected && feedback.getRevision() === revision) {
              window.dispatchEvent(new Event(hidePrivacyAliases))
              setMappings(previous => previous.filter(row => !aliases.includes(row.alias)))
              setSelected(previous => new Set([...previous].filter(alias => !aliases.includes(alias))))
            }
            return { success: true }
          } catch { return { success: false, message: '无法确认删除结果，请刷新后核对。' } }
        },
      })
      if (removed) setRefresh(value => value + 1)
    } finally {
      removalPending.current = false
      setConfirming(false)
      requestAnimationFrame(() => {
        if (feedback.getSnapshot()) return
        const target = trigger.isConnected && !trigger.disabled ? trigger : list.current
        target?.focus({ preventScroll: true })
      })
    }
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
  return <Dialog.Content ref={content} className="ent-privacy-manager" onEscapeKeyDown={event => {
    if (confirming) event.preventDefault()
  }} onInteractOutside={event => { if (confirming) event.preventDefault() }} onOpenAutoFocus={event => {
    event.preventDefault(); (search.current ?? content.current)?.focus()
  }} onKeyDown={event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault(); event.stopPropagation(); search.current?.focus()
    }
  }}>
    <header className="ent-privacy-manager-head">
      <Dialog.Close className="ent-btn sm" aria-label="返回隐私保护" disabled={confirming}><ArrowLeft size={17} aria-hidden /></Dialog.Close>
      <Dialog.Title><span className="ent-privacy-manager-mark"><ShieldCheck size={17} aria-hidden /></span>敏感数据管理</Dialog.Title>
      <Dialog.Close className="ent-btn sm" aria-label="关闭敏感数据管理" disabled={confirming}><X size={17} aria-hidden /></Dialog.Close>
    </header>
    <Dialog.Description className="ent-privacy-manager-description">管理当前账号在本机生成的敏感映射。点击替代值可在本机查看原值。</Dialog.Description>
    {available && <div className="ent-privacy-manager-toolbar">
      <button type="button" className="ent-btn sm" aria-label="全选当前页" disabled={busy || loading || !filtered.rows.length}
        onClick={togglePage}>{allPageSelected ? '取消选中本页' : '全选本页'}</button>
      {selected.size > 0 && <button type="button" className="ent-btn sm danger" aria-haspopup="dialog" disabled={busy}
        onClick={event => void confirmRemoval([...selected], true, event.currentTarget)}>
        <Trash2 size={15} aria-hidden /> 批量删除（{selected.size}）
      </button>}
      <select className="ent-account-input" aria-label="按敏感类型筛选" value={category} disabled={busy} onChange={e => { setCategory(e.target.value); setPage(1) }}>
        <option value="">全部类型</option>{categories.map(value => <option key={value}>{value}</option>)}
      </select>
      <div className="ent-privacy-manager-search">
        <Search size={16} aria-hidden />
        <input ref={search} className="ent-account-input" type="search" aria-label="搜索类型或替代值" placeholder="搜索类型或替代值" value={query}
          disabled={confirming} onChange={e => { setQuery(e.target.value); setPage(1) }} />
      </div>
      <button type="button" className="ent-btn sm" disabled={busy} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15} aria-hidden /> 刷新</button>
    </div>}
    <div ref={list} className="ent-privacy-manager-scroll" role="region" aria-label="敏感数据列表" tabIndex={0} aria-busy={loading}>
      {error && <p className="ent-profile-error" role="alert">{error}</p>}
      {!available ? <p role="status">系统安全存储不可用，无法保存或查看原值；脱敏仍然有效。</p>
        : loading ? <p role="status">正在读取敏感映射…</p>
        : !filtered.total ? !error && <p role="status">{mappings.length ? '没有符合条件的映射。' : '当前账号暂无敏感映射。'}</p>
        : <><label className="ent-privacy-select-page"><input type="checkbox" aria-label="全选当前页敏感映射"
          checked={allPageSelected} disabled={busy} onChange={togglePage} /> 全选当前页</label>
        <ul className="ent-privacy-mappings">{filtered.rows.map(row => <li key={row.alias}>
          <div className="ent-privacy-mapping-value">
            <input type="checkbox" aria-label={`选择映射：${row.alias}`} checked={selected.has(row.alias)} disabled={busy}
              onChange={() => toggleSelected(row.alias)} />
            <strong>{row.category}</strong>
            <PrivacyAlias alias={row.alias} />
          </div>
          <div className="ent-privacy-mapping-actions">
            <button type="button" className="ent-btn sm danger" aria-label={`删除映射：${row.alias}`}
              aria-haspopup="dialog" disabled={busy} onClick={event => void confirmRemoval([row.alias], false, event.currentTarget)}>
              <Trash2 size={15} aria-hidden /> 删除
            </button>
          </div>
        </li>)}</ul></>}
    </div>
    {available && <footer className="ent-privacy-manager-footer">
      <span role="status">共 {filtered.total} 条</span>
      <label>每页 <select value={pageSize} disabled={busy} onChange={e => { setPageSize(Number(e.target.value)); setPage(1) }}>
        {pageSizes.map(size => <option key={size}>{size}</option>)}
      </select> 条</label>
      <nav aria-label="敏感数据分页">
        <button type="button" className="ent-btn sm" aria-label="上一页" disabled={busy || filtered.current <= 1} onClick={() => setPage(filtered.current - 1)}><ChevronLeft size={16} aria-hidden /></button>
        <span>第 {filtered.current} / {filtered.pages} 页</span>
        <button type="button" className="ent-btn sm" aria-label="下一页" disabled={busy || filtered.current >= filtered.pages} onClick={() => setPage(filtered.current + 1)}><ChevronRight size={16} aria-hidden /></button>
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

  const save = async (command: Extract<ClientPrivacyCommand, { type: 'set' | 'ner' | 'scope' | 'column-threshold' }>) => {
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
    <div className="ent-privacy-setting-row" aria-busy={busy}>
      <label htmlFor="ent-privacy-column-threshold">表格列级补脱</label>
      <select id="ent-privacy-column-threshold" className="ent-account-input ent-privacy-column-choice"
        aria-describedby="ent-privacy-column-help" disabled={!prefs?.enabled || busy}
        value={prefs?.columnThreshold ?? DEFAULT_CLIENT_PRIVACY_COLUMN_THRESHOLD} onChange={event => {
          const threshold = CLIENT_PRIVACY_COLUMN_THRESHOLDS.find(value => String(value) === event.target.value)
          if (threshold !== undefined) void save({ type: 'column-threshold', columnThreshold: threshold })
        }}>
        <option value={0.35}>优先减少漏脱敏（35%，默认）</option>
        <option value={0.65}>优先减少误脱敏（65%）</option>
        <option value={1}>关闭列级脱敏</option>
      </select>
      <small id="ent-privacy-column-help" role="status">{busy ? '正在保存隐私设置…' : '达到所选比例且无明确类型冲突时，按同一类型处理该列。关闭后仍逐格识别。'}</small>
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
