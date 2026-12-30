import { z } from 'zod'
import { privacyTextRangesSchema } from './privacy-fields'

export const ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES = 20 * 1024 * 1024

export const attachmentPrivacyFieldsSchema = z.array(z.object({ start: z.number().int().min(0).max(100000), end: z.number().int().min(1).max(100000),
  field: z.string().min(1).max(80), column: z.string().max(128).optional() }).strict()).max(50000)

export const attachmentExtractionSchema = z.object({
  status: z.enum(['ready', 'partial', 'not-required', 'unsupported', 'failed']),
  text: z.string().max(100000),
  warnings: z.array(z.string().max(512)).max(32),
  // Optional local offsets into text, never put into model or renderer payloads.
  privacyFields: attachmentPrivacyFieldsSchema.optional(),
  privacyScanRanges: privacyTextRangesSchema.optional(),
}).strict()
export type AttachmentExtraction = z.infer<typeof attachmentExtractionSchema>
export type AttachmentExtractor = (mediaType: string, bytes: Uint8Array) => Promise<AttachmentExtraction>
