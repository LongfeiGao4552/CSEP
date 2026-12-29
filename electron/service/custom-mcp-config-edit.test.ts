import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { customMcpEditSnapshotSchema, type CustomMcpServer } from '../../src/shared/custom-mcp'
import { AppError } from '../errors/app-error'
import { CustomMcpService } from './custom-mcp-service'

function fixture() {
  const owner = { enterpriseId: 'enterprise', memberId: 'member' }
  let current = owner
  const store = new Map<string, unknown>()
  const calls: { config: CustomMcpServer; token?: string }[] = []
  const service = new CustomMcpService({ currentScope: () => current }, () => 1, {
    read: async scope => store.get(scope.memberId),
    write: async (scope, value) => { store.set(scope.memberId, value) },
  }, async ({ config }, token) => {
    calls.push({ config, token })
    return ['lookup']
  }, {
    inspect: async () => ({
      tools: ['lookup'],
      oauth: { accessToken: 'oauth-access-secret', refreshToken: 'oauth-refresh-secret', clientId: 'oauth-client',
        issuer: 'https://auth.example', tokenEndpoint: 'https://auth.example/token', resource: 'https://mcp.example/mcp' },
    }),
    open: async () => {},
    refresh: async () => { throw new Error('Unexpected refresh') },
  })
  return { service, calls, switchAccount: () => { current = { ...owner, memberId: 'other' } } }
}

test('reads only the selected editable configuration and retains hidden credentials when saving', async () => {
  const { service, calls } = fixture()
  const [connector] = await service.manage({ action: 'save', json: JSON.stringify({ mcpServers: {
    sample: { url: 'https://mcp.example/team/mcp?key=query-secret', headers: { 'X-API-Key': 'header-secret' }, disabled: true },
  } }) })
  assert.doesNotMatch(JSON.stringify(connector), /secret|team\/mcp/)
  const edit = customMcpEditSnapshotSchema.parse(await service.readConfig(connector.id))
  assert.deepEqual(edit.document.mcpServers.sample, {
    type: 'http', url: 'https://mcp.example/team/mcp', headers: { 'X-API-Key': null }, disabled: true,
  })
  assert.equal(edit.hiddenUrl, true)
  assert.doesNotMatch(JSON.stringify(edit), /query-secret|header-secret/)
  const copy = { ...edit.document.mcpServers.sample, disabled: false }
  const save = (config: typeof copy) => service.manage({ action: 'save', id: connector.id, editRevision: edit.revision,
    json: JSON.stringify({ mcpServers: { renamed: config } }) })
  await assert.rejects(save({ ...copy, url: 'https://other.example/mcp' }), /原连接地址/)
  assert.equal(calls.length, 0)
  const [updated] = await save(copy)
  assert.equal(updated.name, 'renamed')
  assert.equal(updated.enabled, true)
  assert.deepEqual(calls[0]?.config.headers, { 'X-API-Key': 'header-secret' })
  assert.equal(calls[0]?.config.url, 'https://mcp.example/team/mcp?key=query-secret')
  await assert.rejects(save(copy), error => error instanceof AppError && error.code === 'CONFLICT')
})

test('keeps OAuth in the main process, permits explicit replacement, and reads within the current account', async () => {
  const { service, calls, switchAccount } = fixture()
  const [connector] = await service.manage({ action: 'save', registry: { requestId: randomUUID(), redactUrlPath: true },
    json: JSON.stringify({ mcpServers: { sample: { type: 'streamable-http', url: 'https://mcp.example/private-path' } } }) })
  const edit = await service.readConfig(connector.id)
  assert.equal(edit.hasOAuth, true)
  assert.equal(edit.hiddenUrl, true)
  assert.doesNotMatch(JSON.stringify(edit), /private-path|oauth-(?:access|refresh)-secret/)
  await service.manage({ action: 'save', id: connector.id, editRevision: edit.revision, json: JSON.stringify(edit.document) })
  assert.equal(calls[0]?.token, 'oauth-access-secret')
  assert.equal(calls[0]?.config.url, 'https://mcp.example/private-path')
  const current = await service.readConfig(connector.id)
  await service.manage({ action: 'save', id: connector.id, editRevision: current.revision, json: JSON.stringify({ mcpServers: {
    sample: { ...current.document.mcpServers.sample, url: 'https://other.example/new', headers: { Authorization: 'Bearer new-key' } },
  } }) })
  assert.equal(calls[1]?.token, undefined)
  assert.equal(calls[1]?.config.headers?.Authorization, 'Bearer new-key')
  assert.equal((await service.readConfig(connector.id)).hasOAuth, false)
  switchAccount()
  await assert.rejects(service.readConfig(connector.id), error => error instanceof AppError && error.code === 'NOT_FOUND')
})
