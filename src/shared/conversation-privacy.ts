import { z } from 'zod'
import { CLIENT_PRIVACY_CATEGORIES } from './ipc'
import { attachmentRefSchema } from './attachment-contracts'

export const CONVERSATION_PRIVACY_EVENT = 'conversation_privacy_status'
const status = z.object({ masked: z.boolean(), unsentAttachmentIds: z.array(attachmentRefSchema.shape.attachmentId) })
export type ConversationPrivacyStatus = z.infer<typeof status>

// Keep the badge on messages saved with the earlier preview; its warning alone never meant a replacement.
const categories = z.array(z.enum(CLIENT_PRIVACY_CATEGORIES)).max(CLIENT_PRIVACY_CATEGORIES.length)
export const conversationPrivacyStatusSchema = z.union([status, z.object({ attachment: categories, text: categories, tool: categories })
  .transform(({ attachment, text, tool }): ConversationPrivacyStatus => ({
    masked: !!(attachment.length || text.length || tool.length), unsentAttachmentIds: [],
  }))])

/** History restores badges separately; only a live event can show this turn's toast. */
export function claimConversationPrivacyToast(seen: Set<string>, event: { taskId: string; runId: string; data: unknown }): string | undefined {
  if (!event.taskId || !event.runId) return undefined
  const status = conversationPrivacyStatusSchema.safeParse(event.data)
  if (!status.success || !status.data.masked) return undefined
  const key = JSON.stringify([event.taskId, event.runId])
  if (seen.has(key)) return undefined
  seen.add(key)
  return key
}
