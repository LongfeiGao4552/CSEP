import assert from 'node:assert/strict'
import { test } from 'node:test'
import { composerConnectorNames, customMcpConnectorIntent, requiredConnectors, requiredCustomMcps, withComposerConnector } from './composer-connectors'
import type { CustomMcpSummary } from '../../shared/custom-mcp'
import type { ConnectorId } from '../../shared/connectors'

test('all composers preserve ordinary prompts and identify the selected connector', () => {
  assert.equal(withComposerConnector('  查询本周日程  '), '查询本周日程')
  assert.equal(withComposerConnector('  \n ', 'dingtalk'), '')
  assert.equal(withComposerConnector('查询本周日程', 'dingtalk'), '请使用钉钉连接器完成以下需求：\n\n查询本周日程')
  assert.equal(withComposerConnector('查询本周日程', 'feishu'), '请使用飞书连接器完成以下需求：\n\n查询本周日程')
  assert.equal(withComposerConnector('查询明天的会议', 'tmeet'), '请使用腾讯会议连接器完成以下需求：\n\n查询明天的会议')
  assert.equal(withComposerConnector('读取未读邮件', 'qqmail'), '请使用QQ 邮箱连接器完成以下需求：\n\n读取未读邮件')
  assert.equal(withComposerConnector('读取未读邮件', 'mail-assistant'), '请使用邮件助手连接器完成以下需求：\n\n读取未读邮件')
  assert.equal(withComposerConnector('搜索项目周报', 'kdocs'), '请使用金山文档连接器完成以下需求：\n\n搜索项目周报')
  assert.equal(withComposerConnector('检查待处理 PR', 'github'), '请使用GitHub连接器完成以下需求：\n\n检查待处理 PR')
  assert.equal(withComposerConnector('查部门', 'yutong'), '请使用宇彤云 OS连接器完成以下需求：\n\n查部门')
  assert.equal(withComposerConnector('查分仓库存', 'wangdiantong'), '请使用旺店通旗舰版 ERP连接器完成以下需求：\n\n查分仓库存')
})

test('connection requests follow selected tools and explicit actions only once', () => {
  for (const id of Object.keys(composerConnectorNames) as ConnectorId[]) {
    assert.deepEqual(requiredConnectors(withComposerConnector('执行任务', id)), [id])
  }
  assert.deepEqual(requiredConnectors('使用钉钉连接器给马良泽发消息：测试'), ['dingtalk'])
  assert.deepEqual(requiredConnectors('用钉钉发消息，然后从 GitHub 查询 issue，再用钉钉发送'), ['dingtalk', 'github'])
  assert.deepEqual(requiredConnectors('不要用钉钉连接器，介绍飞书连接器。数据库的原理是什么？'), [])
})

test('explicit conversation requests detect saved disabled custom MCP services', () => {
  const mcp = (name: string, enabled = false): CustomMcpSummary => ({ id: name, name, origin: 'https://example.com', enabled, tools: [] })
  const directory = [mcp('microsoft-learn'), mcp('Team Search', true), mcp('github'), mcp('日志库')]
  assert.deepEqual(requiredCustomMcps('请用 Microsoft Learn 连接器查文档，再调用「日志库」', directory), ['microsoft-learn', '日志库'])
  assert.deepEqual(requiredCustomMcps('Use Team Search. 不要使用 Microsoft Learn，使用GitHub连接器。', directory), [])
  assert.deepEqual(requiredCustomMcps('介绍 Microsoft Learn 连接器。查询产品文档。', directory), [])
  assert.deepEqual(requiredCustomMcps('用 Microsoft Learned 查文档', directory), [])
  assert.deepEqual(requiredCustomMcps('用日志库查文档', [...directory, mcp('日志')]), ['日志库'])
  assert.deepEqual(requiredCustomMcps('用 Microsoft Learn 查文档', [...directory, mcp('Microsoft Learn')]), [])
})

test('explicit composer selection uses the exact custom MCP name', () => {
  const name = 'GitHub连接器，教程」'
  const selected = { id: 'custom-github', name }
  const record = { ...selected, origin: 'https://example.com', enabled: false, tools: [] }
  const prompt = withComposerConnector('查询文档', selected)
  assert.equal(prompt, '请使用自定义 MCP「GitHub连接器，教程」」完成以下需求：\n\n查询文档')
  assert.equal(withComposerConnector('  ', selected), '')
  assert.equal(customMcpConnectorIntent(prompt), true)
  assert.deepEqual(requiredConnectors(prompt), [])
  assert.deepEqual(requiredConnectors(withComposerConnector('请使用钉钉连接器查询日程', selected)), ['dingtalk'])
  assert.deepEqual(requiredCustomMcps(prompt, [record]), [name])
  assert.deepEqual(requiredCustomMcps(prompt, [{ ...record, enabled: true }]), [])
  assert.deepEqual(requiredCustomMcps(withComposerConnector('查询文档', { ...selected, name: 'github' }), [{ ...record, name: 'github' }]), ['github'])
  assert.deepEqual(requiredCustomMcps(withComposerConnector('查询文档', { ...selected, name: 'team-search' }),
    [{ ...record, name: 'team-search' }, { ...record, id: 'another', name: 'Team Search' }]), ['team-search'])
})
