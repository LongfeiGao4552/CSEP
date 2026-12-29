import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AppError } from '../errors/app-error'
import { inspectCustomConnector } from '../runtime/custom-mcp'
import { CustomMcpService } from './custom-mcp-service'

const owner = { memberId: 'member', enterpriseId: 'enterprise' }
const privateMarker = 'synthetic-secret-do-not-display'

function setup(inspect = inspectCustomConnector) {
  let disk: unknown
  const writes: unknown[] = []
  const service = new CustomMcpService({ currentScope: () => owner }, () => 1, {
    read: async () => disk,
    write: async (_owner, value) => { disk = value; writes.push(value) },
  }, inspect)
  return { service, writes }
}

function document(url: string, headers?: Record<string, string>, disabled?: boolean): string {
  return JSON.stringify({ mcpServers: { sample: { type: 'http', url, headers, disabled } } })
}

function matchesSafeError(expected: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof AppError)
    assert.match(error.userMessage, expected)
    assert.ok(!error.userMessage.includes(privateMarker))
    return true
  }
}

test('conversation creation discovers before saving, requires approval for saved tools, and rejects duplicate names', async () => {
  let probes = 0
  const { service, writes } = setup(async server => {
    probes++
    assert.equal(server.config.headers?.Authorization, 'Bearer ' + privateMarker)
    return ['list_items']
  })
  const raw = document('https://example.test/mcp?key=' + privateMarker, { Authorization: 'Bearer ' + privateMarker })
  const created = await service.createFromConversation(owner, raw, () => {})
  assert.equal(created[0].name, 'sample')
  assert.deepEqual(created[0].tools, ['list_items'])
  assert.doesNotMatch(JSON.stringify(created), new RegExp(privateMarker))
  assert.equal((await service.binding(owner))?.servers[0].confirmToolCalls, true)
  assert.equal(writes.length, 1)
  await assert.rejects(service.createFromConversation(owner, raw, () => {}), matchesSafeError(/名称已存在/))
  assert.equal(probes, 1)
  assert.equal(writes.length, 1)
})

test('an aborted conversation never saves a discovered custom MCP', async () => {
  const controller = new AbortController()
  const { service, writes } = setup(async (_server, _accessToken, signal) => {
    assert.equal(signal, controller.signal)
    controller.abort()
    return ['list_items']
  })
  await assert.rejects(service.createFromConversation(owner, document('https://example.test/mcp'), () => {}, controller.signal), { name: 'AbortError' })
  assert.deepEqual(writes, [])
  assert.deepEqual(await service.manage({ action: 'list' }), [])
})
