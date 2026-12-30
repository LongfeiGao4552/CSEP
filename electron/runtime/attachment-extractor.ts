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
const orderedParser = new XMLParser({ removeNSPrefix: true, parseTagValue: false, processEntities: false,
  preserveOrder: true, ignoreAttributes: false, trimValues: false })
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

type OrderedNode = Record<string, unknown>
const nodeChildren = (node: OrderedNode, tag: string) => (node[tag] as OrderedNode[] | undefined) ?? []
const textOf = (nodes: OrderedNode[], depth = 0): string => {
  if (depth > 64) throw Error('OFFICE_TABLE_DEPTH')
  return nodes.map(node => {
    if (typeof node['#text'] === 'string') return node['#text']
    if (Object.hasOwn(node, 'br')) return '\n'
    const entry = Object.entries(node).find(([key, value]) => key !== ':@' && Array.isArray(value))
    return entry ? textOf(entry[1] as OrderedNode[], depth + 1) + (entry[0] === 'p' ? '\n' : '') : ''
  }).join('')
}

function officeTableText(xml: string, prefix: string, limit: number) {
  if (!/<(?:[\w.-]+:)?tbl[\s>]/u.test(xml)) return undefined
  let text = ''
  let tableId = 0
  const fields: PrivacyFieldSpan[] = []
  const append = (value: string) => { text += value.slice(0, Math.max(0, limit + 1 - text.length)) }
  const visit = (nodes: OrderedNode[], depth = 0) => {
    if (depth > 64) throw Error('OFFICE_TABLE_DEPTH')
    for (const node of nodes) {
      if (text.length > limit) break
      if (Object.hasOwn(node, 'tbl')) {
        const id = `${prefix}:${tableId++}`
        const rows = nodeChildren(node, 'tbl').filter(row => Object.hasOwn(row, 'tr')).map(row => nodeChildren(row, 'tr').filter(cell => Object.hasOwn(cell, 'tc')))
        const header = rows[0]?.map(cell => textOf(nodeChildren(cell, 'tc')).trim()) ?? []
        const simple = rows.length > 1 && header.length > 0 && header.every(label => /^[\p{L}_][\p{L}\p{N} _./（）()-]{0,63}$/u.test(label)) &&
          rows.every(row => row.length === header.length && row.every(cell => {
            const attrs = cell[':@'] as Record<string, unknown> | undefined
            return !Object.keys(attrs ?? {}).some(key => /(?:gridSpan|rowSpan|hMerge|vMerge)$/i.test(key)) &&
              !nodeChildren(cell, 'tc').some(child => Object.hasOwn(child, 'tbl') || nodeChildren(child, 'tcPr').some(prop => /^(?:gridSpan|vMerge|hMerge)$/u.test(Object.keys(prop)[0] ?? '')))
          }))
        if (!simple) { append(textOf(nodeChildren(node, 'tbl'))); continue }
        for (const [r, row] of rows.entries()) {
          if (text.length > limit) break
          for (const [c, cell] of row.entries()) {
            if (c) append('\t')
            const value = textOf(nodeChildren(cell, 'tc')).replace(/\n$/, '').replace(/[\t\r\n]+/g, ' ')
            const start = text.length
            append(value)
            if (r > 0 && value.trim() && start + value.length <= limit && fields.length < 50_000) fields.push({ start, end: start + value.length, field: header[c], column: `${id}:${c}` })
          }
          append('\n')
        }
      } else if (Object.hasOwn(node, 'p')) append(textOf(nodeChildren(node, 'p')) + '\n')
      else {
        const entry = Object.entries(node).find(([key, value]) => key !== ':@' && Array.isArray(value))
        if (entry) visit(entry[1] as OrderedNode[], depth + 1)
      }
    }
  }
  visit(orderedParser.parse(xml) as OrderedNode[])
  return { text, fields }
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
        const prefix = `${name}\n`
        const start = text.length + prefix.length
        const table = start < maxText ? officeTableText(xml, name, maxText - start) : undefined
        text += `${prefix}${table?.text ?? paragraphText(parser.parse(xml) as unknown)}\n`
        if (table) for (const field of table.fields) {
          if (privacyFields.length >= 50_000) break
          privacyFields.push({ ...field, start: start + field.start, end: start + field.end })
        }
        if (text.length > maxText) break
      }
      warnings.push('LAYOUT_AND_EMBEDDED_IMAGES_NOT_EXTRACTED')
    } else return { status: 'unsupported', text: '', warnings: ['UNSUPPORTED_ATTACHMENT_TYPE'] }
    if (text.length > maxText) warnings.push('TEXT_TRUNCATED')
    return { status: warnings.includes('TEXT_TRUNCATED') ? 'partial' : 'ready', text: text.slice(0, maxText), warnings,
      ...(spreadsheet ? { privacyFields, privacyScanRanges } : privacyFields.length ? { privacyFields } : {}) }
  } catch { return { status: 'failed', text: '', warnings: ['EXTRACTION_FAILED'] } }
}
