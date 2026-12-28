import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import {
  discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata, exchangeAuthorization,
  refreshAuthorization, registerClient, startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import { customMcpOAuthSchema, type CustomMcpOAuth } from '../../../src/shared/custom-mcp'
import { appError, isAppError } from '../../errors/app-error'

type OpenBrowser = (url: string) => Promise<void>

function authorizationError(message: string) {
  return appError('MCP_OAUTH_FAILED', { message })
}

function oauthUrl(value: string | URL, resource: URL): URL {
  const url = new URL(value)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(resource.hostname)
  if (url.username || url.password || url.hash || !(url.protocol === 'https:' ||
    local && url.protocol === 'http:' && url.origin === resource.origin)) {
    throw authorizationError('OAuth 服务公布的地址不安全。请联系服务商提供 HTTPS 授权端点。')
  }
  return url
}

function oauthFetch(resource: URL, signal: AbortSignal): typeof fetch {
  return (input, init) => {
    const url = oauthUrl(input instanceof Request ? input.url : input, resource)
    const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal
    return fetch(url, { ...init, redirect: 'error', signal: requestSignal })
  }
}

function sameState(sent: string, returned: string): boolean {
  const actual = Buffer.from(returned)
  const expected = Buffer.from(sent)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

async function receiveAuthorizationCode(signal: AbortSignal, launch: (redirect: URL, state: string) => Promise<void>): Promise<string> {
  const state = randomBytes(32).toString('base64url')
  const path = '/mcp/oauth/callback'
  let accept!: (code: string) => void
  let reject!: (error: Error) => void
  const callback = new Promise<string>((resolve, fail) => { accept = resolve; reject = fail })
  void callback.catch(() => undefined)
  const server = createServer((request, response) => {
    const host = server.address()
    const origin = typeof host === 'object' && host ? 'http://127.0.0.1:' + host.port : ''
    const url = request.url && origin && URL.canParse(request.url, origin) ? new URL(request.url, origin) : undefined
    if (!url || request.method !== 'GET' || request.headers.host !== new URL(origin).host ||
      url.origin !== origin || url.pathname !== path || url.searchParams.getAll('state').length !== 1 ||
      !sameState(state, url.searchParams.get('state') ?? '')) {
      response.writeHead(400).end('Invalid authorization callback.')
      return
    }
    const code = url.searchParams.get('code')
    const success = !url.searchParams.has('error') && url.searchParams.getAll('code').length === 1 && !!code && code.length <= 4096
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
      .end(success ? '已收到授权结果，请返回 CSEP。' : '未完成授权，请返回 CSEP。')
    if (success) accept(code)
    else reject(authorizationError('服务商取消或拒绝了 OAuth 授权。请确认账号权限后重试。'))
  })
  server.requestTimeout = 5000
  server.headersTimeout = 5000
  const fail = () => reject(authorizationError('无法接收 OAuth 回调。请关闭占用回环网络的程序后重试。'))
  const abort = () => reject(authorizationError('已取消 OAuth 授权或等待超时。请返回 CSEP 重试。'))
  signal.addEventListener('abort', abort, { once: true })
  server.on('error', fail)
  try {
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw authorizationError('无法启动 OAuth 回调，请重试。')
    await launch(new URL('http://127.0.0.1:' + address.port + path), state)
    return await callback
  } finally {
    signal.removeEventListener('abort', abort)
    server.close()
    server.closeAllConnections()
  }
}

function saveTokens(tokens: OAuthTokens, previous: Omit<CustomMcpOAuth, 'accessToken'>): CustomMcpOAuth {
  if (tokens.token_type.toLowerCase() !== 'bearer') throw authorizationError('此服务返回了 CSEP 不支持的令牌类型。请向服务商获取 Bearer API Key。')
  const parsed = customMcpOAuthSchema.safeParse({
    ...previous, accessToken: tokens.access_token, refreshToken: tokens.refresh_token ?? previous.refreshToken,
    expiresAt: tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000,
  })
  if (!parsed.success) throw authorizationError('服务商返回的令牌格式无效。请重试授权或联系服务商。')
  return parsed.data
}

export async function discoverCustomMcpResource(serverUrl: string, metadataUrl: URL | undefined, signal: AbortSignal) {
  const server = new URL(serverUrl)
  try {
    return await discoverOAuthProtectedResourceMetadata(server, {
      resourceMetadataUrl: metadataUrl && oauthUrl(metadataUrl, server),
    }, oauthFetch(server, signal))
  } catch (error) {
    if (isAppError(error)) throw error
    if (metadataUrl) throw authorizationError('无法读取 MCP 服务公布的 OAuth 资源元数据。请检查服务状态，或填写服务商提供的 API Key。')
    throw appError('MCP_CREDENTIALS_REQUIRED', {
      message: 'MCP 服务要求 Bearer 凭据，但未提供可用的 OAuth 资源元数据。请按服务商文档填写请求头。',
    })
  }
}

export async function authorizeCustomMcp(serverUrl: string,
  protectedResource: Awaited<ReturnType<typeof discoverCustomMcpResource>>, requestedScope: string | undefined,
  open: OpenBrowser, signal: AbortSignal): Promise<CustomMcpOAuth> {
  const server = new URL(serverUrl)
  const fetchFn = oauthFetch(server, signal)
  try {
    const resource = oauthUrl(protectedResource.resource, server)
    if (resource.origin !== server.origin ||
      resource.pathname !== server.pathname && !(server.pathname.startsWith(resource.pathname.replace(/\/$/, '') + '/'))) {
      throw authorizationError('OAuth 资源与 MCP 服务地址不匹配。请核对服务地址或联系服务商。')
    }
    const announcedIssuer = protectedResource.authorization_servers?.[0]
    if (!announcedIssuer) throw authorizationError('OAuth 资源未公布授权服务器。请联系服务商，或使用其提供的 API Key。')
    const issuer = oauthUrl(announcedIssuer, server)
    const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn })
    if (!metadata || metadata.issuer !== announcedIssuer) throw authorizationError('无法验证服务商的 OAuth 授权服务器。请核对服务地址或联系服务商。')
    if (!metadata.registration_endpoint) {
      throw authorizationError('此服务未提供 OAuth 动态客户端注册。CSEP 需要动态注册及本机回调支持；若服务商提供 API Key，可在请求头中填写。')
    }
    if (!metadata.code_challenge_methods_supported?.includes('S256')) {
      throw authorizationError('此服务未公布 OAuth PKCE S256 支持。请联系服务商，或使用其提供的 API Key。')
    }
    oauthUrl(metadata.registration_endpoint, server)
    const tokenEndpoint = oauthUrl(metadata.token_endpoint, server).href
    oauthUrl(metadata.authorization_endpoint, server)
    const scope = requestedScope || protectedResource.scopes_supported?.join(' ')
    const grantTypes = metadata.grant_types_supported
    if (grantTypes && !grantTypes.includes('authorization_code')) {
      throw authorizationError('此服务不支持 OAuth 授权码流程。请向服务商获取可用的 API Key。')
    }
    const register = async (redirect: URL) => {
      const clientInformation = await registerClient(issuer, { metadata, scope, fetchFn, clientMetadata: {
        client_name: 'CSEP', redirect_uris: [redirect.href],
        grant_types: !grantTypes || grantTypes.includes('refresh_token') ? ['authorization_code', 'refresh_token'] : ['authorization_code'],
        response_types: ['code'], token_endpoint_auth_method: 'none',
      } })
      if (!clientInformation.redirect_uris.includes(redirect.href)) {
        throw authorizationError('服务商不接受 CSEP 的本机 OAuth 回调地址。请使用服务商提供的 API Key。')
      }
      return clientInformation
    }
    let exchange: { clientInformation: Awaited<ReturnType<typeof register>>; redirect: URL; verifier: string } | undefined
    const code = await receiveAuthorizationCode(signal, async (redirect, state) => {
      const clientInformation = await register(redirect)
      const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, { metadata, clientInformation,
        redirectUrl: redirect, scope, state, resource })
      exchange = { clientInformation, redirect, verifier: codeVerifier }
      signal.throwIfAborted()
      await open(oauthUrl(authorizationUrl, server).href).catch(() => {
        throw authorizationError('无法打开系统浏览器。请检查默认浏览器设置，再重试 OAuth 授权。')
      })
    })
    if (!exchange) throw authorizationError('OAuth 回调未找到对应授权请求。请重新发起授权。')
    const { clientInformation, redirect, verifier } = exchange
    const tokens = await exchangeAuthorization(issuer, { metadata, clientInformation, authorizationCode: code,
      codeVerifier: verifier, redirectUri: redirect.href, resource, fetchFn })
    const method = clientInformation.token_endpoint_auth_method
    return saveTokens(tokens, { issuer: issuer.href, tokenEndpoint, resource: resource.href, clientId: clientInformation.client_id,
      clientSecret: clientInformation.client_secret,
      clientAuthMethod: method === 'none' || method === 'client_secret_basic' || method === 'client_secret_post' ? method : undefined })
  } catch (error) {
    if (isAppError(error)) throw error
    if (signal.aborted) throw authorizationError('OAuth 授权已取消或超时。请返回 CSEP 重新连接。')
    throw authorizationError('OAuth 注册或令牌交换失败。请检查服务商是否允许动态注册和本机回调，再重试；也可填写服务商提供的 API Key。')
  }
}

export async function refreshCustomMcpOAuth(serverUrl: string, oauth: CustomMcpOAuth, signal: AbortSignal): Promise<CustomMcpOAuth> {
  try {
    if (!oauth.refreshToken) throw new Error('No refresh token')
    const server = new URL(serverUrl)
    const issuer = oauthUrl(oauth.issuer, server)
    const tokenEndpoint = oauthUrl(oauth.tokenEndpoint, server).href
    const resource = oauthUrl(oauth.resource, server)
    const tokens = await refreshAuthorization(issuer, {
      metadata: { issuer: issuer.href, authorization_endpoint: issuer.href, token_endpoint: tokenEndpoint, response_types_supported: ['code'],
        token_endpoint_auth_methods_supported: oauth.clientAuthMethod ? [oauth.clientAuthMethod] : undefined },
      clientInformation: { client_id: oauth.clientId, client_secret: oauth.clientSecret },
      refreshToken: oauth.refreshToken, resource, fetchFn: oauthFetch(server, signal),
    })
    return saveTokens(tokens, oauth)
  } catch {
    throw authorizationError('MCP OAuth 凭据已失效或无法续期。请在「配置」中重新粘贴 Registry 记录并授权。')
  }
}
