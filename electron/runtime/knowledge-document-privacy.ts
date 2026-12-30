import type { KnowledgeRequest } from '../../src/shared/knowledge-contracts'
import { KnowledgeApiError, knowledgeAbortable } from '../common/platform/knowledge-api'
import type { AttachmentExtractionRuntime } from './attachment-extraction-runtime'
import { clientPrivacyNerInput, redactKnowledgeText } from '../pi/sdk/gateway-egress-privacy'
import { privacyNerContextSegments, privacyNerIpcBatchWindowBudget, privacyNerMaxBatchTexts, privacyNerWindowCost, scanClientPrivacy, type ModelSpan } from '../pi/sdk/client-privacy-model'
import { randomBytes } from 'node:crypto'
import { clientPrivacySettings } from '../pi/sdk/client-privacy'
import { DEFAULT_CLIENT_PRIVACY_COLUMN_THRESHOLD } from '../../src/shared/ipc'
import { redactAttachmentSource } from './attachment-source-privacy'

export async function prepareKnowledgeMarkdown(
  file: Extract<KnowledgeRequest, { action: 'prepareDocument' }>['file'],
  extraction: Pick<AttachmentExtractionRuntime, 'extract'>,
  signal: AbortSignal,
  scan = scanClientPrivacy,
  loadSettings: () => Promise<Pick<Awaited<ReturnType<typeof clientPrivacySettings>>, 'enabled' | 'types' | 'nerEnabled'> & Partial<Pick<Awaited<ReturnType<typeof clientPrivacySettings>>, 'columnThreshold'>>> = clientPrivacySettings,
) {
  signal.throwIfAborted()
  const { enabled, types, nerEnabled, columnThreshold = DEFAULT_CLIENT_PRIVACY_COLUMN_THRESHOLD } = await loadSettings()
  if (!enabled) throw new KnowledgeApiError(409, 'DOCUMENT_PRIVACY_DISABLED')
  const pdf = /\.pdf$/i.test(file.filename)
  const docx = /\.docx$/i.test(file.filename)
  const mediaType = pdf ? 'application/pdf' : docx ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : 'text/plain'
  signal.throwIfAborted()
  const extracted = await knowledgeAbortable(extraction.extract(mediaType, file.bytes), signal)
  if (extracted.warnings.includes('NO_TEXT_OCR_UNAVAILABLE')) throw new KnowledgeApiError(422, 'DOCUMENT_NO_TEXT')
  const missingPdfText = pdf && extracted.status === 'partial' && extracted.warnings.length > 0 &&
    extracted.warnings.every(warning => warning === 'PDF_PAGES_WITHOUT_TEXT')
  if (extracted.status !== 'ready' && !missingPdfText) throw new KnowledgeApiError(422, 'DOCUMENT_EXTRACTION_INCOMPLETE')
  const text = extracted.text.replace(/\r\n?/g, '\n')
  if (!text.trim()) throw new KnowledgeApiError(422, 'DOCUMENT_NO_TEXT')
  if (/data:[^\s,<>]*;base64,/i.test(text)) throw new KnowledgeApiError(422, 'DOCUMENT_EMBEDDED_DATA')

  const useNer = nerEnabled && types.length > 0
  const tableDraft = /\.(?:md|markdown)$/i.test(file.filename) && types.length
    ? await redactAttachmentSource(text, 'markdown', { types, nerEnabled: useNer, threshold: columnThreshold }, signal,
      (input, active, _scan, enabled) => scanDocumentPrivacyText(input, active, scan, enabled), undefined,
      () => { throw new KnowledgeApiError(422, 'DOCUMENT_REDACTION_INCOMPLETE') }, undefined, signal, 'md', true)
    : undefined
  const result = tableDraft || redactKnowledgeText(text, await scanDocumentPrivacyText(text, signal, scan, useNer), types)
  const warnings = ['仅处理设置中选中的类型；请核对副本，不要上传未处理的敏感内容。']
  if (!types.length) warnings.push('未选择任何脱敏类型，正文未做敏感信息替换。')
  else if (!nerEnabled) warnings.push('本机智能识别已关闭，本次仅使用规则。')
  if (!types.includes('address')) warnings.push('未选择详细住址，地址不会自动替换。')
  if (pdf || docx) warnings.push('仅提取文字，不上传原文件或图片，不执行 OCR，不还原原版式。')
  if (missingPdfText) warnings.push('部分 PDF 页没有可提取的文字，仅上传有文字的部分。')
  // The renderer reviews this exact text; it is never evaluated as HTML locally.
  const markdown = result.markdown.replace(/</g, '&lt;').replace(/!\[/g, '&#33;[')
  return { markdown, replacements: result.replacements, warnings }
}

export async function scanDocumentPrivacyText(text: string, signal: AbortSignal, scan = scanClientPrivacy, useNer = true,
  onIncomplete?: () => void) {
  if (!useNer) { signal.throwIfAborted(); return [] }
  const source = clientPrivacyNerInput(text)
  const spans: ModelSpan[] = []
  const unique = new Set<string>()
  const scope = randomBytes(32).toString('hex')
  const pieces = [...privacyNerContextSegments(source)].filter(piece => piece.text.trim())
  for (let offset = 0; offset < pieces.length;) {
    signal.throwIfAborted()
    let end = offset, windows = 0
    while (end < pieces.length && end - offset < privacyNerMaxBatchTexts &&
      windows + privacyNerWindowCost(pieces[end].text) <= privacyNerIpcBatchWindowBudget) {
      windows += privacyNerWindowCost(pieces[end++].text)
    }
    const batch = pieces.slice(offset, end)
    offset = end
    const recognised = await scan(batch.map(item => item.text), scope, signal).catch(() => undefined)
    signal.throwIfAborted()
    if (!recognised || recognised.length !== batch.length || recognised.some(result => !result)) {
      if (!onIncomplete) throw new KnowledgeApiError(422, 'DOCUMENT_REDACTION_INCOMPLETE')
      onIncomplete()
      if (!recognised || recognised.length !== batch.length) continue
    }
    for (const [index, item] of batch.entries()) {
      for (const [start, end, kind] of recognised[index] ?? []) {
        if (start < 0 || end <= start || end > item.text.length) continue
        const absolute: ModelSpan = [item.start + start, item.start + end, kind]
        const key = `${absolute[0]}:${absolute[1]}:${absolute[2]}`
        if (!unique.has(key)) { unique.add(key); spans.push(absolute) }
      }
    }
  }
  signal.throwIfAborted()
  return spans
}
