import { describe, it } from 'node:test'
import { EventEmitter } from 'node:events'
import { CLIENT_PRIVACY_ALIAS, CLIENT_PRIVACY_TYPES, isClientPrivacyCredentialAlias } from '../../src/shared/ipc'
import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import * as ts from 'typescript'
import { z } from 'zod'
import { appError } from '../errors/app-error'
import { externalWebLink } from '../common/external-web-link'
import * as windowLayout from '../common/window-layout'
import { INVOKE_CHANNELS, SEND_CHANNELS } from './channels'
import type { SelectDirectoryResult } from '../../src/shared/ipc'
import { windowCloseCommand } from '../../src/shared/window-close'
import { fileStorageCommand } from '../../src/shared/file-storage'
import { windowsWechatShareStatusSchema } from '../../src/shared/windows-wechat-share-contracts'
import { FORGOT_PASSWORD_OPEN_ERROR } from '../../src/shared/login-feedback'
import type { Listener } from './router'

interface TestRoute {
  channel: string
  schema: z.ZodType
  handle(ctx: unknown, input: unknown): Promise<SelectDirectoryResult>
  trustedMainFrame?: boolean
}

// Run the actual route with the native dialog replaced; Node cannot load Electron UI APIs.
function harness(result = { canceled: false, filePaths: [join(process.cwd(), 'selected')] }, platform = 'win32',
  saveResult: { canceled: boolean; filePath?: string } = { canceled: true }, overrides: Record<string, unknown> = {}) {
  const calls: Array<{ defaultPath?: string; properties: string[] }> = []
  const saveCalls: string[] = []
  const exports: { systemRoutes?: TestRoute[]; systemListeners?: Listener[] } = {}
  const source = readFileSync(new URL('./routes/system.ts', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  const imports: Record<string, unknown> = {
    '../../common/logger': { logger: { child: () => ({ error() {} }) } },
    electron: { app: { getVersion: () => 'test' }, dialog: {
      async showOpenDialog(_window: unknown, options: typeof calls[number]) { calls.push(options); return result },
      async showSaveDialog(_window: unknown, options: { defaultPath: string }) { saveCalls.push(options.defaultPath); return saveResult },
    } },
    'node:path': { isAbsolute },
    zod: { z },
    '../../common/config': { config: { SEP_WEB_BASE_URL: 'https://sep.example.test' } },
    '../../common/external-web-link': { externalWebLink },
    '../../errors/app-error': { appError },
    '../../../src/shared/login-feedback': { FORGOT_PASSWORD_OPEN_ERROR },
    '../../../src/shared/window-close': { windowCloseCommand },
    '../../../src/shared/file-storage': { fileStorageCommand },
    '../../../src/shared/windows-wechat-share-contracts': { windowsWechatShareStatusSchema },
    '../../common/window-layout': windowLayout,
    '../../../src/shared/ipc': { CLIENT_PRIVACY_ALIAS, CLIENT_PRIVACY_TYPES, isClientPrivacyCredentialAlias },
    '../../pi/sdk/client-privacy': {},
    '../channels': { INVOKE_CHANNELS, SEND_CHANNELS },
    '../router': {
      NO_INPUT: z.undefined(),
      route: (channel: string, schema: z.ZodType, handle: TestRoute['handle'], options?: { trustedMainFrame?: boolean }) => ({ channel, schema, handle, ...options }),
      listener: (channel: string, schema: z.ZodType, handle: Listener['handle'], options: { trustedMainFrame?: boolean }) => ({ channel, schema, handle, ...options }),
    },
  }
  Object.assign(imports, overrides)
  runInNewContext(compiled, { exports, process: { platform }, AbortController, setTimeout, clearTimeout, require: (name: string) => {
    assert.ok(name in imports, 'unexpected route dependency: ' + name)
    return imports[name]
  } })
  const route = exports.systemRoutes?.find(entry => entry.channel === INVOKE_CHANNELS.UTIL_SELECT_DIRECTORY)
  assert.ok(route)
  const paths: Array<string | undefined> = []
  const saved: Array<string | null> = []
  const defaultPath = join(process.cwd(), 'default-workspace')
  const ctx = {
    window: () => ({}),
    tasks: {
      async prepareDirectorySelection(path?: string) { paths.push(path); return defaultPath },
      async getDefaultWorkspaceDirectory() { return saved.at(-1) ?? null },
      async setDefaultWorkspaceDirectory(path: string | null) { saved.push(path) },
    },
  }
  return { route, calls, paths, saved, defaultPath, ctx, routes: exports.systemRoutes ?? [], saveCalls, listeners: exports.systemListeners ?? [] }
}

it('accepts only fixed renderer failure categories from the trusted main frame', async () => {
  const { routes, ctx } = harness()
  const route = routes.find(entry => entry.channel === INVOKE_CHANNELS.WINDOW_RENDER_FAILURE)!
  assert.equal(route.trustedMainFrame, true)
  assert.equal(route.schema.safeParse('TypeError').success, true)
  assert.equal(route.schema.safeParse('TypeError: private user input').success, false)
  assert.equal(route.schema.safeParse({ message: 'secret' }).success, false)
  assert.equal((await route.handle(ctx, 'Error')).success, true)
})

it('forwards valid Windows WeChat installation progress and rejects invalid progress', async () => {
  const { routes } = harness()
  const route = routes.find(entry => entry.channel === INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_STATUS)
  assert.ok(route)
  assert.equal(route.trustedMainFrame, true)
  const progress = { phase: 'downloading', receivedBytes: 2, totalBytes: 3 }
  const status = { status: 'busy', installed: false, certificateAvailable: false, message: 'Downloading', progress }
  const request = (data: unknown) => route.handle({ windowsWechatShare: { status: async () => data } }, undefined)
  const result = await request(status)
  assert.equal(result.success, true)
  assert.deepEqual((result as { data?: unknown }).data, status)
  await assert.rejects(() => request({ ...status, progress: { ...progress, receivedBytes: 4 } }), z.ZodError)
})

it('fixed-path Save As approval authorizes the pending path without opening another picker', async () => {
  const path = join(process.cwd(), 'requested.txt')
  for (const [requested, approved] of [[path, true], ['relative.txt', false]] as const) {
    const { listeners, saveCalls, calls } = harness()
    const listener = listeners.find(entry => entry.channel === SEND_CHANNELS.TOOL_APPROVAL_RESPONSE)!
    assert.equal(listener.trustedMainFrame, true)
    const responses: unknown[] = []
    const runtime = {
      pendingApproval: (id: string) => id === 'request' ? { toolName: 'file_save_as', input: { path: requested } } : undefined,
      respondToApproval: (response: unknown) => { responses.push(response) },
    }
    const input = listener.schema.parse({ requestId: 'request', approved: true })
    assert.deepEqual(input, { requestId: 'request', approved: true })
    await listener.handle({ window: () => ({}), backend: { peekTaskRuntime: () => runtime } } as never, input as never)
    assert.deepEqual(saveCalls, [])
    assert.deepEqual(calls, [])
    assert.equal(responses.length, 1)
    assert.equal((responses[0] as { approved: boolean }).approved, approved)
  }
})

describe('native window theme IPC', () => {
  it('keeps native backgrounds transparent with theme-aware hover contrast across theme changes', async () => {
    const { routes } = harness()
    const route = routes.find(entry => entry.channel === INVOKE_CHANNELS.WINDOW_SET_THEME)!
    const overlays: Array<{ color: string; symbolColor: string; height: number }> = []
    const backgrounds: string[] = []
    const ctx = { window: () => ({
      setTitleBarOverlay: (value: typeof overlays[number]) => overlays.push(value),
      setBackgroundColor: (value: string) => backgrounds.push(value),
    }) }
    for (const theme of ['light', 'dark', 'light'] as const) {
      const colors = windowLayout.WINDOW_THEME_COLORS[theme]
      assert.equal((await route.handle(ctx, route.schema.parse(theme))).success, true)
      assert.equal(overlays.at(-1)?.color, `${colors.color}00`)
      assert.equal(overlays.at(-1)?.symbolColor, colors.symbolColor)
      assert.equal(overlays.at(-1)?.height, 44)
      assert.equal(backgrounds.at(-1), colors.background)
    }
    for (const invalid of [null, 'system', {}, { theme: 'light', surface: 'invalid' }, { theme: 'light', surface: 'panel', color: '#000000' }]) {
      assert.equal(route.schema.safeParse(invalid).success, false)
    }
    await assert.rejects(() => route.handle({ window: () => null }, 'light'), { code: 'INTERNAL_ERROR' })
  })

  it('does not call the Windows overlay API on other platforms', async () => {
    for (const platform of ['darwin', 'linux']) {
      const { routes } = harness(undefined, platform)
      const route = routes.find(entry => entry.channel === INVOKE_CHANNELS.WINDOW_SET_THEME)!
      let background = ''
      await route.handle({ window: () => ({ setBackgroundColor: (value: string) => { background = value } }) }, route.schema.parse('dark'))
      assert.equal(background, windowLayout.WINDOW_THEME_COLORS.dark.background)
    }
  })
})

for (const scenario of [
  { name: 'login change', x: 0.25, width: 480 },
  { name: 'inline toggle', x: 0.5, width: 480 },
  { name: 'window blur and right edge clamp', x: 0.9, width: 120 },
]) it(`positions and closes the isolated inline credential view: ${scenario.name}`, async () => {
  const fixture = 'synthetic-credential-fixture:' + 'x'.repeat(4096 - 'synthetic-credential-fixture:'.length)
  const scripts: string[] = []
  let active = true
  let loginChanged = () => {}
  let unsubscribed = false
  const valueNode = { textContent: '' }
  let viewer!: Viewer
  let shown!: () => void
  const ready = new Promise<void>(resolve => { shown = resolve })
  class Viewer {
    url = ''
    destroyed = false
    attached = false
    bounds?: Electron.Rectangle
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler(handler: () => unknown) { assert.equal((handler() as { action: string }).action, 'deny') },
      async loadURL(url: string) { viewer.url = url },
      isDestroyed: () => viewer.destroyed,
      close: () => { viewer.destroyed = true; viewer.webContents.emit('destroyed') },
      async executeJavaScript(source: string) {
        scripts.push(source)
        runInNewContext(source, { document: { getElementById: () => valueNode } })
      },
    })
    constructor(readonly options: Electron.WebContentsViewConstructorOptions) { viewer = this }
    setBounds(bounds: Electron.Rectangle) { this.bounds = bounds }
    setBorderRadius(radius: number) { assert.equal(radius, 6) }
  }
  const { routes } = harness(undefined, 'linux', undefined, {
    electron: { WebContentsView: Viewer, nativeTheme: { shouldUseDarkColors: false } },
    '../../pi/sdk/client-privacy': {
      async revealClientPrivacyMapping(_alias: string, show: (value: string, current: () => boolean) => Promise<void>) {
        await show(fixture, () => active)
        return { revealStatus: 'shown-locally' }
      },
    },
  })
  const parent = Object.assign(new EventEmitter(), { isDestroyed: () => false, isFocused: () => true,
    getContentBounds: () => ({ x: -960, y: 120, width: 1200, height: 600 }), setBackgroundColor() {},
    contentView: {
      addChildView(view: Viewer) { view.attached = true; shown() },
      removeChildView(view: Viewer) { view.attached = false },
    } })
  const ctx = { window: () => parent, backend: { currentScope: () => ({}), authSession: {
    subscribeAccessToken(callback: () => void) { loginChanged = callback; return () => { unsubscribed = true } },
  } } }
  const theme = routes.find(entry => entry.channel === INVOKE_CHANNELS.WINDOW_SET_THEME)!
  await theme.handle(ctx, theme.schema.parse('dark'))
  const route = routes.find(entry => entry.channel === INVOKE_CHANNELS.CLIENT_PRIVACY)!
  const alias = '[[SEP_CREDENTIAL_0123456789abcdef_0123456789ab]]'
  const id = '31724b73-9482-4404-801d-afe73d91ed53'
  const inline = { id, x: scenario.x, y: 0.5, width: 0.5, height: 0.2 }
  assert.equal(route.schema.safeParse({ type: 'reveal', alias, inline: { ...inline, x: 2 } }).success, false)
  const input = route.schema.parse({ type: 'reveal', alias, inline })
  const result = route.handle(ctx, input)
  await Promise.race([ready, result.then(() => assert.fail('inline value did not open'))])
  assert.deepEqual({ ...viewer.bounds }, { x: scenario.x * 1200, y: 300, width: scenario.width, height: 84 })
  assert.equal(viewer.options.webPreferences?.sandbox, true)
  assert.equal(viewer.options.webPreferences?.nodeIntegration, false)
  assert.equal(viewer.options.webPreferences?.preload, undefined)
  const document = decodeURIComponent(viewer.url.slice(viewer.url.indexOf(',') + 1))
  assert.match(document, /data-theme="dark"/)
  assert.match(document, /default-src 'none'/)
  assert.doesNotMatch(document, /aria-modal="true"/)
  assert.ok(!document.includes(fixture))
  assert.equal(scripts.length, 1)
  assert.equal(valueNode.textContent, fixture)
  assert.equal(viewer.attached, true)
  if (scenario.x === 0.5) {
    await route.handle(ctx, route.schema.parse({ type: 'hide-credential', id: '6807bf6e-139a-4dbe-932d-72bb8ee5f00f' }))
    assert.equal(viewer.attached, true)
    await route.handle(ctx, route.schema.parse({ type: 'hide-credential', id }))
  } else if (scenario.x === 0.9) {
    parent.emit('blur')
  } else {
    active = false
    loginChanged()
  }
  const response = await result
  assert.equal(viewer.destroyed, true)
  assert.equal(unsubscribed, true)
  assert.equal(JSON.stringify(response), '{"success":true,"data":{"revealStatus":"shown-locally"}}')
})

describe('directory selection IPC', () => {
  it('opens the dialog at the prepared default workspace for no input', async () => {
    const { route, calls, paths, defaultPath, ctx } = harness()
    const result = await route.handle(ctx, route.schema.parse(undefined))
    assert.equal(calls[0]?.defaultPath, defaultPath)
    assert.deepEqual(paths, [undefined])
    assert.ok(calls[0]?.properties.includes('openDirectory'))
    assert.equal(result.path, join(process.cwd(), 'selected'))
    assert.equal(result.success, true)
  })

  it('validates and forwards the currently selected absolute path', async () => {
    const { route, paths, ctx } = harness()
    const path = join(process.cwd(), 'existing-workspace')
    await route.handle(ctx, route.schema.parse('  ' + path + '  '))
    assert.deepEqual(paths, [path])
    for (const invalid of [null, 1, {}, 'relative/path']) {
      assert.equal(route.schema.safeParse(invalid).success, false)
    }
  })

  it('returns no selected path when the dialog is canceled', async () => {
    const { route, ctx } = harness({ canceled: true, filePaths: [] })
    const result = await route.handle(ctx, route.schema.parse(undefined))
    assert.equal(result.success, false)
    assert.equal(result.path, null)
  })

  it('does not prepare a directory or open a dialog without a window', async () => {
    const { route, calls, paths, ctx } = harness()
    await assert.rejects(() => route.handle({ ...ctx, window: () => null }, undefined), { code: 'INTERNAL_ERROR' })
    assert.equal(calls.length, 0)
    assert.equal(paths.length, 0)
  })

  it('reads and saves an absolute default workspace parent or clears it', async () => {
    const { defaultPath, routes, saved, ctx, calls } = harness()
    const get = routes.find(item => item.channel === INVOKE_CHANNELS.WORKSPACE_GET_DEFAULT_DIRECTORY)!
    const select = routes.find(item => item.channel === INVOKE_CHANNELS.WORKSPACE_SELECT_DEFAULT_DIRECTORY)!
    const clear = routes.find(item => item.channel === INVOKE_CHANNELS.WORKSPACE_CLEAR_DEFAULT_DIRECTORY)!
    const read = await get.handle(ctx, undefined)
    assert.equal(read.success, true)
    assert.equal(read.path, null)
    assert.equal(get.trustedMainFrame, true)
    const selected = await select.handle(ctx, select.schema.parse(undefined))
    assert.equal(selected.success, true)
    assert.equal(selected.path, join(process.cwd(), 'selected'))
    assert.equal(select.trustedMainFrame, true)
    assert.equal(calls[0]?.defaultPath, defaultPath)
    const cleared = await clear.handle(ctx, clear.schema.parse(undefined))
    assert.equal(cleared.success, true)
    assert.equal(cleared.path, null)
    assert.equal(clear.trustedMainFrame, true)
    assert.deepEqual(saved, [join(process.cwd(), 'selected'), null])
  })

  it('does not change the default parent when its native directory picker is canceled', async () => {
    const { routes, saved, ctx } = harness({ canceled: true, filePaths: [] })
    const select = routes.find(item => item.channel === INVOKE_CHANNELS.WORKSPACE_SELECT_DEFAULT_DIRECTORY)!
    const result = await select.handle(ctx, select.schema.parse(undefined))
    assert.equal(result.success, false)
    assert.equal(result.path, null)
    assert.deepEqual(saved, [])
  })

  it('prepares the effective workspace without opening a picker or updating settings', async () => {
    const { routes, defaultPath, ctx, paths, saved, calls } = harness()
    const prepare = routes.find(item => item.channel === INVOKE_CHANNELS.WORKSPACE_PREPARE_DIRECTORY)!
    assert.equal(prepare.trustedMainFrame, true)
    assert.equal(prepare.schema.safeParse({ path: 'C:/other' }).success, false)
    const result = await prepare.handle(ctx, undefined)
    assert.equal(result.success, true)
    assert.equal(result.path, defaultPath)
    assert.deepEqual(paths, [undefined])
    assert.deepEqual(calls, [])
    assert.deepEqual(saved, [])
  })
})
