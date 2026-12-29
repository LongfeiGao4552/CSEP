import type { ScheduledContentEvidence, ScheduledMetric, ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import type { ArrangementNodeExecutionSnapshot } from '../../src/shared/types'
import { scheduledContentChecks } from '../../src/shared/scheduled-assessment'
import { withTimeout } from '../common/with-timeout'
import { readRegisteredDeliveryFile } from '../data/arrangement-delivery-files'
import { matchesDeliveryPath } from '../domain/arrangement-delivery'
import { scheduledMetricsFrom } from '../domain/scheduled-metrics'

const maxFileBytes = 256 * 1024
const verificationBudgetMs = 1000

export async function readScheduledContentEvidence(run: ScheduledOccurrence, nodes: ArrangementNodeExecutionSnapshot[],
  workspace: string, taskDirectory: string): Promise<{ contentEvidence?: ScheduledContentEvidence[]; metrics?: ScheduledMetric[] }> {
  const recordCounts = scheduledContentChecks(run, { nodes })
  const plannedNodes = run.plan.kind === 'arrangement' ? run.plan.nodes : [{ id: 'employee-work', deliverables: run.plan.deliverables }]
  const checks = (run.plan.assessmentItems ?? []).flatMap(item => {
    if (item.kind !== 'file' || !run.input.goal.includes(item.source)) return []
    const nodeId = item.nodeId ?? 'employee-work'
    const node = nodes.find(entry => entry.nodeId === nodeId)
    const file = node?.finalFiles.find(entry => entry.id === item.deliverableId)
    const planned = plannedNodes.find(entry => entry.id === nodeId)?.deliverables?.find(entry => entry.id === item.deliverableId)
    if (node?.status !== 'completed' || !file || !planned || file.format !== planned.format ||
      file.format.toLowerCase() !== 'json' || !matchesDeliveryPath(planned, file.path, true)) return []
    const count = recordCounts.some(entry => entry.nodeId === nodeId && entry.file.id === file.id)
    return count || item.metrics?.length ? [{ nodeId, file, count, fields: item.metrics ?? [] }] : []
  })
  if (!checks.length) return {}
  const abort = new AbortController()
  const evidence: ScheduledContentEvidence[] = []
  const metrics = new Map<string, ScheduledMetric>()
  try {
    await withTimeout((async () => {
      for (const { nodeId, file, count, fields } of checks) {
        if (abort.signal.aborted) break
        if (file.sourceArtifact || file.size > maxFileBytes) continue
        try {
          const { bytes } = await readRegisteredDeliveryFile(workspace, file, taskDirectory, abort.signal, maxFileBytes)
          if (bytes.length > maxFileBytes) continue
          const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
          const sha256 = file.snapshot?.sha256 ?? file.sha256
          const source = { kind: 'report' as const, nodeId, deliverableId: file.id, nodeRunId: file.nodeRunId, sha256 }
          for (const metric of scheduledMetricsFrom(fields, value, run.attempts.at(-1)?.id, source)) {
            metrics.set(JSON.stringify([nodeId, file.id, metric.id]), metric)
          }
          if (count && Array.isArray(value) && value.every(entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry))) {
            evidence.push({ kind: 'json-record-count', nodeId, deliverableId: file.id, nodeRunId: file.nodeRunId, sha256: file.sha256, count: value.length })
          }
        } catch { /* An unavailable file cannot supply content evidence. */ }
      }
    })(), verificationBudgetMs, 'scheduled-content-verification')
  } catch { /* The scheduler does not wait beyond the optional verification budget. */ }
  finally { abort.abort() }
  return { ...(evidence.length ? { contentEvidence: evidence.slice(0, 16) } : {}), ...(metrics.size ? { metrics: [...metrics.values()].slice(0, 64) } : {}) }
}
