import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { KnowledgeService } from './knowledge-service'
import { KnowledgeApi, KnowledgeApiError } from '../common/platform/knowledge-api'
import type { KnowledgeApiPort } from '../common/platform/knowledge-api'

import { prepareKnowledgeMarkdown, scanDocumentPrivacyText } from '../runtime/knowledge-document-privacy'
import { createConversationAttachmentPrivacy } from '../runtime/conversation-attachments'
import { privacyNerWindowCost, type ModelSpan } from '../pi/sdk/client-privacy-model'
import { randomUUID } from 'node:crypto'
import { strToU8, zipSync } from 'fflate'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { extractAttachment } from '../runtime/attachment-extractor'

const requestId = 'c49b8f02-2143-4a61-9d62-459c2cb82193'

it('uploads only the reviewed Markdown draft for new documents and replacements', async () => {
  const original = '手机号：13900001234\n姓名：示例姓名\n地址：合成街 A01；订单号：ORD-001'
  let memberId = 'fixture'
  const calls: Array<{ path: string; filename: string; body: string }> = []
  const service = new KnowledgeService({ scope: { currentScope: () => ({ memberId, enterpriseId: 'enterprise' }) },
    api: new KnowledgeApi({ getAccessToken: async () => 'fixture', fetch: async (url, init) => {
      const file = (init?.body as FormData).get('file')
      assert.ok(file && typeof file !== 'string')
      calls.push({ path: String(url), filename: file.name, body: await file.text() })
      return Response.json({ id: 'doc', status: 'PENDING', searchable: false })
    } }),
    prepareDocument: (file, signal) => prepareKnowledgeMarkdown(file, { extract: async (type, bytes) => {
      assert.equal(type, 'text/plain')
      return { status: 'ready', text: new TextDecoder().decode(bytes), warnings: [] }
    } }, signal, async texts => texts.map(text => {
      const index = text.indexOf('示例姓名')
      return index < 0 ? [] : [[index, index + 4, 'person']]
    })),
  })
  const file = { filename: '13900001234.md', bytes: new TextEncoder().encode(original) }
  const request = { requestId, kbId: 'kb' }
  await assert.rejects(service.execute({ ...request, action: 'uploadDocument', file, idempotencyKey: requestId }), /原文件未上传/u)
  for (const docId of [undefined, 'doc']) {
    const draft = await service.execute({ ...request, action: 'prepareDocument', file, docId })
    assert.match(draft.markdown, /\[手机号已隐藏\].*\n.*\[姓名已隐藏\]/u)
    assert.match(draft.markdown, /\[地址已隐藏\].*；订单号：ORD-001/u)
    assert.doesNotMatch(draft.markdown, /13900001234|示例姓名|合成街|\[\[SEP_/u)
    const confirm = { requestId: randomUUID(), kbId: 'kb', draftId: draft.draftId, idempotencyKey: randomUUID() }
    const before = calls.length
    memberId = 'other'
    await assert.rejects(service.execute({ ...confirm, action: 'uploadPreparedDocument' }), /失效/u)
    memberId = 'fixture'
    await assert.rejects(service.execute({ ...confirm, kbId: 'wrong', action: 'uploadPreparedDocument' }), /失效/u)
    assert.equal(calls.length, before)
    if (docId) await service.execute({ ...confirm, action: 'replacePreparedDocument', docId, etag: '"v1"' })
    else await service.execute({ ...confirm, action: 'uploadPreparedDocument' })
    assert.equal(calls.at(-1)?.filename, draft.filename)
    assert.equal(calls.at(-1)?.body, draft.markdown)
    assert.ok(calls.at(-1)?.path.endsWith(docId ? '/doc/versions' : '/upload'))
  }
  await assert.rejects(service.execute({ ...request, action: 'replaceDocument', docId: 'doc', etag: '"v1"', file, idempotencyKey: requestId }), /原文件未上传/u)
  assert.equal(calls.length, 2)
  await service.execute({ ...request, action: 'uploadDocument', allowOriginal: true, file, idempotencyKey: randomUUID() })
  await service.execute({ ...request, action: 'replaceDocument', allowOriginal: true, docId: 'doc', etag: '"v1"', file, idempotencyKey: randomUUID() })
  assert.deepEqual(calls.slice(2).map(({ filename, body }) => [filename, body]), [[file.filename, original], [file.filename, original]])
  assert.equal(new TextDecoder().decode(file.bytes), original)
})

it('projects Markdown cell rules and column evidence into the irreversible knowledge draft', async () => {
  const raw = '说明\r\n\r\n| 经办 | **手机号** | 订单号 |\r\n| :--- | ---: | --- |\r\n| 林小禾 | `13800000001` | 13800000001 |\r\n| 甲乙 | 13800000002 | ORDER-002 |\r\n';
  const file = { filename: 'fixture.markdown', bytes: strToU8(raw) }
  const signal = new AbortController().signal
  const settings = async () => ({ enabled: true, types: ['phone', 'person'] as Array<'phone' | 'person'>, nerEnabled: true, columnThreshold: 0.35 as const })
  const scan = async (texts: readonly string[]) => texts.map(text => [...text.matchAll(/经办: 林小禾/gu)].map(m =>
    [m.index! + '经办: '.length, m.index! + m[0].length, 'person'] as ModelSpan))
  const result = await prepareKnowledgeMarkdown(file, { extract: extractAttachment }, signal, scan, settings)
  assert.equal(result.replacements, 4)
  assert.match(result.markdown, /\| :--- \| ---: \| --- \|\n\| \[姓名已隐藏\] \| `\[手机号已隐藏\]` \| 13800000001 \|/u)
  assert.match(result.markdown, /\| \[姓名已隐藏\] \| \[手机号已隐藏\] \| ORDER-002 \|/u)
  assert.doesNotMatch(result.markdown, /林小禾|甲乙|13800000002|\[\[SEP_|经办: /u)
  await assert.rejects(prepareKnowledgeMarkdown(file, { extract: extractAttachment }, signal, async () => undefined,
    async () => ({ ...await settings(), types: ['phone', 'person'] })), /智能识别未完成/u)
})

it('blocks preparing or sending a protected upload while the master switch is off', async () => {
  let enabled = true, prepared = 0, sent = 0
  const service = new KnowledgeService({
    scope: { currentScope: () => ({ memberId: 'fixture', enterpriseId: 'enterprise' }) },
    privacyEnabled: async () => enabled,
    prepareDocument: async () => { prepared++; return { markdown: '[手机号已隐藏]', replacements: 1, warnings: [] } },
    api: new KnowledgeApi({ getAccessToken: async () => 'fixture', fetch: async () => {
      sent++
      return Response.json({ id: 'doc', status: 'PENDING', searchable: false })
    } }),
  })
  const file = { filename: 'fixture.txt', bytes: Uint8Array.of(65) }
  const base = { requestId, kbId: 'kb' }
  const prepare = { ...base, action: 'prepareDocument' as const, file }
  const draft = await service.execute(prepare)
  const replacement = await service.execute({ ...prepare, docId: 'doc' })
  enabled = false
  await assert.rejects(service.execute(prepare), /隐私保护已关闭/u)
  await assert.rejects(service.execute({ ...base, action: 'uploadPreparedDocument', draftId: draft.draftId, idempotencyKey: requestId }), /隐私保护已关闭/u)
  await assert.rejects(service.execute({ ...base, action: 'replacePreparedDocument', draftId: replacement.draftId, docId: 'doc', etag: '"v1"', idempotencyKey: requestId }), /隐私保护已关闭/u)
  await assert.rejects(service.execute({ ...base, action: 'uploadDocument', file, idempotencyKey: requestId }), /原文件未上传/u)
  assert.equal(prepared, 2)
  assert.equal(sent, 0)
  await service.execute({ ...base, action: 'uploadDocument', file, idempotencyKey: requestId, allowOriginal: true })
  assert.equal(sent, 1)
})

it('applies the selected types to both detectors in the knowledge preview', async () => {
  const text = '手机号：13900001234；联系人叫陆小禾；收货地址：浙江省杭州市西湖区合成柳岸路81号'
  const file = { filename: 'fixture.md', bytes: new TextEncoder().encode(text) }
  const extraction = { extract: async () => ({ status: 'ready' as const, text, warnings: [] }) }
  const signal = new AbortController().signal
  const addressOnly = await prepareKnowledgeMarkdown(file, extraction, signal, async () => assert.fail('NER is disabled'),
    async () => ({ enabled: true, types: ['address'], nerEnabled: false }))
  assert.match(addressOnly.markdown, /13900001234.*陆小禾.*浙江省杭州市西湖区\[地址已隐藏\]/u)
  assert.doesNotMatch(addressOnly.markdown, /合成柳岸路81号/u)
  const namesOnly = await prepareKnowledgeMarkdown(file, extraction, signal, async texts => texts.map(() => {
    const at = text.indexOf('陆小禾')
    return [[at, at + 3, 'person'], [4, 15, 'phone']]
  }), async () => ({ enabled: true, types: ['person'], nerEnabled: true }))
  assert.match(namesOnly.markdown, /13900001234.*\[姓名已隐藏\].*合成柳岸路81号/u)
  assert.doesNotMatch(namesOnly.markdown, /陆小禾/u)
})

it('finds the same name occurrences in a long TXT preview and conversation attachment without exceeding the NER batch budget', async () => {
  const name = '陆小禾'
  const text = Array.from({ length: 90 }, () => `联系人：${name}。${'备'.repeat(240)}\n`).join('')
  const filename = 'fixture.txt'
  const bytes = new TextEncoder().encode(text)
  const settings = async () => ({ enabled: true, types: ['person' as const], nerEnabled: true,
    nerStatus: 'ready' as const, modelConfigured: true, mappingAvailable: false })
  const signal = new AbortController().signal
  let batches = 0
  const scan = async (batch: readonly string[]) => {
    batches++
    assert.ok(batch.reduce((sum, part) => sum + privacyNerWindowCost(part), 0) <= 64)
    return batch.map(part => Array.from(part.matchAll(/陆小禾/gu), match =>
      [match.index!, match.index! + name.length, 'person'] as ModelSpan))
  }
  const extraction = { extract: async () => ({ status: 'ready' as const, text, warnings: [] }) }
  const document = await prepareKnowledgeMarkdown({ filename, bytes }, extraction, signal, scan, settings)
  const privacy = createConversationAttachmentPrivacy(signal, settings,
    (value, cancel, _scan, useNer) => scanDocumentPrivacyText(value, cancel, scan, useNer))
  const attachment = await privacy.draft({ attachmentId: 'att-fixture', sha256: 'a'.repeat(64), displayName: filename,
    mediaType: 'text/plain', extractionStatus: 'ready', extractedText: text } as Parameters<typeof privacy.draft>[0])
  assert.ok(attachment.protected && attachment.text)
  assert.equal(document.replacements, 90)
  assert.equal(Array.from(attachment.text.matchAll(/\[\[SEP_PERSON_/gu)).length, 90)
  assert.doesNotMatch(document.markdown + attachment.text, /陆小禾/u)
  assert.ok(batches >= 4)
})

it('extracts text from actual DOCX and mixed PDF bytes without transferring document media', async () => {
  const docx = zipSync({ 'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>手机号：13900001234</w:t></w:r></w:p></w:body></w:document>'),
    'word/media/image.bin': strToU8('ignored media fixture') })
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage().drawText('Mobile: 13900001234', { x: 20, y: 50, font })
  pdf.addPage().drawRectangle({ x: 20, y: 20, width: 30, height: 30 })
  for (const file of [{ filename: 'guide.docx', bytes: docx }, { filename: 'guide.pdf', bytes: await pdf.save() }]) {
    const actual = await prepareKnowledgeMarkdown({ ...file, bytes: new Uint8Array(file.bytes) }, { extract: extractAttachment }, new AbortController().signal, async texts => texts.map(() => []))
    assert.match(actual.markdown, /\[手机号已隐藏\]/u)
    assert.doesNotMatch(actual.markdown, /13900001234|ignored media fixture|%PDF/u)
    if (file.filename.endsWith('.pdf')) assert.ok(actual.warnings.some(warning => warning.includes('部分 PDF 页')))
  }
})

it('stops on truncated text, scanned PDFs or failed recognition, and warns on mixed PDFs', async () => {
  const file = { filename: 'fixture.pdf', bytes: Uint8Array.of(1) }
  const signal = new AbortController().signal
  const result = (warnings: string[], text = '') => ({ extract: async () => ({ status: 'partial' as const, text, warnings }) })
  await assert.rejects(prepareKnowledgeMarkdown(file, result(['TEXT_TRUNCATED'], 'visible'), signal), /提取失败/u)
  await assert.rejects(prepareKnowledgeMarkdown(file, result(['NO_TEXT_OCR_UNAVAILABLE']), signal), /不支持 OCR/u)
  const mixed = result(['PDF_PAGES_WITHOUT_TEXT'], '正文：正常资料')
  await assert.rejects(prepareKnowledgeMarkdown(file, mixed, signal, async () => undefined), /智能识别未完成/u)
  const draft = await prepareKnowledgeMarkdown(file, mixed, signal, async texts => texts.map(() => []))
  assert.ok(draft.warnings.some(warning => warning.includes('部分 PDF 页')))
  assert.equal(draft.markdown, '正文：正常资料')
})
const search = { requestId, action: 'search' as const, query: '制度', topK: 5 }
describe('knowledge service identity and cancellation', () => {
  it('keeps runtime search scoped and re-fetches only explicitly cited source identities', async () => {
    const calls: Array<{ action: string; knowledgeBaseIds?: string[]; sourceId?: string }> = []
    const service = new KnowledgeService({ scope: { currentScope: () => ({ memberId: 'a', enterpriseId: 'e' }) }, api: new KnowledgeApi({ getAccessToken: async () => 'token', fetch: async (url, init) => {
      const path = String(url)
      if (path.endsWith('/sources/s1')) { calls.push({ action: 'source', sourceId: 's1' }); return Response.json({ sourceId: 's1', knowledgeBaseId: 'kb-a', documentId: 'd', documentName: '制度.md', versionId: 'v', content: 'trusted body', location: {}, isCurrent: true }) }
      if (path.endsWith('/search')) { const body = JSON.parse(String(init?.body)); calls.push({ action: 'search', knowledgeBaseIds: body.knowledgeBaseIds }); return Response.json({ status: 'NO_MATCH', results: [], actualStrategy: 'LEXICAL', degraded: false, partial: false, durationMs: 1 }) }
      return Response.json({ id: 'kb-a', name: '伙伴手册', permissions: {} })
    } }) })
    await service.searchForRuntime({ query: '公司制度', knowledgeBaseIds: ['kb-a'] })
    const result = await service.searchForRuntime({ query: '公司制度', knowledgeBaseIds: ['kb-a'], sources: [{ knowledgeBaseId: 'kb-a', sourceId: 's1' }] })
    assert.deepEqual(calls, [{ action: 'search', knowledgeBaseIds: ['kb-a'] }, { action: 'source', sourceId: 's1' }])
    assert.equal(result.results[0]?.content, 'trusted body')
    assert.equal(result.results[0]?.knowledgeBaseName, '伙伴手册')
  })
  it('rejects empty runtime scopes and out-of-scope citations before I/O', async () => {
    let calls = 0
    const service = new KnowledgeService({ scope: { currentScope: () => ({ memberId: 'a', enterpriseId: 'e' }) }, api: { execute: async () => { calls++; throw new Error('must not call') } } })
    await assert.rejects(service.searchForRuntime({ query: 'policy', knowledgeBaseIds: [] }))
    await assert.rejects(service.searchForRuntime({ query: 'policy', knowledgeBaseIds: ['kb-a'], sources: [{ knowledgeBaseId: 'kb-b', sourceId: 's' }] }))
    assert.equal(calls, 0)
  })
  it('rejects mismatched source identities and out-of-scope search results', async () => {
    const item = { sourceId: 's', knowledgeBaseId: 'kb-b', knowledgeBaseName: 'Other', documentId: 'd', documentName: 'guide.md', versionId: 'v', content: 'private', location: {} }
    const service = new KnowledgeService({ scope: { currentScope: () => ({ memberId: 'a', enterpriseId: 'e' }) }, api: new KnowledgeApi({ getAccessToken: async () => 'token', fetch: async url => {
      if (String(url).endsWith('/search')) return Response.json({ status: 'MATCHED', results: [item], actualStrategy: 'HYBRID', degraded: false, partial: false, durationMs: 1 })
      if (String(url).includes('/sources/')) return Response.json({ ...item, isCurrent: true })
      return Response.json({ id: 'kb-a', name: 'Policies', permissions: {} })
    } }) })
    const invalid = (error: unknown): boolean => error instanceof KnowledgeApiError && error.platformCode === 'INVALID_RESPONSE'
    await assert.rejects(service.searchForRuntime({ query: 'policy', knowledgeBaseIds: ['kb-a'] }), invalid)
    await assert.rejects(service.searchForRuntime({ query: 'policy', knowledgeBaseIds: ['kb-a'], sources: [{ knowledgeBaseId: 'kb-a', sourceId: 's' }] }), invalid)
  })
  it('preserves source revocation and does not retry with a wider scope', async () => {
    const paths: string[] = []
    const service = new KnowledgeService({ scope: { currentScope: () => ({ memberId: 'a', enterpriseId: 'e' }) }, api: new KnowledgeApi({ getAccessToken: async () => 'token', fetch: async url => {
      paths.push(String(url))
      if (String(url).includes('/sources/')) return new Response('{}', { status: 404 })
      return Response.json({ id: 'kb-a', name: 'Policies', permissions: {} })
    } }) })
    await assert.rejects(service.searchForRuntime({ query: 'policy', knowledgeBaseIds: ['kb-a'], sources: [{ knowledgeBaseId: 'kb-a', sourceId: 's' }] }), (error: unknown) => error instanceof KnowledgeApiError && error.statusCode === 404)
    assert.equal(paths.length, 2)
    assert.equal(paths.some(path => path.endsWith('/search')), false)
  })
  it('does not continue citation resolution under the next account', async () => {
    let scope = { memberId: 'a', enterpriseId: 'e' }
    let calls = 0
    const service = new KnowledgeService({ scope: { currentScope: () => scope }, api: new KnowledgeApi({ getAccessToken: async () => 'token', fetch: async () => {
      calls++; scope = { memberId: 'b', enterpriseId: 'e' }
      return Response.json({ id: 'kb-a', name: '伙伴手册', permissions: {} })
    } }) })
    await assert.rejects(service.searchForRuntime({ query: 'policy', knowledgeBaseIds: ['kb-a'], sources: [{ knowledgeBaseId: 'kb-a', sourceId: 's' }] }))
    assert.equal(calls, 1)
  })
  it('does not invalidate authentication for an externally cancelled late 401', async () => {
    let invalidations = 0
    let reject!: (error: unknown) => void
    const api = { execute: () => new Promise((_resolve, fail) => { reject = fail }) } as KnowledgeApiPort
    const service = new KnowledgeService({
      scope: { currentScope: () => ({ memberId: 'a', enterpriseId: 'e' }) }, api,
      onAuthenticationRequired: () => { invalidations++ },
    })
    const controller = new AbortController()
    const pending = service.execute(search, controller.signal)
    controller.abort()
    reject(new KnowledgeApiError(401))
    await assert.rejects(pending, (error: unknown) => error instanceof KnowledgeApiError && error.statusCode === 499)
    assert.equal(invalidations, 0)
  })
  it('rejects a pre-cancelled request as cancellation without invoking the API', async () => {
    let calls = 0
    const service = new KnowledgeService({
      scope: { currentScope: () => ({ memberId: 'a', enterpriseId: 'e' }) },
      api: { execute: async () => { calls++; throw new KnowledgeApiError(401) } },
    })
    await assert.rejects(service.execute(search, AbortSignal.abort()), (error: unknown) => error instanceof KnowledgeApiError && error.statusCode === 499)
    assert.equal(calls, 0)
  })
  it('still invalidates a live current-account request after a terminal 401', async () => {
    let invalidations = 0
    const service = new KnowledgeService({
      scope: { currentScope: () => ({ memberId: 'a', enterpriseId: 'e' }) },
      api: { execute: async () => { throw new KnowledgeApiError(401) } },
      onAuthenticationRequired: () => { invalidations++ },
    })
    await assert.rejects(service.execute(search), (error: unknown) => error instanceof KnowledgeApiError && error.statusCode === 401)
    assert.equal(invalidations, 1)
  })
  it('does not replay a rate-limited write using the next account token after clear', async () => {
    let scope = { memberId: 'a', enterpriseId: 'e' }
    let calls = 0
    let waiting!: () => void
    const started = new Promise<void>(resolve => { waiting = resolve })
    const api = new KnowledgeApi({
      getAccessToken: async () => scope.memberId,
      fetch: async () => { calls++; return new Response('{}', { status: 429 }) },
      sleep: () => { waiting(); return new Promise(() => undefined) },
    })
    const service = new KnowledgeService({ scope: { currentScope: () => scope }, api })
    const pending = service.execute({ requestId, action: 'grant', kbId: 'kb', memberIds: ['member'] })
    await started
    service.clear()
    scope = { memberId: 'b', enterpriseId: 'e' }
    await assert.rejects(pending, (error: unknown) => error instanceof KnowledgeApiError && error.statusCode === 499)
    assert.equal(calls, 1)
  })
  it('refuses unauthenticated calls before platform I/O', async () => {
    let calls = 0
    const service = new KnowledgeService({ scope: { currentScope: () => null }, api: new KnowledgeApi({ getAccessToken: async () => { calls++; return 'token' } }) })
    await assert.rejects(service.execute(search), /登录/)
    assert.equal(calls, 0)
  })
  it('discards old-account responses even if a transport ignores abort', async () => {
    let scope = { memberId: 'a', enterpriseId: 'enterprise' }
    let release!: (value: Response) => void
    const service = new KnowledgeService({ scope: { currentScope: () => scope }, api: new KnowledgeApi({ getAccessToken: async () => 'token', fetch: () => new Promise(resolve => { release = resolve }) }) })
    const pending = service.execute(search)
    await new Promise(resolve => setTimeout(resolve, 5))
    scope = { ...scope, memberId: 'b' }
    release(Response.json({ status: 'NO_MATCH', results: [], actualStrategy: 'LEXICAL', degraded: false, partial: false, durationMs: 1 }))
    await assert.rejects(pending)
  })
  it('cancels an in-flight token wait and releases the request slot', async () => {
    const service = new KnowledgeService({ scope: { currentScope: () => ({ memberId: 'a', enterpriseId: 'e' }) }, api: new KnowledgeApi({ getAccessToken: () => new Promise(() => undefined) }) })
    const pending = service.execute(search)
    service.cancel([requestId])
    await assert.rejects(pending, (error: unknown) => error instanceof KnowledgeApiError && error.statusCode === 499)
    service.clear()
  })
  it('propagates a task abort signal to an in-flight search request', async () => {
    const service = new KnowledgeService({
      scope: { currentScope: () => ({ memberId: 'a', enterpriseId: 'e' }) },
      api: new KnowledgeApi({ getAccessToken: async () => 'token', fetch: () => new Promise(() => undefined) }),
    })
    const controller = new AbortController()
    const pending = service.execute(search, controller.signal)
    await new Promise(resolve => setTimeout(resolve, 5))
    controller.abort()
    await assert.rejects(pending, (error: unknown) => error instanceof KnowledgeApiError && error.statusCode === 499)
  })
  it('forbids duplicate active request ids and clears pending requests on logout', async () => {
    const service = new KnowledgeService({ scope: { currentScope: () => ({ memberId: 'a', enterpriseId: 'e' }) }, api: new KnowledgeApi({ getAccessToken: () => new Promise(() => undefined) }) })
    const pending = service.execute(search)
    await assert.rejects(service.execute(search), /请求/)
    service.clear()
    await assert.rejects(pending)
  })
})
