import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { getEventListeners } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createMcpRuntime } from './pi-mcp-client'
import { mcpToolName } from '../../common/mcp-tool-name'
import { loadMcpServers, parseMcpServers } from './pi-mcp-config'
import type { McpServerConfig } from './pi-agent-runtime'
import { scheduledCustomMcpSources } from './pi-custom-mcp'
import { attachConnectorTools } from './pi-connector-tools'
import { ScheduledOperations } from '../../service/scheduled-operations'
import { scheduledCompletionIssue } from '../../../src/shared/scheduled-assessment'
import type { ScheduledOccurrence } from '../../../src/shared/scheduled-tasks'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

interface RpcRequest { id: number; method: string; params?: Record<string, unknown> }
async function serve(handler: (request: RpcRequest) => unknown, reject?: (rpc: RpcRequest, headers: IncomingHttpHeaders) => number | undefined) {
  const methods: string[] = []
  const calls: Array<{ rpc: RpcRequest; headers: IncomingHttpHeaders }> = []
  let deletes = 0
  const server = createServer(async (request, response) => {
    if (request.method === 'DELETE') { deletes++; response.writeHead(200).end(); return }
    if (request.method !== 'POST') { response.writeHead(405).end(); return }
    let body = ''
    for await (const part of request) body += String(part)
    const rpc = JSON.parse(body) as RpcRequest
    methods.push(rpc.method)
    if (rpc.method === 'tools/call') calls.push({ rpc, headers: request.headers })
    const status = reject?.(rpc, request.headers)
    if (status) { response.writeHead(status).end(); return }
    if (rpc.id === undefined) { response.writeHead(202).end(); return }
    const result = rpc.method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
      : await handler(rpc)
    response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'test-session' })
    response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { url: `http://127.0.0.1:${address.port}/mcp`, methods, calls, deletes: () => deletes }
}
const tool = { name: 'search', description: 'Search documents', inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } }, required: ['query'] } }
function config(url: string, extra: Partial<McpServerConfig> = {}): McpServerConfig {
  return { name: 'docs', transport: { type: 'streamable-http', url }, enabledTools: ['search'], ...extra }
}
async function runtime(servers: McpServerConfig[]) {
  const result = await createMcpRuntime(servers, process.cwd())
  cleanups.push(() => result.dispose())
  return result
}

it('runs custom MCP queries and conditional writes through the shared scheduled executor and operation ledger', async () => {
  let count = 30
  let writes = 0
  let token = 'token-first'
  let denyCall: number | undefined
  let businessRejected = false
  let slowQuery = false
  const inputSchema = { $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object', properties: { project: { type: 'string' } }, required: ['project'] }
  const remote = await serve(async rpc => {
    if (rpc.method === 'tools/list') return { tools: ['query', 'create-reminder', 'unplanned'].map(name => ({ name, inputSchema })) }
    if (rpc.method === 'tools/call' && rpc.params?.name === 'query') {
      if (slowQuery) await delay(8_100)
      return { content: [{ type: 'text', text: 'query complete' }], structuredContent: { count, project: 'project-1' } }
    }
    if (rpc.method === 'tools/call' && rpc.params?.name === 'create-reminder') {
      writes++
      if (businessRejected) return { content: [{ type: 'text', text: '{"success":false}' }] }
      return { content: [{ type: 'text', text: 'created' }], structuredContent: { created: true } }
    }
    throw new Error('Unexpected MCP request')
  }, rpc => rpc.method === 'tools/call' ? denyCall : undefined)
  const server = { id: '11111111-1111-4111-8111-111111111111', name: '工单', revision: 'rev-1',
    config: { type: 'streamable-http' as const, url: remote.url } }
  let enabled = true
  const source = scheduledCustomMcpSources({ servers: [server], savedNames: [server.name], isCurrent: async () => enabled,
    oauthAccessToken: async () => token }, process.cwd())[0]!
  const tools = await source.directory(AbortSignal.timeout(5000))
  const query = tools.find(item => item.originalToolName === 'query')!
  const write = tools.find(item => item.originalToolName === 'create-reminder')!
  const unplanned = tools.find(item => item.originalToolName === 'unplanned')!
  const binding = await source.binding(AbortSignal.timeout(5000))
  assert.equal(binding.servers[0]?.timeoutMs, 60_000)
  const run = { id: 'run', taskId: 'task', revision: 1, definitionId: 'def', status: 'running', attempts: [],
    plan: { status: 'ready', deliverables: [], completionRequirements: [
      { kind: 'query', id: 'source', tool: query.name, mcpArguments: { project: 'team' } },
      { kind: 'query', id: 'other', tool: query.name, mcpArguments: { project: 'other' } },
      { kind: 'action', id: 'create', tool: write.name, action: '创建提醒', target: '查询返回的项目',
        when: { queryId: 'source', path: ['count'], operator: 'gt', value: 20 },
        mcpTarget: { inputPath: ['project'], from: { queryId: 'source', path: ['project'] } },
        mcpConfirmation: { path: ['created'], equals: true } },
    ] },
  } as unknown as ScheduledOccurrence
  const data = { definitions: [{ id: 'def', revision: 1 }], occurrences: [run] } as never
  const owner = { enterpriseId: 'e', memberId: 'm' }
  const scheduled = new ScheduledOperations({ async read() { return data }, async update(_owner, mutate) { return mutate(data) } }, () => owner)
    .bind(owner, { definitionId: 'def', occurrenceId: 'run' }, 'task', 'run:1')
  const session = attachConnectorTools({ tools: [], permissions: new Map(), dispose: async () => {} }, undefined,
    process.cwd(), scheduled, undefined, { version: 1, connectors: [], customMcp: [{ ...source, tools }] })
  cleanups.push(() => session.dispose())
  const call = (toolName: string, project: string, description?: string) => session.tools.find(tool => tool.name === toolName)!
    .execute('call', { project, ...(description ? { description } : {}) }, undefined)
  const invalid = await session.tools.find(tool => tool.name === query.name)!.execute('invalid', { project: 123 }, undefined)
  assert.equal(invalid.details.notExecuted, true)
  assert.equal((await call(unplanned.name, 'team')).details.scheduledReason, 'target-unverified')
  assert.equal(remote.methods.filter(method => method === 'tools/call').length, 0)
  assert.equal((await call(write.name, 'project-1')).details.notExecuted, true)
  count = 10
  await call(query.name, 'other')
  assert.deepEqual(run.queryEvidence?.map(item => item.id), ['other'])
  await call(query.name, 'team')
  assert.equal((await call(write.name, 'project-1')).details.scheduledReason, 'condition-not-met')
  assert.equal(writes, 0)
  count = 30
  // Different parameters must not satisfy the required team query.
  assert.equal((await call(query.name, 'unrelated')).details.notExecuted, true)
  assert.equal((await call(write.name, 'project-1')).details.scheduledReason, 'condition-not-met')
  // Recheck the condition in a new execution ledger without replaying a side effect.
  run.operations = []
  token = 'token-renewed'
  denyCall = 401
  const rejected = await call(query.name, 'team')
  assert.equal(rejected.details.connectorFailure, 'authentication-required')
  assert.equal(rejected.details.notExecuted, true)
  assert.equal(rejected.details.executionUncertain, undefined)
  denyCall = 503
  assert.equal((await call(query.name, 'other')).details.executionUncertain, true)
  denyCall = undefined
  slowQuery = true
  assert.equal((await call(query.name, 'team')).details.isError, false)
  slowQuery = false
  assert.equal(remote.calls.at(-1)?.headers.authorization, 'Bearer token-renewed')
  run.operations = []
  await call(query.name, 'team')
  assert.equal((await call(write.name, 'wrong-project')).details.scheduledReason, 'target-unverified')
  assert.equal((await call(write.name, 'project-1', 'different description')).details.isError, false)
  assert.equal((await call(write.name, 'project-1')).details.isError, false)
  assert.equal(writes, 1)
  assert.match(String(remote.calls.at(-1)?.headers['idempotency-key']), /^[a-f0-9]{64}$/u)
  assert.equal(remote.calls.filter(call => call.rpc.params?.name === 'query').some(call => call.headers['idempotency-key']), false)
  assert.equal(run.operations?.find(item => item.mcpRequirementId === 'create')?.delivery?.confirmation, 'confirmed')
  assert.equal(scheduledCompletionIssue(run), undefined)
  run.operations = []
  businessRejected = true
  assert.equal((await call(write.name, 'project-1')).details.isError, true)
  assert.equal(run.operations.find(item => item.mcpRequirementId === 'create')?.status, 'failed')
  assert.equal(scheduledCompletionIssue(run)?.code, 'SCHEDULED_OUTCOME_MISSING')
  enabled = false
  assert.equal((await call(query.name, 'other')).details.connectorFailure, 'authorization-changed')
  assert.equal(writes, 2)
})

describe('MCP configuration', () => {
  it('is disabled without configuration; rejects unsafe or ambiguous configuration', async () => {
    assert.deepEqual(await loadMcpServers(undefined), [])
    assert.deepEqual(parseMcpServers([]), [])
    for (const servers of [
      [config('http://example.com/mcp')],
      [config('https://user:password@example.com/mcp')],
      [config('https://example.com/mcp', { name: '../bad' })],
      [config('https://example.com/mcp', { autoApproveTools: ['unlisted'] })],
      [config('https://example.com/mcp'), config('https://example.com/other')],
    ]) assert.throws(() => parseMcpServers(servers), /MCP configuration/)
  })
  it('reads only an explicitly provided absolute configuration path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-mcp-config-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const path = join(root, 'mcp.json')
    await writeFile(path, JSON.stringify({ servers: [config('https://example.com/mcp')] }))
    assert.equal((await loadMcpServers(path))[0]?.name, 'docs')
    await assert.rejects(loadMcpServers('mcp.json'), /absolute/)
  })
})

describe('MCP tool bridge', () => {
  it('uses the injected authenticated fetch for discovery and tool execution', async () => {
    const server = await serve(request => request.method === 'tools/list' ? { tools: [tool] } : { content: [{ type: 'text', text: 'authorized result' }] })
    const calls: string[] = []
    const authenticated: typeof fetch = async (input, init) => {
      if (init?.body) calls.push(JSON.parse(String(init.body)).method)
      return fetch(input, init)
    }
    const bridge = await createMcpRuntime([config(server.url)], process.cwd(), new Map([['docs', authenticated]]))
    cleanups.push(() => bridge.dispose())
    const result = await bridge.tools[0]!.execute('authorized', { query: 'document' }, undefined)
    assert.equal(result.content[0].text, 'authorized result')
    assert.ok(calls.includes('initialize'))
    assert.ok(calls.includes('tools/list'))
    assert.ok(calls.includes('tools/call'))
  })
  it('preserves already-decoded browser/MCP text including unrecoverable characters in place', async () => {
    const text = 'before\n\u4e2d\u6587\n\ufffd\u9225\u72b2\u7c8b\nafter'
    const server = await serve(request => request.method === 'tools/list'
      ? { tools: [tool] } : { content: [{ type: 'text', text }] })
    const bridge = await runtime([config(server.url)])
    const result = await bridge.tools[0]!.execute('snapshot', {}, undefined)
    assert.equal(result.content[0].text, text)
  })
  it('provides Chinese fallback instructions when an MCP tool has no description', async () => {
    const server = await serve(request => request.method === 'tools/list'
      ? { tools: [{ ...tool, description: undefined }] } : { content: [] })
    const bridge = await runtime([config(server.url)])
    assert.equal(bridge.tools[0]?.description, '调用 docs MCP 服务上的 search 工具。')
  })

  it('preserves long snapshots and numeric refs while still redacting credentials', async () => {
    const text = 'element ref=e1 value=123\n'.repeat(700) + 'LAST_ELEMENT Bearer private-test-token'
    const server = await serve(request => request.method === 'tools/list'
      ? { tools: [tool] } : { content: [{ type: 'text', text }] })
    const bridge = await runtime([config(server.url)])
    const result = await bridge.tools[0]!.execute('snapshot', {}, undefined)
    assert.match(result.content[0]!.text, /LAST_ELEMENT/)
    assert.match(result.content[0]!.text, /ref=e1 value=123/)
    assert.ok(!result.content[0]!.text.includes('private-test-token'))
  })

  it('still bounds oversized model results with an explicit truncation marker', async () => {
    const server = await serve(request => request.method === 'tools/list'
      ? { tools: [tool] } : { content: [{ type: 'text', text: 'x'.repeat(130_000) }] })
    const bridge = await runtime([config(server.url)])
    const result = await bridge.tools[0]!.execute('snapshot', {}, undefined)
    assert.equal(result.content[0]!.text, 'x'.repeat(128_000) + '...[truncated]')
  })

  it('does not redact public Electron and Office runtime switches as secrets in tool results', async () => {
    const script = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const m = JSON.parse(line); if (m.id === undefined) return;
        const result = m.method === 'initialize'
          ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }
          : m.method === 'tools/list' ? { tools: [${JSON.stringify(tool)}] }
          : { content: [{ type: 'text', text: 'button ref=e1 count=123' }] };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
      });
    `
    const bridge = await runtime([{ name: 'local', enabledTools: ['search'], transport: {
      type: 'stdio', command: process.execPath, args: ['-e', script], env: { ELECTRON_RUN_AS_NODE: '1',
        OFFICECLI_SKIP_UPDATE: '1', OFFICECLI_NO_AUTO_RESIDENT: '1', OFFICECLI_RESIDENT_FLUSH: 'each' },
    } }])
    const result = await bridge.tools[0]!.execute('snapshot', {}, undefined)
    assert.equal(result.content[0]!.text, 'button ref=e1 count=123')
  })

  it('discovers paginated allowlisted tools, preserves schemas and routes names/arguments', async () => {
    let received: unknown
    const server = await serve(request => {
      if (request.method === 'tools/list') return request.params?.cursor
        ? { tools: [tool] }
        : { tools: [{ ...tool, name: 'hidden' }], nextCursor: 'page-2' }
      received = request.params
      return { content: [{ type: 'text', text: 'found report.txt' }], structuredContent: { count: 1 } }
    })
    const bridge = await runtime([config(server.url)])
    assert.deepEqual(bridge.tools.map(item => item.name), ['mcp__docs__search'])
    assert.deepEqual(JSON.parse(JSON.stringify(bridge.tools[0]!.parameters)), tool.inputSchema)
    assert.equal(bridge.permissions.get('mcp__docs__search'), 'confirm-each')
    const result = await bridge.tools[0]!.execute('call-1', { query: 'report' }, undefined)
    assert.deepEqual(received, { name: 'search', arguments: { query: 'report' } })
    assert.match(result.content.map(item => item.text).join(' '), /report.txt/)
    assert.match(result.content.map(item => item.text).join(' '), /"count":1/)
    assert.equal(result.details.isError, false)
    await bridge.dispose()
    await bridge.dispose()
    assert.equal(server.deletes(), 1)
  })
  it('returns business errors to the model and never retries a tool call', async () => {
    const server = await serve(request => request.method === 'tools/list' ? { tools: [tool] } : {
      isError: true, content: [{ type: 'text', text: 'Invalid query: provide a filename' }],
    })
    const bridge = await runtime([config(server.url)])
    const result = await bridge.tools[0]!.execute('call-1', { query: '' }, undefined)
    assert.equal(result.details.isError, true)
    assert.match(result.content[0]!.text, /provide a filename/)
    assert.equal(server.methods.filter(method => method === 'tools/call').length, 1)
  })
  it('does not leak configured credentials in tool errors', async () => {
    const secret = 'private-test-credential'
    const server = await serve(request => request.method === 'tools/list' ? { tools: [tool] } : {
      content: [{ type: 'text', text: `Rejected credential ${secret}` }], isError: true,
    })
    const headerCases: Record<string, string>[] = [{ 'x-api-key': secret }, { authorization: `Bearer ${secret}` }]
    for (const headers of headerCases) {
      const bridge = await runtime([config(server.url, { transport: { type: 'streamable-http', url: server.url, headers } })])
      const result = await bridge.tools[0]!.execute('call-1', {}, undefined)
      assert.equal(JSON.stringify(result).includes(secret), false)
      assert.match(result.content[0]!.text, /redacted/)
    }
  })
  it('disables unconfigured tools and refuses missing tools rather than silently granting access', async () => {
    const server = await serve(() => ({ tools: [tool] }))
    assert.equal((await runtime([config(server.url, { enabledTools: [] })])).tools.length, 0)
    assert.deepEqual(server.methods, [])
    await assert.rejects(runtime([config(server.url, { enabledTools: ['missing'] })]), /missing/)
    assert.equal(server.deletes(), 1)
  })
  it('separates names across servers and permits only explicit auto-approval', async () => {
    const first = await serve(() => ({ tools: [tool] }))
    const second = await serve(() => ({ tools: [tool] }))
    const bridge = await runtime([config(first.url), config(second.url, { name: 'other', autoApproveTools: ['search'] })])
    assert.deepEqual(bridge.tools.map(item => item.name), ['mcp__docs__search', 'mcp__other__search'])
    assert.equal(bridge.permissions.get('mcp__other__search'), 'auto-approve')
  })
  it('forwards cancellation and reports unsupported result types without pretending success', async () => {
    const server = await serve(request => request.method === 'tools/list' ? { tools: [tool] } : {
      content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
    })
    const bridge = await runtime([config(server.url)])
    const result = await bridge.tools[0]!.execute('call-1', {}, undefined)
    assert.equal(result.details.isError, true)
    assert.match(result.content[0]!.text, /unsupported.*image/i)
    const controller = new AbortController()
    controller.abort()
    const cancelled = await bridge.tools[0]!.execute('call-2', {}, controller.signal)
    assert.equal(cancelled.details.isError, true)
    assert.match(cancelled.content[0]!.text, /cancel/i)
    assert.equal(server.methods.filter(method => method === 'tools/call').length, 1)
  })
  it('cleans up abort listeners between repeated calls on the same session signal', async () => {
    const server = await serve(request => request.method === 'tools/list' ? { tools: [tool] } : { content: [] })
    const bridge = await runtime([config(server.url)])
    const controller = new AbortController()
    for (let index = 0; index < 12; index++) {
      const result = await bridge.tools[0]!.execute(`call-${index}`, { query: 'report' }, controller.signal)
      assert.equal(result.details.isError, false)
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    }
  })
  it('bounds stuck calls and sends cancellation instead of retrying', async () => {
    let started!: () => void
    const start = new Promise<void>(resolve => { started = resolve })
    const server = await serve(request => {
      if (request.method === 'tools/list') return { tools: [tool] }
      started()
      return new Promise(() => {})
    })
    const bridge = await runtime([config(server.url, { timeoutMs: 250 })])
    const controller = new AbortController()
    const pending = bridge.tools[0]!.execute('call-1', {}, controller.signal)
    await start
    controller.abort()
    const interrupted = await pending
    assert.match(interrupted.content[0]!.text, /cancel/i)
    assert.ok('executionUncertain' in interrupted.details && interrupted.details.executionUncertain)
    const timedOut = await bridge.tools[0]!.execute('call-2', {}, undefined)
    assert.equal(timedOut.details.isError, true)
    assert.ok('executionUncertain' in timedOut.details && timedOut.details.executionUncertain)
    assert.match(timedOut.content[0]!.text, /timed out/i)
    assert.equal(server.methods.filter(method => method === 'tools/call').length, 2)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })
  it('returns malformed protocol results as actionable errors', async () => {
    const server = await serve(request => request.method === 'tools/list' ? { tools: [tool] } : { content: 'not-an-array' })
    const bridge = await runtime([config(server.url)])
    const result = await bridge.tools[0]!.execute('call-1', {}, undefined)
    assert.equal(result.details.isError, true)
    assert.match(result.content[0]!.text, /MCP tool failed/)
    assert.equal(server.methods.filter(method => method === 'tools/call').length, 1)
  })
  it('closes all connected servers after a later discovery failure', async () => {
    const first = await serve(() => ({ tools: [tool] }))
    const second = await serve(() => ({ tools: [tool], nextCursor: 'repeated' }))
    await assert.rejects(runtime([config(first.url), config(second.url, { name: 'broken' })]), /repeated.*cursor/)
    assert.equal(first.deletes(), 1)
    assert.equal(second.deletes(), 1)
  })
  it('rejects duplicate tool mappings and makes long/unsafe names provider-compatible', async () => {
    const server = await serve(() => ({ tools: [tool, tool] }))
    await assert.rejects(runtime([config(server.url)]), /collision/)
    const names = ['a.b', 'a/b', 'a'.repeat(120)].map(name => mcpToolName('docs', name))
    assert.equal(new Set(names).size, 3)
    for (const name of names) { assert.ok(name.length <= 64); assert.match(name, /^[a-zA-Z0-9_-]+$/) }
  })
  it('supports real stdio initialization, calls and process cleanup', async () => {
    const script = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const m = JSON.parse(line);
        if (m.id === undefined) return;
        const result = m.method === 'initialize'
          ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : m.method === 'tools/list' ? { tools: [${JSON.stringify(tool)}] }
          : { content: [{ type: 'text', text: 'stdio result: ' + m.params.arguments.query + ':' + process.env.PYTHONIOENCODING + ':' + process.env.PYTHONUTF8 }] };
        const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
        for (let i = 0; i < bytes.length; i++) process.stdout.write(bytes.subarray(i, i + 1));
      });
      rl.on('close', () => process.exit(0));
    `
    const bridge = await runtime([{ name: 'local', enabledTools: ['search'], transport: { type: 'stdio', command: process.execPath, args: ['-e', script] } }])
    const result = await bridge.tools[0]!.execute('call-1', { query: '\u4e2d\u6587' }, undefined)
    assert.equal(result.content[0]!.text, 'stdio result: \u4e2d\u6587:utf-8:1')
    await bridge.dispose()
  })
})
