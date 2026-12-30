import { groupPrivacyColumns, privacyHeaders, privacyTextRecordViews, samplePrivacyColumn, type PrivacyFieldSpan, type PrivacyScanBlocks, type PrivacyTextRange } from '../domain/privacy-fields'
import { columnKey, isCoarseLocationField } from '../pi/sdk/gateway-egress-privacy'

const classifySheetField = (field: string) => columnKey(field) ?? (isCoarseLocationField(field) ? 'location' : undefined)
import { spreadsheetAddress, type SpreadsheetSheet } from './spreadsheet-reader'

export function sheetPrivacyFields(sheet: SpreadsheetSheet) {
  return privacyHeaders((function* () {
    for (const [row, cells] of sheet.rows) yield [row, [...cells].map(([col, cell]) => [col, cell.formula ? '0' : cell.text] as const)] as const
  })(), classifySheetField)
}

type Cell = { address: string; start: number; end: number; field?: string }
type Range = Pick<PrivacyTextRange, 'start' | 'end'>
const rowWindow = 32
// The visible text is unchanged. Source row boundaries and header references
// define the scan view independently of which rows a consumer requests.
function* spreadsheetPrivacyView(sheet: SpreadsheetSheet) {
  const fieldAt = sheetPrivacyFields(sheet)
  const title = `\n[${sheet.name}]\n`
  const firstRow = sheet.rows.keys().next().value
  let text = title, cells: Cell[] = [], bucket = -1
  let offset = 0, heading: (Range & { text: string }) | undefined
  let context: (Range & { text: string })[] = []
  const titleContext = { start: 0, end: title.length, text: title }
  for (const [row, values] of sheet.rows) {
    const nextBucket = Math.floor((row - 1) / rowWindow)
    if (bucket !== -1 && (nextBucket !== bucket || text.length >= 12_000)) {
      yield { text, cells, context }
      offset += text.length
      text = ''
      cells = []
      context = heading ? [titleContext, heading] : [titleContext]
    }
    bucket = nextBucket
    const rowStart = text.length
    let separator = ''
    for (const [column, cell] of values) {
      const address = spreadsheetAddress(row, column)
      const value = cell.formula && cell.value === undefined ? '[FORMULA_RESULT_NOT_CACHED]' : cell.text
      const label = `${separator}${address}: `
      const start = text.length + label.length, end = start + value.length
      text += label + value
      if (end > start) cells.push({ address, start, end, field: fieldAt(row, column) })
      separator = '\t'
    }
    text += '\n'
    const rowLength = text.length - rowStart
    if (rowLength <= 2_000 && (row === firstRow || [...values].some(([col]) => fieldAt(row + 1, col) !== fieldAt(row, col) && fieldAt(row + 1, col)))) {
      heading = { start: offset + rowStart, end: offset + text.length, text: text.slice(rowStart) }
    }
  }
  if (text) yield { text, cells, context }
}

type Target = { address: string; value: string; path: (string | number)[] }
export function spreadsheetToolPrivacyBlocks(sheet: SpreadsheetSheet, targets: readonly Target[]): PrivacyScanBlocks {
  if (!targets.length) return []
  const byAddress = new Map<string, Target[]>()
  for (const target of targets) {
    const matches = byAddress.get(target.address) ?? []
    matches.push(target)
    byAddress.set(target.address, matches)
  }
  const blocks: PrivacyScanBlocks = []
  for (const { text, cells, context } of spreadsheetPrivacyView(sheet)) {
    const prefix = context.map(item => item.text).join('')
    const projected = cells.flatMap(cell => (byAddress.get(cell.address) ?? []).flatMap(target => {
      const start = cell.start + prefix.length
      // A tool may return a clipped prefix, but offsets cannot cross into another representation.
      return target.value && text.slice(cell.start, cell.end).startsWith(target.value)
        ? [{ path: target.path, start, end: start + target.value.length }]
        : []
    }))
    if (projected.length && prefix.length + text.length <= 100_000) {
      const source = prefix + text
      const records = [...privacyTextRecordViews(source, classifySheetField)]
      const labels = new Map(records.flatMap(record => record.targets.map(cell => [cell.sourceStart, cell.field] as const)))
      blocks.push({ text: source, targets: projected.map(target => ({ ...target, field: labels.get(target.start) })) })
      const byOffset = new Map<number, typeof projected>()
      for (const target of projected) {
        const matches = byOffset.get(target.start) ?? []
        matches.push(target)
        byOffset.set(target.start, matches)
      }
      for (const record of records) {
        const targets = record.targets.flatMap(cell => (byOffset.get(cell.sourceStart) ?? []).flatMap(target =>
          target.end <= cell.sourceEnd ? [{ path: target.path, start: cell.start, end: cell.start + target.end - target.start, field: cell.field }] : []))
        if (targets.length && targets.length <= 400 && record.text.length <= 100_000) blocks.push({ text: record.text, targets })
      }
    }
    for (const cell of cells) byAddress.delete(cell.address)
    if (!byAddress.size) break
  }
  const columnBlocks = sheetColumnContext(sheet, targets)
  return blocks.length + columnBlocks.length <= 400 ? [...blocks, ...columnBlocks] : blocks
}

// Column inference uses the same complete addressed view as attachments. If a sheet
// exceeds the extraction envelope, keep its existing cell recognition instead.
function sheetColumnContext(sheet: SpreadsheetSheet, targets: readonly Target[]): PrivacyScanBlocks {
  let source = ''
  for (const block of spreadsheetPrivacyView(sheet)) {
    if (source.length + block.text.length > 100_000) return []
    source += block.text
  }
  const requested = new Map<string, Target[]>()
  for (const target of targets) {
    const matches = requested.get(target.address) ?? []
    matches.push(target)
    requested.set(target.address, matches)
  }
  const records = [...privacyTextRecordViews(source, classifySheetField)]
  const columnId = (column: string) => JSON.stringify([sheet.name, column])
  const selected = new Set(records.flatMap(record => record.targets.flatMap(cell => cell.address && requested.has(cell.address) ? [cell.column] : [])))
  const columns = groupPrivacyColumns(records.flatMap(record => record.targets.filter(cell => selected.has(cell.column))))
  const eligible = new Set<string>(), sampleOffsets = new Set<number>()
  for (const [column, cells] of columns) {
    const sample = samplePrivacyColumn(cells)
    if (!sample.length) continue
    eligible.add(column)
    for (const cell of sample) sampleOffsets.add(cell.sourceStart)
  }
  const blocks: PrivacyScanBlocks = []
  for (const record of records) {
    if (record.text.length > 100_000) continue
    const cells = record.targets.flatMap(cell => eligible.has(cell.column) && columnId(cell.column).length <= 64
      ? [{ cell, column: columnId(cell.column) }] : [])
    const samples = cells.filter(({ cell }) => sampleOffsets.has(cell.sourceStart))
      .map(({ cell, column }) => ({ start: cell.start, end: cell.end, field: cell.field.trim(), column }))
    const locations = cells.flatMap(({ cell, column }) => !cell.address ? [] : (requested.get(cell.address) ?? []).flatMap(target =>
      target.value === cell.value ? [{ path: target.path, start: cell.start, end: cell.end, field: cell.field.trim(), column }] : []))
    if (samples.length > 256 || locations.length > 400) return []
    if (samples.length || locations.length) blocks.push({ text: record.text, targets: locations, samples })
  }
  return blocks
}

export function spreadsheetAttachmentPrivacyView(sheets: readonly SpreadsheetSheet[], maxText: number) {
  let text = ''
  const privacyFields: PrivacyFieldSpan[] = [], privacyScanRanges: PrivacyTextRange[] = []
  for (const sheet of sheets) {
    const sheetStart = text.length
    for (const block of spreadsheetPrivacyView(sheet)) {
      const start = text.length
      const remaining = maxText + 1 - start
      text += block.text.slice(0, remaining)
      if (text.length <= maxText) privacyScanRanges.push({ start, end: text.length,
        ...(block.context.length ? { context: block.context.map(range => ({ start: sheetStart + range.start, end: sheetStart + range.end })) } : {}) })
      for (const cell of block.cells) if (cell.field && start + cell.end <= maxText) {
        privacyFields.push({ start: start + cell.start, end: start + cell.end, field: cell.field })
      }
      if (text.length > maxText) return { text, privacyFields, privacyScanRanges }
    }
  }
  return { text, privacyFields, privacyScanRanges }
}
