import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PDFPageProxy } from 'pdfjs-dist'
import type { DocumentInitParameters, TextItem } from 'pdfjs-dist/types/src/display/api'
import type { AttachmentExtraction } from '../domain/attachment-extraction'
import type { PrivacyFieldSpan } from '../domain/privacy-fields'

const pageLimit = 200
const require = createRequire(import.meta.url)

export async function openPdf(bytes: Uint8Array, rendering?: Pick<DocumentInitParameters, 'CanvasFactory' | 'FilterFactory' | 'maxImageSize'>) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const assets = dirname(require.resolve('pdfjs-dist/package.json'))
  // In Electron's utility process PDF.js selects browser defaults. Supply local resources explicitly.
  pdfjs.GlobalWorkerOptions.workerSrc ||= pathToFileURL(join(assets, 'legacy/build/pdf.worker.mjs')).href
  const readAsset = async (folder: string, name: string) => {
    if (!/^[a-z0-9_.-]+$/i.test(name) || name === '.' || name === '..') throw new Error('Invalid PDF resource name.')
    return new Uint8Array(await readFile(join(assets, folder, name)))
  }
  class CMapReader {
    async fetch({ name }: { name: string }) {
      return { cMapData: await readAsset('cmaps', `${name}.bcmap`), isCompressed: true }
    }
  }
  class FontReader {
    fetch({ filename }: { filename: string }) { return readAsset('standard_fonts', filename) }
  }
  return pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, stopAtErrors: true,
    useSystemFonts: false, disableFontFace: true, useWorkerFetch: false,
    isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
    CMapReaderFactory: CMapReader, StandardFontDataFactory: FontReader,
    ...rendering,
  })
}

type TextRun = { start: number; end: number; x: number; right: number; y: number; size: number }
type TextRow = { y: number; size: number; cells: TextRun[]; valid: boolean }
const pdfFieldLimit = 50_000
const pdfRunLimit = 12_000
const tableHeader = /^[\p{L}_][\p{L}\p{N} _./（）()%-]{0,39}$/u

function textRun(item: TextItem, offset: number, value: string): TextRun | undefined {
  const [a, b, c, d, x, y] = item.transform
  const end = value.trimEnd().length
  if (item.dir !== 'ltr' || ![a, b, c, d, x, y, item.width].every(Number.isFinite) ||
      a <= 0 || d <= 0 || Math.abs(b) > 0.05 || Math.abs(c) > 0.05 || item.width <= 0 || /[\r\n\t]/u.test(value)) return
  return { start: offset + value.length - value.trimStart().length, end: offset + end, x, right: x + item.width, y, size: d }
}

// Geometric evidence is local to one page. Keep the original text and project only
// cells whose source spans are contiguous and whose rows agree on their columns.
function pdfTableFields(text: string, runs: readonly (TextRun | undefined)[], page: number, offset: number): PrivacyFieldSpan[] {
  const rows: TextRow[] = []
  let row: TextRow | undefined
  for (const run of runs) {
    if (!run) { if (row) row.valid = false; row = undefined; continue }
    if (!row || Math.abs(row.y - run.y) > Math.min(2, run.size * 0.2)) {
      row = { y: run.y, size: run.size, cells: [run], valid: true }
      rows.push(row)
      continue
    }
    const last = row.cells.at(-1)!
    const gap = run.x - last.right
    if (gap < -1 || /[\r\n\t]/u.test(text.slice(last.end, run.start))) row.valid = false
    if (gap >= Math.max(12, row.size * 1.3)) row.cells.push(run)
    else row.cells[row.cells.length - 1] = { ...last, end: run.end, right: Math.max(last.right, run.right) }
  }
  const value = (cell: TextRun) => text.slice(cell.start, cell.end)
  const fields: PrivacyFieldSpan[] = []
  for (let i = 0; i + 2 < rows.length;) {
    const header = rows[i++]
    if (!header.valid || header.cells.length < 2 || header.cells.length > 24) continue
    const labels = header.cells.map(value)
    if (!labels.every(label => tableHeader.test(label) && label.split(/ +/u).length <= 5)) continue
    const step = header.y - rows[i].y
    if (step < 0.9 * header.size || step > 4 * header.size) continue
    const aligns = (next: TextRow) => next.valid && next.cells.length === header.cells.length &&
      next.cells.every((cell, col) => {
        const anchor = header.cells[col]
        const after = header.cells[col + 1]
        return Math.abs(cell.x - anchor.x) <= Math.min(5, Math.max(2, anchor.size * 0.35)) &&
          (!after || cell.right <= after.x - 4)
      })
    const firstRows = [rows[i], rows[i + 1]]
    if (!firstRows.every(aligns)) continue
    const styleDiff = Math.max(0.7, header.size * 0.1)
    const distinctHeader = header.size - Math.max(...firstRows.map(body => body.size)) >= styleDiff
    const structuredValue = /^(?:[-+¥￥$]?\d[\d ,.:%/年月日()-]*|[^\s@]+@[^\s@]+\.[^\s@]+)$/u
    // Alignment alone can be parallel prose. Look for a repeatable value shape
    // or a larger header followed by compact values, not two blocks of prose.
    if (!header.cells.some((_, col) => firstRows.every(body => structuredValue.test(value(body.cells[col])))) &&
      !(distinctHeader && firstRows.every(body => body.cells.every(cell => value(cell).length <= 40)))) continue
    let end = i
    for (let previous = header; end < rows.length; end++) {
      const next = rows[end]
      const distance = previous.y - next.y
      if (!aligns(next) || Math.abs(distance - step) > Math.max(2, step * 0.28) ||
        next.cells.every((cell, col) => value(cell) === labels[col])) break
      previous = next
    }
    if (end - i < 2) continue
    const after = rows[end]
    if (after) {
      const distance = rows[end - 1].y - after.y
      // A nearby continuation might be a wrapped row or a row with missing cells.
      const repeatedHeader = aligns(after) && after.cells.every((cell, col) => value(cell) === labels[col])
      if (!repeatedHeader && distance > 0 && (distance < step * 0.75 ||
        (distance <= step * 1.28 && after.cells.some(cell => header.cells.some(anchor => Math.abs(cell.x - anchor.x) <= 5))))) {
        i = end + 1
        continue
      }
    }
    for (; i < end; i++) for (const [col, cell] of rows[i].cells.entries()) {
      if (fields.length >= pdfFieldLimit) return fields
      fields.push({ start: cell.start - offset, end: cell.end - offset, field: labels[col], column: `pdf:${page}:${header.cells[0].start}:${col}` })
    }
  }
  return fields
}

export async function readPdfPageText(page: PDFPageProxy, limit: number): Promise<{
  text: string; truncated: boolean; privacyFields?: PrivacyFieldSpan[]
}> {
  const reader = page.streamTextContent().getReader()
  let runs: Array<TextRun | undefined> | undefined = page.rotate % 360 === 0 ? [] : undefined
  let text = ''
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) {
        const output = text.trim()
        let privacyFields: PrivacyFieldSpan[] | undefined
        // Layout detection is optional; never lose successfully extracted text.
        try { if (runs?.length) privacyFields = pdfTableFields(text, runs, page.pageNumber, text.length - text.trimStart().length) }
        catch { /* use the original text path */ }
        return { text: output, truncated: false, ...(privacyFields?.length ? { privacyFields } : {}) }
      }
      for (const item of chunk.value.items) {
        if (!('str' in item)) continue
        const value = item.str.slice(0, limit - text.length + 1)
        if (runs && value.trim()) {
          if (runs.length >= pdfRunLimit) runs = undefined
          else runs.push(textRun(item, text.length, value))
        }
        text += value
        if (item.hasEOL) text += '\n'
        if (text.length > limit) {
          await reader.cancel()
          return { text: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd(), truncated: true }
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

export async function extractPdfText(bytes: Uint8Array, maxText: number): Promise<AttachmentExtraction> {
  try {
    const loading = await openPdf(bytes)
    try {
      const document = await loading.promise
      const warnings = new Set<string>()
      const privacyFields: PrivacyFieldSpan[] = []
      if (document.numPages > pageLimit) warnings.add('PAGE_LIMIT_REACHED')
      let text = ''
      let textPages = 0, emptyPages = 0, failedPages = 0
      for (let index = 1; index <= Math.min(document.numPages, pageLimit); index++) {
        const header = `${text ? '\n\n' : ''}[Page ${index}]\n`
        const remaining = maxText - text.length - header.length
        if (remaining <= 0) { warnings.add('TEXT_TRUNCATED'); break }
        const page = await document.getPage(index).then(async page => {
          try { return await readPdfPageText(page, remaining) } finally { page.cleanup() }
        }).catch(() => null)
        if (!page) failedPages++
        else if (page.text) textPages++
        else if (!page.truncated) emptyPages++
        const content = page ? page.text || (page.truncated ? '' : '[No extractable text]') : '[Text extraction failed]'
        if (content.length > remaining) { warnings.add('TEXT_TRUNCATED'); break }
        const offset = text.length + header.length
        for (const field of page?.privacyFields ?? []) {
          if (privacyFields.length >= pdfFieldLimit) break
          privacyFields.push({ ...field, start: offset + field.start, end: offset + field.end })
        }
        text += header + content
        if (page?.truncated) { warnings.add('TEXT_TRUNCATED'); break }
      }
      if (failedPages) warnings.add('PDF_PAGE_EXTRACTION_FAILED')
      if (emptyPages) warnings.add(textPages ? 'PDF_PAGES_WITHOUT_TEXT' : 'NO_TEXT_OCR_UNAVAILABLE')
      if (failedPages && !textPages && !emptyPages) return { status: 'failed', text: '', warnings: [...warnings] }
      return { status: warnings.size ? 'partial' : 'ready', text, warnings: [...warnings], ...(privacyFields.length ? { privacyFields } : {}) }
    } finally { await loading.destroy() }
  } catch (error) {
    return { status: 'failed', text: '', warnings: [error instanceof Error && error.name === 'PasswordException' ? 'PDF_PASSWORD_REQUIRED' : 'EXTRACTION_FAILED'] }
  }
}
