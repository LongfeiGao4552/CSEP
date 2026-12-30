import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { test, type TestContext } from 'node:test'
import { AppError } from '../errors/app-error'
import { inspectCustomConnector, inspectRegistryMcp, refreshCustomMcpOAuth } from '../runtime/custom-mcp'
import { CustomMcpService } from './custom-mcp-service'

const token = 'test-access-token'
const refreshed = 'test-refreshed-token'
const refresh = 'test-refresh-token'

async function body(request: IncomingMessage) {
  let text = ''
  for await (const chunk of request) text += String(chunk)
  return text
}

async function fixture(t: TestContext) {
  let origin = ''
  let client: { redirect_uris: string[]; grant_types: string[] }
  let challenge = ''
  let exchanges = 0
  let refreshes = 0
  let mode: 'approve' | 'deny' | 'wait' | 'missing-registration' = 'approve'
  let codeOnly = false
  let rejectToken = false
  let owner = { enterpriseId: 'enterprise', memberId: 'member' }
  let stored: unknown
  let opened: URL | undefined
  let notify!: () => void
  const browserOpened = new Promise<void>(resolve => { notify = resolve })
  const server = createServer(async (request, response) => {
    const send = (data: unknown) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    if (request.url === '/.well-known/oauth-protected-resource/mcp') return send({ resource: origin + '/mcp', authorization_servers: [origin], scopes_supported: ['read'] })
    if (request.url === '/.well-known/oauth-authorization-server') return send({
      issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
      ...(mode !== 'missing-registration' ? { registration_endpoint: origin + '/register' } : {}),
      ...(codeOnly ? { grant_types_supported: ['authorization_code'] } : {}),
      response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
    })
    if (request.url === '/register') {
      client = JSON.parse(await body(request))
      return send({ ...client, client_id: 'fixture-client', token_endpoint_auth_method: 'none' })
    }
    if (request.url === '/token') {
      const params = new URLSearchParams(await body(request))
      assert.equal(params.get('resource'), origin + '/mcp')
      assert.equal(params.get('client_id'), 'fixture-client')
      if (params.get('grant_type') === 'refresh_token') {
        refreshes++
        assert.equal(params.get('refresh_token'), refresh)
        return send({ access_token: refreshed, token_type: 'Bearer', expires_in: 600 })
      }
      exchanges++
      assert.equal(params.get('code'), 'test-code')
      assert.equal(params.get('redirect_uri'), client.redirect_uris[0])
      assert.equal(createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url'), challenge)
      return send({ access_token: token, token_type: 'Bearer', ...(codeOnly ? { expires_in: 10 } : { refresh_token: refresh, expires_in: 1 }) })
    }
    if (request.method !== 'POST') return response.writeHead(405).end()
    if (request.url === '/mcp' && (rejectToken || ![token, refreshed, 'test-api-key'].some(value => request.headers.authorization === 'Bearer ' + value) &&
      request.headers['x-api-key'] !== 'test-api-key')) {
      const auth = codeOnly ? 'Bearer' : 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp", scope="read"'
      return response.writeHead(401, { 'WWW-Authenticate': auth }).end('private body')
    }
    if (request.url === '/plain') return response.writeHead(401).end('private body')
    if (request.url === '/bare') return response.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end('private body')
    if (request.url === '/forbidden') return response.writeHead(403).end('private body')
    if (request.url === '/scope') return response.writeHead(403, {
      'WWW-Authenticate': 'Bearer error="insufficient_scope", scope="private body"',
    }).end('private body')
    if (request.url === '/unavailable') return response.writeHead(503).end('private body')
    const rpc = JSON.parse(await body(request)) as { id?: number; method: string }
    if (rpc.id === undefined) return response.writeHead(202).end()
    const result = rpc.method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      : { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] }
    return send({ jsonrpc: '2.0', id: rpc.id, result })
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  origin = 'http://127.0.0.1:' + address.port
  const service = new CustomMcpService({ currentScope: () => owner }, () => 1, {
    read: async () => stored,
    write: async (_owner, value) => { stored = value },
  }, inspectCustomConnector, {
    inspect: inspectRegistryMcp, refresh: refreshCustomMcpOAuth,
    open: async url => {
      const page = new URL(url)
      assert.equal(page.href.split('?')[0], origin + '/authorize')
      assert.equal(page.searchParams.get('code_challenge_method'), 'S256')
      challenge = page.searchParams.get('code_challenge') ?? ''
      const callback = new URL(page.searchParams.get('redirect_uri') ?? '')
      assert.equal(callback.hostname, '127.0.0.1')
      const invalid = new URL(callback)
      invalid.searchParams.set('state', 'wrong')
      assert.equal((await fetch(invalid)).status, 400)
      callback.searchParams.set('state', page.searchParams.get('state') ?? '')
      if (mode === 'deny') callback.searchParams.set('error', 'access_denied')
      else callback.searchParams.set('code', 'test-code')
      opened = callback
      notify()
      if (mode !== 'wait') assert.equal((await fetch(callback)).status, 200)
    },
  })
  return {
    service, owner, browserOpened, get opened() { return opened }, get stored() { return stored },
    get grantTypes() { return client.grant_types },
    get exchanges() { return exchanges }, get refreshes() { return refreshes },
    codeOnly: () => { codeOnly = true },
    rejectToken: () => { rejectToken = true },
    mode: (value: typeof mode) => { mode = value },
    switchAccount: () => { owner = { ...owner, memberId: 'other' } },
    save: (options: { authorize?: true; headers?: Record<string, string>; path?: string; requestId?: string } = {}) =>
      service.manage({ action: 'save', registry: { requestId: options.requestId ?? randomUUID(), authorize: options.authorize },
        json: JSON.stringify({ mcpServers: { sample: { url: origin + (options.path ?? '/mcp'), headers: options.headers } } }) }),
  }
}

function code(expected: string, message?: RegExp) {
  return (error: unknown): boolean => error instanceof AppError && error.code === expected &&
    (!message || message.test(error.message)) && !/private body|test-access-token|test-refresh-token/.test(error.message)
}

test('Registry probes privately, authorizes in browser, validates tools and refreshes once per account', async t => {
  const f = await fixture(t)
  await assert.rejects(f.save(), code('MCP_OAUTH_REQUIRED'))
  assert.equal(f.stored, undefined)
  assert.equal(f.opened, undefined)
  const [saved] = await f.save({ authorize: true })
  assert.equal(saved.enabled, true)
  assert.deepEqual(saved.tools, ['lookup'])
  assert.doesNotMatch(JSON.stringify(saved), /test-access-token|test-refresh-token/)
  const binding = await f.service.binding(f.owner)
  assert.ok(binding?.oauthAccessToken)
  assert.doesNotMatch(JSON.stringify(binding), /test-access-token|test-refresh-token/)
  const { id, revision } = binding.servers[0]!
  assert.deepEqual(await Promise.all([binding.oauthAccessToken(id, revision), binding.oauthAccessToken(id, revision)]), [refreshed, refreshed])
  assert.equal(f.exchanges, 1)
  assert.equal(f.refreshes, 1)
  f.switchAccount()
  assert.equal(await binding.isCurrent(id, revision), false)
  await assert.rejects(binding.oauthAccessToken(id, revision), code('AUTH_REQUIRED'))
})

test('Registry keeps header authentication and categorizes missing credentials and server failures', async t => {
  const f = await fixture(t)
  await assert.rejects(f.save({ path: '/plain' }), code('MCP_CREDENTIALS_REQUIRED'))
  await assert.rejects(f.save({ path: '/bare' }), code('MCP_CREDENTIALS_REQUIRED', /资源元数据/))
  await assert.rejects(f.save({ path: '/forbidden' }), code('MCP_CREDENTIALS_REQUIRED', /拒绝访问/))
  await assert.rejects(f.save({ path: '/scope' }), code('MCP_CREDENTIALS_REQUIRED', /权限范围不足/))
  await assert.rejects(f.save({ path: '/unavailable' }), code('INVALID_ARGUMENT', /网关暂时出错/))
  await assert.rejects(f.save({ headers: { Authorization: 'Bearer invalid' } }), code('MCP_CREDENTIALS_REQUIRED', /未接受当前请求头/))
  assert.equal(f.stored, undefined)
  const [saved] = await f.save({ headers: { 'X-API-Key': 'test-api-key' } })
  assert.equal(saved.enabled, true)
  assert.equal(f.exchanges, 0)
})

test('Registry discovers well-known OAuth metadata and uses a code-only token until reauthorization is needed', async t => {
  const f = await fixture(t)
  f.codeOnly()
  await assert.rejects(f.save(), code('MCP_OAUTH_REQUIRED'))
  const [saved] = await f.save({ authorize: true })
  assert.deepEqual(f.grantTypes, ['authorization_code'])
  const binding = await f.service.binding(f.owner)
  assert.ok(binding?.oauthAccessToken)
  assert.equal(await binding.oauthAccessToken(saved.id, binding.servers[0].revision), token)
  assert.equal(f.refreshes, 0)
  await f.service.manage({ action: 'toggle', id: saved.id, enabled: false })
  f.rejectToken()
  await assert.rejects(f.service.manage({ action: 'toggle', id: saved.id, enabled: true }), code('MCP_OAUTH_FAILED', /重新粘贴 Registry/))
  assert.equal((await f.service.manage({ action: 'list' }))[0].enabled, false)
})

test('Registry OAuth denial, unsupported registration, and cancellation never save the connection', async t => {
  const f = await fixture(t)
  f.mode('missing-registration')
  await assert.rejects(f.save({ authorize: true }), code('MCP_OAUTH_FAILED', /动态客户端注册/))
  f.mode('deny')
  await assert.rejects(f.save({ authorize: true }), code('MCP_OAUTH_FAILED', /取消或拒绝/))
  assert.equal(f.stored, undefined)
  const waiting = await fixture(t)
  waiting.mode('wait')
  const requestId = randomUUID()
  const pending = waiting.save({ authorize: true, requestId })
  const failure = assert.rejects(pending, code('MCP_OAUTH_FAILED', /取消/))
  await waiting.browserOpened
  await waiting.service.manage({ action: 'cancel-registry', requestId })
  await failure
  assert.equal(waiting.stored, undefined)
  assert.equal(waiting.exchanges, 0)
  await assert.rejects(fetch(waiting.opened!))
})
