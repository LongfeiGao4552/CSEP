import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  filterAndRankSlashItems,
  groupSlashItems,
  highlightSlashText,
  insertSlashTrigger,
  removeSlashQuery,
  slashCommandQuery,
  type SlashSearchableItem,
} from './slash-command'

test('activates slash queries at line start or after whitespace, including full-width slash', () => {
  assert.deepEqual(slashCommandQuery('/', 1), { start: 0, end: 1, query: '' })
  assert.deepEqual(slashCommandQuery('/ding', 5), { start: 0, end: 5, query: 'ding' })
  assert.deepEqual(slashCommandQuery('帮我整理 /报表', 8), { start: 5, end: 8, query: '报表' })
  assert.deepEqual(slashCommandQuery('第一行\n／技能', 7), { start: 4, end: 7, query: '技能' })
  assert.deepEqual(slashCommandQuery('先 /sql 再汇总', 6), { start: 2, end: 6, query: 'sql' })
})

test('does not activate slash queries inside URLs, dates, paths, Chinese slash pairs, or code', () => {
  for (const sample of [
    'https://example.com/path',
    '2026/12/30',
    'src/shared/slash',
    '销售/库存对比',
    'A/B测试',
    '`/skill',
    '```ts\n/skill',
    '~~~\n/skill',
    '/a/b',
    '/ding ',
  ]) {
    assert.equal(slashCommandQuery(sample, sample.length), null, `expected null for ${sample}`)
  }
})

test('removes active slash query cleanly without leaving duplicate spaces', () => {
  assert.deepEqual(removeSlashQuery('/ding', { start: 0, end: 5, query: 'ding' }), { text: '', caret: 0 })
  assert.deepEqual(removeSlashQuery('帮我 /ding 导出表格', { start: 3, end: 8, query: 'ding' }), { text: '帮我 导出表格', caret: 3 })
  assert.deepEqual(removeSlashQuery('帮我 /ding', { start: 3, end: 8, query: 'ding' }), { text: '帮我 ', caret: 3 })
})

test('inserts slash trigger from toolbar with smart leading space and respects maxLength', () => {
  assert.deepEqual(insertSlashTrigger('', 0, 0), { text: '/', caret: 1, query: { start: 0, end: 1, query: '' } })
  assert.deepEqual(insertSlashTrigger('分析数据', 4, 4), { text: '分析数据 /', caret: 6, query: { start: 5, end: 6, query: '' } })
  assert.deepEqual(insertSlashTrigger('分析数据 ', 5, 5), { text: '分析数据 /', caret: 6, query: { start: 5, end: 6, query: '' } })
  assert.equal(insertSlashTrigger('abcd', 4, 4, 5), null)
})

test('ranks pinned items first, connected tools before disconnected, and matches keywords', () => {
  const items: SlashSearchableItem[] = [
    { key: 'skill:a', kind: 'skill', name: '周报汇总', description: '整理团队周报' },
    { key: 'skill:b', kind: 'skill', name: '订单导出', description: '导出本月订单到 Excel' },
    { key: 'connector:github', kind: 'tool', name: 'GitHub', description: '仓库与代码', keywords: ['git', 'gh'], connected: false },
    { key: 'connector:dingtalk', kind: 'tool', name: '钉钉', description: '文档与办公', keywords: ['ding', 'dd'], connected: true },
    { key: 'cmd:file', kind: 'command', name: '引用文件', description: '唤起 @ 引用文件', keywords: ['file', 'at'] },
  ]
  const pinned = new Set(['skill:b'])
  const all = filterAndRankSlashItems(items, '', pinned, 'all')
  assert.deepEqual(all.map(item => item.key), ['skill:b', 'skill:a', 'connector:dingtalk', 'connector:github', 'cmd:file'])
  assert.deepEqual(groupSlashItems(all).map(group => [group.kind, group.items.length]), [
    ['skill', 2],
    ['tool', 2],
    ['command', 1],
  ])
  assert.deepEqual(filterAndRankSlashItems(items, 'gh', pinned, 'all').map(item => item.key), ['connector:github'])
  assert.deepEqual(filterAndRankSlashItems(items, 'Excel', pinned, 'skill').map(item => item.key), ['skill:b'])
  assert.deepEqual(filterAndRankSlashItems(items, '', pinned, 'tool').map(item => item.key), ['connector:dingtalk', 'connector:github'])
})

test('highlights first case-insensitive match safely', () => {
  assert.deepEqual(highlightSlashText('dingtalk-aicard', 'CARD'), [
    { text: 'dingtalk-ai', matched: false },
    { text: 'card', matched: true },
  ])
  assert.deepEqual(highlightSlashText('钉钉表格', ''), [{ text: '钉钉表格', matched: false }])
})
