import assert from 'node:assert/strict'
import { createServer, type RequestListener } from 'node:http'
import { test } from 'node:test'
import { AppError } from '../errors/app-error'
import { inspectCustomConnector } from '../runtime/custom-mcp'
import { CustomMcpService } from './custom-mcp-service'

const owner = { memberId: 'member', enterpriseId: 'enterprise' }
const privateMarker = 'synthetic-secret-do-not-display'
const oauth = 'Bearer error="invalid_token", resource_metadata="https://example.test/.well-known/' + privateMarker + '"'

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

async function withServer(listener: RequestListener, run: (url: string) => Promise<void>) {
  const server = createServer(listener)
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    await run(`http://127.0.0.1:${address.port}/mcp`)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    })
  }
}

test('MCP configuration errors identify the field and skip discovery', async () => {
  const { service, writes } = setup(async () => assert.fail('invalid config must not connect'))
  const cases: Array<[string, RegExp]> = [
    ['{"mcpServers": {,}}', /JSON 语法/],
    ['```json\n{}\n```', /反引号/],
    ['{"server":{"remotes":[{}]}}', /MCP Registry/],
    ['{}', /mcpServers/],
    ['{"mcpServers":{}}', /1 到 8/],
    ['{"mcpServers":{" ":{"url":"https://example.test/mcp"}}}', /服务名称/],
    ['{"mcpServers":{"x":{"type":"sse","url":"https://example.test/mcp"}}}', /type 仅支持/],
    [document('http://example.test/mcp'), /远程服务使用 HTTPS/],
    ['{"mcpServers":{"x":{"url":"https://example.test/mcp","headers":{"Authorization":42}}}}', /headers 应是/],
    ['{"mcpServers":{"x":{"url":"https://example.test/mcp","disabled":"yes"}}}', /disabled/],
  ]
  for (const [json, expected] of cases) {
    await assert.rejects(service.manage({ action: 'save', json }), matchesSafeError(expected))
  }
  assert.deepEqual(writes, [])
})

test('MCP discovery distinguishes HTTP, OAuth and permission failures without exposing response content', async () => {
  const cases: Array<[number, string | undefined, Record<string, string> | undefined, RegExp]> = [
    [401, oauth, undefined, /要求 OAuth 授权.*导入.*Registry.*浏览器授权/],
    [401, oauth, { Authorization: 'Bearer ' + privateMarker }, /未接受当前请求头.*令牌格式/],
    [401, undefined, undefined, /要求认证/],
    [401, undefined, { 'x-api-key': privateMarker }, /未接受当前请求头/],
    [403, 'Bearer error="insufficient_scope"', undefined, /权限范围不足/],
    [403, undefined, undefined, /拒绝访问/],
    [404, undefined, undefined, /找不到 MCP 端点/],
    [405, undefined, undefined, /不接受 MCP 连接请求/],
    [415, undefined, undefined, /请求格式/],
    [429, undefined, undefined, /请求频率/],
    [504, undefined, undefined, /网关等待超时/],
    [502, undefined, undefined, /网关暂时出错/],
    [307, undefined, undefined, /重定向/],
  ]
  const { service, writes } = setup()
  for (const [status, challenge, headers, expected] of cases) {
    let connections = 0
    await withServer((request, response) => {
      request.resume()
      connections++
      response.writeHead(status, {
        ...(challenge ? { 'WWW-Authenticate': challenge } : {}),
        ...(status === 307 ? { Location: '/unexpected' } : {}),
      }).end(privateMarker)
    }, async url => {
      await assert.rejects(service.manage({ action: 'save', json: document(url, headers) }), matchesSafeError(expected))
    })
    assert.equal(connections, 1)
  }
  assert.deepEqual(writes, [])
})

test('MCP discovery explains handshake and tool-list failures and shares feedback with enable', async () => {
  const { service, writes } = setup()
  await withServer((request, response) => {
    request.resume()
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(privateMarker)
  }, async url => {
    await assert.rejects(service.manage({ action: 'save', json: document(url) }), matchesSafeError(/MCP 握手/))
  })
  await withServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405).end()
      return
    }
    let body = ''
    for await (const part of request) body += String(part)
    const rpc = JSON.parse(body) as { method: string; id?: number }
    if (rpc.id === undefined) {
      response.writeHead(202).end()
      return
    }
    const result = rpc.method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      : { tools: [] }
    response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
  }, async url => {
    const [saved] = await service.manage({ action: 'save', json: document(url, undefined, true) })
    assert.equal(saved.enabled, false)
    await assert.rejects(service.manage({ action: 'toggle', id: saved.id, enabled: true }), matchesSafeError(/没有返回工具/))
    assert.equal((await service.manage({ action: 'list' }))[0].enabled, false)
  })
  assert.equal(writes.length, 1)
})
