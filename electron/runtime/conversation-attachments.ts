import { attachmentRefSchema, type AttachmentRef } from '../../src/shared/attachment-contracts'
import { attachmentSourceFormat, attachmentSpreadsheetFormat, fileExtension, isConversationDocumentMediaType } from '../../src/shared/document-formats'
import { redactAttachmentSource } from './attachment-source-privacy'
import { logger } from '../common/logger'
import { clientPrivacySettings } from '../pi/sdk/client-privacy'
import type { ConversationPrivacyStatus } from '../../src/shared/conversation-privacy'
import { columnKey, privacyColumnCandidate, inferPrivacyColumnKind, isCoarseLocationCell, isCoarseLocationField, isPrivacyBusinessField, privacyCandidates, redactKnowledgeText, tokenPattern, type PrivacyCandidate } from '../pi/sdk/gateway-egress-privacy'
import { groupPrivacyColumns, privacyTextRecordViews, samplePrivacyColumn, spansInPrivacyRange } from '../domain/privacy-fields'
import { DEFAULT_CLIENT_PRIVACY_COLUMN_THRESHOLD } from '../../src/shared/ipc'
import type { Kind } from '../pi/sdk/gateway-privacy-cache'
import { randomBytes } from 'node:crypto'
import { privacyAliasFactory } from '../data/client-privacy-records'
import { scanDocumentPrivacyText } from './knowledge-document-privacy'
import { LEGACY_WORD_MIME } from '../common/legacy-word-format'
import type { AttachmentInputPort, ConversationAttachmentReader, ResolvedAttachmentInput } from '../domain/attachment-input'
import { ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES } from '../domain/attachment-extraction'
import type { ConversationMessage } from '../domain/conversation-context'
import { PDF_MEDIA_TYPE } from '../domain/pdf-page'
import type { TaskOwnerScope } from '../data/scope-path'

const log = logger.child('conversation-attachments')
const inlineTextLimit = 10_000
const textExtensions = /^(?:txt|md|markdown|log)$/
const textMime = /^(?:text\/(?:plain|markdown)(?:;|$)|application\/octet-stream$)/i
const unsafeTextData = /data:[^\s,<>]*;base64,/i

export function createAttachmentAliasRegistry() {
  const makeAlias = privacyAliasFactory(randomBytes(32))
  const originals = new Map<string, string>()
  return {
    replace(kind: Kind, raw: string) {
      if (raw.length > 4096) return undefined
      const alias = makeAlias(kind, raw)
      originals.set(alias, raw)
      while (originals.size > 8_192) originals.delete(originals.keys().next().value!)
      return alias
    },
    lookup: (alias: string) => originals.get(alias),
  }
}

export function createConversationAttachmentPrivacy(
  signal: AbortSignal,
  loadSettings: () => Promise<Pick<Awaited<ReturnType<typeof clientPrivacySettings>>, 'enabled' | 'nerEnabled' | 'types'> & Partial<Pick<Awaited<ReturnType<typeof clientPrivacySettings>>, 'columnThreshold'>>> = clientPrivacySettings,
  scan = scanDocumentPrivacyText,
  aliases = createAttachmentAliasRegistry(),
  report?: (status: Partial<ConversationPrivacyStatus>) => void,
) {
  const drafts = new Map<string, Promise<{ text: string; nerIncomplete: boolean } | undefined>>()
  const reportUnsent = (attachmentId: string) => {
    try { report?.({ unsentAttachmentIds: [attachmentId] }) } catch { /* Presentation never interrupts attachment handling. */ }
  }
  let initialSettings: ReturnType<typeof loadSettings> | undefined
  const turnSettings = () => initialSettings ??= loadSettings()
  const protectsText = (item: ResolvedAttachmentInput) =>
    textMime.test(item.mediaType) && textExtensions.test(fileExtension(item.displayName))
  // Preserve existing file-tool access. Preparing a model-facing copy does not
  // change which original files may be read by an authorized local tool.
  const protects = (item: ResolvedAttachmentInput, enabled: boolean) => enabled && protectsText(item)
  const preparesCopy = (item: ResolvedAttachmentInput, enabled: boolean) => enabled &&
    (protectsText(item) || isConversationDocumentMediaType(item.mediaType) || !!attachmentSpreadsheetFormat(item) || !!attachmentSourceFormat(item))
  function displayName(item: ResolvedAttachmentInput, enabled: boolean) {
    if (!enabled || !protectsText(item)) return item.displayName
    const ext = fileExtension(item.displayName)
    return `文本附件-${item.attachmentId}.${textExtensions.test(ext) ? ext : 'txt'}`
  }
  async function draft(item: ResolvedAttachmentInput, requestSignal = signal, inline = false, page?: number) {
    requestSignal.throwIfAborted()
    const format = attachmentSourceFormat(item)
    const document = isConversationDocumentMediaType(item.mediaType) || (!!format && format !== 'markdown')
    const original = { protected: false, text: item.extractedText ?? '' } as const
    const settings = await turnSettings().catch(error => {
      if (!document) throw error
      log.debug('document privacy settings unavailable', { mediaType: item.mediaType })
      return undefined
    })
    requestSignal.throwIfAborted()
    if (!settings || !preparesCopy(item, true)) return original
    if (!settings.enabled) {
      if (document) return original
      const current = await loadSettings()
      requestSignal.throwIfAborted()
      if (current.enabled) {
        reportUnsent(item.attachmentId)
        return { protected: true, status: 'TEXT_ATTACHMENT_REDACTION_UNAVAILABLE' } as const
      }
      return original
    }
    const text = item.extractedText
    if ((!document && item.extractionStatus !== 'ready') || !text?.trim() || (!format && unsafeTextData.test(text))) {
      if (document) return original
      reportUnsent(item.attachmentId)
      return { protected: true, status: 'TEXT_ATTACHMENT_UNAVAILABLE' } as const
    }
    if (inline && !document && text.length > inlineTextLimit) return { protected: true, status: 'TEXT_ATTACHMENT_READ_ON_DEMAND' } as const
    if (!settings.types.length) {
      if (document) return original
      reportUnsent(item.attachmentId)
      return { protected: true, status: 'TEXT_ATTACHMENT_REDACTION_UNAVAILABLE' } as const
    }
    const threshold = settings.columnThreshold ?? DEFAULT_CLIENT_PRIVACY_COLUMN_THRESHOLD
    const key = JSON.stringify([item.attachmentId, item.sha256, page, settings.nerEnabled, settings.types, threshold])
    const stillCurrent = (current: Awaited<ReturnType<typeof loadSettings>>) => current.enabled &&
      current.nerEnabled === settings.nerEnabled && current.types.join() === settings.types.join() &&
      (current.columnThreshold ?? DEFAULT_CLIENT_PRIVACY_COLUMN_THRESHOLD) === threshold
    let pending = drafts.get(key)
    if (!pending) {
      pending = (async () => {
        try {
          const deadline = AbortSignal.any([requestSignal, AbortSignal.timeout(45_000)])
          let nerIncomplete = false
          const officeFields = item.privacyFields?.some(field => field.column) ? item.privacyFields : undefined
          if (format || officeFields) {
            const masked = await redactAttachmentSource(text, format ?? 'presentation', { ...settings, threshold }, requestSignal, scan,
              aliases.replace, () => { nerIncomplete = true }, officeFields, deadline, fileExtension(item.displayName)).catch(() => {
              requestSignal.throwIfAborted()
              log.debug('attachment structure unavailable; using text privacy', { mediaType: item.mediaType })
              nerIncomplete = settings.nerEnabled
              return undefined
            })
            if (masked !== undefined) {
              requestSignal.throwIfAborted()
              return stillCurrent(await loadSettings()) ? { text: masked.markdown, nerIncomplete } : undefined
            }
          }
          let spans: Awaited<ReturnType<typeof scanDocumentPrivacyText>> = []
          const supplemental: PrivacyCandidate[] = []
          try {
            const ranges = item.privacyScanRanges?.length ? item.privacyScanRanges : [{ start: 0, end: text.length }]
            for (const { start, end, context } of ranges) {
              if (start >= end || end > text.length) continue
              const prefix = (context ?? []).filter(range => range.start < range.end && range.end <= start)
                .map(range => text.slice(range.start, range.end)).join('')
              const found = await scan(prefix + text.slice(start, end), deadline, undefined, settings.nerEnabled, () => { nerIncomplete = true })
              for (const [a, b, kind] of found) {
                if (b > prefix.length) spans.push([start + Math.max(0, a - prefix.length), start + b - prefix.length, kind])
              }
            }
            if (settings.nerEnabled) {
              const records = [...privacyTextRecordViews(text, field => columnKey(field) ?? (isCoarseLocationField(field) ? 'location' : undefined))]
              const cells = records.flatMap(record => record.targets)
              const business = cells.filter(cell => isPrivacyBusinessField(cell.field))
              const locations = cells.filter(cell => isCoarseLocationCell(cell.field, cell.value))
              spans = spans.filter(([start, end, kind]) => !(kind === 'address' && locations.some(cell => start < cell.sourceEnd && cell.sourceStart < end)) &&
                (!/^(?:phone|bank|identity|account|private_date)$/.test(kind) || !business.some(cell => start < cell.sourceEnd && cell.sourceStart < end)))
              for (let i = 0; i < records.length; i += 32) {
                let scanText = ''
                const cells = records.slice(i, i + 32).flatMap(record => {
                  if (scanText) scanText += '\n\n'
                  const offset = scanText.length
                  scanText += record.text
                  return record.targets.flatMap(cell => isPrivacyBusinessField(cell.field) ? [] : [{ ...cell, start: offset + cell.start, end: offset + cell.end }])
                })
                if (!cells.length) continue
                const found = await scan(scanText, deadline, undefined, true, () => { nerIncomplete = true })
                for (const cell of cells) for (const [start, end, kind] of spansInPrivacyRange(found, cell.start, cell.end)) {
                  if (kind !== 'address' || !isCoarseLocationCell(cell.field, cell.value)) spans.push([cell.sourceStart + start, cell.sourceStart + end, kind])
                }
              }
              if (threshold < 1 && !nerIncomplete && attachmentSpreadsheetFormat(item)) {
                const columns = groupPrivacyColumns(records.flatMap(record => record.targets.map(cell => ({ ...cell, source: record.text }))))
                const evidence = [...columns.values()].map(samplePrivacyColumn).filter(cells => cells.length > 0)
                const hits = new Map<string, typeof spans>()
                for (const cells of evidence) for (const cell of cells) {
                  if (isPrivacyBusinessField(cell.field) || hits.has(cell.source)) continue
                  hits.set(cell.source, await scan(cell.source, deadline, undefined, true, () => { nerIncomplete = true }))
                }
                if (!nerIncomplete) for (const cells of evidence) {
                  const kind = inferPrivacyColumnKind(cells, threshold, settings.types, source => hits.get(source))
                  if (!kind) continue
                  const column = columns.get(cells[0].column)!
                  const existing = [...spans].sort((a, b) => a[0] - b[0])
                  let i = 0
                  for (const cell of column) {
                    const candidate = privacyColumnCandidate(kind, cell.value, cell.sourceStart, cell.field)
                    if (!candidate) continue
                    const { start, end } = candidate
                    while (i < existing.length && existing[i][1] <= start) i++
                    let blocked = false
                    for (let j = i; j < existing.length && existing[j][0] < end; j++) {
                      const [a, b, detected] = existing[j]
                      if (b > start && (detected !== kind || (a <= start && b >= end))) { blocked = true; break }
                    }
                    if (!blocked) supplemental.push(candidate)
                  }
                }
              }
            }
          }
          catch { requestSignal.throwIfAborted(); nerIncomplete = settings.nerEnabled }
          const current = await loadSettings()
          requestSignal.throwIfAborted()
          if (!stillCurrent(current)) return undefined
          const candidates = [...privacyCandidates(spans, 'ner'), ...supplemental]
          return { text: redactKnowledgeText(text, candidates, settings.types, aliases.replace, item.privacyFields).markdown, nerIncomplete }
        } catch {
          requestSignal.throwIfAborted()
          return undefined
        }
      })()
      drafts.set(key, pending)
      // Cache successful snapshots only; failures can be retried without ever returning the original.
      const discard = () => { if (drafts.get(key) === pending) drafts.delete(key) }
      void pending.then(value => { if (!value || value.nerIncomplete) discard() }, discard)
    }
    const safe = await pending
    requestSignal.throwIfAborted()
    const current = await loadSettings().catch(error => {
      if (!document) throw error
      return undefined
    })
    requestSignal.throwIfAborted()
    if (!safe || !current || !stillCurrent(current)) {
      if (document) {
        log.debug('document privacy unavailable; retaining original text', { mediaType: item.mediaType })
        return original
      }
      reportUnsent(item.attachmentId)
      return { protected: true, status: 'TEXT_ATTACHMENT_REDACTION_UNAVAILABLE' } as const
    }
    if (document && safe.nerIncomplete) log.debug('document privacy NER incomplete', { mediaType: item.mediaType })
    return { protected: true, text: safe.text, nerIncomplete: !document && safe.nerIncomplete } as const
  }
  async function inlineContext(items: readonly ResolvedAttachmentInput[]) {
    const entries: string[] = []
    let inlineUnits = inlineTextLimit
    for (const item of items) {
      const format = attachmentSourceFormat(item)
      const document = isConversationDocumentMediaType(item.mediaType) || (!!format && format !== 'markdown')
      // Keep the original inline delivery policy for documents and source attachments.
      const enabled = !document && (await turnSettings()).enabled
      const budgetedCopy = preparesCopy(item, enabled)
      if (!budgetedCopy && !item.extractedText) continue
      const name = displayName(item, enabled)
      if (budgetedCopy && (item.extractedText?.length ?? 0) > inlineUnits) {
        entries.push(`附件 ${name}（ID: ${item.attachmentId}）：正文请使用 conversation_attachment 按需读取。`)
        continue
      }
      const result = await draft(item, signal, true)
      signal.throwIfAborted()
      if (result.protected && 'status' in result) {
        const message = result.status === 'TEXT_ATTACHMENT_READ_ON_DEMAND' ? '正文请使用 conversation_attachment 按需读取。'
          : '未能完整提取或脱敏，未发送原文。'
        entries.push(`附件 ${displayName(item, true)}（ID: ${item.attachmentId}）：${message}`)
      } else if (result.text) {
        if (result.protected && budgetedCopy) inlineUnits -= item.extractedText?.length ?? 0
        const coverage = 'nerIncomplete' in result && result.nerIncomplete ? '（本机智能识别未完整覆盖）' : ''
        entries.push(`附件 ${displayName(item, result.protected)}${coverage}：\n${result.text}`)
      }
    }
    return entries.join('\n\n')
  }
  return { protects, displayName, draft, inlineContext, enabled: async () => (await turnSettings()).enabled }
}

export async function prepareConversationAttachments(input: {
  store: AttachmentInputPort
  scope: TaskOwnerScope
  taskId: string
  messages: readonly ConversationMessage[]
  current: readonly ResolvedAttachmentInput[]
  assertActive: (signal?: AbortSignal) => void
  lifecycleSignal?: AbortSignal
  canRead: (item: ResolvedAttachmentInput) => boolean
  allowsImages: boolean
  privacy?: ReturnType<typeof createConversationAttachmentPrivacy>
}): Promise<{ history: ResolvedAttachmentInput[]; reader?: ConversationAttachmentReader }> {
  const { store, scope, taskId, current, assertActive } = input
  const currentById = new Map(current.map(item => [item.attachmentId, item]))
  const entries = new Map<string, { ref: AttachmentRef; messageNumber: number }>()
  let messageNumber = 0
  for (const message of input.messages) {
    if (message.taskId !== taskId || message.role !== 'user') continue
    messageNumber++
    for (const raw of Array.isArray(message.attachmentRefs) ? message.attachmentRefs : []) {
      const ref = attachmentRefSchema.safeParse(raw)
      if (ref.success && !entries.has(ref.data.attachmentId)) entries.set(ref.data.attachmentId, { ref: ref.data, messageNumber })
    }
  }
  for (const item of current) {
    if (!entries.has(item.attachmentId)) entries.set(item.attachmentId, { ref: { attachmentId: item.attachmentId, sha256: item.sha256 }, messageNumber: messageNumber + 1 })
  }
  const historicalRefs = [...entries.values()].map(entry => entry.ref).filter(ref => !currentById.has(ref.attachmentId))
  const history = historicalRefs.length ? await store.describeTaskInputs(scope, taskId, historicalRefs) : []
  assertActive()
  const byId = new Map([...history, ...current].map(item => [item.attachmentId, item]))
  if (!byId.size) return { history }
  const pdfVisual = (item: ResolvedAttachmentInput) => input.allowsImages && !!store.renderTaskPdfPage &&
    item.mediaType === PDF_MEDIA_TYPE && item.byteLength <= ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES
  const privacyEnabled = await input.privacy?.enabled() ?? false
  assertActive()
  const spreadsheet = (item: ResolvedAttachmentInput) => !!store.queryTaskXlsx &&
    item.byteLength <= ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES && !!attachmentSpreadsheetFormat(item)
  const combineSignal = (signal?: AbortSignal) => signal && input.lifecycleSignal
    ? AbortSignal.any([signal, input.lifecycleSignal]) : signal ?? input.lifecycleSignal
  let imageNumber = 0
  const files = [...entries.values()].flatMap(({ ref, messageNumber }) => {
    const item = byId.get(ref.attachmentId)
    if (!item) return []
    const number = item.mediaType.startsWith('image/') ? ++imageNumber : undefined
    if (!input.canRead(item)) return []
    return [{ attachmentId: item.attachmentId, name: input.privacy?.displayName(item, privacyEnabled) ?? item.displayName,
      mediaType: item.mediaType, messageNumber, imageNumber: number,
      ...(pdfVisual(item) ? { pdfVisual: true as const } : {}),
      ...(spreadsheet(item) ? { xlsxAnalysis: true as const } : {}) }]
  })
  const visible = new Set(files.map(file => file.attachmentId))
  const reader: ConversationAttachmentReader | undefined = files.length ? {
    list(offset, signal) {
      assertActive(combineSignal(signal))
      const page = files.slice(offset, offset + 30)
      return { files: page, nextOffset: offset + page.length < files.length ? offset + page.length : null }
    },
    async read(id, offset, signal) {
      assertActive(signal)
      const item = visible.has(id) ? byId.get(id) : undefined
      if (!item || !input.canRead(item)) throw new Error('Attachment is not available in this conversation.')
      const ref: AttachmentRef = { attachmentId: id, sha256: item.sha256 }
      let resolved: Awaited<ReturnType<AttachmentInputPort['resolveTaskInputs']>>
      try { resolved = await store.resolveTaskInputs(scope, taskId, [ref]) }
      catch {
        assertActive(signal)
        throw new Error('The attachment snapshot is missing or failed verification.')
      }
      assertActive(signal)
      const attachment = resolved.attachments[0]!
      const result = await input.privacy?.draft(attachment, combineSignal(signal))
      assertActive(combineSignal(signal))
      if (result?.protected) {
        const text = result.text ?? ''
        const end = Math.min(offset + 8000, text.length)
        let boundary = /[\uDC00-\uDFFF]/.test(text.charAt(end)) ? end - 1 : end
        const aliasStart = text.lastIndexOf('[[SEP_', boundary - 1)
        if (aliasStart >= offset && boundary - aliasStart < 64) {
          const alias = [...text.slice(aliasStart, aliasStart + 64).matchAll(tokenPattern)][0]
          if (alias?.index === 0 && aliasStart + alias[0].length > boundary) boundary = aliasStart
        }
        return { text: JSON.stringify({ attachmentId: id, name: input.privacy!.displayName(attachment, true),
          mediaType: attachment.mediaType, extractionStatus: result.status ?? attachment.extractionStatus, offset,
          text: text.slice(offset, boundary), nextOffset: boundary < text.length ? boundary : null,
          ...(attachment.mediaType === PDF_MEDIA_TYPE ? { warnings: attachment.extractionWarnings ?? [], ...(pdfVisual(attachment) ? { pdfVisual: true } : {}) } : {}),
          ...(attachment.mediaType === LEGACY_WORD_MIME ? { editVia: 'Office import-doc into a new workspace copy' } : {}),
          ...(!offset && attachment.readPath ? { readOnlyPath: input.privacy!.protects(attachment, true) ? `@attachment/${id}` : attachment.readPath } : {}),
          ...(result.status ? { message: '本机未能完整提取或脱敏，未返回附件原文。' }
            : 'nerIncomplete' in result && result.nerIncomplete ? { message: '本机智能识别未完整覆盖，已保留规则脱敏和已有识别结果。' } : {}),
        }) }
      }
      const text = result?.text ?? attachment.extractedText ?? ''
      const chunk = text.slice(offset, offset + 8000)
      const image = input.allowsImages && !offset ? resolved.images[0] : undefined
      return {
        text: JSON.stringify({ attachmentId: id, name: attachment.displayName, mediaType: attachment.mediaType,
          extractionStatus: attachment.extractionStatus, offset, text: chunk,
          ...(attachment.mediaType === PDF_MEDIA_TYPE ? { warnings: attachment.extractionWarnings ?? [], ...(pdfVisual(attachment) ? { pdfVisual: true } : {}) } : {}),
          nextOffset: offset + chunk.length < text.length ? offset + chunk.length : null,
          ...(!offset && !item.mediaType.startsWith('image/') && attachment.readPath ? { readOnlyPath: attachment.readPath } : {}),
          ...(attachment.mediaType === LEGACY_WORD_MIME ? { editVia: 'Office import-doc into a new workspace copy' } : {}),
          ...(item.mediaType.startsWith('image/') && !input.allowsImages ? { imageUnavailable: 'MODEL_DOES_NOT_SUPPORT_IMAGES' } : {}),
        }),
        ...(image ? { image: { data: Buffer.from(image.bytes).toString('base64'), mimeType: image.mediaType } } : {}),
      }
    },
  } : undefined
  if (reader && files.some(file => file.xlsxAnalysis)) reader.xlsx = async (id, query, signal) => {
    const combinedSignal = combineSignal(signal)
    assertActive(combinedSignal)
    const item = visible.has(id) ? byId.get(id) : undefined
    if (!item || !spreadsheet(item) || !input.canRead(item)) throw new Error('Attachment is not available for spreadsheet analysis in this conversation.')
    const result = await store.queryTaskXlsx!(scope, taskId, { attachmentId: id, sha256: item.sha256 }, query, combinedSignal)
    assertActive(combinedSignal)
    if (!input.canRead(item)) throw new Error('Attachment is not available for XLSX analysis in this conversation.')
    return result
  }
  if (reader && files.some(file => file.pdfVisual)) reader.pdfPage = async (id, page, signal) => {
    const combinedSignal = combineSignal(signal)
    assertActive(combinedSignal)
    const item = visible.has(id) ? byId.get(id) : undefined
    if (!item || !pdfVisual(item) || !input.canRead(item)) throw new Error('Attachment is not available for PDF page viewing in this conversation.')
    const result = await store.renderTaskPdfPage!(scope, taskId, { attachmentId: id, sha256: item.sha256 }, page, combinedSignal)
    assertActive(combinedSignal)
    if (!input.canRead(item)) throw new Error('Attachment is not available for PDF page viewing in this conversation.')
    const { privacyFields, ...pageResult } = result
    if (!input.privacy || !pageResult.text) return pageResult
    const draft = await input.privacy.draft({ ...item, extractedText: pageResult.text, privacyFields, privacyScanRanges: undefined,
      extractionStatus: pageResult.textTruncated ? 'partial' : 'ready' }, combinedSignal, false, page)
    assertActive(combinedSignal)
    if (!input.canRead(item)) throw new Error('Attachment is not available for PDF page viewing in this conversation.')
    return { ...pageResult, text: draft.text ?? pageResult.text }
  }
  return { history, reader }
}
