import { CalendarClock, History, Pause, Pencil, Play } from 'lucide-react'
import { lazy, Suspense, useRef, useState } from 'react'
import type { EnterpriseWorkspace } from '../../../features/enterprise/useEnterpriseWorkspace'
import type { ScheduledTasksModel } from '../../../features/enterprise/use-scheduled-tasks'
import type { ScheduledFollowup } from '../../../shared/scheduled-output-requirements'
import type { ScheduledDefinition } from '../../../shared/scheduled-tasks'
import { scheduledRunRecordedAt } from '../../../shared/scheduled-task-state'
import { scheduledHistoryRoute, scheduledTaskActions, scheduledTaskRestrictions, scheduleTime } from '../../../features/enterprise/scheduled-task-model'
import { ownsScheduledDefinition } from '../../../shared/scheduled-creation'
import { useOperationFeedback } from '../../feedback/use-operation-feedback'
import { IconHint } from '../IconHint'

const ScheduledTaskEditor = lazy(() => import('./ScheduledTaskEditor').then(module => ({ default: module.ScheduledTaskEditor })))
const WorkScheduleDialog = lazy(() => import('./WorkScheduleDialog').then(module => ({ default: module.WorkScheduleDialog })))

export function ScheduledFollowupSource({ source, schedule, fallbackTitle, workspace, showIdentity = true }: {
  source: ScheduledFollowup; schedule: ScheduledTasksModel; fallbackTitle?: string; workspace: EnterpriseWorkspace; showIdentity?: boolean
}) {
  const data = schedule.data
  const run = data?.occurrences.find(item => item.id === source.occurrenceId &&
    item.definitionId === source.definitionId && item.taskId === source.taskId)
  const definition = data?.definitions.find(item => item.id === source.definitionId)
  const runs = data?.occurrences.filter(item => item.definitionId === source.definitionId) ?? []
  const command = schedule.taskCommands.get(source.definitionId)
  const operation = command?.pending ? command.action : undefined
  const { busyReason, editReason } = scheduledTaskRestrictions(runs, operation)
  const creationReason = data?.creations?.some(item => ownsScheduledDefinition(item, source.definitionId)) ? '任务正在创建中。' : undefined
  const disabledReason = creationReason ?? editReason
  const toggle = definition && scheduledTaskActions(definition, runs, {
    inHistory: false, operation, schedulerState: data?.schedulerState,
  }).find(action => action.id === 'pause' || action.id === 'resume')
  const toggleReason = creationReason ?? busyReason ?? toggle?.disabledReason ?? (!toggle ? '请先编辑任务并确认配置。' : undefined)
  const { capture } = useOperationFeedback(workspace.attachmentScopeKey)
  const [editing, setEditing] = useState(false)
  const [savedRevision, setSavedRevision] = useState<number | null>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const historyButton = useRef<HTMLButtonElement>(null)
  const restoreFocus = () => (editButton.current && !editButton.current.disabled ? editButton.current : historyButton.current)?.focus({ preventScroll: true })
  const close = () => setEditing(false)
  const saved = (item: ScheduledDefinition) => {
    setSavedRevision(item.revision)
    close()
    void schedule.refresh()
  }
  const configure = () => workspace.navigate({ name: 'scheduled', taskId: source.definitionId, view: 'configuration' })
  const toggleSchedule = async () => {
    if (!definition || !toggle || toggleReason) return
    const feedback = capture()
    const result = await (toggle.id === 'pause' ? schedule.pause(definition) : schedule.confirm(definition))
    if (!result?.success) feedback.show(result?.error?.message ?? '操作结果未确认，请刷新查看已保存的记录后再操作。')
  }
  const awaitingEnable = savedRevision !== null && definition && !definition.deleted && !definition.enabled && definition.revision >= savedRevision
  const scheduleActionLabel = definition?.enabled ? '暂停后续调度' : '启用调度'
  return <div className="ent-scheduled-followup-source" role="group" aria-label="定时任务来源">
    {showIdentity && <div className="ent-scheduled-followup-identity">
      <CalendarClock size={15} aria-hidden />
      <strong title={run?.input.name ?? definition?.input.name ?? fallbackTitle}>{run?.input.name ?? definition?.input.name ?? fallbackTitle ?? '定时任务'}</strong>
      {run && <time dateTime={new Date(scheduledRunRecordedAt(run)).toISOString()} title={run.input.timezone}>{scheduleTime(scheduledRunRecordedAt(run), run.input.timezone)}</time>}
    </div>}
    <div className="ent-scheduled-followup-toolbar">
      <IconHint label="查看本次执行记录" side="bottom">
        <button ref={historyButton} type="button" className="ent-icon-btn ent-wk-inspector-trigger" aria-label="查看本次执行记录" onClick={() => workspace.navigate(scheduledHistoryRoute(source))}>
          <History size={16} aria-hidden />
        </button>
      </IconHint>
      {definition && !definition.deleted && <>
        <IconHint label={disabledReason ?? '编辑任务'} side="bottom">
          <button ref={editButton} type="button" className="ent-icon-btn ent-wk-inspector-trigger" aria-label="编辑任务" aria-haspopup="dialog"
            disabled={Boolean(disabledReason)} onClick={() => setEditing(true)}><Pencil size={16} aria-hidden /></button>
        </IconHint>
        <IconHint label={toggleReason ?? scheduleActionLabel} side="bottom">
          <button type="button" className="ent-icon-btn ent-wk-inspector-trigger" aria-label={scheduleActionLabel}
            disabled={Boolean(toggleReason)} onClick={() => void toggleSchedule()}>
            {definition.enabled ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}
          </button>
        </IconHint>
      </>}
      {awaitingEnable && <button type="button" className="ent-btn sm ghost" onClick={configure}>已保存，待确认启用</button>}
    </div>
    {editing && definition && !definition.deleted && <Suspense fallback={null}>{definition.plan?.kind === 'arrangement' && definition.plan.source
      ? <WorkScheduleDialog key={definition.id} definition={definition} scopeKey={workspace.attachmentScopeKey} onClose={close}
        onCreated={saved} restoreFocus={restoreFocus} />
      : <ScheduledTaskEditor key={definition.id} definition={definition} workspace={workspace} model={schedule} onClose={close}
        onSaved={saved} restoreFocus={restoreFocus} />}</Suspense>}
  </div>
}
