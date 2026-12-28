import { z } from 'zod'

// Client-only: points to a value in the original result, not a new model schema.
export const privacyFieldLocationsSchema = z.array(z.object({
  path: z.array(z.union([z.string().max(64), z.number().int().min(0).max(100_000)])).min(1).max(6),
  field: z.string().min(1).max(80),
}).strict()).max(400)
export type PrivacyFieldLocations = z.infer<typeof privacyFieldLocationsSchema>

export type PrivacyFieldSpan = { start: number; end: number; field: string }
export type PrivacyFieldLookup = (resultText: string, callId: string) => PrivacyFieldLocations | undefined

// Preserve the original text and offsets, including quoted CSV fields.
export function delimitedPrivacyFields(text: string, classify: (field: string) => string | undefined): PrivacyFieldSpan[] {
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
