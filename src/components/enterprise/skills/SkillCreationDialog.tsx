import * as Dialog from '@radix-ui/react-dialog'
import { ArrowLeft, FileText, Folder, Plus, Upload } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { SkillCreationCommand, SkillCreationData, SkillDraftSummary, SkillDraftView } from '../../../shared/skill-creation'
import { isSubmitEnter } from '../../../shared/composer-shortcut'
import { resolveTaskModel } from '../../../shared/model-preferences'
import { useModelPreference } from '../../workspace/model-preference-scope'
import { FileMentionEditor } from '../attachments/FileMentionEditor'
import { FileMentionPicker } from '../attachments/FileMentionPicker'
import { useTextReferenceComposer } from '../attachments/use-text-reference-composer'
import { ModelSelector } from '../ModelSelector'

const execute = (input: SkillCreationCommand) => window.electronAPI.skillCreation(input)
async function request(input: SkillCreationCommand): Promise<SkillCreationData> {
  const result = await execute(input)
  if (!result.success) throw new Error(result.error.message)
  return result.data
}

export function SkillCreationDialog({ models, onClose, onUpload, onSaved }: {
  models: readonly string[]; onClose(): void; onUpload(): void; onSaved(): void
}) {
  const previous = useRef(document.activeElement)
  const returnTo = useRef<HTMLHeadingElement>(null)
  const [ai, setAi] = useState(false)
  const [drafts, setDrafts] = useState<SkillDraftSummary[]>()
  const [draft, setDraft] = useState<SkillDraftView>()
  const [loading, setLoading] = useState(false)
  const [locked, setLocked] = useState(false)
  const [error, setError] = useState('')
  const newDraft = useRef<HTMLButtonElement>(null)
  const activity = useRef(false)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  useEffect(() => {
    if (ai && !draft && !loading) newDraft.current?.focus()
  }, [ai, draft, loading])

  const load = async (input: SkillCreationCommand) => {
    if (activity.current) return
    activity.current = true
    setLoading(true)
    setError('')
    try {
      const data = await request(input)
      if (!alive.current) return
      if (data.kind === 'list') { setDrafts(data.drafts); setDraft(undefined) }
      if (data.kind === 'draft') setDraft(data.draft)
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : '无法读取技能草稿。')
    } finally {
      activity.current = false
      if (alive.current) setLoading(false)
    }
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !locked && !loading) onClose() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="skill-dialog-overlay" />
      <Dialog.Content className={draft ? 'skill-save-dialog standalone-dialog skill-creation-dialog' : 'skill-save-dialog standalone-dialog'}
        onPointerDownOutside={event => event.preventDefault()}
        onOpenAutoFocus={event => { event.preventDefault(); returnTo.current?.focus() }}
        onCloseAutoFocus={event => {
          if (previous.current instanceof HTMLElement && previous.current.isConnected) { event.preventDefault(); previous.current.focus() }
        }}>
        <Dialog.Title ref={returnTo} tabIndex={-1}>{ai ? 'AI 创建 Skill' : '新建 Skill'}</Dialog.Title>
        <Dialog.Description>{draft ? '生成的文件保存在本机草稿中。保存后还需提交，才能在对话里使用。'
          : ai ? '开始一份新草稿，或继续之前的创作。' : '选择让 AI 帮你创建，或上传已经准备好的技能包。'}</Dialog.Description>
        {error && <p className="skill-error" role="alert">{error}</p>}
        {!ai ? <div className="skill-creation-actions">
          <button type="button" className="ent-btn primary" onClick={() => { setAi(true); void load({ action: 'list' }) }}>AI 创建</button>
          <button type="button" className="ent-btn" onClick={onUpload}><Upload size={15} aria-hidden />上传已有技能</button>
        </div> : draft ? <DraftEditor key={draft.id} draft={draft} models={models} onDraft={setDraft} onBusy={setLocked}
          onBack={() => void load({ action: 'list' })} onSaved={onSaved} />
          : <>
            {loading && <p role="status">正在读取本地草稿…</p>}
            <div className="skill-creation-actions">
              <button ref={newDraft} type="button" className="ent-btn primary" disabled={loading} onClick={() => void load({ action: 'new' })}>
                <Plus size={15} aria-hidden />新建草稿
              </button>
              {error && <button type="button" className="ent-btn" disabled={loading} onClick={() => void load({ action: 'list' })}>重新读取草稿</button>}
            </div>
            {Boolean(drafts?.length) && <ul className="skill-creation-drafts" aria-label="本地技能草稿">
              {drafts?.map(item => <li key={item.id}>
                <button type="button" className="ent-btn" disabled={loading} onClick={() => void load({ action: 'open', draftId: item.id })}>
                  {item.fields?.name ?? '未命名草稿'} · {new Date(item.updatedAt).toLocaleString()}
                  {item.pending ? ' · 待确认上传' : item.saved ? ` · 已上传 v${item.saved.revision}` : ''}
                  {item.verification ? ` · 验证${item.verification.status === 'passed' ? '通过' : item.verification.status === 'failed' ? '未通过' : '暂不可用'}` : ''}
                </button>
              </li>)}
            </ul>}
          </>}
        <footer className="feedback-actions"><Dialog.Close type="button" className="ent-btn" disabled={loading || locked}>关闭</Dialog.Close></footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

function DraftEditor({ draft, models, onDraft, onBusy, onBack, onSaved }: {
  draft: SkillDraftView; models: readonly string[]; onDraft(value: SkillDraftView): void
  onBusy(value: boolean): void; onBack(): void; onSaved(): void
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  const history = useRef<HTMLDivElement>(null)
  const [selected, setSelected] = useState('SKILL.md')
  const [model, setModel] = useState('')
  const [prompt, setPrompt] = useState('')
  const [phase, setPhase] = useState<'generate' | 'save'>()
  const [workingPrompt, setWorkingPrompt] = useState('')
  const [error, setError] = useState('')
  const [stopping, setStopping] = useState(false)
  const [waitSeconds, setWaitSeconds] = useState(0)
  const active = useRef<{ operationId?: string }>()
  const mounted = useRef(true)
  const { defaultModelId } = useModelPreference()
  const modelId = resolveTaskModel(models, defaultModelId, model)
  const references = useTextReferenceComposer({ input, value: prompt, update: setPrompt, bindingKey: draft.id, disabled: Boolean(phase || draft.pending) })
  const { mention } = references
  const visible = draft.files.find(file => file.path === selected) ?? draft.files.find(file => file.path === 'SKILL.md') ?? draft.files[0]
  const saved = draft.saved?.draftRevision === draft.revision && !draft.pending
  const canSave = !phase && !saved && Boolean(draft.fields && draft.files.some(file => file.kind === 'file' && file.path === 'SKILL.md'))
  const canSend = !phase && !draft.pending && !references.blocked && Boolean(modelId && mention.submissionText.trim())
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const operationId = active.current?.operationId
      if (operationId) void execute({ action: 'cancel', draftId: draft.id, operationId }).catch(() => {})
    }
  }, [draft.id])
  useEffect(() => { input.current?.focus() }, [])
  useEffect(() => { if (history.current) history.current.scrollTop = history.current.scrollHeight }, [draft.messages, workingPrompt])

  const run = async (action: 'generate' | 'save') => {
    if (active.current || (action === 'generate' ? !canSend : !canSave)) return
    const operationId = action === 'generate' ? crypto.randomUUID() : undefined
    active.current = { operationId }
    setPhase(action); onBusy(true); setError('')
    const text = mention.submissionText.trim()
    if (action === 'generate') setWorkingPrompt(text)
    const timer = window.setInterval(() => {
      void execute({ action: 'progress', draftId: draft.id }).then(result => {
        if (mounted.current && active.current && result.success && result.data.kind === 'progress') {
          setWaitSeconds(Math.max(0, Math.ceil(((result.data.retryAt ?? 0) - Date.now()) / 1000)))
        }
      }).catch(() => {})
    }, 500)
    try {
      const result = await request(operationId ? { action: 'generate', draftId: draft.id, revision: draft.revision,
        operationId, prompt: text, modelId, focusFile: visible?.kind === 'file' ? visible.path : undefined, referenceFiles: references.referenceFiles }
        : { action: 'save', draftId: draft.id, revision: draft.revision })
      if (!mounted.current || result.kind !== 'draft') return
      onDraft(result.draft)
      if (operationId) setPrompt('')
      else onSaved()
    } catch (cause) {
      if (!mounted.current) return
      setError(cause instanceof Error ? cause.message : '操作失败，请重试。')
      if (action === 'save') {
        const latest = await execute({ action: 'open', draftId: draft.id }).catch(() => undefined)
        if (mounted.current && latest?.success && latest.data.kind === 'draft') onDraft(latest.data.draft)
      }
    } finally {
      window.clearInterval(timer)
      active.current = undefined
      if (mounted.current) {
        setPhase(undefined); setWorkingPrompt(''); setStopping(false); setWaitSeconds(0); onBusy(false)
        if (action === 'generate') window.requestAnimationFrame(() => input.current?.focus())
      }
    }
  }
  const stop = async () => {
    const operationId = active.current?.operationId
    if (!operationId || stopping) return
    setStopping(true)
    try { await request({ action: 'cancel', draftId: draft.id, operationId }) }
    catch (cause) { setError(cause instanceof Error ? cause.message : '暂时无法停止。'); setStopping(false) }
  }

  return <>
    <button type="button" className="ent-btn sm" disabled={Boolean(phase)} onClick={onBack}><ArrowLeft size={14} aria-hidden />本地草稿</button>
    <div className="skill-creation-grid">
      <section className="skill-creation-chat" aria-label="创建对话">
        <div className="skill-creation-history" ref={history} role="log" aria-label="创建对话记录" tabIndex={0}>
          {!draft.messages.length && !workingPrompt && <p>描述你想创建的技能。例如：根据销售表生成一份包含退款率的日报。</p>}
          {draft.messages.map((message, index) => <article key={index}><strong>{message.role === 'user' ? '你' : 'AI'}</strong><p>{message.text}</p></article>)}
          {workingPrompt && <article><strong>你</strong><p>{workingPrompt}</p><span role="status">正在生成…</span></article>}
        </div>
        <form onSubmit={event => { event.preventDefault(); void run('generate') }}>
          <FileMentionEditor className="ent-input feedback-field" mention={mention} ref={input} {...mention.editorAria}
            aria-label="技能创建要求" placeholder="描述技能需求，或让 AI 修改草稿…" value={prompt} rows={3} maxLength={8_000}
            disabled={Boolean(phase || draft.pending)} onChange={event => mention.change(event.currentTarget, (event.nativeEvent as InputEvent).inputType)}
            onCompositionStart={mention.compositionStart} onCompositionEnd={event => mention.compositionEnd(event.currentTarget)} onKeyDown={event => {
              mention.keyDown(event)
              if (!event.defaultPrevented && isSubmitEnter(event, event.nativeEvent.isComposing)) { event.preventDefault(); void run('generate') }
            }} />
          {mention.attachments.map(item => <button type="button" className="ent-btn sm" key={item.attachmentId} disabled={Boolean(phase)}
            onClick={() => void references.removeAttachment(item.attachmentId)} aria-label={`移除资料 ${item.displayName}`}>{item.displayName} ×</button>)}
          {references.error && <p className="skill-error" role="alert">{references.error}</p>}
          <div className="skill-creation-actions">
            <button type="button" className="ent-btn" disabled={Boolean(phase || draft.pending || mention.disabled)} onClick={() => void references.selectReference()}>添加参考资料</button>
            <FileMentionPicker mention={mention} />
            <ModelSelector portalWithinControl models={[...models]} value={modelId} title={modelId || '选择模型'} allowEmpty={false} disabled={Boolean(phase || !models.length)} onChange={setModel} />
            {phase === 'generate' ? <button type="button" className="ent-btn" disabled={stopping} onClick={() => void stop()}>{stopping ? '正在停止…' : '停止生成'}</button>
              : <button type="submit" className="ent-btn primary" disabled={!canSend}>发送</button>}
          </div>
          {!modelId && <p className="skill-error" role="status">当前硅基伙伴未授权可用模型。</p>}
        </form>
      </section>
      <section className="skill-creation-preview" aria-label="技能文件预览">
        <strong>{draft.fields?.name ?? '技能草稿'}</strong>
        {draft.fields?.description && <p>{draft.fields.description}</p>}
        {!draft.files.length ? <p>生成后可在这里查看技能文件。</p> : <>
          <div className="skill-creation-files" aria-label="草稿文件">
            {draft.files.map(file => <button type="button" className="ent-btn sm" aria-pressed={visible?.path === file.path} key={file.path}
              onClick={() => setSelected(file.path)}>{file.kind === 'file' ? <FileText size={14} aria-hidden /> : <Folder size={14} aria-hidden />}{file.path}</button>)}
          </div>
          {visible?.kind === 'file' && <pre tabIndex={0} aria-label={visible.path}>{visible.content}</pre>}
        </>}
      </section>
    </div>
    {error && <p className="skill-error" role="alert">{error}</p>}
    {waitSeconds > 0 && <p role="status">{phase === 'generate' ? '模型' : '平台'}请求较多，约 {waitSeconds} 秒后重试{phase === 'generate' ? '本轮生成' : '原上传'}。</p>}
    {draft.pending && !phase && <p role="status">上次上传结果尚未确认。请重试原上传后再继续修改。</p>}
    {draft.verification && draft.verification.draftRevision === draft.revision && <section className="skill-verification" aria-label="技能自动验证结果">
      <strong>自动验证：{draft.verification.status === 'passed' ? '通过' : draft.verification.status === 'failed' ? '未通过' : '暂不可用'}</strong>
      <p>{draft.verification.summary}</p>
      {draft.verification.findings.length > 0 && <ul>{draft.verification.findings.map((finding, index) => <li key={index}>{finding}</li>)}</ul>}
    </section>}
    {saved && <p className="skill-caption">已上传 v{draft.saved?.revision} · 到「我创建的」查看提交状态</p>}
    <div className="skill-creation-actions">
      <button type="button" className="ent-btn primary" disabled={!canSave} onClick={() => void run('save')}>{phase === 'save' ? '正在保存…' : draft.pending ? '重试原上传' : draft.saved ? '保存新版' : '保存到技能库'}</button>
    </div>
  </>
}
