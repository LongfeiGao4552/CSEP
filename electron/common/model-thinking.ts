import type { TaskExecutionEvent } from '../../src/shared/types'
import { redactModelTraceText } from './redact'

export const MODEL_THINKING_LANGUAGE_PROMPT =
  '始终尽可能使用简体中文进行内部思考与推理，包括分析、计划、反思和可展示的思考过程。代码、命令、路径、API、字段名、专有名词以及需要引用的英文原文保留原文，不要为使用中文而翻译、删改或省略。回复语言跟随用户当前请求的语言，除非用户明确要求使用其他语言。没有思考或进度内容时正常执行任务并回复。'

/** Use the completed message so credentials split across stream chunks can be redacted together. */
export function projectModelThinking(event: TaskExecutionEvent): TaskExecutionEvent | null {
  if (event.type !== 'message_end' || !event.data || typeof event.data !== 'object' || !('message' in event.data)) return null
  const message = event.data.message
  if (!message || typeof message !== 'object' || !('role' in message) || message.role !== 'assistant' ||
      !('content' in message) || !Array.isArray(message.content)) return null

  const blocks = message.content as unknown[]
  const text = blocks.flatMap(block => {
    if (!block || typeof block !== 'object' || !('type' in block) || block.type !== 'thinking' ||
        ('redacted' in block && block.redacted === true) || !('thinking' in block) || typeof block.thinking !== 'string') return []
    return [redactModelTraceText(block.thinking).trim()]
  }).filter(Boolean).join('\n\n').slice(0, 8_192)
  return text ? { ...event, type: 'model_thinking', data: { text } } : null
}
