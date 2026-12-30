import { z } from 'zod'

// Client-only: points to a value in the original result, not a new model schema.
export const privacyFieldLocationsSchema = z.array(z.object({
  path: z.array(z.union([z.string().max(64), z.number().int().min(0).max(100_000)])).min(1).max(6),
  field: z.string().min(1).max(80),
}).strict()).max(400)
export type PrivacyFieldLocations = z.infer<typeof privacyFieldLocationsSchema>

export type PrivacyFieldSpan = { start: number; end: number; field: string; column?: string }
export type PrivacyFieldLookup = (resultText: string, callId: string) => PrivacyFieldLocations | undefined

const privacyPath = privacyFieldLocationsSchema.element.shape.path
// Scan context is host-only. Targets point back to values that were actually requested.
const columnScanCell = z.object({ start: z.number().int().min(0).max(100_000), end: z.number().int().min(1).max(100_000), field: z.string().max(80).optional(), column: z.string().max(64).optional() }).strict()
export const privacyScanBlocksSchema = z.array(z.object({
  text: z.string().min(1).max(100_000),
  targets: z.array(columnScanCell.extend({ path: privacyPath })).max(400),
  samples: z.array(columnScanCell.required({ column: true })).max(256).optional(),
}).strict()).max(400)
export type PrivacyScanBlocks = z.infer<typeof privacyScanBlocksSchema>
export type PrivacyScanLookup = (resultText: string, callId: string) => PrivacyScanBlocks | undefined
export type PrivacyScanCapture = (callId: string, resultText: string, blocks: PrivacyScanBlocks) => void
const textRange = z.object({ start: z.number().int().min(0).max(100_000), end: z.number().int().min(1).max(100_000) }).strict()
export const privacyTextRangesSchema = z.array(textRange.extend({ context: z.array(textRange).max(2).optional() }).strict()).max(50_000)
export type PrivacyTextRange = z.infer<typeof privacyTextRangesSchema>[number]

/** Intersect source-coordinate hits with a single target; no surrounding text is projected. */
export function spansInPrivacyRange<K extends string>(spans: readonly (readonly [number, number, K])[], start: number, end: number): [number, number, K][] {
  return spans.flatMap(([left, right, kind]) => left < end && right > start
    ? [[Math.max(left, start) - start, Math.min(right, end) - start, kind] as [number, number, K]] : [])
}

type ScanCell = { field: string; value: string }
/** Stable, source-neutral NER text. Map only the values, never the injected labels. */
export function privacyRecordView<T extends ScanCell>(cells: readonly T[]) {
  let text = ''
  const targets = cells.flatMap(cell => {
    const field = cell.field.trim()
    if (!field || !cell.value.trim()) return []
    if (text) text += '\n'
    text += `${field}: `
    const start = text.length
    text += cell.value
    return [{ ...cell, start, end: text.length }]
  })
  return { text, targets }
}

export function* privacyValueFragments(value: string, field = '') {
  // The shipped Unigram tokenizer has no byte fallback; leave space for normalization and special tokens.
  const budget = Math.max(64, 320 - field.normalize('NFKC').length - 2)
  const units: Array<{ offset: number; cost: number }> = []
  let offset = 0
  for (const character of value) {
    units.push({ offset, cost: Math.max(1, character.normalize('NFKC').length) })
    offset += character.length
  }
  let end = 0, cost = 0
  for (let start = 0; start < units.length;) {
    while (end < units.length && cost + units[end].cost <= budget) cost += units[end++].cost
    const from = units[start].offset
    yield { value: value.slice(from, units[end]?.offset ?? value.length), offset: from }
    if (end === units.length) break
    do { cost -= units[start++].cost } while (cost > Math.min(96, Math.floor(budget / 3)))
  }
}

type TextCell = ScanCell & { sourceStart: number; sourceEnd: number; column: string; address?: string }

const absentColumnValue = /^(?:n\/?a|n\/d|null|undefined|none|无|暂无|不适用|[-—–]+|\[\[SEP_[^\r\n]*\]\]|\[FORMULA_RESULT_NOT_CACHED\])$/iu
export function columnSampleKey(value: string): string | undefined {
  const key = value.normalize('NFKC').trim()
  return key && !absentColumnValue.test(key) ? key : undefined
}

export type PrivacyColumnCell = { column: string; field?: string; value: string }
export function groupPrivacyColumns<T extends PrivacyColumnCell>(cells: Iterable<T>): Map<string, T[]> {
  const columns = new Map<string, T[]>()
  for (const cell of cells) {
    if (!columnSampleKey(cell.value)) continue
    const column = columns.get(cell.column)
    if (column) column.push(cell)
    else columns.set(cell.column, [cell])
  }
  return columns
}

/** Fixed, evenly spaced evidence from the same decoded result, not from each requested slice. */
export function samplePrivacyColumn<T extends { value: string }>(cells: readonly T[]): readonly T[] {
  const byValue = new Map<string, T>()
  for (const cell of cells) {
    const key = columnSampleKey(cell.value)
    if (key && !byValue.has(key)) byValue.set(key, cell)
  }
  const distinct = [...byValue.values()]
  if (distinct.length <= 32) return distinct
  return Array.from({ length: 32 }, (_, index) => distinct[Math.floor(index * (distinct.length - 1) / 31)]!)
}
const labelCell = /^[\p{L}_][\p{L}\p{N} _./（）()-]{0,63}$/u

export const hasDatabaseTsvHeading = (text: string) => /^[ \t]*Results:[ \t]*(?:\r\n|\n|\r)/i.test(text)

/** The MCP renders values without escaping. Validate shape before assigning any column. */
export function databaseTsvCells(text: string): Array<TextCell & { row: number }> | undefined {
  if (!hasDatabaseTsvHeading(text)) return
  const lines = [...text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)].map(match => ({
    value: match[0].replace(/[\r\n]+$/, ''), start: match.index!,
  }))
  let last = lines.length - 1
  while (last > 0 && /^[ ]*$/.test(lines[last].value)) last--
  const footer = /^Total rows:[ \t]*(\d+)[ \t]*$/i.exec(lines[last].value)
  if (!footer) return
  const count = Number(footer[1])
  let head = 1
  while (head < last && /^[ ]*$/.test(lines[head].value)) head++
  if (head + 1 >= last || !/^-{3,}[ \t]*$/.test(lines[head + 1].value)) return
  const fields = lines[head].value.split('\t').map(value => value.trim())
  if (fields.length > 256 || fields.some(value => !value || value.length > 80 || /[\x00-\x1f]/.test(value))) return
  const first = head + 2
  const end = first + count
  if (!Number.isSafeInteger(count) || end > last || count * fields.length > 50_000 ||
    lines.slice(end, last).some(line => !/^[ ]*$/.test(line.value))) return
  const cells: Array<TextCell & { row: number }> = []
  for (let i = first; i < end; i++) {
    const values = lines[i].value.split('\t')
    if (values.length !== fields.length) return
    let offset = lines[i].start
    for (const [j, value] of values.entries()) {
      if (value.trim()) cells.push({ row: i - first, field: fields[j], column: String(j), value, sourceStart: offset, sourceEnd: offset + value.length })
      offset += value.length + 1
    }
  }
  return cells
}

/** GFM-style pipe tables, with exact source offsets and no inference inside code fences. */
export function markdownTableFields(text: string): PrivacyFieldSpan[] {
  type Cell = { value: string; start: number; end: number }
  const lines = [...text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)].map(m => ({ value: m[0].replace(/[\r\n]+$/u, ''), start: m.index! }))
  const split = (line: typeof lines[number]): Cell[] | undefined => {
    const raw = line.value
    if (/^(?: {4}|\t)/u.test(raw)) return
    const pipes: number[] = []
    let slashes = 0
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === '|' && slashes % 2 === 0) pipes.push(i)
      slashes = raw[i] === '\\' ? slashes + 1 : 0
    }
    if (!pipes.length) return
    const first = pipes[0], last = pipes.at(-1)!
    const leading = !raw.slice(0, first).trim(), trailing = !raw.slice(last + 1).trim()
    if (leading) pipes.shift()
    if (trailing && pipes.at(-1) === last) pipes.pop()
    const start = leading ? first + 1 : 0, end = trailing ? last : raw.length
    const cells: Cell[] = []
    let left = start
    for (const right of [...pipes, end]) {
      if (right < left) return
      const part = raw.slice(left, right), value = part.trim()
      const first = line.start + left + part.length - part.trimStart().length
      cells.push({ value, start: first, end: first + value.length })
      left = right + 1
    }
    return cells
  }
  const fields: PrivacyFieldSpan[] = []
  let fence: string | undefined
  for (let i = 0; i + 1 < lines.length;) {
    const line = lines[i++]
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line.value)
    if (marker) {
      if (!fence) fence = marker[1]
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
      continue
    }
    if (fence || /^ {0,3}(?:>|[-+*] |\d+[.)] )/u.test(line.value)) continue
    const head = split(line), divider = split(lines[i])
    if (!head?.length || head.length > 256 || divider?.length !== head.length ||
      !divider.every(cell => /^:?-{3,}:?$/u.test(cell.value))) continue
    const labels = head.map(cell => cell.value.replace(/^(\*\*|__|`)(.+)\1$/u, '$2').trim())
    if (labels.some(label => !label || label.length > 80 || /[<>\x00-\x1f]/u.test(label))) continue
    i++
    const table: PrivacyFieldSpan[] = []
    let valid = true
    for (; i < lines.length; i++) {
      const body = lines[i]
      if (/^ {0,3}(?:`{3,}|~{3,}|>|[-+*] |\d+[.)] )/u.test(body.value)) break
      const row = split(body)
      if (!row) break
      if (row.length !== labels.length) { valid = false; continue }
      if (!valid) continue
      for (const [col, cell] of row.entries()) {
        if (!cell.value) continue
        const code = /^(`+)([^`]+)\1$/u.exec(cell.value)
        const wrapper = code?.[1].length ?? 0
        table.push({ start: cell.start + wrapper, end: cell.end - wrapper, field: labels[col], column: `md:${line.start}:${col}` })
        if (fields.length + table.length >= 50_000) return fields
      }
    }
    if (valid) fields.push(...table)
  }
  return fields
}

/** Recognize a bounded table section; never infer columns from arbitrary one-column prose. */
export function* privacyTextRecordViews(text: string, classify: (field: string) => string | undefined) {
  const markdown = markdownTableFields(text)
  if (markdown.length) {
    for (const cell of markdown) yield privacyRecordView<TextCell>([{ field: cell.field, value: text.slice(cell.start, cell.end),
      sourceStart: cell.start, sourceEnd: cell.end, column: cell.column! }])
    return
  }
  const lines = [...text.matchAll(/[^\r\n]+/g)].map(match => ({ text: match[0], start: match.index! }))
  const wrapped = /^\s*Results:\s*$/iu.test(lines[0]?.text ?? '') && /^\s*Total rows:\s*\d+\s*$/iu.test(lines.at(-1)?.text ?? '')
  const addressed = /^\s*\[[^\r\n\]]+\][ \t]*[\r\n][\s\S]*?^[A-Z]{1,3}\d+: /m.test(text)
  const separator = (line: string) => /^[\s=+|-]+$/.test(line)
  if (addressed) {
    let fields = new Map<string, string>(), section = 0
    for (const line of lines) {
      if (/^\[[^\]]+\]$/.test(line.text.trim())) { fields = new Map(); section = line.start; continue }
      const entries = [...line.text.matchAll(/(?:^|\t)(([A-Z]{1,3})\d+): (.*?)(?=\t[A-Z]{1,3}\d+: |$)/g)].map(match => {
        const value = match[3], sourceEnd = line.start + match.index! + match[0].length
        return { address: match[1], col: match[2], value, sourceStart: sourceEnd - value.length, sourceEnd }
      })
      if (!entries.length) continue
      if (!fields.size || (entries.every(cell => labelCell.test(cell.value.trim())) && entries.some(cell => classify(cell.value)))) {
        if (entries.every(cell => labelCell.test(cell.value.trim()))) {
          fields = new Map(entries.map(cell => [cell.col, cell.value])); section = line.start
        }
        continue
      }
      const cells = entries.flatMap(cell => { const field = fields.get(cell.col); return field ? [{ ...cell, field, column: `${section}:${cell.col}` }] : [] })
      if (cells.length) yield privacyRecordView(cells)
    }
    return
  }
  const hasDivider = wrapped && lines.length > 3 && separator(lines[2].text)
  const body = wrapped ? lines.slice(1, -1).filter((_, index) => !hasDivider || index !== 1) : lines
  const head = body[0]
  if (!head || body.length < 2) return
  const delimiter = ['\t', ',', ';'].find(value => head.text.includes(value))
  if (!delimiter && !wrapped) return
  const split = (line: typeof head): { value: string; sourceStart: number; sourceEnd: number }[] => {
    const cells = delimiter ? line.text.split(delimiter) : [line.text]
    let at = line.start
    return cells.map(value => {
      const sourceStart = at
      at += value.length + 1
      return { value, sourceStart, sourceEnd: at - 1 }
    })
  }
  const headers = split(head).map(cell => cell.value.trim())
  if (!headers.every(field => labelCell.test(field)) || new Set(headers).size !== headers.length) return
  // Quoted or multiline CSV is handled by the existing raw-text/rule path until it can be mapped losslessly here.
  if (body.some(line => line.text.includes('"') || split(line).length !== headers.length)) return
  for (const line of body.slice(1)) {
    const cells: TextCell[] = split(line).map((cell, i) => ({ ...cell, field: headers[i], column: String(i) }))
    yield privacyRecordView(cells)
  }
}

// Preserve the original text and offsets, including quoted CSV fields.
export function delimitedPrivacyFields(text: string, classify: (field: string) => string | undefined): PrivacyFieldSpan[] {
  if (/^\s*Results:[ \t]*\r?\n/iu.test(text)) {
    const wrapped = [...privacyTextRecordViews(text, classify)].flatMap(view => view.targets.flatMap(cell =>
      classify(cell.field) ? [{ start: cell.sourceStart, end: cell.sourceEnd, field: cell.field }] : []))
    if (wrapped.length) return wrapped
  }
  if (!/[,\t;]/.test(text) || /^(?:\s*```|\s*~~~)/.test(text)) return []
  const directive = /^\ufeff?sep=([,\t;])(?:\r\n|\r|\n)/i.exec(text)
  const sourceStart = directive?.[0].length ?? (text.startsWith('\ufeff') ? 1 : 0)
  const mode = /^\s*\[[^\r\n\]]+\][ \t]*[\r\n][\s\S]*?^[A-Z]{1,3}\d+: /m.test(text) ? 'address' : 'delimited'
  const sections: { index: number; text: string }[] = []
  if (mode === 'address') {
    const headings = [...text.matchAll(/^\[[^\r\n\]]+\][ \t]*(?:\r\n|\n|\r)/gm)]
    for (const [i, heading] of headings.entries()) {
      const index = heading.index! + heading[0].length
      sections.push({ index, text: text.slice(index, headings[i + 1]?.index ?? text.length) })
    }
  } else sections.push({ index: sourceStart, text: text.slice(sourceStart) })
  const spans: PrivacyFieldSpan[] = []
  for (const section of sections) {
    const rows: { col: number; start: number; end: number; value: string }[][] = []
    if (mode === 'address') {
      for (const line of section.text.matchAll(/[^\r\n]+/g)) {
        const row: (typeof rows)[number] = []
        for (const match of line[0].matchAll(/(?:^|\t)([A-Z]{1,3})\d+: (.*?)(?=\t[A-Z]{1,3}\d+: |$)/g)) {
          const col = [...match[1]].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0)
          const start = section.index + line.index! + match.index! + match[0].length - match[2].length
          row.push({ col, start, end: start + match[2].length, value: match[2] })
        }
        if (row.length) rows.push(row)
      }
    } else {
      // A delimited table needs recognizable headings; ragged rows may omit trailing cells.
      const sample = section.text.split(/\r?\n/, 8)
      const delimiter = directive?.[1] ?? (sample.some(line => line.includes('\t')) ? '\t' : sample.some(line => line.includes(',')) ? ',' : ';')
      let row: (typeof rows)[number] = [], offset = 0
      while (offset < section.text.length) {
        const begin = offset
        let start = begin, end: number, value: string
        if (section.text[offset] === '"') {
          start = ++offset
          while (offset < section.text.length) {
            if (section.text[offset] !== '"') offset++
            else if (section.text[offset + 1] === '"') offset += 2
            else break
          }
          if (offset === section.text.length) return []
          end = offset++
          value = section.text.slice(start, end).replaceAll('""', '"')
          if (offset < section.text.length && ![delimiter, '\r', '\n'].includes(section.text[offset])) return []
        } else {
          while (offset < section.text.length && ![delimiter, '\r', '\n'].includes(section.text[offset])) offset++
          end = offset
          value = section.text.slice(start, end)
        }
        row.push({ col: row.length + 1, start: start + section.index, end: end + section.index, value })
        if (section.text[offset] === delimiter) {
          offset++
          if (offset < section.text.length) continue
          row.push({ col: row.length + 1, start: text.length, end: text.length, value: '' })
        } else if (section.text[offset++] === '\r' && section.text[offset] === '\n') offset++
        if (row.some(cell => cell.value.trim())) rows.push(row)
        else rows.push([])
        row = []
      }
      if (!rows.some(row => row.length >= 2 && row.some(cell => classify(cell.value)))) continue
    }
    const fieldAt = privacyHeaders(rows.map((row, i) => [i, row.map(cell => [cell.col, cell.value] as const)]), classify)
    for (const [index, row] of rows.entries()) for (const cell of row) {
      const field = fieldAt(index, cell.col)
      if (field && cell.end > cell.start && cell.value === text.slice(cell.start, cell.end)) spans.push({ start: cell.start, end: cell.end, field })
    }
  }
  return spans.sort((a, b) => a.start - b.start)
}
export type PrivacyRows = Iterable<readonly [number, Iterable<readonly [number, string]>]>

// Resolve against the source rows rather than the current page. Require a row
// of labels (or one explicit field on its own), not a title or an arbitrary value.
export function privacyHeaders(rows: PrivacyRows, classify: (field: string) => string | undefined) {
  const regions: { row: number; fields: ReadonlyMap<number, string> }[] = []
  for (const [row, entries] of rows) {
    const cells = [...entries].filter(([, value]) => value.trim())
    const labels = cells.filter(([, value]) => /^[\p{L}][\p{L}\p{N} _./（）()-]{0,47}$/u.test(value.trim()))
    const fields = new Map(cells.flatMap(([col, value]) => {
      const field = value.trim()
      return classify(field) ? [[col, field] as const] : []
    }))
    if (fields.size && labels.length === cells.length)
      regions.push({ row, fields })
    else if (!cells.length || (labels.length === cells.length && labels.length >= 2 &&
      labels.some(([, value]) => /^(?:工号|订单号|订单编号|单价|金额|数量|部门|岗位|合计|项目|商品|sku|amount|order[ _-]?id|department)$/iu.test(value.trim()))))
      regions.push({ row, fields: new Map() })
  }
  return (row: number, column: number) => {
    let low = 0, high = regions.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (regions[mid].row <= row) low = mid + 1
      else high = mid
    }
    const region = regions[low - 1]
    return region && region.row < row ? region.fields.get(column) : undefined
  }
}
