import assert from 'node:assert/strict'
import { test } from 'node:test'
import { composerConnectorNames, requiredConnectors, withComposerConnector } from './composer-connectors'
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