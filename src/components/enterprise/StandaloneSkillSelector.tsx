import * as Dialog from '@radix-ui/react-dialog'
import { Blocks, Check, Search, Sparkles, X } from 'lucide-react'
import { useContext, useEffect, useRef, useState } from 'react'
import type { StandaloneSkillItem, StandaloneSkillList } from '../../shared/standalone-skill'
import { recordStandaloneSkills, useKnownStandaloneSkills } from '../../features/enterprise/slash-catalog'
import { MediaPreferenceScopeContext } from '../workspace/media-preference-scope'
import '../../styles/skills.css'
import '../../styles/skill-detail.css'
import '../../styles/knowledge-selector.css'

export function StandaloneSkillSelector({ value = [], onChange, disabled, scopeKey }: {
  value?: readonly string[]
  onChange: (ids: string[]) => void
  disabled?: boolean
  scopeKey?: string
}) {
  const mediaScope = useContext(MediaPreferenceScopeContext)
  const resolvedScope = scopeKey ?? (mediaScope ? `${mediaScope.enterpriseId}:${mediaScope.memberId}` : undefined)
  const sharedKnown = useKnownStandaloneSkills(resolvedScope)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [page, setPage] = useState(1)
  const [attempt, setAttempt] = useState(0)
  const [list, setList] = useState<StandaloneSkillList>()
  const [known, setKnown] = useState<Record<string, StandaloneSkillItem>>({})
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [waiting, setWaiting] = useState<{ message?: string; seconds: number }>()
  const search = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setOpen(false)
    setKnown({})
  }, [resolvedScope])

  useEffect(() => {
    if (!open || disabled) return
    const api = window.electronAPI
    if (typeof api?.standaloneSkill !== 'function') {
      setLoading(false)
      setError('当前环境暂不支持读取可用 Skill。')
      return
    }
    const operationId = crypto.randomUUID()
    let active = true
    let finished = false
    setLoading(true)
    setList(undefined)
    setWaiting(undefined)
    setError('')
    const poll = window.setInterval(() => {
      void api.standaloneSkill({ action: 'progress', operationId }).then(result => {
        if (active && !finished && result.success && result.data.kind === 'progress' && result.data.retryAt) {
          setWaiting({ message: result.data.diagnostic?.message, seconds: Math.max(0, Math.ceil((result.data.retryAt - Date.now()) / 1000)) })
        }
      }).catch(() => undefined)
    }, 500)
    void (async () => api.standaloneSkill({ action: 'list', collection: 'available', operationId, page, q: filter }))().then(result => {
      if (!active) return
      if (!result.success) { setError(result.error.message); return }
      if (result.data.kind !== 'list') { setError('SEP 未返回可用 Skill 列表。'); return }
      const data = result.data.data
      setList(data)
      recordStandaloneSkills(resolvedScope, data.items)
      setKnown(previous => ({ ...previous, ...Object.fromEntries(data.items.map(item => [item.id, item])) }))
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : '无法读取可用 Skill。')
    }).finally(() => {
      finished = true
      window.clearInterval(poll)
      if (active) { setLoading(false); setWaiting(undefined) }
    })
    return () => {
      active = false
      window.clearInterval(poll)
      if (!finished) void api.standaloneSkill({ action: 'cancel', operationId }).catch(() => undefined)
    }
  }, [open, disabled, filter, page, attempt, resolvedScope])

  const toggle = (id: string) => {
    if (value.includes(id)) onChange(value.filter(item => item !== id))
    else onChange([...value, id])
  }
  const skillName = (id: string) => known[id]?.name ?? sharedKnown.get(id)?.name ?? id
  const items = list?.items.filter(item => item.canUse && item.usableRevision !== null) ?? []
  return <Dialog.Root open={open && !disabled} onOpenChange={next => {
    if (next) { setQuery(''); setFilter(''); setPage(1); setList(undefined); setError(''); setWaiting(undefined); setLoading(true) }
    setOpen(next)
  }}>
    <Dialog.Trigger type="button" className={`ent-tool-button${value.length ? ' is-active' : ''}`} disabled={disabled} title="选择 Skill（也可在输入框键入 / 快捷调用）">
      <Blocks size={15} aria-hidden /><span>Skill{value.length ? ` · ${value.length}` : ''}</span>
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className="skill-dialog-overlay" />
      <Dialog.Content className="skill-save-dialog standalone-dialog standalone-picker"
        onOpenAutoFocus={event => { event.preventDefault(); search.current?.focus() }}>
        <Dialog.Close asChild>
          <button type="button" className="feedback-corner-close" aria-label="关闭" title="关闭"><X size={16} aria-hidden /></button>
        </Dialog.Close>
        <Dialog.Title>添加 Skill</Dialog.Title>
        <Dialog.Description className="standalone-picker-hint">从可用 Skill 中选择本轮需要启用的能力，也可在输入框键入 / 快捷搜索与置顶。</Dialog.Description>
        <form className="standalone-picker-search" onSubmit={event => {
          event.preventDefault(); event.stopPropagation(); setPage(1); setFilter(query.trim()); setAttempt(current => current + 1)
        }}>
          <label className="feedback-field"><span className="feedback-sr-only">搜索 Skill</span>
            <input ref={search} className="ent-input" maxLength={200} value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索 Skill 名称或说明…" />
          </label>
          <button type="submit" className="ent-btn" aria-label="搜索"><Search size={16} /></button>
        </form>
        {value.length > 0 && <div className="standalone-picker-selected" aria-label="已选 Skill">{value.map(id => {
          const name = skillName(id)
          return <button type="button" className="standalone-picker-chip" key={id} onClick={() => toggle(id)} aria-label={`移除 ${name}`}>
            <Sparkles size={12} aria-hidden /><span>{name}</span><X size={13} aria-hidden />
          </button>
        })}</div>}
        <div className="standalone-picker-results">
          {loading && <div className="standalone-picker-status" role="status">{waiting ? <>{waiting.message ? `${waiting.message} ` : ''}{waiting.seconds > 0 ? `等待 ${waiting.seconds} 秒后重试。` : '正在重试…'}</> : '正在加载…'}</div>}
          {error && <div className="standalone-picker-error" role="alert">{error} <button type="button" className="ent-btn sm" onClick={() => setAttempt(current => current + 1)}>重试</button></div>}
          {list && !items.length && <p className="standalone-picker-status">暂无可使用的 Skill</p>}
          {items.map(item => <button type="button" className="ent-btn standalone-picker-item" key={item.id} aria-pressed={value.includes(item.id)} onClick={() => toggle(item.id)}>
            <span className="standalone-picker-item-copy"><strong>{item.name}</strong>{item.description && <small>{item.description}</small>}</span>
            {value.includes(item.id) && <Check size={16} aria-hidden />}
          </button>)}
        </div>
        {list && (page > 1 || page * list.limit < list.total) && <div className="standalone-actions">
          <button type="button" className="ent-btn sm" disabled={page <= 1} onClick={() => setPage(current => current - 1)}>上一页</button>
          <span>第 {page} 页</span>
          <button type="button" className="ent-btn sm" disabled={page * list.limit >= list.total} onClick={() => setPage(current => current + 1)}>下一页</button>
        </div>}
        <footer className="feedback-actions">
          <span className="standalone-picker-count">已选 {value.length} 个</span>
          <Dialog.Close type="button" className="feedback-primary">完成</Dialog.Close>
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
