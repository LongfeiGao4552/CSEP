import { scheduledMetricsSchema, type ScheduledMetric, type ScheduledMetricField } from '../../src/shared/scheduled-tasks'

export function scheduledValueAtPath(data: unknown, path: readonly string[]): unknown {
  for (const part of path) {
    if (!data || typeof data !== 'object' || !Object.hasOwn(data, part)) return undefined
    data = (data as Record<string, unknown>)[part]
  }
  return data
}

export function scheduledMetricsFrom(fields: readonly ScheduledMetricField[], data: unknown,
  attemptId: string | undefined, source: ScheduledMetric['source']): ScheduledMetric[] {
  if (!attemptId) return []
  return fields.flatMap(({ path, ...metadata }) => {
    const value = scheduledValueAtPath(data, path)
    return scheduledMetricsSchema.parse([{ ...metadata, value, attemptId, source }]) ?? []
  })
}
