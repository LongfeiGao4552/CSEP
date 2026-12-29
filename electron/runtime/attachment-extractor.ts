import { unzipSync } from 'fflate'
import { XMLParser } from 'fast-xml-parser'
import type { AttachmentExtraction } from '../domain/attachment-extraction'
import { LEGACY_WORD_MIME } from '../common/legacy-word-format'
import { readLegacyWordText } from './legacy-word-text'
import { spreadsheetFormatForMediaType } from '../../src/shared/document-formats'
import { decodeDocumentText, readSpreadsheet } from './spreadsheet-reader'
import { extractPdfText } from './pdf-text-extractor'
import { spreadsheetAttachmentPrivacyView } from './spreadsheet-privacy-view'
import type { PrivacyFieldSpan, PrivacyTextRange } from '../domain/privacy-fields'

const maxText = 100000
const parser = new XMLParser({ removeNSPrefix: true, parseTagValue: false, processEntities: false })
const officeTypes = new Map([
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', /^word\/(document|header\d+|footer\d+)\.xml$/],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', /^ppt\/slides\/slide\d+\.xml$/],
])

function archive(bytes: Uint8Array, match: RegExp): Record<string, Uint8Array> {
  let count = 0, expanded = 0
  return unzipSync(bytes, { filter: entry => {
    if (++count > 2048 || (expanded += entry.originalSize) > 64 * 1024 * 1024) throw new Error('ARCHIVE_BUDGET_EXCEEDED')
    return match.test(entry.name)
  } })
}

function paragraphText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(paragraphText).join('')
  if (!value || typeof value !== 'object') return ''
  return Object.entries(value).map(([key, child]) => key === 'p' ? (Array.isArray(child) ? child : [child]).map(paragraphText).join('\n') + '\n' : key === 'br' ? '\n' : paragraphText(child)).join('')
}

export async function extractAttachment(mediaType: string, bytes: Uint8Array): Promise<AttachmentExtraction> {
  if (mediaType === 'application/pdf') return extractPdfText(bytes, maxText)
  const warnings: string[] = []
  if (mediaType.startsWith('image/')) return { status: 'not-required', text: '', warnings: [] }
  try {
    let text = ''
    let privacyFields: PrivacyFieldSpan[] = [], privacyScanRanges: PrivacyTextRange[] = []
    const spreadsheet = spreadsheetFormatForMediaType(mediaType)
    if (spreadsheet) {
      if (spreadsheet === 'csv' || spreadsheet === 'tsv') {
        const { encoding } = decodeDocumentText(bytes)
        if (encoding !== 'UTF8') warnings.push(`ENCODING_${encoding}`)
      } else warnings.push('FORMULAS_NOT_EXECUTED')
      ;({ text, privacyFields, privacyScanRanges } = spreadsheetAttachmentPrivacyView(readSpreadsheet(bytes, spreadsheet), maxText))
    } else if (mediaType.startsWith('text/') || ['application/json', 'application/xml'].includes(mediaType)) {
      const decoded = decodeDocumentText(bytes)
      text = decoded.text
      if (decoded.encoding !== 'UTF8') warnings.push(`ENCODING_${decoded.encoding}`)
      if (text.includes('\u0000')) throw new Error('BINARY_TEXT_INPUT')
    } else if (mediaType === LEGACY_WORD_MIME) {
      text = await readLegacyWordText(bytes)
      warnings.push('LAYOUT_AND_EMBEDDED_IMAGES_NOT_EXTRACTED')
    } else if (officeTypes.has(mediaType)) {
      const entries = archive(bytes, officeTypes.get(mediaType)!)
      for (const name of Object.keys(entries).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
        const xml = new TextDecoder().decode(entries[name])
        if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('XML_DECLARATION_UNSUPPORTED')
        text += `${name}\n${paragraphText(parser.parse(xml) as unknown)}\n`
        if (text.length > maxText) break
      }
      warnings.push('LAYOUT_AND_EMBEDDED_IMAGES_NOT_EXTRACTED')
    } else return { status: 'unsupported', text: '', warnings: ['UNSUPPORTED_ATTACHMENT_TYPE'] }
    if (text.length > maxText) warnings.push('TEXT_TRUNCATED')
    return { status: warnings.includes('TEXT_TRUNCATED') ? 'partial' : 'ready', text: text.slice(0, maxText), warnings,
      ...(spreadsheet ? { privacyFields, privacyScanRanges } : {}) }
  } catch { return { status: 'failed', text: '', warnings: ['EXTRACTION_FAILED'] } }
}
