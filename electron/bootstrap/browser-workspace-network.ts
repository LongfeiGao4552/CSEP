import { BlockList, isIP } from 'node:net'
import type { Session } from 'electron'
import { logger } from '../common/logger'
import { withTimeout } from '../common/with-timeout'

const log = logger.child('browser-workspace-network')
const loopbackHost = /^(?:localhost|.*\.localhost)$/i
// Block only loopback, unspecified, and link-local/cloud-metadata addresses so
// proxy Fake-IPs (198.18.0.0/15), CGNAT (100.64.0.0/10), and enterprise LAN sites work normally.
const blockedV4 = new BlockList()
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16],
] as const) blockedV4.addSubnet(prefix, bits)
const blockedV6 = new BlockList()
blockedV6.addAddress('::', 'ipv6')
blockedV6.addAddress('::1', 'ipv6')
blockedV6.addSubnet('fe80::', 10, 'ipv6')

const dnsCacheTtlMs = 30_000
const maxDnsCacheEntries = 256
const maxPendingDns = 128
const dnsTimeoutMs = 5_000
const blockedLogTtlMs = 15_000
const dnsCheckedResourceTypes = new Set(['mainFrame', 'subFrame', 'webSocket'])

function isBlockedAddress(address: string): boolean {
  const normalized = address.replace(/^\[|\]$/g, '').split('%')[0] ?? ''
  if (/^::ffff:/i.test(normalized)) {
    const mapped = normalized.slice(7)
    if (isIP(mapped) === 4) return blockedV4.check(mapped)
  }
  const family = isIP(normalized)
  if (family === 4) return blockedV4.check(normalized)
  if (family === 6) return blockedV6.check(normalized, 'ipv6')
  return false
}

function parseUrl(raw: string): URL | undefined {
  if (raw.length > 16_384) return
  try { return new URL(raw) } catch { return undefined }
}

function allowedHost(url: URL): string | undefined {
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!hostname || url.username || url.password || hostname.length > 253) return undefined
  if (loopbackHost.test(hostname) || isBlockedAddress(hostname)) return undefined
  return hostname
}

export function isAboutBlankUrl(raw: string): boolean {
  return raw === 'about:blank' || raw.startsWith('about:blank#') || raw.startsWith('about:blank?')
}

/** Remove Electron and desktop app-name tokens from the embedded Chromium UA for standard web compatibility. */
export function browserWorkspaceUserAgent(raw: string): string {
  const cleaned = raw
    .replace(/(\(KHTML,\s*like Gecko\)\s+).*?(Chrome\/)/i, '$1$2')
    .replace(/\s+Electron\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return cleaned || raw
}

export function validateBrowserFixtureOrigin(value?: string): string | undefined {
  if (value === undefined) return
  const url = parseUrl(value)
  if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || value !== url.origin) {
    throw new Error('Browser workspace test fixtures must use an exact loopback HTTP origin.')
  }
  return url.origin
}

export function browserWorkspaceAllowsPage(raw: string, fixture?: string): boolean {
  const url = parseUrl(raw)
  return !!url && !url.username && !url.password &&
    (url.origin === fixture || ((url.protocol === 'https:' || url.protocol === 'http:') && allowedHost(url) !== undefined))
}

export function browserWorkspaceAllowsFrame(raw: string, mainFrame: boolean, fixture?: string): boolean {
  if (isAboutBlankUrl(raw)) return true
  if (!mainFrame && (raw === 'about:srcdoc' || raw.startsWith('data:') || raw.startsWith('blob:null/'))) return true
  if (!mainFrame && raw.startsWith('blob:')) return browserWorkspaceAllowsPage(raw.slice(5), fixture)
  return browserWorkspaceAllowsPage(raw, fixture)
}

export function installBrowserWorkspaceNetworkGuard(partition: Session, active: () => boolean, fixture?: string,
  report?: (id: number, message: string, jsonStatus?: number, url?: string) => void,
  allowsDocument?: (id: number, url: string, mainFrame: boolean) => boolean): void {
  const pending = new Map<string, Promise<string | undefined>>()
  const verifiedHosts = new Map<string, number>()
  const recentBlocked = new Map<string, number>()

  const logBlocked = (resourceType: string, raw: string, reason: string) => {
    const parsed = parseUrl(raw)
    const protocol = parsed?.protocol ?? 'unknown'
    const host = parsed?.hostname ?? ''
    const key = `${resourceType}:${protocol}:${host}:${reason}`
    const now = Date.now()
    const seen = recentBlocked.get(key)
    if (seen !== undefined && now - seen < blockedLogTtlMs) return
    if (recentBlocked.size >= 128) recentBlocked.delete(recentBlocked.keys().next().value!)
    recentBlocked.set(key, now)
    log.warn('request.blocked', { resourceType, protocol, host, reason })
  }

  const usesProxy = async (raw: string): Promise<boolean> => {
    if (typeof partition.resolveProxy !== 'function') return false
    try {
      const proxy = await withTimeout(Promise.resolve().then(() => partition.resolveProxy(raw)), 1_500, 'Browser workspace proxy check')
      return typeof proxy === 'string' && proxy.trim() !== '' && !/^DIRECT\b/i.test(proxy.trim())
    } catch {
      return false
    }
  }

  const permittedDns = (hostname: string): Promise<string | undefined> => {
    if (isIP(hostname) !== 0) return Promise.resolve(isBlockedAddress(hostname) ? '网络策略已拦截本机回环或元数据地址。' : undefined)
    const now = Date.now()
    const expiresAt = verifiedHosts.get(hostname)
    if (expiresAt !== undefined) {
      if (expiresAt > now) return Promise.resolve(undefined)
      verifiedHosts.delete(hostname)
    }
    const existing = pending.get(hostname)
    if (existing) return existing
    if (pending.size >= maxPendingDns) return Promise.resolve(undefined)
    const lookup = withTimeout(Promise.resolve().then(() => partition.resolveHost(hostname)), dnsTimeoutMs, 'Browser workspace DNS preflight')
      .then(({ endpoints }) => {
        if (endpoints.length === 0) return undefined
        if (endpoints.some(endpoint => isBlockedAddress(endpoint.address))) {
          return '网络策略已拦截此网页，域名解析结果指向本机回环或保留元数据地址。'
        }
        if (active()) {
          if (verifiedHosts.size >= maxDnsCacheEntries) verifiedHosts.delete(verifiedHosts.keys().next().value!)
          verifiedHosts.set(hostname, Date.now() + dnsCacheTtlMs)
        }
        return undefined
      })
      // Let Chromium's own network/DoH/proxy stack handle transient DNS errors instead of preemptively canceling.
      .catch(() => undefined)
      .finally(() => { pending.delete(hostname) })
    pending.set(hostname, lookup)
    return lookup
  }

  // Guard only real local safety boundaries (invalid schemes, loopback/metadata SSRF,
  // and unattended scheduled scope) without disrupting normal redirects or subresources.
  partition.webRequest.onBeforeRequest(({ url: raw, resourceType, webContentsId }, callback) => {
    const deny = (message = '网页请求已拦截。浏览器工作区仅支持 HTTP/HTTPS 网页且不允许访问本机地址。', reason = 'policy') => {
      logBlocked(resourceType, raw, reason)
      if (resourceType === 'mainFrame' && webContentsId !== undefined) {
        report?.(webContentsId, message)
      }
      callback({ cancel: true })
    }
    if (!active()) {
      verifiedHosts.clear()
      callback({ cancel: true })
      return
    }
    const mainFrame = resourceType === 'mainFrame'
    if ((mainFrame || resourceType === 'subFrame') && webContentsId !== undefined &&
      allowsDocument?.(webContentsId, raw, mainFrame) === false) { deny('此站点超出了定时任务保存的网页来源。', 'scheduled-scope'); return }
    const url = parseUrl(raw)
    if (!url) { deny(undefined, 'invalid-url'); return }
    const fixtureRequest = url.origin === fixture && !url.username && !url.password
    if (fixtureRequest) {
      callback({})
      return
    }
    const webProtocol = url.protocol === 'https:' || url.protocol === 'http:' ||
      (!mainFrame && (url.protocol === 'wss:' || url.protocol === 'ws:'))
    if (!webProtocol) {
      if (browserWorkspaceAllowsFrame(raw, mainFrame, fixture)) callback({})
      else deny(undefined, 'disallowed-scheme')
      return
    }
    const hostname = allowedHost(url)
    if (!hostname) { deny(undefined, 'loopback-or-credentials'); return }
    if (!dnsCheckedResourceTypes.has(resourceType)) {
      callback({ cancel: false })
      return
    }
    void usesProxy(raw).then(proxied => proxied ? undefined : permittedDns(hostname)).then(reason => {
      if (reason) deny(reason, 'dns-loopback')
      else if (!active()) {
        verifiedHosts.clear()
        callback({ cancel: true })
      } else callback({ cancel: false })
    })
  })
}
