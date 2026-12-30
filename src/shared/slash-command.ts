import type { ConnectorId } from './connectors'

export interface SlashQuery {
  start: number
  end: number
  query: string
}

export type SlashItemKind = 'skill' | 'tool' | 'command'
export type SlashCategoryFilter = 'all' | SlashItemKind

export interface SlashSearchableItem {
  key: string
  kind: SlashItemKind
  name: string
  description?: string
  keywords?: readonly string[]
  connected?: boolean
  selected?: boolean
  pinnable?: boolean
}

export interface HighlightSegment {
  text: string
  matched: boolean
}

export const CONNECTOR_SEARCH_KEYWORDS: Readonly<Record<ConnectorId, readonly string[]>> = {
  database: ['database', 'db', 'sql', 'mysql', 'postgres', 'postgresql', 'sqlite', 'oracle', 'mariadb', '数据库', '数据工具'],
  wangdiantong: ['wangdiantong', 'wdt', 'erp', '旺店通', '订单', '库存', '采购', '电商'],
  yutong: ['yutong', 'yt', '宇彤', '宇彤云', '企业管理'],
  'cad-toolbox': ['cad', '3d', 'step', 'build123d', '建模', '工程图', '图纸'],
  douyin: ['douyin', 'dy', 'tiktok', '抖音', '短视频', '作品', '选题'],
  github: ['github', 'git', 'gh', 'repo', 'issue', 'pr', 'pull request', '代码', '仓库'],
  kdocs: ['kdocs', 'wps', '金山', '金山文档', '云文档', '表格'],
  'mail-assistant': ['mail', 'email', 'imap', 'smtp', 'gmail', '163', '126', 'icloud', '邮件', '邮件助手', '邮箱'],
  qqmail: ['qq', 'qqmail', 'mail', 'email', '邮箱', '邮件'],
  tmeet: ['tmeet', 'meeting', 'tencent', '腾讯会议', '会议', '纪要', '录制'],
  wecom: ['wecom', 'wxwork', 'qw', '企微', '企业微信', '机器人', '审批'],
  feishu: ['feishu', 'lark', 'fs', '飞书', '多维表格', '文档', '知识库', '日历'],
  dingtalk: ['dingtalk', 'ding', 'dd', 'dws', '钉钉', '钉盘', 'ai表格', '听记', '审批', '待办'],
}

/**
 * Detect a `/` or full-width `／` trigger at the caret.
 * Only activates at start of input, start of line, or after whitespace,
 * avoiding false triggers inside URLs, file paths, dates (2026/12/30),
 * Chinese slash pairs (销售/库存), and code blocks.
 */
export function slashCommandQuery(text: string, caret: number): SlashQuery | null {
  if (caret <= 0 || caret > text.length) return null
  const prefix = text.slice(0, caret)
  if ((prefix.match(/^\s*(?:```|~~~)/gm)?.length ?? 0) % 2) return null
  if ((prefix.match(/`/g)?.length ?? 0) % 2) return null
  const match = /(^|\s)[/／]([^\s/／`\\]*)$/u.exec(prefix)
  if (!match) return null
  const start = match.index + match[1].length
  return { start, end: caret, query: match[2] }
}

/** Remove the active `/query` range while keeping surrounding spacing tidy. */
export function removeSlashQuery(text: string, target: SlashQuery): { text: string; caret: number } {
  const before = text.slice(0, target.start)
  const after = text.slice(target.end)
  if (before.endsWith(' ') && after.startsWith(' ')) {
    return { text: before + after.slice(1), caret: before.length }
  }
  return { text: before + after, caret: before.length }
}

/** Insert a `/` trigger from a toolbar button, adding a leading space when needed. */
export function insertSlashTrigger(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  maxLength?: number,
): { text: string; caret: number; query: SlashQuery } | null {
  const before = text.slice(0, selectionStart)
  const after = text.slice(selectionEnd)
  const needsSpace = before.length > 0 && !/\s$/u.test(before)
  const insertion = needsSpace ? ' /' : '/'
  const next = before + insertion + after
  if (typeof maxLength === 'number' && maxLength >= 0 && next.length > maxLength) return null
  const start = before.length + (needsSpace ? 1 : 0)
  const end = start + 1
  return { text: next, caret: end, query: { start, end, query: '' } }
}

const KIND_ORDER: Readonly<Record<SlashItemKind, number>> = {
  skill: 0,
  tool: 1,
  command: 2,
}

function matchScore(item: SlashSearchableItem, normalizedQuery: string): number {
  if (!normalizedQuery) return 0
  const name = item.name.toLocaleLowerCase()
  if (name === normalizedQuery) return 100
  if (name.startsWith(normalizedQuery)) return 80
  if (name.includes(normalizedQuery)) return 60
  const keywords = item.keywords ?? []
  for (const keyword of keywords) {
    const lower = keyword.toLocaleLowerCase()
    if (lower === normalizedQuery) return 75
    if (lower.startsWith(normalizedQuery)) return 55
    if (lower.includes(normalizedQuery)) return 45
  }
  const description = item.description?.toLocaleLowerCase() ?? ''
  if (description.includes(normalizedQuery)) return 30
  return -1
}

export function filterAndRankSlashItems<T extends SlashSearchableItem>(
  items: readonly T[],
  query: string,
  pinnedKeys: ReadonlySet<string>,
  filter: SlashCategoryFilter = 'all',
): T[] {
  const normalized = query.trim().toLocaleLowerCase()
  const ranked: Array<{ item: T; index: number; score: number; pinned: boolean }> = []
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (filter !== 'all' && item.kind !== filter) continue
    const score = matchScore(item, normalized)
    if (score < 0) continue
    ranked.push({ item, index, score, pinned: pinnedKeys.has(item.key) })
  }
  ranked.sort((a, b) => {
    const kindDiff = KIND_ORDER[a.item.kind] - KIND_ORDER[b.item.kind]
    if (kindDiff !== 0) return kindDiff
    if (normalized) {
      const scoreDiff = b.score - a.score
      if (scoreDiff !== 0) return scoreDiff
    }
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.item.kind === 'tool' && Boolean(a.item.connected) !== Boolean(b.item.connected)) {
      return a.item.connected ? -1 : 1
    }
    if (!normalized && Boolean(a.item.selected) !== Boolean(b.item.selected)) {
      return a.item.selected ? -1 : 1
    }
    return a.index - b.index
  })
  return ranked.map(entry => entry.item)
}

export function groupSlashItems<T extends SlashSearchableItem>(
  items: readonly T[],
): Array<{ kind: SlashItemKind; items: T[] }> {
  const groups = new Map<SlashItemKind, T[]>()
  for (const item of items) {
    const bucket = groups.get(item.kind)
    if (bucket) bucket.push(item)
    else groups.set(item.kind, [item])
  }
  return (['skill', 'tool', 'command'] as const)
    .filter(kind => (groups.get(kind)?.length ?? 0) > 0)
    .map(kind => ({ kind, items: groups.get(kind)! }))
}

export function highlightSlashText(text: string, query: string): HighlightSegment[] {
  const term = query.trim()
  if (!term || !text) return text ? [{ text, matched: false }] : []
  const lower = text.toLocaleLowerCase()
  const needle = term.toLocaleLowerCase()
  const index = lower.indexOf(needle)
  if (index < 0) return [{ text, matched: false }]
  const segments: HighlightSegment[] = []
  if (index > 0) segments.push({ text: text.slice(0, index), matched: false })
  segments.push({ text: text.slice(index, index + term.length), matched: true })
  if (index + term.length < text.length) segments.push({ text: text.slice(index + term.length), matched: false })
  return segments
}
