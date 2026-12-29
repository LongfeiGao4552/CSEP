import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SUBMITTED_MCP_CONFIG } from '../../src/shared/custom-mcp'
import { ConversationMcpDrafts, prepareConversationMcp } from './conversation-mcp-drafts'

const owner = { enterpriseId: 'enterprise', memberId: 'member' }
const secret = 'private-test-token'
const raw = JSON.stringify({ mcpServers: { '库存 MCP': {
  url: 'https://inventory.example.test/private-endpoint?key=private-test-query',
  headers: { Authorization: 'Bearer ' + secret },
} } }, null, 2)
const fenced = '\x60\x60\x60json\n' + raw + '\n\x60\x60\x60'

test('bare and explicitly authorized configurations are staged with a safe message and preserve the next action', () => {
  const createThenQuery = '帮我创建并启用这个 MCP，然后用它查官方文档，给我一个递归列出文件的示例。'
  for (const text of [raw, fenced, '请添加库存 MCP。\n' + fenced + '\n然后查今天库存。', raw + '\n帮我添加它。',
    createThenQuery + '\n' + fenced, fenced + '\n' + createThenQuery]) {
    const prepared = prepareConversationMcp(text)
    assert.equal(prepared.config, raw)
    assert.match(prepared.prompt, /库存 MCP/)
    assert.match(prepared.prompt, /inventory\.example\.test/)
    assert.ok(prepared.prompt.includes(SUBMITTED_MCP_CONFIG))
    assert.doesNotMatch(prepared.prompt, /private-|Authorization|mcpServers/)
  }
  assert.match(prepareConversationMcp('请添加库存 MCP。\n' + fenced + '\n然后查今天库存。').prompt, /然后查今天库存/)
})

test('inspection, examples, invalid and ambiguous documents never authorize creation or expose configuration secrets', () => {
  const inputs = [
    '检查这份配置：\n' + fenced,
    '把下面这份配置解释一下：\n' + raw,
    '帮我添加库存 MCP，但不要创建连接器。\n' + raw,
    '帮我添加库存 MCP，暂不启用。\n' + raw,
    '帮我添加库存 MCP，先只检查这个配置。\n' + raw,
    '帮我添加库存 MCP，这份配置只是示例。\n' + raw,
    '添加 MCP 的示例供参考。\n' + raw,
    raw.replace('"headers":', '"unexpected":'),
    raw.replace(/}\s*$/, ''),
    raw + '\n' + fenced,
    raw.replace('"headers":', '"disabled": true, "headers":'),
  ]
  for (const text of inputs) {
    const prepared = prepareConversationMcp(text)
    assert.equal(prepared.config, undefined, text.slice(0, 22))
    assert.doesNotMatch(prepared.prompt, /private-|Authorization/)
  }
  assert.deepEqual(prepareConversationMcp('普通消息'), { prompt: '普通消息' })
})

test('creation is bound to the source, authentication revision and active run, and consumes the draft once', async () => {
  let rev = 1
  let active = true
  let writes = 0
  const drafts = new ConversationMcpDrafts(() => rev, async (scope, config, guard) => {
    guard()
    assert.deepEqual(scope, owner)
    assert.equal(config, raw)
    writes++
    return []
  })
  const input = drafts.prepare(owner, raw)
  const source = { taskId: 'task-a', messageId: 'message-a' }
  const assertActive = () => assert.equal(active, true, 'run is no longer active')
  input.stage(source)
  assert.equal(drafts.take({ ...owner, memberId: 'other' }, source, input.prompt, assertActive), undefined)
  assert.equal(drafts.take(owner, { ...source, taskId: 'other' }, input.prompt, assertActive), undefined)
  assert.equal(drafts.take(owner, source, 'edited', assertActive), undefined)
  const creation = drafts.take(owner, source, input.prompt, assertActive)
  assert.ok(creation)
  assert.equal(drafts.take(owner, source, input.prompt, assertActive), undefined)
  await Promise.all([creation.create(), creation.create()])
  assert.equal(writes, 1)
  active = false
  assert.throws(() => creation.create(), /no longer active/)
  active = true
  input.stage(source)
  rev++
  assert.equal(drafts.take(owner, source, input.prompt, assertActive), undefined)
  assert.throws(() => creation.create(), /登录|认证|身份/)
  drafts.clear()
})
