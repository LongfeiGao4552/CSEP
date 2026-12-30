import { ConnectorInputError } from '../domain/connectors'
import type { ConnectorCommandResult } from '../domain/connectors'

export function normalizeConnectorJsonArgs(input: string[]): string[] {
  if (!Array.isArray(input) || input.length < 2 || input.length > 128 || input.some(arg => typeof arg !== 'string' || arg.length > 64000 || arg.includes('\0'))) {
    throw new ConnectorInputError('命令参数无效。请先读取对应的 schema，再提交 args 字符串数组。')
  }
  const args: string[] = []
  for (let index = 0; index < input.length; index++) {
    if (input[index] === '--format') {
      if (input[++index] !== 'json') throw new ConnectorInputError('连接器仅支持 JSON 输出，请移除 format 参数后重试。')
    } else if (input[index] === '--format=json') {
      continue
    } else args.push(input[index])
  }
  return args
}

export function connectorQueryResultComplete(result: ConnectorCommandResult): boolean {
  if (result.isError || result.notExecuted || result.executionUncertain || result.connectorFailure) return false
  try {
    const payload: unknown = JSON.parse(result.text)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
    const envelope = payload as Record<string, unknown>
    const complete = (data: unknown): boolean => {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return true
      const value = data as Record<string, unknown>
      if (value.ok === false || value.success === false || value.complete === false || value.partial === true ||
        value.hasMore === true || value.has_more === true || (typeof value.errcode === 'number' && value.errcode !== 0) ||
        (typeof value.code === 'number' && value.code !== 0)) return false
      return value.hasMore === false || value.has_more === false ||
        ![value.next_cursor, value.nextCursor, value.next_page_token, value.nextPageToken].some(cursor => typeof cursor === 'string' && !!cursor)
    }
    return [envelope, envelope.data, envelope.result].every(complete)
  } catch { return false }
}
