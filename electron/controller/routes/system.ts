/**
 * electron/controller/routes/system.routes.ts — 2 条工具路由 + 1 个单向监听
 *
 * 原生目录弹框与主题同步由控制层持有窗口句柄；默认工作目录由任务服务准备。
 * 审批响应是执行层的控制信号。
 */
import { app, BrowserWindow, dialog, nativeTheme, shell } from 'electron'
import { logger } from '../../common/logger'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { config } from '../../common/config'
import { externalWebLink } from '../../common/external-web-link'
import { appError } from '../../errors/app-error'
import { FORGOT_PASSWORD_OPEN_ERROR } from '../../../src/shared/login-feedback'
import { windowCloseCommand } from '../../../src/shared/window-close'
import { fileStorageCommand } from '../../../src/shared/file-storage'
import { windowsWechatShareStatusSchema } from '../../../src/shared/windows-wechat-share-contracts'
import { WINDOW_CHROME_HEIGHT, WINDOW_THEME_COLORS } from '../../common/window-layout'
import { INVOKE_CHANNELS, SEND_CHANNELS } from '../channels'
import { CLIENT_PRIVACY_ALIAS, CLIENT_PRIVACY_TYPES, isClientPrivacyCredentialAlias } from '../../../src/shared/ipc'
import { clientPrivacySettings, deleteClientPrivacyMapping, deleteClientPrivacyMappings, listClientPrivacyMappings, revealClientPrivacyMapping, setClientPrivacySettings } from '../../pi/sdk/client-privacy'
import { NO_INPUT, listener, route } from '../router'

/**
 * 审批响应。`requestId` 必填（C5）——缺了就不批，不做任何推断。
 * 原来"恰好一个 pending 就认下"的回退会在 A 超时、B 进来时把批准算到 B 头上，
 * 而 B 可能是一个 bash。
 */
const approvalResponse = z.object({
  requestId: z.string().min(1),
  approved: z.boolean(),
  reason: z.string().optional(),
})
const selectingFile = new Set<string>()
const fileSelectionInput = z.object({ path: z.string().max(4096).refine(isAbsolute) })

const windowTheme = z.enum(['light', 'dark'])
const directorySelection = z.string().trim().max(32768).refine(path => !path || isAbsolute(path)).optional()
const trusted = { trustedMainFrame: true } as const
const revealingCredential = new WeakSet<Electron.BrowserWindow>()
const windowThemes = new WeakMap<Electron.BrowserWindow, 'light' | 'dark'>()
const credentialViewerCloseSignal = 'csep:credential-viewer-close'

// Static document only: never include an original value in the URL, title, or HTML source.
export function credentialViewerDocument(theme: 'light' | 'dark'): string {
  return `<!doctype html><html lang="zh-CN" data-theme="${theme}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>查看凭证原值</title>
<style>
:root{color-scheme:light;--panel:#fff;--ink:#302e34;--muted:#625e66;--line:#e5dfe4;--well:#f7f3f5;--accent:#9e343b;--soft:#f8e9e9;--action:#ae383d}
:root[data-theme=dark]{color-scheme:dark;--panel:#1a1d26;--ink:#f2f4f8;--muted:#bcc1ce;--line:#333948;--well:#242833;--accent:#e58b90;--soft:#45262b;--action:#a73b45}
*{box-sizing:border-box}body{margin:0;background:var(--panel);color:var(--ink);font:14px/1.55 system-ui,"Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif}
main{height:100dvh;display:flex;flex-direction:column;gap:16px;border:1px solid var(--line);border-radius:8px;padding:24px;overflow:hidden}
header{display:flex;align-items:flex-start;gap:12px}.badge{width:36px;height:36px;display:grid;flex:none;place-items:center;border-radius:8px;background:var(--soft);color:var(--accent)}
h1{font-size:16px;font-weight:650;line-height:1.4;margin:0 0 3px}p{margin:0;color:var(--muted)}
.value{flex:1;min-height:0;display:flex;flex-direction:column;gap:6px}.label{font-weight:600}
pre{min-height:36px;margin:0;padding:10px 12px;overflow:auto;overflow-wrap:anywhere;white-space:pre-wrap;border:1px solid var(--line);border-radius:6px;background:var(--well);color:var(--ink);font:13px/1.6 ui-monospace,Consolas,monospace;user-select:text}
footer{display:flex;justify-content:flex-end}button{min-width:80px;height:36px;padding:0 16px;border:0;border-radius:6px;background:var(--action);color:#fff;font:inherit;font-weight:600;cursor:pointer}button:hover{filter:brightness(.9)}
:is(button,pre):focus-visible{outline:2px solid var(--accent);outline-offset:3px}pre:focus-visible{outline-offset:-2px}
</style></head><body><main role="dialog" aria-labelledby="credential-title" aria-describedby="credential-note">
<header><span class="badge"><svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></span>
<div><h1 id="credential-title">查看凭证原值</h1><p id="credential-note">仅在本机显示，请勿分享。</p></div></header>
<div class="value"><span class="label" id="value-label">凭证原值</span><pre id="value" aria-labelledby="value-label" tabindex="0"></pre></div>
<p id="value-status" role="status" aria-live="polite" style="display:none"></p>
<footer><button type="button" id="close">关闭</button></footer></main></body></html>`
}

async function showCredentialViewer(parent: Electron.BrowserWindow, original: string, current: () => boolean,
  subscribe: (callback: () => void) => () => void, anchor?: { x: number; y: number }): Promise<void> {
  const theme = windowThemes.get(parent) ?? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
  // Renderer coordinates are relative to its viewport, not screen pixels.
  // Clamp the native viewer to the parent regardless of renderer input.
  const centeredBounds = () => {
    const content = parent.getContentBounds()
    const width = Math.max(1, Math.min(400, content.width - 32))
    const height = Math.max(1, Math.min(270, Math.floor(content.height * 0.7)))
    const offset = (center: number, size: number, length: number) =>
      Math.round(Math.max(0, Math.min(length - size, center * length - size / 2)))
    return { x: content.x + offset(anchor?.x ?? 0.5, width, content.width),
      y: content.y + offset(anchor?.y ?? 0.5, height, content.height), width, height }
  }
  const viewer = new BrowserWindow({
    // Keep the parent interactive; returning focus to it closes this viewer.
    parent, modal: false, show: false, frame: false, ...centeredBounds(),
    resizable: false,
    minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, backgroundColor: WINDOW_THEME_COLORS[theme].background,
    webPreferences: { partition: 'client-credential-viewer', sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: false, webviewTag: false, navigateOnDragDrop: false, spellcheck: false },
  })
  const { webContents } = viewer
  let closing = false
  const stop = () => {
    if (closing || viewer.isDestroyed()) return
    closing = true
    try { if (viewer.isVisible()) viewer.hide() } finally {
      if (!viewer.isDestroyed()) viewer.destroy()
    }
  }
  const unsubscribe = subscribe(() => { if (!current()) stop() })
  const closed = new Promise<void>(resolve => { viewer.once('closed', resolve) })
  let timer: ReturnType<typeof setTimeout> | undefined
  parent.once('closed', stop)
  try {
    webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    webContents.on('will-navigate', event => event.preventDefault())
    webContents.on('will-redirect', event => event.preventDefault())
    webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && (input.key === 'Escape' || ((input.control || input.meta) && input.key.toLowerCase() === 'r'))) {
        event.preventDefault()
        if (input.key === 'Escape') stop()
      }
    })
    webContents.once('render-process-gone', stop)
    // A fixed, close-only signal from this isolated WebContents. No preload or
    // IPC with the main renderer, and no pending script promise for the click.
    webContents.on('page-title-updated', (event, title) => {
      if (title !== credentialViewerCloseSignal) return
      event.preventDefault()
      stop()
    })
    await viewer.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(credentialViewerDocument(theme))}`)
    if (!current() || parent.isDestroyed() || !parent.isFocused() || viewer.isDestroyed()) return
    // Install the handler before showing the window, and pass the secret only as text.
    await webContents.executeJavaScript(`(() => {
      const value = document.getElementById('value');
      const status = document.getElementById('value-status');
      const button = document.getElementById('close');
      button.addEventListener('click', () => {
        value.textContent = '';
        document.querySelector('main').style.visibility = 'hidden';
        document.title = ${JSON.stringify(credentialViewerCloseSignal)};
      }, { once: true });
      button.focus({ preventScroll: true });
      value.textContent = ${JSON.stringify(original)};
      status.textContent = value.textContent === ${JSON.stringify(original)} ? '' : '完整凭证显示校验失败，请关闭后重试。';
      status.style.display = status.textContent ? 'block' : 'none';
    })()`)
    if (!current() || parent.isDestroyed() || !parent.isFocused() || viewer.isDestroyed()) return
    viewer.on('blur', stop)
    viewer.setBounds(centeredBounds())
    timer = setTimeout(stop, 30_000)
    viewer.show()
    await closed
  } catch {
    if (!viewer.isDestroyed()) throw appError('INVALID_STATE')
  } finally {
    if (timer) clearTimeout(timer)
    unsubscribe()
    parent.removeListener('closed', stop)
    stop()
  }
}

export const systemRoutes = [
  route(INVOKE_CHANNELS.FILE_STORAGE, fileStorageCommand, async (ctx, input) => {
    const data = await ctx.backend.fileStorage.command(input, async () => {
      const window = ctx.window()
      if (!window) throw appError('INVALID_STATE')
      const result = await dialog.showOpenDialog(window, { title: '选择文件存储位置', properties: ['openDirectory', 'createDirectory'] })
      return result.canceled ? undefined : result.filePaths[0]
    }, path => shell.openPath(path))
    return { success: true, data }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WINDOW_RENDER_FAILURE, z.enum(['TypeError', 'RangeError', 'ReferenceError', 'Error']), async (_ctx, kind) => {
    logger.child('main-window').error('renderer component failed', { page: 'main', version: app.getVersion(), kind })
    return { success: true }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_STATUS, NO_INPUT, async ctx => ({ success: true, data: windowsWechatShareStatusSchema.parse(await ctx.windowsWechatShare.status()) }), trusted),
  route(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_ENABLE, z.boolean().optional(), async (ctx, finishLocalSigning) => ({ success: true, data: await ctx.windowsWechatShare.enable(finishLocalSigning) }), trusted),
  route(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_DISABLE, NO_INPUT, async ctx => ({ success: true, data: await ctx.windowsWechatShare.disable() }), trusted),
  route(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_OPEN_CERTIFICATE, NO_INPUT, async ctx => ({ success: true, data: await ctx.windowsWechatShare.openCertificate() }), trusted),
  route(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_CANCEL_SIGNING, NO_INPUT, async ctx => ({ success: true, data: await ctx.windowsWechatShare.cancelSigning() }), trusted),
  route(INVOKE_CHANNELS.CLIENT_PRIVACY, z.discriminatedUnion('type', [
    z.object({ type: z.literal('get') }).strict(),
    z.object({ type: z.literal('set'), enabled: z.boolean() }).strict(),
    z.object({ type: z.literal('ner'), nerEnabled: z.boolean() }).strict(),
    z.object({ type: z.literal('scope'), types: z.array(z.enum(CLIENT_PRIVACY_TYPES)).max(CLIENT_PRIVACY_TYPES.length) }).strict(),
    z.object({ type: z.literal('list-mappings') }).strict(),
    z.object({ type: z.literal('reveal'), alias: z.string().max(64).regex(new RegExp(`^(?:${CLIENT_PRIVACY_ALIAS})$`)),
      anchor: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict().optional() }).strict(),
    z.object({ type: z.literal('delete-mapping'), alias: z.string().max(64).regex(new RegExp(`^(?:${CLIENT_PRIVACY_ALIAS})$`)) }).strict(),
    z.object({ type: z.literal('delete-mappings'), aliases: z.array(z.string().max(64).regex(new RegExp(`^(?:${CLIENT_PRIVACY_ALIAS})$`))).min(1).max(1000) }).strict(),
  ]), async (ctx, input) => {
    if (!ctx.backend.currentScope()) throw appError('AUTH_REQUIRED')
    switch (input.type) {
      case 'list-mappings': return { success: true, data: { mappings: await listClientPrivacyMappings() } }
      case 'reveal': {
        if (!isClientPrivacyCredentialAlias(input.alias)) return { success: true, data: await revealClientPrivacyMapping(input.alias) }
        const window = ctx.window()
        if (!window || revealingCredential.has(window) || !window.isFocused()) throw appError('INVALID_STATE')
        revealingCredential.add(window)
        try {
          const data = await revealClientPrivacyMapping(input.alias, async (original, current) => {
            if (!current() || window.isDestroyed() || !window.isFocused()) throw appError('INVALID_STATE')
            await showCredentialViewer(window, original, current, callback => ctx.backend.authSession.subscribeAccessToken(callback), input.anchor)
          })
          return { success: true, data }
        } finally { revealingCredential.delete(window) }
      }
      case 'delete-mapping': await deleteClientPrivacyMapping(input.alias); return { success: true }
      case 'delete-mappings': await deleteClientPrivacyMappings(input.aliases); return { success: true }
      case 'get': return { success: true, data: { preferences: await clientPrivacySettings() } }
      default: return { success: true, data: { preferences: await setClientPrivacySettings(input) } }
    }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WINDOW_CLOSE, windowCloseCommand, async (ctx, input) => {
    const window = ctx.window()
    if (!window || !ctx.windowClose) throw appError('INVALID_STATE')
    return { success: true, data: await ctx.windowClose.command(window, input) }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WINDOW_PASTE_INTO_FOCUSED_EDITOR, NO_INPUT, ctx => {
    const window = ctx.window()
    if (!window?.isFocused()) throw appError('INVALID_STATE')
    window.webContents.paste()
    return { success: true }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.LOCAL_MEDIA_SETTINGS, z.enum(['get', 'choose', 'use-default']), async (ctx, action) => {
    const { localMediaSettings: settings } = ctx.backend
    if (action === 'get') return { success: true, data: await settings.settings() }
    const owner = ctx.backend.currentScope()
    if (!owner) throw appError('AUTH_REQUIRED')
    const assertActive = ctx.backend.resultArchive.assertOwner(owner)
    if (action === 'use-default') return { success: true, data: await settings.configure(null, assertActive) }
    const window = ctx.window()
    if (!window || !settings.supported) throw appError('INVALID_STATE')
    const { path } = await settings.settings()
    const selected = await dialog.showOpenDialog(window, { title: '选择音视频临时文件位置', properties: ['openDirectory', 'createDirectory'], defaultPath: path })
    if (selected.canceled || !selected.filePaths[0]) return { success: true }
    assertActive()
    return { success: true, data: await settings.configure(selected.filePaths[0], assertActive) }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.RESULT_ARCHIVE_SETTINGS, z.enum(['get', 'choose', 'use-default', 'open']), async (ctx, action) => {
    const archive = ctx.backend.resultArchive
    if (action === 'get') return { success: true, data: await archive.settings() }
    if (action === 'open') {
      await archive.open(path => shell.openPath(path))
      return { success: true }
    }
    const data = action === 'use-default' ? await archive.configure() : await archive.configure(async state => {
      const window = ctx.window()
      if (!window) throw appError('INVALID_STATE')
      const selected = await dialog.showOpenDialog(window, { title: '选择生成文件的保存位置', properties: ['openDirectory', 'createDirectory'], defaultPath: state.path })
      return selected.canceled ? null : selected.filePaths[0] ?? null
    })
    return { success: true, data: data ?? undefined }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.MARKETPLACE_OPEN, NO_INPUT, async () => {
    try {
      await shell.openExternal('https://sep.longdaoec.com/marketplace')
    } catch (cause) {
      throw appError('SERVICE_UNAVAILABLE', { message: '无法打开员工市场，请重试', cause })
    }
    return { success: true }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.AUTH_OPEN_FORGOT_PASSWORD, NO_INPUT, async () => {
    try {
      const url = externalWebLink(new URL('/forgot-password', config.SEP_WEB_BASE_URL).href)
      if (!url) throw new Error('Invalid SEP Web URL')
      await shell.openExternal(url)
    } catch (cause) {
      throw appError('SERVICE_UNAVAILABLE', { message: FORGOT_PASSWORD_OPEN_ERROR, cause })
    }
    return { success: true }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WORKSPACE_GET_DEFAULT_DIRECTORY, NO_INPUT, async ctx => ({ success: true, path: await ctx.tasks.getDefaultWorkspaceDirectory() }), { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WORKSPACE_PREPARE_DIRECTORY, NO_INPUT, async ctx => ({ success: true, path: await ctx.tasks.prepareDirectorySelection() }), { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WORKSPACE_SELECT_DEFAULT_DIRECTORY, NO_INPUT, async ctx => {
    const window = ctx.window()
    if (!window) throw appError('INTERNAL_ERROR', { details: { reason: 'main window unavailable' } })
    const defaultPath = await ctx.tasks.prepareDirectorySelection()
    const result = await dialog.showOpenDialog(window, {
      properties: ['openDirectory', 'createDirectory'],
      title: '选择默认工作目录',
      defaultPath,
    })
    if (result.canceled || result.filePaths.length === 0) return { success: false, path: null }
    const path = result.filePaths[0]!
    await ctx.tasks.setDefaultWorkspaceDirectory(path)
    return { success: true, path }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WORKSPACE_CLEAR_DEFAULT_DIRECTORY, NO_INPUT, async ctx => {
    await ctx.tasks.setDefaultWorkspaceDirectory(null)
    return { success: true, path: null }
  }, { ...trusted, errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.WINDOW_SET_THEME, windowTheme, async (ctx, input) => {
    const window = ctx.window()
    if (!window) throw appError('INTERNAL_ERROR', { details: { reason: 'main window unavailable' } })
    windowThemes.set(window, input)
    const colors = WINDOW_THEME_COLORS[input]
    if (process.platform === 'win32') {
      window.setTitleBarOverlay({ color: `${colors.color}00`, symbolColor: colors.symbolColor, height: WINDOW_CHROME_HEIGHT })
    }
    window.setBackgroundColor(colors.background)
    return { success: true }
  }, { errorShape: 'ipc' }),
  route(INVOKE_CHANNELS.UTIL_SELECT_DIRECTORY, directorySelection, async (ctx, input) => {
    const window = ctx.window()
    if (!window) {
      // 渲染进程本就跑在窗口里，走到这里说明窗口在调用途中被销毁了——
      // 不变式被破坏，按第 5.2 节记 error 级日志，而不是静默失败。
      throw appError('INTERNAL_ERROR', { details: { reason: 'main window unavailable' } })
    }
    const defaultPath = await ctx.tasks.prepareDirectorySelection(input)
    const result = await dialog.showOpenDialog(window, {
      properties: ['openDirectory', 'createDirectory'],
      title: '选择工作目录',
      defaultPath,
    })
    if (result.canceled || result.filePaths.length === 0) return { success: false, path: null }
    return { success: true, path: result.filePaths[0] }
  }, { errorShape: 'ipc' }),
]

export const systemListeners = [
  listener(SEND_CHANNELS.TOOL_APPROVAL_RESPONSE, approvalResponse, async (ctx, input) => {
    // 运行时没加载过就没有待批的调用，直接丢掉；不能因为一条响应而触发加载。
    const runtime = ctx.backend.peekTaskRuntime()
    const request = runtime?.pendingApproval(input.requestId)
    if (input.approved && (request?.toolName === 'file_select_original' || request?.toolName === 'file_save_as')) {
      if (selectingFile.has(input.requestId)) return
      const parsed = fileSelectionInput.safeParse(request.input)
      const window = ctx.window()
      let approved = false
      if (parsed.success && window) {
        selectingFile.add(input.requestId)
        try {
          const path = parsed.data.path
          if (request.toolName === 'file_save_as') {
            // The runtime has already fixed and displayed the exact destination.
            // Approval authorizes that path; opening another picker would turn a
            // permission decision into an unrelated Save As operation.
            approved = true
          } else {
            const selected = await dialog.showOpenDialog(window, { title: '选择要操作的原文件', defaultPath: path, properties: ['openFile'] })
            approved = !selected.canceled && selected.filePaths.length === 1 && selected.filePaths[0] === path
          }
        } catch {
          approved = false
        } finally {
          selectingFile.delete(input.requestId)
          runtime?.respondToApproval({ ...input, approved })
        }
        return
      }
      runtime?.respondToApproval({ ...input, approved: false })
      return
    }
    runtime?.respondToApproval(input)
  }, trusted),
]


