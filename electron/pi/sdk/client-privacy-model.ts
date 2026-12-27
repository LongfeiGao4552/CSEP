import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { privacyKinds, type Kind } from './gateway-privacy-cache'

type Runtime = { executable: string; args: string[]; legacy?: true }
let resources: string | undefined
let allowDevOverride = !process.versions.electron
let status: 'standby' | 'ready' | 'failed' = 'standby'

export function configureClientPrivacyModel(directory: string, packaged: boolean) {
  stopClientPrivacyModel()
  resources = directory
  allowDevOverride = !packaged
  status = 'standby'
}

function runtime(): Runtime | undefined {
  if (resources) {
    const executable = join(resources, 'runtime', process.platform === 'win32' ? 'privacy-ner.exe' : 'privacy-ner')
    const model = join(resources, 'model')
    if ([executable, ...['model_int8.onnx', 'model_int8.onnx_data', 'tokenizer.json', 'config.json'].map(x => join(model, x))].every(existsSync)) {
      return { executable, args: ['--model', model] }
    }
  }
  if (!allowDevOverride) return
  const python = process.env['SEP_DEV_CSEP_PRIVACY_PYTHON']
  const script = process.env['SEP_DEV_CSEP_PRIVACY_SCRIPT']
  const assets = process.env['SEP_DEV_CSEP_PRIVACY_ASSETS']
  if (python && script && assets && isAbsolute(python) && existsSync(python)) {
    return { executable: python, args: ['-I', '-B', '-u', script, '--assets', assets, '--client-ner-stdio'], legacy: true }
  }
}

export const privacyNerStatus = (): 'missing' | typeof status => runtime() ? status : 'missing'
let worker: ChildProcess | undefined
let idle: ReturnType<typeof setTimeout> | undefined
let sequence = 0
let ready = false
let pending = false
let cancelPending: (() => void) | undefined
const waiting = new Set<(acquired: boolean) => void>()
const maxWaiting = 8
const maxWaitMs = 5000
// Transport limits apply only to one worker job, never to the full input.
export const privacyNerIpcTextUnits = 10_000
export const privacyNerMaxBatchTexts = 32
export const privacyNerIpcBatchWindowBudget = 48
// Conservative UTF-16 estimate for IPC scheduling; the worker uses actual 512-token windows / 128-token overlap.
export const privacyNerWindowTokens = 480
export const privacyNerWindowOverlapTokens = 128
const maxWireBytes = 512 * 1024
const maxSpansPerText = 2048
export const privacyNerWindowCost = (text: string) => 1 + Math.max(0, Math.ceil((text.length - privacyNerWindowTokens) /
  (privacyNerWindowTokens - privacyNerWindowOverlapTokens)))

export function* privacyNerSegments(text: string) {
  const boundary = (at: number) => /[\uDC00-\uDFFF]/.test(text.charAt(at)) ? at - 1 : at
  for (let start = 0; start < text.length;) {
    const end = boundary(Math.min(text.length, start + privacyNerIpcTextUnits))
    yield { text: text.slice(start, end), start, end }
    if (end === text.length) return
    start = boundary(end - 512) // Preserve context across IPC boundaries as well as token windows.
  }
}

// Keep the full-context pass, and also inspect distinct paragraphs on their own.
// A nearby record in a long token window can suppress a valid entity even when
// inference succeeds. Both views report offsets against the same original text.
export function* privacyNerContextSegments(text: string) {
  yield* privacyNerSegments(text)
  const separator = /\r?\n[ \t]*(?:\r?\n[ \t]*)+/g
  let start = 0
  for (const match of text.matchAll(separator)) {
    for (const part of privacyNerSegments(text.slice(start, match.index))) {
      yield { text: part.text, start: start + part.start, end: start + part.end }
    }
    start = match.index + match[0].length
  }
  if (start) for (const part of privacyNerSegments(text.slice(start))) {
    yield { text: part.text, start: start + part.start, end: start + part.end }
  }
}

function acquire(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (!pending) { pending = true; return Promise.resolve(true) }
  if (waiting.size >= maxWaiting) return Promise.resolve(false)
  return new Promise(resolve => {
    const abort = () => finish(false)
    const timer = setTimeout(abort, maxWaitMs)
    function finish(acquired: boolean) {
      waiting.delete(finish)
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      resolve(acquired)
    }
    waiting.add(finish)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

function release() {
  const next = waiting.values().next().value
  if (next) next(true) // Hand off the slot before a new request can overtake the queue.
  else {
    pending = false
    if (worker) idle = setTimeout(stopClientPrivacyModel, 180000).unref()
  }
}
export type ModelSpan = [start: number, end: number, kind: Kind]
export type ModelSpans = Array<ModelSpan[] | null>
const unavailable: ModelSpans | undefined = undefined

let generation = 0

function resetWorker() {
  clearTimeout(idle)
  const child = worker
  worker = undefined
  ready = false
  cancelPending?.()
  child?.kill()
}

export function stopClientPrivacyModel() {
  generation++
  for (const cancel of waiting) cancel(false)
  resetWorker()
}

// Inspect all input, splitting only for bounded worker IPC. A failed piece must
// not be mistaken for a fully inspected text; offsets are relative to the source.
export async function scanClientPrivacy(texts: readonly string[], scope: string, signal?: AbortSignal): Promise<ModelSpans | undefined> {
  if (!texts.length || signal?.aborted) return unavailable
  const pieces = texts.flatMap((text, index) => [...privacyNerSegments(text)].map(part => ({ ...part, index })))
  const result: ModelSpans = texts.map(() => [])
  const seen = texts.map(() => new Set<string>())
  for (let offset = 0; offset < pieces.length;) {
    if (signal?.aborted) return unavailable
    let end = offset, cost = 0
    while (end < pieces.length && end - offset < privacyNerMaxBatchTexts &&
      cost + privacyNerWindowCost(pieces[end].text) <= privacyNerIpcBatchWindowBudget) cost += privacyNerWindowCost(pieces[end++].text)
    const batch = pieces.slice(offset, end)
    const found = await scanClientPrivacyBatch(batch.map(piece => piece.text), scope, signal)
    if (!found || signal?.aborted) return unavailable
    for (const [i, piece] of batch.entries()) {
      const spans = found[i], target = result[piece.index]
      if (!spans) { result[piece.index] = null; continue }
      if (!target) continue
      for (const [left, right, kind] of spans) {
        const span: ModelSpan = [piece.start + left, piece.start + right, kind]
        const key = `${span[0]}:${span[1]}:${kind}`
        if (!seen[piece.index].has(key)) { seen[piece.index].add(key); target.push(span) }
      }
    }
    offset = end
  }
  return result
}

// At most one in-flight IPC inspection; the subprocess returns offsets, never matched text.
async function scanClientPrivacyBatch(texts: readonly string[], scope: string, signal?: AbortSignal): Promise<ModelSpans | undefined> {
  if (!texts.length || texts.length > privacyNerMaxBatchTexts || texts.some(text => text.length > privacyNerIpcTextUnits)) return unavailable
  const windows = texts.reduce((total, text) => total + privacyNerWindowCost(text), 0)
  const body = JSON.stringify({ texts })
  if (windows > 64 || !runtime() || signal?.aborted || Buffer.byteLength(body) > maxWireBytes) return unavailable
  const version = generation
  if (!await acquire(signal)) return unavailable
  clearTimeout(idle)
  try {
    const env = runtime()
    if (!env || version !== generation || signal?.aborted) return unavailable
    const legacy = env.legacy
    return await new Promise<ModelSpans | undefined>(resolve => {
      const cleanEnv = process.platform === 'win32'
        ? { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', WINDIR: process.env.WINDIR ?? 'C:\\Windows', PATH: '' }
        : { PATH: '', LC_ALL: 'C' }
      const child = worker ??= spawn(env.executable, env.args, {
        stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, ...(env.legacy ? {} : { env: cleanEnv }),
      })
      const id = ++sequence
      const input = child.stdin!, output = child.stdout!
      let closed = false, buffer = ''
      const inferenceMs = 3000 + Math.max(0, windows - 8) * 250
      const deadline = Date.now() + inferenceMs + (ready ? 0 : 12000)
      const timer = setTimeout(fail, deadline - Date.now())
      function finish(result: ModelSpans | undefined) {
        if (closed) return
        closed = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', fail)
        child.off('exit', fail)
        child.off('close', fail)
        output.off('data', read)
        if (cancelPending === cancel) cancelPending = undefined
        resolve(result)
      }
      const cancel = () => finish(unavailable)
      cancelPending = cancel
      function fail() {
        if (closed) return
        if (!signal?.aborted) status = 'failed'
        finish(unavailable)
        if (worker === child) resetWorker()
      }
      function send() {
        const job = legacy ? { id, protocol: 'responses', body, scope, partial: false, until: deadline } : { id, texts, until: deadline }
        input.write(JSON.stringify(job) + '\n', error => { if (error) fail() })
      }
      function read(chunk: Buffer) {
        buffer += chunk.toString('utf8')
        if (buffer.length > maxWireBytes) return fail()
        const at = buffer.indexOf('\n')
        if (at < 0) return
        try {
          const item = JSON.parse(buffer.slice(0, at))
          buffer = buffer.slice(at + 1)
          if (!ready && item.ready === 1) { ready = true; send(); return }
          if (item.id !== id || item.status !== 'ok' || !Array.isArray(item.spans) || item.spans.length !== texts.length) return fail()
          if (!item.spans.every((spans: unknown, i: number) => spans === null || Array.isArray(spans) && spans.length <= maxSpansPerText && spans.every(s =>
            Array.isArray(s) && s.length === 3 && Number.isInteger(s[0]) && Number.isInteger(s[1]) &&
            s[0] >= 0 && s[1] > s[0] && s[1] <= texts[i].length && privacyKinds.includes(s[2])))) return fail()
          status = item.spans.some((span: unknown) => span === null) ? 'failed' : 'ready'
          finish(item.spans as ModelSpans)
        } catch { fail() }
      }
      if (!ready) {
        const unavailableWorker = () => {
          if (worker !== child) return
          status = 'failed'
          resetWorker()
        }
        child.on('error', unavailableWorker)
        input.on('error', unavailableWorker)
        child.once('close', unavailableWorker)
      }
      child.once('exit', fail)
      child.once('close', fail)
      output.on('data', read)
      signal?.addEventListener('abort', fail, { once: true })
      if (signal?.aborted) fail()
      else if (ready) send()
    })
  } catch { status = 'failed'; resetWorker(); return unavailable }
  finally { release() }
}
