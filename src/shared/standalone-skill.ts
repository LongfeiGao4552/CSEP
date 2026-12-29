import { z } from 'zod'
import type { ApiDiagnostic } from './api-diagnostic'

export const standaloneSkillId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export const standaloneSkillSelection = z.array(standaloneSkillId)
  .refine(ids => new Set(ids).size === ids.length)
export const standaloneRevision = z.number().int().positive().safe()
export const standaloneRunSkill = z.object({ id: standaloneSkillId, revision: standaloneRevision }).strict()
export type StandaloneRunSkill = z.infer<typeof standaloneRunSkill>
export const standaloneRunSkills = z.array(standaloneRunSkill)
const operationId = z.string().uuid()
const revisions = {
  id: standaloneSkillId,
  status: z.enum(['SAVED_NOT_SUBMITTED', 'SUBMITTED']),
  currentRevision: standaloneRevision,
  submittedRevision: standaloneRevision.nullable(),
  adoptedRevision: standaloneRevision.nullable(),
}
const eligibility = {
  canUse: z.boolean(),
  usableRevision: standaloneRevision.nullable(),
  accessSource: z.enum(['OWNER_SUBMISSION', 'ENTERPRISE_ADOPTION']).nullish(),
}
export const standaloneItem = z.object({
  ...revisions, ...eligibility,
  name: z.string().min(1).max(100),
  description: z.string().max(2000).nullish(),
  hasUnsubmittedChanges: z.boolean().optional(),
  hasPendingAdoption: z.boolean().optional(),
  installedRevision: standaloneRevision.optional(),
})
export const standaloneList = z.object({
  items: z.array(standaloneItem).max(100), total: z.number().int().nonnegative(),
  page: standaloneRevision, limit: standaloneRevision.max(100),
})
export const standaloneAvailableDetail = standaloneItem.extend({
  revisions: z.array(z.object({ revision: standaloneRevision, packageSha256: z.string().regex(/^[a-f0-9]{64}$/i) })).max(1).optional(),
})
export const standaloneSaveReceipt = z.object({ ...revisions, savedRevision: standaloneRevision, replayed: z.boolean() })
export const standaloneSubmitReceipt = z.object({
  ...revisions, ...eligibility, replayed: z.boolean(),
  submissionReceipt: z.object({ revision: standaloneRevision, submittedAt: z.string() }),
})
export const standaloneFields = z.object({ name: z.string().trim().min(1).max(100), description: z.string().max(2000).optional() })
const target = z.object({ id: standaloneSkillId, expectedRevision: standaloneRevision }).strict()
const collection = z.enum(['owned', 'available'])
export const standaloneCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), operationId, collection, page: standaloneRevision, q: z.string().max(200) }).strict(),
  z.object({ action: z.literal('detail'), operationId, collection, id: standaloneSkillId }).strict(),
  z.object({ action: z.literal('pick') }).strict(),
  z.object({ action: z.literal('save'), operationId, fileId: operationId, fields: standaloneFields.strict(), target: target.optional() }).strict(),
  z.object({ action: z.literal('submit'), operationId, target }).strict(),
  z.object({ action: z.literal('resume'), operationId }).strict(),
  z.object({ action: z.literal('pending') }).strict(),
  z.object({ action: z.literal('discard'), operationId }).strict(),
  z.object({ action: z.literal('progress'), operationId }).strict(),
  z.object({ action: z.literal('cancel'), operationId }).strict(),
])
export type StandaloneSkillCommand = z.infer<typeof standaloneCommand>
export type StandaloneSkillItem = z.infer<typeof standaloneItem>
export type StandaloneSkillList = z.infer<typeof standaloneList>
export interface StandalonePending {
  operationId: string
  kind: 'save' | 'submit'
  filename?: string
  fields?: z.infer<typeof standaloneFields>
  target?: z.infer<typeof target>
}
export type StandaloneSkillData =
  | { kind: 'list'; data: StandaloneSkillList }
  | { kind: 'detail'; data: StandaloneSkillItem }
  | { kind: 'picked'; file?: { id: string; name: string } }
  | { kind: 'saved'; id: string; revision: number; replayed: boolean; canSubmit: boolean }
  | { kind: 'submitted'; id: string; revision: number; replayed: boolean }
  | { kind: 'pending'; operations: StandalonePending[] }
  | { kind: 'progress'; retryAt?: number; diagnostic?: ApiDiagnostic }
  | { kind: 'done' }
export type StandaloneSkillResult = { success: true; data: StandaloneSkillData }
  | { success: false; error: { message: string; diagnostic?: ApiDiagnostic; code?: string; statusCode?: number; retryAfterMs?: number; requestId?: string } }

export function standaloneDiagnosticDetails(diagnostic?: ApiDiagnostic): string {
  const body = diagnostic?.body
  const details = body && typeof body === 'object' && !Array.isArray(body) ? body.details : undefined
  return [
    diagnostic?.httpStatus ? 'HTTP ' + diagnostic.httpStatus : '',
    diagnostic?.code,
    diagnostic?.sepRequestId ? '请求编号：' + diagnostic.sepRequestId : '',
    diagnostic?.headers?.['retry-after'] ? 'Retry-After: ' + diagnostic.headers['retry-after'] : '',
    details === undefined ? '' : typeof details === 'string' ? details : JSON.stringify(details),
  ].filter(Boolean).join(' · ')
}
