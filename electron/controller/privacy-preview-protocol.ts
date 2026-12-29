import { protocol } from 'electron'
import { randomUUID } from 'node:crypto'

const scheme = 'sep-privacy-preview'
const lifetime = 30_000
const previews = new Map<string, { read: () => Response; close: () => void }>()
const unavailable = () => new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } })

export function installPrivacyPreviewProtocol(): () => void {
  protocol.handle(scheme, request => {
    const url = new URL(request.url)
    const destination = request.headers.get('sec-fetch-dest')
    // Electron may omit Fetch Metadata headers on file:// → custom-scheme frames.
    // The scheme does not support fetch, and the document has an opaque origin.
    if (request.method !== 'GET' || url.host !== 'local' || url.search || url.hash ||
        (destination && destination !== 'iframe') || !request.headers.get('accept')?.includes('text/html')) return unavailable()
    return previews.get(url.pathname.slice(1))?.read() ?? unavailable()
  })
  return () => {
    for (const preview of previews.values()) preview.close()
    protocol.unhandle(scheme)
  }
}

const escapeText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// Return only an opaque one-use handle to the app. The document itself is a
// scriptless, opaque-origin frame in the normal layout, not a floating window.
export function createPrivacyPreview(window: Electron.BrowserWindow, original: string, theme: 'light' | 'dark', current: () => boolean,
  subscribe: (callback: () => void) => () => void): string {
  const id = randomUUID()
  let value: string | undefined = original
  function close() {
    previews.delete(id)
    value = undefined
    clearTimeout(timer)
    unsubscribe()
    window.removeListener('blur', close)
    window.removeListener('closed', close)
  }
  const unsubscribe = subscribe(() => { if (!current()) close() })
  const timer = setTimeout(close, lifetime)
  window.once('blur', close)
  window.once('closed', close)
  previews.set(id, { close, read: () => {
    if (value === undefined || !current() || window.isDestroyed() || !window.isFocused()) { close(); return unavailable() }
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>原值</title><style>
:root{color-scheme:${theme};color:${theme === 'dark' ? '#e1eaff' : '#2f4668'};background:transparent}
body{margin:0;overflow:hidden}
pre{box-sizing:border-box;height:100vh;margin:0;overflow:hidden;white-space:pre;text-overflow:ellipsis;line-height:100vh;font-family:ui-monospace,Consolas,monospace;font-size:13px}
pre:focus{overflow:auto;scrollbar-width:none;text-overflow:clip;user-select:text}
pre:focus-visible{outline:1px solid currentColor;outline-offset:-1px;border-radius:4px}
</style></head><body><pre tabindex="0" aria-label="原值，可滚动查看完整内容"><span>${escapeText(value)}</span></pre></body></html>`
    close()
    return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' } })
  } })
  return id
}

export function closePrivacyPreview(id: string): void { previews.get(id)?.close() }
