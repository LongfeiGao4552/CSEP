import type { ScheduledCompletionRequirement, ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import { resolveScheduledDataRange } from '../../src/shared/scheduled-data-range'

type Query = Extract<ScheduledCompletionRequirement, { kind: 'query' }>

export function scheduledQueryArgsKey(tool: string, args: readonly string[] | undefined): string | undefined {
  if (!args) return
  if (tool !== 'dingtalk_execute') return JSON.stringify(args)
  const path: string[] = []
  const flags: string[][] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (!arg.startsWith('--')) { path.push(arg); continue }
    const separator = arg.indexOf('=')
    const flag = separator === -1 ? arg : arg.slice(0, separator)
    let value = separator !== -1 ? arg.slice(separator + 1) : args[index + 1]?.startsWith('-') ? undefined : args[index + 1]
    if (separator === -1 && value !== undefined) index++
    if (flag === '--format' && value === 'json') continue
    if ((flag === '--start' || flag === '--end') && value && Number.isFinite(Date.parse(value))) value = new Date(value).toISOString()
    flags.push(value === undefined ? [flag] : [flag, value])
  }
  return JSON.stringify([path, flags.sort((left, right) => left[0].localeCompare(right[0]))])
}

export function scheduledQueryRange(run: ScheduledOccurrence, query: Query) {
  if (query.relativeDay === undefined) return
  return resolveScheduledDataRange({ kind: 'calendar', unit: 'day', offset: query.relativeDay, basis: 'reference' },
    run.input.timezone, run.manualRetry?.referenceAt ?? run.scheduledAt, run.startedAt ?? run.scheduledAt)
}

export function scheduledQueryMatches(run: ScheduledOccurrence, query: Query, args: readonly string[] | undefined): boolean {
  if (!query.args) return true
  return scheduledQueryArgsKey(query.tool, scheduledQueryArgs(run, query)) === scheduledQueryArgsKey(query.tool, args)
}

export function scheduledQueryArgs(run: ScheduledOccurrence, query: Query): string[] | undefined {
  const range = scheduledQueryRange(run, query)
  return range ? query.args?.map(arg => arg === '$day-start' ? new Date(range.from).toISOString()
    : arg === '$day-end' ? new Date(range.until - 1).toISOString() : arg) : query.args
}
