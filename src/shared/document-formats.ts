const spreadsheets = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  xlsm: 'application/vnd.ms-excel.sheet.macroenabled.12',
  xlsb: 'application/vnd.ms-excel.sheet.binary.macroenabled.12',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
} as const

export const XLSX_MEDIA_TYPE = spreadsheets.xlsx
export type SpreadsheetFormat = keyof typeof spreadsheets
export const spreadsheetFormats = Object.keys(spreadsheets) as SpreadsheetFormat[]

const text = {
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', json: 'application/json',
  xml: 'application/xml', html: 'text/html', css: 'text/css', js: 'text/javascript',
  ts: 'text/plain', py: 'text/plain', yaml: 'text/yaml', yml: 'text/yaml', sql: 'text/plain', log: 'text/plain',
}
const documents = {
  pdf: 'application/pdf', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
const images = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }
const previewFormats = { ...spreadsheets, ...text, ...documents }
const attachmentFormats: Readonly<Record<string, string>> = { ...previewFormats, ...images }
const spreadsheetByMime = new Map(spreadsheetFormats.map(format => [spreadsheets[format] as string, format]))

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function isSpreadsheetFormat(format: string): format is SpreadsheetFormat {
  return Object.hasOwn(spreadsheets, format)
}

export function spreadsheetFormatForMediaType(mediaType: string): SpreadsheetFormat | undefined {
  return spreadsheetByMime.get(mediaType.toLowerCase())
}

export function attachmentSpreadsheetFormat(item: { displayName: string; mediaType: string }): SpreadsheetFormat | undefined {
  const format = spreadsheetFormatForMediaType(item.mediaType)
  if (format || item.mediaType !== 'application/octet-stream') return format
  const extension = fileExtension(item.displayName)
  // Older snapshots used the generic MIME type for formats added later.
  return isSpreadsheetFormat(extension) ? extension : undefined
}

export function documentMediaType(extension: string): string | undefined {
  return Object.hasOwn(attachmentFormats, extension) ? attachmentFormats[extension] : undefined
}

export function isConversationDocumentMediaType(mediaType: unknown): boolean {
  return mediaType === documents.pdf || mediaType === documents.doc || mediaType === documents.docx
}

export function attachmentSourceFormat(item: { displayName: string; mediaType: string }) {
  const type = item.mediaType.split(';', 1)[0].trim().toLowerCase()
  const ext = fileExtension(item.displayName)
  if (type === documents.pptx || (type === 'application/octet-stream' && ext === 'pptx')) return 'presentation'
  if (type === 'application/json' || (type === 'application/octet-stream' && ext === 'json')) return 'json'
  if (type === 'application/xml' || type === 'text/xml' || (type === 'application/octet-stream' && ext === 'xml')) return 'xml'
  if (type === 'text/html' || (type === 'application/octet-stream' && ext === 'html')) return 'html'
  if (type === 'text/markdown' || /^(?:md|markdown)$/.test(ext) && /^(?:text\/plain|application\/octet-stream)$/.test(type)) return 'markdown'
  if (type === 'text/yaml' || type === 'application/yaml' || /^(?:yaml|yml)$/.test(ext) && /^(?:text\/plain|application\/octet-stream)$/.test(type)) return 'yaml'
  if (/^(?:html|css|js|ts|py|sql)$/.test(ext) && (type.startsWith('text/') || type === 'application/octet-stream' || type === 'application/javascript' || type === 'application/sql')) return 'source'
  if (type.startsWith('text/') && !spreadsheetFormatForMediaType(type) && !/^(?:txt|md|markdown|log)$/.test(ext)) return 'prose'
  return undefined
}

export function supportsDocumentFormat(extension: string): boolean {
  return Object.hasOwn(previewFormats, extension)
}
