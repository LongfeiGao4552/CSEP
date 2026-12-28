import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRegistryConfig, readRegistryImport, registryFields, registryRemoteLabel } from './mcp-registry-import'
import { parseCustomMcpConfig } from './custom-mcp'

const attorly = {
  server: {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: 'ai.attorly/attorly', title: 'Attorly', version: '1.0.0', description: 'Directory entry',
    remotes: [{ type: 'streamable-http', url: 'https://attorly.ai/api/mcp' }],
  },
  _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } },
}

function record(value: unknown) {
  const parsed = readRegistryImport(JSON.stringify(value))
  assert.ok(parsed.success && parsed.data)
  return parsed.data
}

test('imports Attorly remote and omits Registry metadata while preserving mcpServers inputs', () => {
  assert.deepEqual(createRegistryConfig(record(attorly), 0, {}), {
    success: true, json: JSON.stringify({ mcpServers: { Attorly: { type: 'streamable-http', url: 'https://attorly.ai/api/mcp' } } }),
    redactUrlPath: undefined,
  })
  const legacy = JSON.stringify({ mcpServers: { sample: { url: 'https://mcp.example/api', disabled: true } } })
  assert.deepEqual(readRegistryImport(legacy), { success: true, data: undefined })
  assert.ok(parseCustomMcpConfig(legacy).success)
  assert.match(JSON.stringify(readRegistryImport('{ nope')), /语法/)
})

test('filters unsupported transports and requires a deliberate choice between streamable endpoints', () => {
  const list = record({ server: { name: 'test/service', remotes: [
    { type: 'sse', url: 'https://mcp.example/sse' },
    { type: 'streamable-http', url: 'https://mcp.example/primary' },
    { type: 'streamable-http', url: 'https://mcp.example/fallback?filter=private' },
  ] } })
  assert.equal(list.name, 'test/service')
  assert.equal(list.remotes.length, 2)
  assert.match(registryRemoteLabel(list.remotes[0], 0), /mcp\.example\/primary$/)
  assert.match(registryRemoteLabel(list.remotes[1], 1), /mcp\.example\/fallback$/)
  assert.match(JSON.stringify(createRegistryConfig(list, -1, {})), /请选择/)
  assert.match(JSON.stringify(createRegistryConfig(list, 1, {})), /fallback/)
  assert.match(JSON.stringify(readRegistryImport(JSON.stringify({ server: { ...attorly.server,
    remotes: [{ type: 'sse', url: 'https://mcp.example/sse' }],
  } }))), /没有 CSEP 支持/)
})

test('resolves URL and header variables using fixed values, defaults, choices and format metadata', () => {
  const item = record({ server: { name: 'demo', remotes: [{ type: 'streamable-http',
    url: 'https://{tenant}.example/mcp/{path}?n={count}&secret={secret}',
    variables: {
      tenant: { value: 'us' }, path: { isRequired: true, isSecret: true },
      count: { default: '2.5', format: 'number' }, secret: { isSecret: true },
    },
    headers: [
      { name: 'Authorization', value: 'Bearer {token}', isSecret: true, variables: { token: { description: 'Credential', isSecret: true } } },
      { name: 'X-Optional', description: 'Documentation only' },
      { name: 'X-Mode', choices: ['A', 'B'], default: 'A' },
      { name: 'X-Flag', format: 'boolean', value: 'true' },
      { name: 'X-Fixed', value: 'fixed' },
      { name: 'X-Literal', value: 'literal {unmapped}' },
    ],
  }] } })
  const fields = registryFields(item.remotes[0])
  assert.ok(fields.find(field => field.key === 'url:path')?.secret)
  assert.ok(fields.find(field => field.key === 'header:0:token')?.secret)
  assert.match(JSON.stringify(createRegistryConfig(item, 0, {})), /补齐/)
  const values = { 'url:path': 'a/b', 'url:secret': 'with & spaces', 'header:0:token': 'test-key' }
  assert.match(JSON.stringify(createRegistryConfig(item, 0, { ...values, 'header:2': 'C' })), /格式/)
  const result = createRegistryConfig(item, 0, values)
  assert.ok(result.success)
  assert.deepEqual(JSON.parse(result.json), { mcpServers: { demo: {
    type: 'streamable-http', url: 'https://us.example/mcp/a%2Fb?n=2.5&secret=with%20%26%20spaces',
    headers: { Authorization: 'Bearer test-key', 'X-Mode': 'A', 'X-Flag': 'true', 'X-Fixed': 'fixed', 'X-Literal': 'literal {unmapped}' },
  } } })
  assert.equal(result.redactUrlPath, true)
})

test('accepts additional credential headers through shared validation', () => {
  const item = record(attorly)
  const result = createRegistryConfig(item, 0, {}, { name: 'X-API-Key', value: 'example-key' })
  assert.ok(result.success)
  assert.deepEqual(JSON.parse(result.json).mcpServers.Attorly.headers, { 'X-API-Key': 'example-key' })
  const invalid = createRegistryConfig(item, 0, {}, { name: 'Host', value: 'private-credential' })
  assert.ok(!invalid.success)
  assert.match(invalid.message, /保留请求头/)
  assert.doesNotMatch(invalid.message, /private-credential/)
})

test('rejects unresolved variables, secrets in origin and disallowed runtime headers', () => {
  const invalid = (remote: unknown) => createRegistryConfig(record({ server: { name: 'demo', remotes: [remote] } }), 0, {})
  assert.match(JSON.stringify(invalid({ type: 'streamable-http', url: 'https://mcp.example/{missing}' })), /缺失或无效/)
  assert.match(JSON.stringify(invalid({ type: 'streamable-http', url: 'https://{tenant}.example/mcp',
    variables: { tenant: { isSecret: true, value: 'secret' } } })), /敏感变量/)
  assert.match(JSON.stringify(invalid({ type: 'streamable-http', url: 'https://mcp.example/mcp',
    headers: [{ name: 'host', value: 'elsewhere' }] })), /保留请求头/)
})
