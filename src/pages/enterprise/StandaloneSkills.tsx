import * as Dialog from '@radix-ui/react-dialog';
import { CircleHelp, Plus, RefreshCw, Search, Upload } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Empty } from '../../components/enterprise/atoms';
import { IconHint } from '../../components/enterprise/IconHint';
import '../../styles/icon-hint.css';
import '../../styles/skill-creation.css';
import { SkillCreationDialog } from '../../components/enterprise/skills/SkillCreationDialog';
import type { ApiDiagnostic } from '../../shared/api-diagnostic';
import type { StandalonePending, StandaloneSkillCommand, StandaloneSkillItem, StandaloneSkillList, StandaloneSkillResult } from '../../shared/standalone-skill';
import { standaloneDiagnosticDetails } from '../../shared/standalone-skill';

type Failure = Extract<StandaloneSkillResult, { success: false }>['error'];
type Progress = { retryAt?: number; diagnostic?: ApiDiagnostic };
type Editor = { target?: StandaloneSkillItem; name: string; description: string; file?: { id: string; name: string }; operationId?: string; rebased?: boolean };
type Collection = 'owned' | 'available';
const failureText = (cause: unknown): Failure => ({ message: cause instanceof Error ? cause.message : '无法连接客户端主进程。' });
const command = (input: StandaloneSkillCommand) => window.electronAPI.standaloneSkill(input);

function Diagnostic({ error }: { error?: Failure }) {
  if (!error) return null;
  const details = standaloneDiagnosticDetails(error.diagnostic);
  return <div className="ent-banner danger standalone-error" role="alert">
    <strong>{error.message}</strong>
    {details ? <span>{details}</span> : null}
  </div>;
}

function Versions({ item }: { item: StandaloneSkillItem }) {
  return <span className="skill-caption">已保存 v{item.currentRevision} · 已提交 {item.submittedRevision ? 'v' + item.submittedRevision : '—'} · 企业采纳 {item.adoptedRevision ? 'v' + item.adoptedRevision : '—'} · 当前可用 {item.canUse && item.usableRevision ? 'v' + item.usableRevision : '—'}{item.installedRevision ? ' · 本机 v' + item.installedRevision : ''}</span>;
}

function skillStatus(item: StandaloneSkillItem, collection: Collection) {
  const usable = item.canUse && item.usableRevision ? `v${item.usableRevision}` : null;
  const current = `v${item.currentRevision}`;
  const submitted = item.submittedRevision ? `v${item.submittedRevision}` : '';
  const stillUsable = usable ? `当前仍可使用 ${usable}。` : '';
  if (collection === 'owned' && item.currentRevision > (item.submittedRevision ?? 0)) {
    return { label: `${current} 待提交`, hint: `${current} 已保存。此版本提交后才可使用。${stillUsable}`, tone: 'waiting' };
  }
  if (collection === 'owned' && item.hasPendingAdoption && submitted) {
    return { label: `${submitted} 待采纳`, hint: `${submitted} 已提交，等待企业管理员采纳。${stillUsable}`, tone: 'waiting' };
  }
  if (usable) return { label: `${usable} 可使用`, hint: `当前账号可在对话和自动编排中选用 ${usable}。`, tone: 'ready' };
  if (collection === 'owned' && submitted) {
    return { label: `${submitted} 已提交`, hint: `${submitted} 已提交，当前账号暂无可用版本。`, tone: 'neutral' };
  }
  return { label: '暂不可用', hint: '当前账号没有可使用的版本。', tone: 'neutral' };
}

function SkillDialog({ title, description, children, onClose, locked }: { title: string; description?: string; children: ReactNode; onClose(): void; locked: boolean }) {
  const previous = useRef(document.activeElement);
  return <Dialog.Root open onOpenChange={open => { if (!open && !locked) onClose(); }}><Dialog.Portal>
    <Dialog.Overlay className="skill-dialog-overlay" />
    <Dialog.Content className="skill-save-dialog standalone-dialog" onPointerDownOutside={event => event.preventDefault()} onCloseAutoFocus={event => {
      if (previous.current instanceof HTMLElement && previous.current.isConnected) { event.preventDefault(); previous.current.focus(); }
    }}>
      <Dialog.Title>{title}</Dialog.Title>
      <Dialog.Description className={description ? undefined : 'feedback-sr-only'}>{description ?? title}</Dialog.Description>
      {children}
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>;
}

export function StandaloneSkills({ collection, models }: { collection: Collection; models: readonly string[] }) {
  const [creation, setCreation] = useState(false);
  const [list, setList] = useState<StandaloneSkillList>();
  const [pending, setPending] = useState<StandalonePending[]>([]);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState({ q: '', page: 1 });
  const [editor, setEditor] = useState<Editor>();
  const [detail, setDetail] = useState<StandaloneSkillItem>();
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [progress, setProgress] = useState<Progress>();
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<Failure>();
  const [refreshError, setRefreshError] = useState<Failure>();
  const [notice, setNotice] = useState('');
  const active = useRef<string | undefined>(undefined);
  const alive = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const id = active.current;
      active.current = undefined;
      if (id) void command({ action: 'cancel', operationId: id }).catch(() => {});
    };
  }, []);

  const execute = useCallback(async (input: Exclude<StandaloneSkillCommand, { action: 'pick' | 'pending' }>) => {
    if (active.current) return;
    const id = input.operationId;
    active.current = id; setBusy(id); setProgress(undefined);
    const timer = window.setInterval(() => {
      void command({ action: 'progress', operationId: id }).then(result => {
        if (active.current === id && result.success && result.data.kind === 'progress') {
          setProgress(result.data);
          setSeconds(Math.max(0, Math.ceil(((result.data.retryAt ?? 0) - Date.now()) / 1000)));
        }
      }).catch(() => {});
    }, 500);
    try {
      const result = await command(input);
      if (active.current === id) return result;
    } catch (cause) {
      if (active.current === id) return { success: false, error: failureText(cause) } as const;
    } finally {
      window.clearInterval(timer);
      if (active.current === id) { active.current = undefined; setBusy(undefined); setProgress(undefined); }
    }
  }, []);

  const refreshPending = useCallback(async () => {
    if (collection !== 'owned') return;
    try {
      const result = await command({ action: 'pending' });
      if (!alive.current) return;
      if (result.success && result.data.kind === 'pending') setPending(result.data.operations);
      else if (!result.success) setRefreshError(result.error);
    } catch (cause) { if (alive.current) setRefreshError(failureText(cause)); }
  }, [collection]);

  const refresh = useCallback(async () => {
    setRefreshError(undefined);
    const result = await execute({ action: 'list', operationId: crypto.randomUUID(), collection, ...search });
    if (result?.success && result.data.kind === 'list') setList(result.data.data);
    else if (result && !result.success) setRefreshError(result.error);
    await refreshPending();
  }, [collection, execute, refreshPending, search]);

  useEffect(() => { void refresh(); }, [refresh]);

  async function showDetail(item: StandaloneSkillItem, action: 'details' | 'edit') {
    setError(undefined);
    const result = await execute({ action: 'detail', operationId: crypto.randomUUID(), collection, id: item.id });
    if (result && !result.success) { setError(result.error); return; }
    if (!result?.success || result.data.kind !== 'detail') return;
    const latest = result.data.data;
    if (action === 'edit') setEditor({ target: latest, name: latest.name, description: latest.description ?? '' });
    else setDetail(latest);
  }

  async function mutate(input: Extract<StandaloneSkillCommand, { action: 'save' | 'resume' | 'submit' | 'discard' }>) {
    setError(undefined);
    const result = await execute(input);
    if (result && !result.success) { setError(result.error); await refreshPending(); return; }
    if (!result?.success) return;
    const data = result.data;
    if (data.kind === 'saved') { setEditor(undefined); setDetail(undefined); setNotice(''); }
    if (data.kind === 'submitted') { setDetail(undefined); setNotice('已确认提交 v' + data.revision + '。'); }
    if (data.kind === 'done') setNotice('已移除本机重试记录。');
    await refresh();
  }

  async function pick() {
    setPicking(true); setError(undefined);
    try {
      const result = await command({ action: 'pick' });
      if (!alive.current) return;
      if (!result.success) setError(result.error);
      else if (result.data.kind === 'picked' && result.data.file) {
        const file = result.data.file;
        setEditor(current => current ? { ...current, file } : current);
      }
    } catch (cause) { if (alive.current) setError(failureText(cause)); }
    finally { if (alive.current) setPicking(false); }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!editor?.file || !editor.name.trim() || active.current || (editorPending && !canRevise)) return;
    const operationId = crypto.randomUUID();
    setEditor({ ...editor, operationId, rebased: false });
    void mutate({ action: 'save', operationId, fileId: editor.file.id,
      fields: { name: editor.name, description: editor.description },
      ...(editor.target ? { target: { id: editor.target.id, expectedRevision: editor.target.currentRevision } } : {}) });
  }

  function submit(item: StandaloneSkillItem) {
    void mutate({ action: 'submit', operationId: crypto.randomUUID(), target: { id: item.id, expectedRevision: item.currentRevision } });
  }


  const waiting = busy ? <div className="standalone-actions" role="status">
    <span>{progress?.retryAt ? 'SEP 限流，等待 ' + seconds + ' 秒后重试。' : '正在处理…'}</span>
    <button type="button" className="ent-btn sm" onClick={() => void command({ action: 'cancel', operationId: busy }).catch(cause => setError(failureText(cause)))}>停止等待</button>
    {progress?.diagnostic ? <Diagnostic error={{ message: progress.diagnostic.message ?? 'SEP 暂时限流。', diagnostic: progress.diagnostic }} /> : null}
  </div> : null;
  const dialogOpen = Boolean(editor || detail);
  const editorPending = editor?.operationId && pending.find(entry => entry.kind === 'save' && entry.operationId === editor.operationId);
  const canRevise = editor?.rebased || (error?.diagnostic?.httpStatus !== undefined &&
    [400, 413, 415, 422].includes(error.diagnostic.httpStatus));
  const pageCount = list ? Math.ceil(list.total / list.limit) : 0;
  return <section className="ent-page standalone-skills" aria-label={collection === 'owned' ? '我创建的技能' : '可使用的技能'}>
    <div className="standalone-toolbar">
      <form className="standalone-search" role="search" onSubmit={event => { event.preventDefault(); if (!active.current) setSearch({ q: query.trim(), page: 1 }); }}>
        <input type="search" className="ent-input" aria-label="搜索技能" placeholder="搜索技能" value={query} maxLength={200} onChange={event => setQuery(event.target.value)} />
        <button type="submit" className="ent-btn" disabled={Boolean(busy)} title="搜索" aria-label="搜索"><Search size={15} aria-hidden /></button>
      </form>
      <div className="standalone-actions standalone-toolbar-actions">
        <button type="button" className="ent-btn" disabled={Boolean(busy)} onClick={() => void refresh()}><RefreshCw size={15} aria-hidden />刷新</button>
        {collection === 'owned' ? <button type="button" className="ent-btn primary" disabled={Boolean(busy)} onClick={() => { setError(undefined); setCreation(true); }}><Plus size={15} aria-hidden />新建 Skill</button> : null}
      </div>
    </div>
    {notice ? <p className="skill-caption" role="status">{notice}</p> : null}
    <Diagnostic error={refreshError} />
    {!dialogOpen ? <><Diagnostic error={error} />{waiting}</> : null}
    {collection === 'owned' && pending.length ? <section aria-label="待确认操作" className="standalone-pending">
      <strong>待确认操作</strong>
      {pending.map(entry => <div key={entry.operationId} className="standalone-actions">
        <span>{entry.fields?.name ?? ('提交 v' + entry.target?.expectedRevision)}{entry.filename ? ' · ' + entry.filename : ''}</span>
        <button className="ent-btn sm" disabled={Boolean(busy)} onClick={() => void mutate({ action: 'resume', operationId: entry.operationId })}>重试原操作</button>
        <button className="ent-btn sm" disabled={Boolean(busy)} onClick={() => void mutate({ action: 'discard', operationId: entry.operationId })}>移除重试记录</button>
      </div>)}
    </section> : null}
    {list && !list.items.length && !busy && !refreshError ? <Empty title={search.q ? '没有匹配的技能' : collection === 'owned' ? '还没有创建技能' : '暂无可使用的技能'} /> : null}
    {list?.items.length ? <ul className="skill-rows standalone-rows">
      {list.items.map(item => {
        const status = skillStatus(item, collection);
        return <li key={item.id}>
        <div className="standalone-row-info"><button type="button" className="skill-text-button" disabled={Boolean(busy)} onClick={() => void showDetail(item, 'details')}>{item.name}</button>
          {item.description ? <p className="skill-caption">{item.description}</p> : null}
        </div>
        <div className="standalone-row-status">
          <span className={'standalone-status ' + status.tone}>{status.label}</span>
          <IconHint label={status.hint} side="top">
            <button type="button" className="standalone-status-help" aria-label={`${item.name}：${status.label}状态说明`}><CircleHelp size={15} aria-hidden /></button>
          </IconHint>
        </div>
        {collection === 'owned' ? <div className="standalone-actions standalone-row-actions">
            <button type="button" className="ent-btn sm" disabled={Boolean(busy)} onClick={() => void showDetail(item, 'edit')}>保存新版</button>
            {item.currentRevision > (item.submittedRevision ?? 0) ? <button type="button" className="ent-btn sm" disabled={Boolean(busy) || pending.some(entry => entry.kind === 'submit' && entry.target?.id === item.id && entry.target.expectedRevision === item.currentRevision)} onClick={() => submit(item)}>提交 v{item.currentRevision}</button> : null}
        </div> : null}
      </li>;
      })}
    </ul> : null}
    {list && pageCount > 1 ? <nav className="ent-list-pagination standalone-pagination" aria-label="技能分页">
      <span>共 {list.total} 项</span>
      <div className="standalone-actions">
        <button type="button" className="ent-btn sm" disabled={Boolean(busy) || list.page <= 1} onClick={() => setSearch({ ...search, page: list.page - 1 })}>上一页</button>
        <span role="status">{list.page} / {pageCount}</span>
        <button type="button" className="ent-btn sm" disabled={Boolean(busy) || list.page >= pageCount} onClick={() => setSearch({ ...search, page: list.page + 1 })}>下一页</button>
      </div>
    </nav> : null}
    {creation ? <SkillCreationDialog models={models} onClose={() => setCreation(false)} onSaved={() => void refresh()}
      onUpload={() => { setCreation(false); setEditor({ name: '', description: '' }); }} /> : null}
    {editor ? <SkillDialog title={editor.target ? '保存 Skill 新版本' : '新建 Skill'} onClose={() => setEditor(undefined)} locked={Boolean(busy) || picking}>
      <form onSubmit={save} className="standalone-form">
        <label className="feedback-field">名称<input className="ent-input" autoFocus required maxLength={100} readOnly={!!busy} value={editor.name} onChange={event => setEditor({ ...editor, name: event.target.value })} /></label>
        <label className="feedback-field">描述<textarea className="ent-input" maxLength={2000} rows={3} readOnly={!!busy} value={editor.description} onChange={event => setEditor({ ...editor, description: event.target.value })} /></label>
        <div className="standalone-actions"><button type="button" className="ent-btn" disabled={Boolean(busy) || picking} onClick={() => void pick()}><Upload size={15} />选择压缩包</button><span>{editor.file?.name ?? 'ZIP、TAR、TAR.GZ、TGZ'}</span></div>
        <Diagnostic error={error} />{waiting}
        {error?.diagnostic?.httpStatus === 409 && editor.target ? <button type="button" className="ent-btn" disabled={Boolean(busy)} onClick={() => {
          const savedTarget = editor.target!;
          void execute({ action: 'detail', operationId: crypto.randomUUID(), collection, id: savedTarget.id }).then(result => {
            if (result?.success && result.data.kind === 'detail') {
              const latest = result.data.data;
              setEditor(current => current ? { ...current, target: latest, rebased: latest.currentRevision !== savedTarget.currentRevision } : current);
              setNotice('已读取最新版本，编辑内容和压缩包已保留。');
            } else if (result && !result.success) setError(result.error);
          });
        }}>读取最新版本</button> : null}
        <footer className="feedback-actions">
          <Dialog.Close type="button" className="ent-btn" disabled={Boolean(busy) || picking}>关闭</Dialog.Close>
          {editorPending ? <button type="button" className="ent-btn" disabled={Boolean(busy)} onClick={() => void mutate({ action: 'resume', operationId: editorPending.operationId })}>重试原保存</button> : null}
          <button className="ent-btn primary" disabled={Boolean(busy) || picking || !editor.file || !editor.name.trim() || !!editorPending && !canRevise}>保存</button>
        </footer>
      </form>
    </SkillDialog> : null}
    {detail ? <SkillDialog title={detail.name} description={detail.description ?? undefined} onClose={() => setDetail(undefined)} locked={Boolean(busy)}>
      <Versions item={detail} /><Diagnostic error={error} />{waiting}
      <footer className="standalone-actions"><Dialog.Close className="ent-btn" disabled={Boolean(busy)}>关闭</Dialog.Close></footer>
    </SkillDialog> : null}
  </section>;
}
