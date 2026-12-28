import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Session } from 'electron'
import {
  browserWorkspaceAllowsFrame, browserWorkspaceAllowsPage, browserWorkspaceUserAgent,
  installBrowserWorkspaceNetworkGuard, validateBrowserFixtureOrigin,
} from './browser-workspace-network'

test('normalizes Electron and desktop app tokens from the workspace user agent', () => {
  assert.equal(
    browserWorkspaceUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) longsilicon/0.5.25 Chrome/130.0.6723.191 Electron/33.4.11 Safari/537.36',
    ),
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36',
  )
  assert.equal(
    browserWorkspaceUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) 元机AI/0.5.25 Chrome/130.0.6723.191 Electron/33.4.11 Safari/537.36',
    ),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36',
  )
  const standard = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36'
  assert.equal(browserWorkspaceUserAgent(standard), standard)
})

test('allows normal HTTP/HTTPS links and enterprise hosts while blocking loopback, metadata, and non-web schemes', () => {
  const fixture = validateBrowserFixtureOrigin('http://127.0.0.1:12345')
  assert.throws(() => validateBrowserFixtureOrigin('http://example.org:12345'))
  for (const address of [
    'https://www.example.org/account',
    'http://example.org/redirect',
    'https://192.168.100.1/erp',
    'http://10.0.0.12:8080/portal',
    'https://portal.corp.internal/login',
  ]) {
    assert.equal(browserWorkspaceAllowsPage(address, fixture), true, address)
  }
  for (const address of [
    'https://localhost/admin', 'http://sub.localhost/test', 'https://127.0.0.1', 'http://127.0.0.1:12346/other',
    'http://0.0.0.0', 'http://169.254.169.254/latest/meta-data/', 'https://[::1]', 'https://[fe80::1]/',
    'https://user:secret@example.org', 'file:///tmp/document', 'javascript:alert(1)',
  ]) {
    assert.equal(browserWorkspaceAllowsPage(address, fixture), false, address)
  }
  assert.equal(browserWorkspaceAllowsPage('http://127.0.0.1:12345/fixture', fixture), true)
  assert.equal(browserWorkspaceAllowsFrame('about:blank', true), true)
  assert.equal(browserWorkspaceAllowsFrame('about:blank#oauth', false), true)
  assert.equal(browserWorkspaceAllowsFrame('about:blank?state=1', false), true)
  assert.equal(browserWorkspaceAllowsFrame('about:srcdoc', false), true)
  assert.equal(browserWorkspaceAllowsFrame('blob:https://example.org/mock', false), true)
  assert.equal(browserWorkspaceAllowsFrame('blob:https://example.org/mock', true), false)
})

test('guards document and WebSocket targets against loopback/metadata rebinding without over-blocking normal redirects, proxies, or subresources', async () => {
  let enabled = true
  let proxyResult = 'DIRECT'
  let listener: ((request: { url: string; resourceType: string; webContentsId?: number }, reply: (result: { cancel?: boolean }) => void) => void) | undefined
  let queries = 0
  const endpoints = new Map([
    ['example.org', ['93.184.216.34', '2606:4700:4700::1111']],
    ['fakeip.example.org', ['198.18.0.42']],
    ['lan.example.org', ['192.168.100.1']],
    ['loopback.example.org', ['127.0.0.1']],
    ['metadata.example.org', ['169.254.169.254']],
    ['mixed-loopback.example.org', ['93.184.216.34', '::1']],
  ])
  const session = {
    resolveProxy: async () => proxyResult,
    resolveHost: async (hostname: string) => {
      queries++
      return { endpoints: (endpoints.get(hostname) ?? []).map(address => ({ address })) }
    },
    webRequest: {
      onBeforeRequest(callback: typeof listener) { listener = callback },
    },
  } as unknown as Session
  const messages: Array<{ id: number; message: string }> = []
  installBrowserWorkspaceNetworkGuard(session, () => enabled, 'http://127.0.0.1:12345', (id, message) => messages.push({ id, message }))
  assert.ok(listener)
  const allowed = (url: string, resourceType = 'subFrame') =>
    new Promise<boolean>(resolve => listener!({ url, resourceType, webContentsId: 7 }, ({ cancel }) => resolve(cancel !== true)))

  // Normal HTTP/HTTPS navigation, subresources, TUN Fake-IPs, and enterprise LAN hosts pass smoothly.
  assert.deepEqual(await Promise.all([allowed('https://example.org/', 'mainFrame'), allowed('https://example.org/icon', 'image')]), [true, true])
  assert.equal(queries, 1, 'static subresources skip redundant async DNS preflight')
  assert.equal(await allowed('http://example.org/redirect', 'mainFrame'), true)
  assert.equal(queries, 1, 'verified hosts reuse the short-TTL cache')
  assert.equal(await allowed('https://fakeip.example.org/app', 'mainFrame'), true)
  assert.equal(await allowed('https://lan.example.org/erp', 'mainFrame'), true)
  assert.equal(await allowed('ws://lan.example.org/socket', 'webSocket'), true)
  assert.equal(await allowed('about:blank#signal', 'subFrame'), true)
  assert.equal(await allowed('http://127.0.0.1:12345/fixture', 'mainFrame'), true)

  // Loopback / cloud-metadata SSRF and invalid schemes remain blocked.
  assert.equal(await allowed('https://loopback.example.org/', 'mainFrame'), false)
  assert.deepEqual(messages.at(-1)?.id, 7)
  assert.match(messages.at(-1)!.message, /本机回环或保留元数据地址/)
  assert.equal(await allowed('https://metadata.example.org/token', 'subFrame'), false)
  assert.equal(await allowed('wss://mixed-loopback.example.org/stream', 'webSocket'), false)
  assert.equal(await allowed('http://127.0.0.1:12346/other', 'mainFrame'), false)
  assert.equal(await allowed('file:///etc/hosts', 'mainFrame'), false)

  // Transient local DNS misses fail open to Chromium's own network stack instead of canceling normal sites.
  assert.equal(await allowed('https://doh-only.example.org/', 'mainFrame'), true)

  // System/corporate proxies bypass local DNS preflight.
  const beforeProxyQueries = queries
  proxyResult = 'PROXY 10.1.2.3:8080'
  assert.equal(await allowed('https://proxied.example.org/', 'mainFrame'), true)
  assert.equal(queries, beforeProxyQueries)
  proxyResult = 'DIRECT'

  // Revoking an idle partition still rejects in-flight and subsequent requests and clears DNS cache.
  const request = allowed('https://example.org/page', 'mainFrame')
  enabled = false
  assert.equal(await request, false)
  assert.equal(await allowed('http://127.0.0.1:12345/fixture', 'mainFrame'), false)
  const queriesBeforeReactivate = queries
  enabled = true
  assert.equal(await allowed('https://example.org/after-idle', 'mainFrame'), true)
  assert.equal(queries, queriesBeforeReactivate + 1)
})
