import type { ScheduledCompletionRequirement, ScheduledOccurrence } from './scheduled-tasks'

type ReportRecipientAction = Extract<ScheduledCompletionRequirement, { kind: 'action' }>

/** Undefined means the available evidence cannot determine the complete recipient set. */
export function scheduledReportRecipients(run: ScheduledOccurrence, action: ReportRecipientAction): string[] | undefined {
  const rule = action.reportRecipients
  if (!rule) return
  const group = run.queryEvidence?.find(query => query.id === rule.groupQueryId)
  const reports = run.queryEvidence?.find(query => query.id === rule.reportQueryId)
  if (!group?.groupMembers || !reports?.reportAuthors) return
  const members = new Set(group.groupMembers)
  const recipients = new Set<string>()
  for (const report of reports.reportAuthors) {
    const matches = new Set(group.identities?.filter(identity => identity.staffId === report.staffId).map(identity => identity.openId))
    if (matches.size !== 1) return
    const recipient = [...matches][0]
    if (!members.has(recipient)) continue
    const detail = reports.readReports?.find(item => item.reportId === report.reportId)
    if (!detail) return
    if (detail.hasContent) recipients.add(recipient)
  }
  return [...recipients]
}
