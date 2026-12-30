import { XMLValidator } from 'fast-xml-parser'
// @ts-expect-error Existing js-yaml dependency has no local TypeScript declarations.
import { load as loadYaml, CORE_SCHEMA } from 'js-yaml'
import { groupPrivacyColumns, privacyValueFragments, samplePrivacyColumn, type PrivacyFieldSpan } from '../domain/privacy-fields'
import { columnKey, inferPrivacyColumnKind, isPrivacyBusinessField, privacyCandidates, privacyColumnCandidate, redactKnowledgeText } from '../pi/sdk/gateway-egress-privacy'
import type { Kind } from '../pi/sdk/gateway-privacy-cache'
import type { ModelSpan } from '../pi/sdk/client-privacy-model'
import type { attachmentSourceFormat } from '../../src/shared/document-formats'

export type AttachmentSourceFormat = NonNullable<ReturnType<typeof attachmentSourceFormat>>
type Slot = { start: number; end: number; field?: string; column?: string; quote?: 'json' | 'yaml' | 'source' }
type Scan = (text: string, signal: AbortSignal, scan: undefined, enabled: boolean, incomplete: () => void) => Promise<ModelSpan[]>

// Only complete, validated JSON is treated as a table. Keep lexical offsets instead
// of serializing the parsed object: formatting, duplicate keys and number lexemes survive.
function jsonSlots(text: string): Slot[] | undefined {
  let decoded: unknown
  try { decoded = JSON.parse(text) } catch { return }
  const lookup = (path: readonly (string | number)[]) => path.reduce<unknown>((node, key) =>
    node && typeof node === 'object' && Object.hasOwn(node, key) ? (node as Record<string | number, unknown>)[key] : undefined, decoded)
  const slots: Slot[] = []
  const token = /\s*("(?:[^"\\]|\\.)*"|[\[\]{},:]|[^\s\[\]{},:]+)/y
  let pos = 0
  const next = () => {
    token.lastIndex = pos
    const m = token.exec(text)
    if (!m) throw Error('JSON token')
    pos = token.lastIndex
    return { value: m[1], start: pos - m[1].length, end: pos }
  }
  const peek = () => { const at = pos; const value = next().value; pos = at; return value }
  function value(path: readonly (string | number)[], depth: number, field?: string, column?: string,
    rowSet?: readonly (string | number)[], labels?: readonly string[]) {
    if (depth > 32) throw Error('JSON depth')
    const item = next()
    if (item.value === '{') {
      if (peek() !== '}') do {
        const key = JSON.parse(next().value) as string
        next()
        if (key === 'columns' && Array.isArray(lookup([...path, 'rows']))) {
          const first = slots.length
          value([...path, key], depth + 1, key)
          slots.length = first // Column labels are structure, not cell values.
        } else value([...path, key], depth + 1, key, rowSet ? JSON.stringify([rowSet, key]) : undefined)
      } while (next().value === ',')
      else next()
    } else if (item.value === '[') {
      if (peek() === ']') { next(); return }
      const entries = lookup(path)
      const objects = Array.isArray(entries) && entries.every(entry => entry && typeof entry === 'object' && !Array.isArray(entry))
      const head = path.at(-1) === 'rows' ? lookup([...path.slice(0, -1), 'columns']) : undefined
      const table = Array.isArray(head) && head.length && head.every(label => typeof label === 'string' && label.trim() && label.length <= 80) &&
        Array.isArray(entries) && entries.every(row => Array.isArray(row) && row.length === head.length && row.every(cell => cell === null || typeof cell !== 'object'))
      let i = 0
      do {
        const index = i++
        value([...path, index], depth + 1, labels?.[index] ?? field, labels ? JSON.stringify([path.slice(0, -1), index]) : column,
          objects ? path : undefined, table ? head : undefined)
      } while (next().value === ',')
    } else if (item.value.startsWith('"')) {
      if (item.end - item.start > 2) slots.push({ start: item.start + 1, end: item.end - 1, field, column })
    } else if (field && columnKey(field) && /^-?\d/u.test(item.value)) {
      slots.push({ start: item.start, end: item.end, field, quote: 'json', column })
    }
  }
  try { value([], 0); return slots } catch { return }
}

function htmlTableFields(text: string) {
  const fields = new Map<number, { end: number; field: string; column?: string }>()
  // Only straight, text-only tables are promoted. Nested/merged or rich cells stay on the markup text path.
  for (const table of text.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table\s*>/gi)) {
    const inner = table[1]
    if (/<table\b|\b(?:rowspan|colspan)\s*=/i.test(inner)) continue
    const base = table.index! + table[0].indexOf('>') + 1
    const rows = [...inner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)].map(row => {
      const start = base + row.index! + row[0].indexOf('>') + 1
      return [...row[1].matchAll(/<(th|td)\b[^>]*>([^<]*)<\/\1\s*>/gi)].map(cell => ({
        name: cell[1].toLowerCase(), value: cell[2],
        start: start + cell.index! + cell[0].indexOf('>') + 1,
      }))
    })
    const head = rows[0]
    if (!head?.length || rows.length < 2 || !head.every(cell => cell.name === 'th' && cell.value.trim() && cell.value.trim().length <= 80) ||
        rows.slice(1).some(row => row.length !== head.length || row.some(cell => cell.name !== 'td'))) continue
    if ([...inner.matchAll(/<(?:th|td)\b/gi)].length !== rows.length * head.length) continue
    for (const row of rows.slice(1)) for (const [index, cell] of row.entries()) fields.set(cell.start, {
      end: cell.start + cell.value.length, field: head[index].value.trim(), column: `${base}:${index}`,
    })
  }
  return fields
}

function markupSlots(text: string, format: 'html' | 'xml'): Slot[] {
  const isXml = format === 'xml'
  const structured = isXml && !/<!DOCTYPE|<!ENTITY/i.test(text) && XMLValidator.validate(text) === true
  const slots: Slot[] = []
  const stack: string[] = []
  const tableFields = isXml ? undefined : htmlTableFields(text)
  // Treat HTML raw-text elements atomically so < and > inside code are not parsed as tags.
  const tags = format === 'html'
    ? /<!--[^]*?-->|<(script|style)\b(?:"[^"]*"|'[^']*'|[^<>"'])*>([^]*?)<\/\1\s*>|<![^>]*>|<\/?[A-Za-z_][\w:.-]*(?:"[^"]*"|'[^']*'|[^<>"'])*>/gi
    : /<!--[^]*?-->|<!\[CDATA\[[^]*?\]\]>|<\?[^]*?\?>|<\/?[\p{L}_:][\p{L}\p{N}\p{M}_:.-]*(?:"[^"]*"|'[^']*'|[^<>"'])*>/gu
  let cursor = 0
  const add = (start: number, end: number, tag?: string) => {
    if (start >= end || !text.slice(start, end).trim()) return
    if (format === 'html' && tag && /^(?:script|style)$/i.test(tag)) {
      slots.push(...sourceSlots(text.slice(start, end), /^style$/i.test(tag) ? 'css' : 'js').map(slot => ({ ...slot, start: slot.start + start, end: slot.end + start })))
      return
    }
    const tableField = tableFields?.get(start)
    if (tableField?.end === end) { slots.push({ start, ...tableField }); return }
    const field = structured ? tag?.split(':').at(-1) : undefined
    slots.push({ start, end, field, column: field && stack.length >= 3 ? JSON.stringify(stack) : undefined })
  }
  for (const match of text.matchAll(tags)) {
    const at = match.index!, raw = match[0]
    add(cursor, at, stack.at(-1))
    cursor = at + raw.length
    if (format === 'html' && match[1] && match[2] !== undefined) {
      const opening = /^<(?:script|style)\b(?:"[^"]*"|'[^']*'|[^<>"'])*>/i.exec(raw)?.[0]
      if (opening) add(at + opening.length, at + opening.length + match[2].length, match[1])
      continue
    }
    if (raw.startsWith('<!--')) { add(at + 4, cursor - 3); continue }
    if (raw.startsWith('<![CDATA[')) { add(at + 9, cursor - 3, stack.at(-1)); continue }
    if (raw.startsWith('<?')) continue
    const tag = /^<\/?([\p{L}\p{N}\p{M}_:.-]+)/u.exec(raw)?.[1]
    if (!tag) continue
    if (raw.startsWith('</')) {
      const index = stack.lastIndexOf(tag)
      if (index >= 0) stack.length = index
      continue
    }
    for (const attr of raw.matchAll(/\s([\w:.-]+)\s*=\s*(["'])(.*?)\2/gs)) {
      if (!attr[3]) continue
      const start = at + attr.index! + attr[0].length - attr[3].length - 1
      const field = attr[1].split(':').at(-1)
      slots.push({ start, end: start + attr[3].length, field,
        column: structured && stack.length >= 1 ? JSON.stringify([...stack, tag, '@', field]) : undefined })
    }
    if (!/\/\s*>$/u.test(raw) && (isXml || !/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i.test(tag))) stack.push(tag)
  }
  add(cursor, text.length, stack.at(-1))
  return slots
}

// A deliberately narrow YAML view: simple block mappings and sequences. Unsupported
// constructs fall back to text scanning, not guessed record/column identities.
function yamlSlots(text: string): Slot[] | undefined {
  if (/^\s*[\[{]/u.test(text) || /(?:^|\n)\s*(?:---|\.\.\.)(?:\s|$)/u.test(text)) return
  const slots: Slot[] = []
  const parents: Array<{ indent: number; name: string }> = []
  let rowIndent: number | undefined
  for (const match of text.matchAll(/[^\r\n]+/g)) {
    const line = match[0], at = match.index!
    if (/^ *#/u.test(line)) { const start = line.indexOf('#') + 1; slots.push({ start: at + start, end: at + line.length }); continue }
    if (!line.trim()) continue
    const pair = /^( *)(- +)?([\p{L}\p{N}_ .-]+):(?: +|$)(.*)$/u.exec(line)
    if (!pair) return
    const [, spaces, bullet, label, raw] = pair
    const field = label.trim(), indent = spaces.length + (bullet?.length ?? 0)
    if (!field || field.length > 80) return
    if (bullet) {
      rowIndent = spaces.length
      while (parents.length && parents.at(-1)!.indent >= rowIndent) parents.pop()
    } else if (rowIndent !== undefined && indent <= rowIndent) rowIndent = undefined
    while (parents.length && parents.at(-1)!.indent >= indent) parents.pop()
    if (!raw.trim()) { parents.push({ indent, name: field }); continue }
    if (/^[|>&*!\[\]{},]/u.test(raw)) return
    const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?\s*$/u.exec(raw)
    if (!quoted && /^["']/u.test(raw)) return
    const value = quoted ? quoted[1].slice(1, -1) : raw.replace(/ +#.*$/u, '').trimEnd()
    if (!value) continue
    const start = at + line.length - raw.length + (quoted ? 1 : 0)
    slots.push({ start, end: start + value.length, field, quote: quoted ? undefined : 'yaml',
      column: rowIndent !== undefined ? JSON.stringify([parents.map(parent => parent.name), rowIndent, field]) : undefined })
  }
  if (!slots.length) return
  try { loadYaml(text, { schema: CORE_SCHEMA }) } catch { return }
  return slots
}

function sourceSlots(text: string, language = ''): Slot[] {
  const slots: Slot[] = []
  const comments = language === 'css' ? String.raw`\/\*[^]*?\*\/`
    : language === 'py' ? String.raw`#[^\r\n]*`
    : language === 'sql' ? String.raw`\/\*[^]*?\*\/|--[^\r\n]*`
    : String.raw`\/\*[^]*?\*\/|\/\/[^\r\n]*`
  const strings = language === 'py' ? String.raw`"""[^]*?"""|'''[^]*?'''|`
    : language === 'sql' ? String.raw`'(?:[^']|'')*'|` : ''
  const literals = new RegExp(`${comments}|${strings}` + String.raw`"(?:[^"\\\r\n]|\\[^])*"|'(?:[^'\\\r\n]|\\[^])*'|` +
    '`' + String.raw`(?:[^` + '`' + String.raw`\\]|\\[^])*` + '`|' +
    String.raw`[\p{L}_$][\p{L}\p{N}_$.-]*[ \t]*[:=][ \t]*[+]?[0-9]+(?:\.[0-9]+)?(?![\w.]|[ \t]*[-+*/])`, 'gu')
  for (const match of text.matchAll(literals)) {
    const raw = match[0], at = match.index!
    const delimiter = raw[0]
    if (delimiter === '"' || delimiter === "'" || delimiter === '`') {
      const field = /([\p{L}_$][\p{L}\p{N}_$.-]{0,79})["']?[ \t]*[:=][ \t]*$/u.exec(text.slice(Math.max(0, at - 96), at))?.[1]
      const width = language === 'py' && (raw.startsWith('"""') || raw.startsWith("'''")) ? 3 : 1
      if (raw.length > width * 2) slots.push({ start: at + width, end: at + raw.length - width, field })
    } else if (/^(?:\/\*|\/\/|--|#)/u.test(raw)) {
      const start = at + (raw[0] === '#' ? 1 : 2), end = at + raw.length - (raw.startsWith('/*') ? 2 : 0)
      if (start < end) slots.push({ start, end })
    } else {
      const assignment = /^([\p{L}_$][\p{L}\p{N}_$.-]*)[ \t]*[:=][ \t]*(.*)$/u.exec(raw)
      if (assignment && columnKey(assignment[1])) slots.push({ start: at + raw.length - assignment[2].length, end: at + raw.length, field: assignment[1], quote: 'source' })
    }
  }
  return slots
}

function officeSlots(text: string, fields: readonly PrivacyFieldSpan[]): Slot[] {
  const slots: Slot[] = []
  let cursor = 0
  const prose = (end: number) => {
    for (const line of text.slice(cursor, end).matchAll(/[^\t\r\n]+/g)) {
      if (line[0].trim()) slots.push({ start: cursor + line.index!, end: cursor + line.index! + line[0].length })
    }
  }
  for (const field of fields) {
    if (!field.column || field.start < cursor || field.end > text.length || field.start >= field.end) continue
    prose(field.start)
    slots.push(field)
    cursor = field.end
  }
  prose(text.length)
  return slots
}

export async function redactAttachmentSource(text: string, format: AttachmentSourceFormat,
  settings: { types: readonly Kind[]; nerEnabled: boolean; threshold: number }, signal: AbortSignal,
  scan: Scan, replace: (kind: Kind, original: string) => string | undefined, incomplete: () => void,
  officeFields?: readonly PrivacyFieldSpan[], scanSignal = signal, extension = '') {
  const slots = officeFields ? officeSlots(text, officeFields)
    : format === 'json' ? jsonSlots(text) : format === 'yaml' ? yamlSlots(text)
    : format === 'html' || format === 'xml' ? markupSlots(text, format) : format === 'source' ? sourceSlots(text, extension) : undefined
  // Failed structural decoding stays on the text path. Do not invent fields or columns.
  if (!slots?.length) return undefined
  const targets = slots.filter(slot => !slot.field || !isPrivacyBusinessField(slot.field)).map(slot => ({ ...slot,
    value: text.slice(slot.start, slot.end), hits: [] as ModelSpan[] }))
    .filter(target => !/^\s*data:[^\s,<>]*;base64,[A-Za-z0-9+/=\s]+$/i.test(target.value))
  let incompleteNer = false
  const markIncomplete = () => { incompleteNer = true; incomplete() }
  if (settings.nerEnabled) {
    const jobs = targets.flatMap(target => [...privacyValueFragments(target.value, target.field)].map(part => ({ target, part })))
    // Scan windows stay attached to their own field. The shared scanner also inspects each paragraph independently.
    for (let i = 0; i < jobs.length; i += 24) {
      signal.throwIfAborted()
      if (scanSignal.aborted) { markIncomplete(); break }
      let input = ''
      const locations = jobs.slice(i, i + 24).map(({ target, part }) => {
        if (input) input += '\n\n'
        if (target.field) input += `${target.field}: `
        const start = input.length
        input += part.value
        return { target, start, end: input.length, offset: part.offset }
      })
      try {
        const hits = await scan(input, scanSignal, undefined, true, markIncomplete)
        for (const { target, start, end, offset } of locations) for (const [a, b, kind] of hits) {
          if (a >= start && b <= end) target.hits.push([a - start + offset, b - start + offset, kind])
        }
      } catch { signal.throwIfAborted(); markIncomplete() }
    }
  }
  const columnKinds = new Map<string, Kind>()
  if (settings.nerEnabled && !incompleteNer && settings.threshold < 1) {
    const columns = groupPrivacyColumns(targets.flatMap(target => target.column ? [{ ...target, column: target.column }] : []))
    for (const [column, values] of columns) {
      const samples = samplePrivacyColumn(values)
      const evidence = new Map(samples.map((target, index) => [String(index), target.hits]))
      const kind = inferPrivacyColumnKind(samples.map((target, index) => ({ ...target, start: 0, end: target.value.length, source: String(index) })),
        settings.threshold, settings.types, key => evidence.get(key))
      if (kind) columnKinds.set(column, kind)
    }
  }
  let cursor = 0, output = ''
  for (const target of targets) {
    if (target.start < cursor) continue
    const kind = target.column && columnKinds.get(target.column)
    const candidate = kind ? privacyColumnCandidate(kind, target.value, 0, target.field) : undefined
    const candidates = privacyCandidates(target.hits, 'ner')
    if (candidate && !target.hits.some(([a, b, kind]) => a < candidate.end && b > candidate.start && kind !== candidate.kind)) candidates.push(candidate)
    // A neutral prefix keeps scalar text out of JSON / markup dispatch; only value offsets are projected.
    const field = target.field && !/^(?:地址|详细地址|address(?:[ _-]?line[12])?|detailed[ _-]?address)$/iu.test(target.field.trim()) ? target.field : undefined
    const prefix = field ? `${field}: ` : 'Value: '
    // Project only the value. A rule must never consume the synthetic label or a syntax delimiter.
    const masked = redactKnowledgeText(prefix + target.value,
      candidates.map(candidate => ({ ...candidate, start: candidate.start + prefix.length, end: candidate.end + prefix.length })),
      settings.types, replace, target.field ? [{ start: prefix.length, end: prefix.length + target.value.length, field: target.field }] : []).markdown
    if (!masked.startsWith(prefix)) continue
    const value = masked.slice(prefix.length)
    if (value === target.value) continue
    if (target.quote === 'json' || target.quote === 'source') output += text.slice(cursor, target.start) + JSON.stringify(value)
    else if (target.quote === 'yaml' && /^[\s]*\[\[SEP_/u.test(value)) output += text.slice(cursor, target.start) + JSON.stringify(value)
    else output += text.slice(cursor, target.start) + value
    cursor = target.end
  }
  return cursor ? output + text.slice(cursor) : text
}
