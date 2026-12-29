import { z } from 'zod'
import { referenceAttachmentSelectionSchema } from './attachment-contracts'
import type { ApiDiagnostic } from './api-diagnostic'
import { standaloneFields, standaloneRevision, standaloneSkillId } from './standalone-skill'

export const skillDraftId = z.string().uuid().refine(id => id === id.toLowerCase())
const draftRevision = z.number().int().nonnegative().safe()
const path = z.string().min(1)
export const skillDraftFile = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file'), path, content: z.string() }).strict(),
  z.object({ kind: z.literal('directory'), path }).strict(),
])
export const skillDraftReply = z.object({
  message: z.string().trim().min(1),
  fields: standaloneFields.strict().optional(),
  changes: z.array(z.union([skillDraftFile, z.object({ kind: z.literal('remove'), path }).strict()])),
}).strict()
export const skillVerification = z.object({
  status: z.enum(['passed', 'failed', 'unavailable']),
  summary: z.string().trim().min(1),
  findings: z.array(z.string().trim().min(1)),
  testPrompt: z.string().trim().min(1),
  attempts: z.number().int().positive(),
}).strict()
export type SkillDraftReply = z.infer<typeof skillDraftReply>
export type SkillVerification = z.infer<typeof skillVerification>
export type SkillDraftFile = z.infer<typeof skillDraftFile>
export const skillDraftUploadTarget = z.object({ id: standaloneSkillId, expectedRevision: standaloneRevision }).strict()
export const skillDraftReceipt = z.object({ id: standaloneSkillId, revision: standaloneRevision }).strict()
export const skillDraftState = z.object({
  id: skillDraftId, revision: draftRevision, updatedAt: z.number().safe(),
  fields: standaloneFields.optional(),
  entries: z.array(z.object({ path, kind: z.enum(['file', 'directory']) }).strict()),
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string() }).strict()),
  sessionFile: z.string().optional(),
  saved: skillDraftReceipt.extend({ draftRevision }).optional(),
  verification: skillVerification.extend({ draftRevision }).optional(),
  pending: z.object({ operationId: skillDraftId, target: skillDraftUploadTarget.optional() }).strict().optional(),
}).strict()
export type SkillDraftState = z.infer<typeof skillDraftState>
export type SkillDraftView = Omit<SkillDraftState, 'sessionFile' | 'entries'> & { files: SkillDraftFile[] }
export type SkillDraftSummary = Pick<SkillDraftView, 'id' | 'fields' | 'updatedAt' | 'saved' | 'pending' | 'verification'>

export const skillCreationCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('new') }).strict(),
  z.object({ action: z.literal('open'), draftId: skillDraftId }).strict(),
  z.object({ action: z.literal('generate'), draftId: skillDraftId, revision: draftRevision, operationId: skillDraftId,
    modelId: z.string().trim().min(1).max(512), prompt: z.string().trim().min(1).max(8_000),
    focusFile: path.optional(), referenceFiles: referenceAttachmentSelectionSchema.optional() }).strict(),
  z.object({ action: z.literal('save'), draftId: skillDraftId, revision: draftRevision }).strict(),
  z.object({ action: z.literal('cancel'), draftId: skillDraftId, operationId: skillDraftId }).strict(),
  z.object({ action: z.literal('progress'), draftId: skillDraftId }).strict(),
])
export type SkillCreationCommand = z.infer<typeof skillCreationCommand>
export type SkillCreationData =
  | { kind: 'list'; drafts: SkillDraftSummary[] }
  | { kind: 'draft'; draft: SkillDraftView }
  | { kind: 'progress'; retryAt?: number }
  | { kind: 'done' }
export type SkillCreationResult = { success: true; data: SkillCreationData } | { success: false; error: {
  message: string; diagnostic?: ApiDiagnostic; statusCode?: number; code?: string; retryAfterMs?: number
} }
