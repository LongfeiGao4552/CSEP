import type { z } from 'zod'
import { standaloneRevision } from '../../../src/shared/standalone-skill'
import { config } from '../config'
import { retryRateLimited, type RateLimitWait } from '../rate-limit-retry'
import { AppError } from '../../errors/app-error'
import { readApiDiagnostic, transportApiDiagnostic } from './api-diagnostic'

export class StandaloneSkillApi {
  constructor(private readonly token: (force?: boolean) => Promise<string>,
    private readonly fetcher: typeof fetch = fetch, private readonly baseUrl = config.SEP_BASE_URL) {}

  async request<T>(path: string, init: RequestInit, signal: AbortSignal, assertCurrent: () => void,
    read: (response: Response) => Promise<T>, onWait?: (wait: RateLimitWait | undefined) => void | Promise<void>): Promise<T> {
    let refreshed = false
    const response = async (attemptSignal: AbortSignal): Promise<Response> => {
      assertCurrent()
      let token = await this.token()
      for (;;) {
        assertCurrent()
        attemptSignal.throwIfAborted()
        const headers = new Headers(init.headers)
        headers.set('Authorization', 'Bearer ' + token)
        headers.set('Cache-Control', 'no-store')
        let result: Response
        try {
          result = await this.fetcher(this.baseUrl + path, { ...init, headers, signal: attemptSignal, redirect: 'error' })
        } catch (error) {
          attemptSignal.throwIfAborted()
          throw new AppError('NETWORK_ERROR', { diagnostic: transportApiDiagnostic(error, 'standalone-skill', [token]) })
        }
        if (result.ok) return result
        const diagnostic = await readApiDiagnostic(result, 'standalone-skill', { signal: attemptSignal, secrets: [token] })
        if (result.status === 401 && diagnostic.source !== 'upstream' && !refreshed) {
          refreshed = true
          assertCurrent()
          try { token = await this.token(true) } catch {
            throw new AppError('AUTH_REQUIRED', { message: diagnostic.message, diagnostic })
          }
          continue
        }
        const code = result.status === 429 ? 'RATE_LIMITED' : result.status === 409 ? 'CONFLICT'
          : result.status === 404 ? 'NOT_FOUND' : result.status === 403 ? 'PERMISSION_DENIED'
          : result.status === 401 && diagnostic.source !== 'upstream' ? 'AUTH_REQUIRED'
          : [400, 413, 415, 422].includes(result.status) ? 'INVALID_ARGUMENT' : 'SERVICE_UNAVAILABLE'
        throw new AppError(code, { message: diagnostic.message, diagnostic })
      }
    }
    // The transfer deadline belongs to one attempt; Retry-After is outside it.
    return retryRateLimited(async waitSignal => {
      const transfer = AbortSignal.any([waitSignal, AbortSignal.timeout(init.body ? 180_000 : 90_000)])
      try {
        const res = await response(transfer)
        assertCurrent()
        const value = await read(res)
        assertCurrent()
        return value
      } catch (error) {
        waitSignal.throwIfAborted()
        if (transfer.aborted) throw new AppError('NETWORK_ERROR', { message: '连接 SEP 超时。若正在保存或提交，请重试原操作确认结果。' })
        throw error
      }
    }, { signal, onWait, maxRetryWaitMs: 300_000 })
  }

  json<T>(path: string, init: RequestInit, schema: z.ZodType<T>, signal: AbortSignal, current: () => void,
    onWait?: (wait: RateLimitWait | undefined) => void | Promise<void>): Promise<T> {
    return this.request(path, init, signal, current, async response => {
      try { return schema.parse(await response.json()) } catch (error) {
        throw new AppError('SERVICE_UNAVAILABLE', { message: 'SEP 返回的 Skill 回执格式不符合接口约定。', cause: error,
          diagnostic: { httpStatus: response.status, sepRequestId: response.headers.get('x-request-id') ?? undefined } })
      }
    }, onWait)
  }

  artifact(id: string, signal: AbortSignal, current: () => void): Promise<{ revision: number; sha256: string; bytes: Buffer }> {
    return this.request('/client/standalone-skills/available/' + encodeURIComponent(id) + '/artifact', {}, signal, current, async response => {
      const revisionText = response.headers.get('x-skill-revision') ?? ''
      const revision = standaloneRevision.safeParse(/^[1-9][0-9]*$/.test(revisionText) ? Number(revisionText) : NaN)
      const sha256 = response.headers.get('x-sha256')?.toLowerCase()
      if (response.headers.get('x-skill-id') !== id || !revision.success || !sha256 || !/^[a-f0-9]{64}$/.test(sha256)
        || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/zip' || !response.body) {
        void response.body?.cancel().catch(() => {})
        throw new AppError('SKILL_CONTENT_MISMATCH', { message: 'SEP 下载回执缺少有效的 Skill 编号、版本或 ZIP 校验信息。' })
      }
      const max = 512 * 1024 * 1024
      const chunks: Buffer[] = []
      let size = 0
      const reader = response.body.getReader()
      try {
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          size += part.value.byteLength
          if (size > max) throw new AppError('SKILL_CONTENT_MISMATCH', { message: 'SEP 返回的 Skill ZIP 超过客户端安装上限。' })
          chunks.push(Buffer.from(part.value.buffer, part.value.byteOffset, part.value.byteLength))
        }
      } catch (error) {
        if (error instanceof AppError) throw error
        throw new AppError('NETWORK_ERROR', { message: '读取 SEP 返回的 Skill ZIP 时连接中断，请重试。', cause: error })
      } finally { void reader.cancel().catch(() => {}); reader.releaseLock() }
      return { revision: revision.data, sha256, bytes: Buffer.concat(chunks, size) }
    })
  }
}
