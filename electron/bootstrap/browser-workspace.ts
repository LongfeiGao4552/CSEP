import { createHash, randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { captureButtonDownload, handleWorkspaceDownload } from './browser-workspace-download'
import { app, session, WebContentsView, BrowserWindow, type Session, type WebContents } from 'electron'
import { isWebsiteLoginUrl } from '../../src/shared/browser-navigation'
import { browserWorkspaceDisplayUrl, browserWorkspaceUrl, runLoginPrefix, type BrowserWorkspaceHostCommand, type BrowserWorkspaceState, type BrowserWorkspaceViewport } from '../../src/shared/browser-workspace'
import type { BrowserPageAction, BrowserPageInteract, BrowserVisualSnapshot, BrowserWorkspaceAgent, BrowserWorkspaceOwner, BrowserWorkspacePage, BrowserWorkspaceRuntimePort } from '../domain/browser-workspace'
import { BrowserWorkspaceActionDenied, BrowserWorkspaceDataResponse, BrowserWorkspaceNavigationFailed, BrowserWorkspacePolicyDenied, BrowserWorkspaceRedirectBlocked } from '../domain/browser-workspace'
import { browserWorkspaceAllowsRedirect, browserWorkspaceLoadError, sameLoginSite } from '../common/browser-workspace-navigation'
import { logger } from '../common/logger'
import { redactText } from '../common/redact'
import { waitWithSignal } from '../common/with-timeout'
import { appError } from '../errors/app-error'
import { browserWorkspaceAllowsFrame, browserWorkspaceAllowsPage, browserWorkspaceUserAgent, installBrowserWorkspaceNetworkGuard, isAboutBlankUrl, validateBrowserFixtureOrigin } from './browser-workspace-network'
import { connectWorkspacePage } from './browser-workspace-cdp'
import { browserPageScript } from './browser-workspace-page'
import { updateCursor } from './browser-workspace-cursor'

const log = logger.child('browser-workspace')
const maxTabs = 12
const idleMs = 30 * 60_000
const domReadyNavigationFallbackMs = 10_000
const electronKeyMap: Record<string, string> = {
  Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', Backspace: 'Backspace', Delete: 'Delete',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
}
const ownerKey = (owner: BrowserWorkspaceOwner) => JSON.stringify([owner.enterpriseId, owner.memberId])
const workKey = (owner: BrowserWorkspaceOwner, taskId: string) => JSON.stringify([ownerKey(owner), taskId])

interface Tab {
  agentOpenedAt?: number
  loginBlocked?: boolean
  view: WebContentsView
  partition: Session
  revision: number
  status?: number
  error: string | null
  notice?: string
  lastUrl?: string
  blockedDataUrl?: string
  loginRedirect?: URL
  requestedOrigin?: string
  agentNavigation?: { origin: string; blockedOrigin?: string; authentication?: boolean; jsonStatus?: number }
}

interface Workspace {
  lastAgentOpen?: number
  autoHidden?: boolean
  notice?: string
  owner: BrowserWorkspaceOwner
  scheduledSources?: readonly string[]
  login?: { origin: string; cancel(): void; confirm(): boolean; canConfirm: boolean }
  taskId: string
  tabs: Map<number, Tab>
  activeId: number | null
  revision: number
  reveal: number
  handoff: boolean
  paused: boolean
  controlRevision: number
  operation?: AbortController
  operationSignal?: AbortSignal
  idleConnection?: { id: number; revision: number; close(): void }
  aiTurn?: symbol
  idle?: ReturnType<typeof setTimeout>
}

const partitions = new WeakMap<Session, Set<number>>()
const notices = new Map<number, (message: string, jsonStatus?: number, url?: string) => void>()
const scheduledRequests = new Map<number, (url: string, mainFrame?: boolean) => boolean>()
// Only an uncommitted child created by this opener can inherit its download context.
const downloadPopups = new Map<number, { opener: WebContents; valid(): boolean; close(): void }>()
function workspaceSession(owner: BrowserWorkspaceOwner, fixtureOrigin?: string, anonymousRun?: string): Session {
  const hash = createHash('sha256').update(ownerKey(owner))
  // Test fixtures use a fresh memory-only partition; no session settings can
  // affect the normal account's browsing history or network policy.
  if (fixtureOrigin) hash.update(fixtureOrigin)
  if (anonymousRun) hash.update(anonymousRun)
  const digest = hash.digest('hex')
  const isolated = session.fromPartition(`${fixtureOrigin || anonymousRun ? '' : 'persist:'}browser-workspace-${digest}`)
  if (!partitions.has(isolated)) {
    const tabs = new Set<number>()
    partitions.set(isolated, tabs)
    const standardUserAgent = browserWorkspaceUserAgent(isolated.getUserAgent())
    if (standardUserAgent !== isolated.getUserAgent()) isolated.setUserAgent(standardUserAgent)
    isolated.setPermissionCheckHandler(() => false)
    isolated.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
    isolated.setDevicePermissionHandler(() => false)
    isolated.setDisplayMediaRequestHandler((_request, reply) => reply({}))
    isolated.on('select-hid-device', (event, _details, reply) => { event.preventDefault(); reply() })
    isolated.on('select-usb-device', (event, _details, reply) => { event.preventDefault(); reply() })
    isolated.on('select-serial-port', (event, _ports, _page, reply) => { event.preventDefault(); reply('') })
    isolated.on('will-download', (event, item, contents) => {
      const id = contents?.id
      const source = item.getURL().replace(/^blob:/, '')
      const popup = downloadPopups.get(id)
      const owner = popup?.valid() ? popup.opener : contents
      const allowed = !!owner && tabs.has(id) && tabs.has(owner.id) && owner.session === isolated &&
        browserWorkspaceAllowsPage(owner.getURL(), fixtureOrigin) &&
        browserWorkspaceAllowsPage(source, fixtureOrigin) && scheduledRequests.get(id)?.(source, true) !== false
      const notify = notices.get(owner?.id)
      if (!allowed) {
        event.preventDefault()
        notify?.('下载来源不符合当前浏览器的访问范围。')
        return
      }
      if (handleWorkspaceDownload(event, item, owner, source, popup?.close)) return
      const name = basename(item.getFilename()).replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, '_').replace(/[. ]+$/, '') || 'download'
      const file = randomUUID().slice(0, 12) + '-' + name.slice(-128)
      item.setSavePath(join(app.getPath('downloads'), file))
      notify?.('下载已开始。')
      item.once('done', (_event, status) => {
        notify?.(status === 'completed' ? '已保存到下载目录：' + file : '下载未完成。')
        popup?.close()
      })
    })
    installBrowserWorkspaceNetworkGuard(isolated, () => tabs.size > 0, fixtureOrigin,
      (id, message, jsonStatus, url) => notices.get(id)?.(message, jsonStatus, url),
      (id, url, mainFrame) => scheduledRequests.get(id)?.(url, mainFrame) ?? true)
  }
  return isolated
}

function detachPartitionTab(partition: Session, id: number): void {
  const tabs = partitions.get(partition)
  if (tabs?.delete(id) && tabs.size === 0) {
    // The guard denies any new requests before these asynchronous cleanup
    // calls run. Cookies and site storage can still be used next time.
    void partition.closeAllConnections().catch(() => undefined)
    void partition.clearStorageData({ storages: ['serviceworkers'] }).catch(() => undefined)
  }
}

function usable(contents: WebContents): boolean {
  return !contents.isDestroyed() && !contents.isCrashed()
}

export class BrowserWorkspace implements BrowserWorkspaceRuntimePort {
  private readonly workspaces = new Map<string, Workspace>()
  private presented?: { key: string; token: string; bounds: NonNullable<BrowserWorkspaceViewport['bounds']> }
  private readonly attached = new Map<WebContentsView, { parent: BrowserWindow; rect: Electron.Rectangle }>()
  private visibleView?: WebContentsView
  private cursorView?: WebContentsView
  private readonly turns = new Map<string, symbol>()
  private backgroundWindow?: BrowserWindow
  private revision = 0
  private epoch = 0
  private readonly fixtureOrigin?: string

  constructor(
    private readonly window: () => BrowserWindow | null,
    private readonly changed: (taskId: string) => void,
    testFixtureOrigin?: string,
    private readonly onRunLoginChanged?: (taskId: string, active: boolean, site?: string) => void,
  ) {
    this.fixtureOrigin = validateBrowserFixtureOrigin(testFixtureOrigin)
  }

  /** Reconcile native views after the host window was hidden or restored. */
  refresh(): void {
    this.present()
    const work = this.presented && this.workspaces.get(this.presented.key)
    if (work?.activeId) {
      const page = work.tabs.get(work.activeId)?.view.webContents
      if (page && usable(page)) page.invalidate()
    }
  }

  command(owner: BrowserWorkspaceOwner, { taskId, command }: BrowserWorkspaceHostCommand): BrowserWorkspaceState {
    const key = workKey(owner, taskId)
    const active = this.workspaces.get(key)
    if (taskId.startsWith(runLoginPrefix)) {
      if (!active?.login) return this.state()
      if (command.action === 'cancelRunLogin') active.login.cancel()
      if (command.action === 'confirmHandoff') {
        if (!active.login.confirm()) throw appError('INVALID_STATE', { message: '当前页面尚未进入可继续的业务页面，请先完成登录或等待加载完成。' })
        return this.state(active.login ? active : undefined)
      }
      if (!active.login || !['select', 'reload'].includes(command.action)) return this.state(active.login ? active : undefined)
    }
    if (command.action === 'state') return this.state(active)
    if (command.action === 'releaseLogin') {
      this.close(owner, taskId)
      return this.state()
    }
    const work = this.getOrCreate(owner, taskId)
    this.keepAlive(work)
    switch (command.action) {
      case 'cancelRunLogin': throw appError('INVALID_ARGUMENT')
      case 'confirmHandoff':
        if (!work.login?.confirm()) throw appError('INVALID_STATE', { message: '当前页面尚未进入可继续的业务页面，请先完成登录或等待加载完成。' })
        break
      case 'pause': this.pause(work); break
      case 'resume':
        work.paused = false
        work.controlRevision++
        this.update(work)
        break
      case 'new': this.open(work); break
      case 'select': this.select(work, command.tabId); break
      case 'close': this.closeTab(work, command.tabId); break
      case 'continueLogin': {
        const tab = this.requireTab(work, command.tabId)
        if (command.tabId !== work.activeId || tab.loginRedirect?.origin !== command.origin || work.operation) {
          throw appError('INVALID_STATE', { message: '登录地址已变化，请重新打开网站。' })
        }
        const target = tab.loginRedirect
        tab.loginRedirect = undefined
        tab.agentNavigation = undefined
        void this.load(work, tab, target.href).catch(() => undefined)
        break
      }
      case 'openLogin':
      case 'navigate': {
        const input = command.url
        const address = /^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `https://${input}`
        const url = browserWorkspaceUrl(address)
        if (!url || !browserWorkspaceAllowsPage(url.href, this.fixtureOrigin)) {
          throw appError('INVALID_ARGUMENT', { message: '浏览器工作区仅支持打开 HTTP/HTTPS 网页，且不允许访问本机地址。' })
        }
        if (command.action === 'navigate' && command.tabId !== work.activeId) throw appError('INVALID_STATE', { message: '标签页已切换，请重试。' })
        work.notice = undefined
        const tab = work.activeId === null ? this.open(work) : this.requireTab(work, work.activeId)
        if (command.action === 'navigate') tab.agentOpenedAt = undefined
        tab.agentNavigation = undefined
        void this.load(work, tab, url.href).catch(() => undefined)
        break
      }
      default: {
        if (command.tabId !== work.activeId) throw appError('INVALID_STATE', { message: '标签页已切换，请重试。' })
        const { webContents: page } = this.requireTab(work, command.tabId).view
        if (command.action === 'back' && page.navigationHistory.canGoBack()) page.navigationHistory.goBack()
        if (command.action === 'forward' && page.navigationHistory.canGoForward()) page.navigationHistory.goForward()
        if (command.action === 'reload') page.reload()
        if (command.action === 'stop') page.stop()
        if (command.action === 'zoom') {
          page.setZoomFactor(command.percent / 100)
          this.update(work)
        }
      }
    }
    return this.state(work)
  }

  viewport(owner: BrowserWorkspaceOwner, input: BrowserWorkspaceViewport): void {
    const key = workKey(owner, input.taskId)
    if (input.bounds) this.presented = { key, token: input.token, bounds: input.bounds }
    else if (this.presented?.token === input.token && this.presented.key === key) {
      // The panel can unmount while its conversation keeps running.
      this.presented = undefined
    }
    this.present()
  }

  /** Snapshot the turn without allocating a browser for text-only conversations. */
  beginConversationTurn(owner: BrowserWorkspaceOwner, taskId: string): (completed?: boolean) => void {
    const key = workKey(owner, taskId)
    const epoch = this.epoch
    const start = this.revision
    const turn = Symbol()
    this.turns.set(key, turn)
    return (completed = true) => {
      if (this.turns.get(key) !== turn) return
      this.turns.delete(key)
      const work = this.workspaces.get(key)
      if (!work || epoch !== this.epoch) return
      if (work.aiTurn === turn) {
        work.aiTurn = undefined
        this.update(work)
      }
      if (!completed || work.operation || work.paused || work.handoff) return
      if ((work.lastAgentOpen ?? 0) <= start) return
      for (const [id, tab] of work.tabs) {
        if (tab.agentOpenedAt !== undefined && tab.agentOpenedAt > start) this.closeTab(work, id)
      }
      if (!work.tabs.size) {
        work.autoHidden = true
        work.reveal = -(Math.abs(work.reveal) + 1)
        this.update(work)
      }
    }
  }

  agent(owner: BrowserWorkspaceOwner, taskId: string): BrowserWorkspaceAgent {
    return this.createAgent(owner, taskId)
  }

  scheduledAgent(owner: BrowserWorkspaceOwner, runId: string, sources: readonly string[], manualLogin = false): BrowserWorkspaceAgent {
    return this.createAgent(owner, manualLogin ? runLoginPrefix + randomUUID() : `scheduled:${runId}`, sources.slice())
  }

  private createAgent(owner: BrowserWorkspaceOwner, taskId: string, scheduledSources?: readonly string[]): BrowserWorkspaceAgent {
    const epoch = this.epoch
    const key = workKey(owner, taskId)
    let work: Workspace | undefined
    const assertCurrent = () => {
      if (epoch !== this.epoch || (work && this.workspaces.get(key) !== work)) throw new Error('浏览器会话已结束。')
    }
    const existing = () => { assertCurrent(); return work ??= this.workspaces.get(key) }
    const ensure = () => work = existing() ?? this.getOrCreate(owner, taskId, scheduledSources)
    return {
      beginOperation: async signal => {
        signal.throwIfAborted()
        const target = ensure()
        if (target.paused || target.handoff) throw new BrowserWorkspaceActionDenied('浏览器已暂停或由用户接管，请等待用户点击“继续 AI”。')
        if (target.operation) throw new BrowserWorkspaceActionDenied('上一项浏览器操作仍在结束，请稍后重试。')
        if (target.autoHidden) {
          target.autoHidden = false
          target.reveal = 0
        }
        const operation = new AbortController()
        target.operation = operation
        target.aiTurn = this.turns.get(key)
        const abort = () => operation.abort()
        signal.addEventListener('abort', abort, { once: true })
        const combined = AbortSignal.any([signal, operation.signal])
        target.operationSignal = combined
        const finish = () => {
          signal.removeEventListener('abort', abort)
          if (target.operation !== operation) return
          target.operation = undefined
          target.operationSignal = undefined
          this.update(target)
        }
        try {
          this.keepAlive(target)
          this.update(target)
          combined.throwIfAborted()
          assertCurrent()
          return { signal: combined, finish }
        } catch (error) { finish(); throw error }
      },
      navigationError: raw => !browserWorkspaceAllowsPage(raw, this.fixtureOrigin)
        ? '浏览器工作区仅支持打开 HTTP/HTTPS 网页，不支持本机回环或非法地址。'
        : scheduledSources?.length && !scheduledSources.some(source => browserWorkspaceAllowsRedirect(source, raw))
          ? '此站点超出了该定时任务保存的网页来源。' : undefined,
      state: () => this.state(existing()),
      current: () => {
        const current = existing()
        if (!current || current.activeId === null) return undefined
        this.keepAlive(current)
        return this.page(current, this.requireTab(current, current.activeId))
      },
      open: () => { const target = ensure(); return this.page(target, this.open(target, true)) },
      waitForLogin: scheduledSources && taskId.startsWith(runLoginPrefix)
        ? signal => this.waitForLogin(ensure(), signal) : undefined,
      waitForHandoff: scheduledSources ? undefined : async (signal, source) => {
        const target = existing()
        if (!target?.handoff || !await this.waitForLogin(target, signal, source)) {
          throw new BrowserWorkspaceActionDenied('网站登录已中断。')
        }
      },
      prepareLogin: url => {
        if (scheduledSources) throw new BrowserWorkspaceActionDenied('后台任务无法请求登录。')
        const target = ensure()
        if (url && !browserWorkspaceAllowsPage(url, this.fixtureOrigin)) throw new BrowserWorkspacePolicyDenied('登录网址不受支持。')
        const reusable = [...target.tabs.entries()].find(([, tab]) => {
          const page = tab.view.webContents
          return usable(page) && !!url && browserWorkspaceAllowsRedirect(url, page.getURL())
        }) ?? [...target.tabs.entries()].find(([, tab]) => {
          const page = tab.view.webContents
          return usable(page) && !page.isLoading() && (!page.getURL() || page.getURL() === 'about:blank')
        })
        if (reusable) this.select(target, reusable[0])
        if (!reusable && target.tabs.size >= maxTabs) {
          const active = target.activeId && target.tabs.get(target.activeId)
          if (active) {
            active.notice = '标签页已满，请关闭闲置标签页并打开目标业务页面。'
            this.update(target)
          }
          return
        }
        const tab = reusable?.[1] ?? this.open(target, true)
        if (url) void this.load(target, tab, url).catch(() => undefined)
      },
      select: id => this.select(ensure(), id),
      close: id => { const target = existing(); if (target) this.closeTab(target, id) },
      reveal: handoff => {
        if (scheduledSources) return
        const target = ensure()
        target.handoff = handoff
        target.reveal = Math.abs(target.reveal) + 1
        this.update(target)
      },
      conceal: () => {
        if (scheduledSources) return
        const target = ensure()
        target.reveal = -(Math.abs(target.reveal) + 1)
        this.update(target)
      },
      finishHandoff: () => {
        const target = existing()
        if (target?.handoff) {
          this.retainTab(target, target.activeId)
          target.handoff = false
          this.update(target)
        }
      },
      release: () => { if (work && this.workspaces.get(key) === work) this.close(owner, taskId) },
    }
  }

  private async waitForLogin(work: Workspace, signal: AbortSignal, source?: string): Promise<boolean> {
    const scheduled = !!work.scheduledSources
    const initial = work.activeId !== null ? work.tabs.get(work.activeId) : undefined
    if (work.operation || work.login || signal.aborted || (scheduled && !initial)) return false
    const origin = source ?? (scheduled || initial?.loginRedirect ? initial?.requestedOrigin : undefined)
      ?? (scheduled && initial ? browserWorkspaceUrl(initial.view.webContents.getURL())?.origin : undefined)
      ?? (!scheduled && initial?.requestedOrigin ? initial.requestedOrigin : undefined)
    if (scheduled && (!origin || work.scheduledSources?.length && !work.scheduledSources.some(url => browserWorkspaceAllowsRedirect(url, origin)))) return false
    const redirect = scheduled ? initial?.loginRedirect : undefined
    if (redirect && (!origin || !sameLoginSite(origin, redirect.href))) return false
    if (scheduled) {
      work.handoff = true
      work.controlRevision++
      work.reveal = Math.abs(work.reveal) + 1
      this.onRunLoginChanged?.(work.taskId, true, origin)
    }
    return new Promise<boolean>(resolve => {
      let checking = false
      let stable: string | undefined
      let stalledKey: string | undefined
      let stalledSince: number | undefined
      const cancel = () => finish(false)
      const finish = (success: boolean) => {
        if (work.login !== login) return
        clearInterval(poll)
        signal.removeEventListener('abort', cancel)
        work.login = undefined
        if (!scheduled) {
          if (success) this.retainTab(work, work.activeId)
          this.update(work)
          resolve(success)
          return
        }
        work.handoff = false
        work.reveal = -work.reveal
        work.controlRevision++
        if (this.presented?.key === workKey(work.owner, work.taskId)) this.presented = undefined
        this.update(work)
        this.changed(work.taskId)
        this.onRunLoginChanged?.(work.taskId, false)
        resolve(success)
      }
      const siteAllowed = (tab: Tab, url: string) => {
        if (scheduled) {
          return !!origin && (browserWorkspaceAllowsRedirect(origin, url) ||
            (work.scheduledSources?.some(item => browserWorkspaceAllowsRedirect(item, url)) ?? false))
        }
        if (source) return browserWorkspaceAllowsRedirect(source, url) || sameLoginSite(source, url)
        if (origin && tab === initial) return browserWorkspaceAllowsRedirect(origin, url) || sameLoginSite(origin, url)
        return true
      }
      const baseReady = (tab: Tab, page: WebContents, revision: number) => {
        if (work.login !== login || !work.handoff || work.paused || !usable(page) || page.id !== work.activeId || revision !== tab.revision) return false
        if (page.isLoadingMainFrame() || tab.error || tab.loginBlocked || (tab.status ?? 200) >= 400 || tab.loginRedirect) return false
        const url = page.getURL()
        if (!browserWorkspaceAllowsPage(url, this.fixtureOrigin) || !siteAllowed(tab, url)) return false
        return !isWebsiteLoginUrl(new URL(url))
      }
      const setCanConfirm = (value: boolean) => {
        if (login.canConfirm === value) return
        login.canConfirm = value
        this.update(work)
      }
      const confirm = (): boolean => {
        if (!login.canConfirm || work.login !== login || work.activeId === null) return false
        const tab = work.tabs.get(work.activeId)
        if (!tab || !baseReady(tab, tab.view.webContents, tab.revision)) return false
        finish(true)
        return true
      }
      const check = async () => {
        if (checking || work.login !== login) return
        const tab = work.activeId !== null ? work.tabs.get(work.activeId) : undefined
        if (!tab) {
          if (scheduled) return cancel()
          stable = undefined
          stalledKey = undefined
          stalledSince = undefined
          setCanConfirm(false)
          return
        }
        const page = tab.view.webContents
        const revision = tab.revision
        const ready = () => baseReady(tab, page, revision)
        checking = true
        try {
          if (!ready()) {
            stable = undefined
            stalledKey = undefined
            stalledSince = undefined
            setCanConfirm(false)
            return
          }
          const key = `${page.id}:${revision}`
          const valid = await page.executeJavaScriptInIsolatedWorld(1001, [{
            code: browserPageScript({ action: 'authentication', requireContent: true }, false),
          }]) === false && ready()
          if (valid) {
            stalledKey = undefined
            stalledSince = undefined
            if (stable === key) return finish(true)
            stable = key
            return
          }
          stable = undefined
          if (!ready()) {
            stalledKey = undefined
            stalledSince = undefined
            setCanConfirm(false)
            return
          }
          if (stalledKey !== key) {
            stalledKey = key
            stalledSince = Date.now()
            setCanConfirm(false)
          } else if (stalledSince !== undefined && Date.now() - stalledSince >= 5000) {
            setCanConfirm(true)
          }
        } catch {
          stable = undefined
        } finally { checking = false }
      }
      const login = { origin: origin ?? '', cancel, confirm, canConfirm: false }
      const poll = setInterval(() => { void check() }, 1200)
      signal.addEventListener('abort', cancel, { once: true })
      work.login = login
      if (scheduled && initial) initial.loginRedirect = undefined
      this.update(work)
      if (redirect && initial) void this.load(work, initial, redirect.href).catch(() => undefined)
    })
  }

  close(owner: BrowserWorkspaceOwner, taskId: string): void {
    const key = workKey(owner, taskId)
    const work = this.workspaces.get(key)
    if (!work) return
    clearTimeout(work.idle)
    work.login?.cancel()
    work.operation?.abort()
    work.idleConnection?.close()
    this.workspaces.delete(key)
    this.present()
    for (const [id, tab] of work.tabs) {
      detachPartitionTab(tab.partition, id)
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
    }
    if (!work.scheduledSources) this.changed(taskId)
  }

  clear(): void {
    this.epoch++
    this.turns.clear()
    this.presented = undefined
    for (const work of this.workspaces.values()) this.close(work.owner, work.taskId)
  }

  private getOrCreate(owner: BrowserWorkspaceOwner, taskId: string, scheduledSources?: readonly string[]): Workspace {
    const key = workKey(owner, taskId)
    const existing = this.workspaces.get(key)
    if (existing) return existing
    if (this.workspaces.size >= 24) {
      const empty = [...this.workspaces.values()].find(work => work.tabs.size === 0 && !work.handoff && !work.operation)
      if (empty) this.close(empty.owner, empty.taskId)
      else throw appError('INVALID_STATE', { message: '打开的浏览器工作区过多，请先关闭不用的标签页。' })
    }
    const work: Workspace = { owner, taskId, scheduledSources, tabs: new Map(), activeId: null, revision: ++this.revision,
      handoff: false, paused: false, controlRevision: 0, reveal: 0 }
    this.workspaces.set(key, work)
    this.keepAlive(work)
    return work
  }

  private state(work?: Workspace): BrowserWorkspaceState {
    return {
      revision: work?.revision ?? this.revision, activeId: work?.activeId ?? null, reveal: work?.reveal ?? 0, handoff: work?.handoff ?? false,
      ...(work?.login?.canConfirm ? { handoffCanConfirm: true } : {}),
      paused: work?.paused ?? false,
      aiRunning: !!(work?.operation || work?.aiTurn) && !work?.paused && !work?.handoff, operating: !!work?.operation,
      controlRevision: work?.controlRevision ?? 0,
      ...(work?.notice ? { notice: work.notice } : {}),
      tabs: work ? [...work.tabs].flatMap(([id, tab]) => {
        const page = tab.view.webContents
        if (page.isDestroyed()) return []
        return [{ id, title: redactText(page.getTitle().slice(0, 2_048)).slice(0, 240), url: browserWorkspaceDisplayUrl(page.getURL()),
          error: tab.error, notice: tab.notice, loginOrigin: tab.loginRedirect?.origin,
          loading: page.isLoadingMainFrame(), canGoBack: page.navigationHistory.canGoBack(), canGoForward: page.navigationHistory.canGoForward(),
          zoomPercent: Math.round(page.getZoomFactor() * 100) }]
      }) : [],
    }
  }

  private update(work: Workspace): void {
    if (this.workspaces.get(workKey(work.owner, work.taskId)) !== work) return
    const idle = work.idleConnection
    if (idle && (work.paused || work.handoff || work.activeId !== idle.id || work.tabs.get(idle.id)?.revision !== idle.revision)) {
      idle.close()
    }
    work.revision = ++this.revision
    this.present()
    if (!work.scheduledSources || work.login) this.changed(work.taskId)
  }

  private keepAlive(work: Workspace): void {
    clearTimeout(work.idle)
    work.idle = setTimeout(() => this.close(work.owner, work.taskId), idleMs)
    work.idle.unref()
  }

  private pause(work: Workspace): void {
    work.paused = true
    work.controlRevision++
    work.operation?.abort()
    for (const tab of work.tabs.values()) {
      if (tab.agentNavigation && !tab.view.webContents.isDestroyed()) tab.view.webContents.stop()
    }
    this.update(work)
  }

  private requireTab(work: Workspace, id: number): Tab {
    const tab = work.tabs.get(id)
    if (!tab || tab.view.webContents.isDestroyed()) throw appError('INVALID_STATE', { message: '标签页已关闭。' })
    return tab
  }

  private retainTab(work: Workspace, id: number | null): void {
    const tab = id !== null ? work.tabs.get(id) : undefined
    if (tab) tab.agentOpenedAt = undefined
  }

  private select(work: Workspace, id: number): void {
    this.requireTab(work, id)
    work.activeId = id
    work.notice = undefined
    this.keepAlive(work)
    this.update(work)
  }

  private closeTab(work: Workspace, id: number): void {
    const tab = work.tabs.get(id)
    if (!tab) return
    const ids = [...work.tabs.keys()]
    work.tabs.delete(id)
    detachPartitionTab(tab.partition, id)
    if (work.activeId === id) work.activeId = ids[ids.indexOf(id) + 1] ?? ids[ids.indexOf(id) - 1] ?? null
    this.update(work)
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
  }

  private open(work: Workspace, agentOpened = false, contents?: WebContents): Tab {
    if (this.workspaces.get(workKey(work.owner, work.taskId)) !== work) throw appError('INVALID_STATE', { message: '浏览器会话已结束。' })
    if (['no-sandbox', 'disable-web-security', 'ignore-certificate-errors'].some(flag => app.commandLine.hasSwitch(flag))) {
      throw appError('INVALID_STATE', { message: '客户端安全配置不允许打开浏览器工作区。' })
    }
    if (work.tabs.size >= maxTabs) throw appError('INVALID_STATE', { message: '一个浏览器工作区最多打开 12 个标签页。' })
    const partition = workspaceSession(work.owner, this.fixtureOrigin, work.scheduledSources?.length === 0 ? work.taskId : undefined)
    const webPreferences: Electron.WebPreferences = {
      session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webSecurity: true, allowRunningInsecureContent: false,
      webviewTag: false, navigateOnDragDrop: false, devTools: false, disableHtmlFullscreenWindowResize: true,
      backgroundThrottling: false, disableDialogs: true,
    }
    const view = new WebContentsView(contents ? { webContents: contents } : { webPreferences })
    view.setBounds(this.initialTabBounds(work))
    const page = view.webContents
    if (page.session !== partition) {
      page.close()
      throw appError('INVALID_STATE', { message: '浏览器页面无法使用隔离会话。' })
    }
    page.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    const id = page.id
    const tab: Tab = { view, partition, revision: 0, error: null }
    if (agentOpened) {
      tab.agentOpenedAt = this.revision + 1
      work.lastAgentOpen = tab.agentOpenedAt
    }
    const changed = () => this.update(work)
    const notify = (message: string, jsonStatus?: number, url?: string) => {
      if (jsonStatus !== undefined && tab.agentNavigation) tab.agentNavigation.jsonStatus = jsonStatus
      if (jsonStatus !== undefined) tab.blockedDataUrl = url
      tab.notice = redactText(message).slice(0, 240)
      changed()
    }
    notices.set(id, notify)
    if (work.scheduledSources?.length) {
      const sources = work.scheduledSources
      scheduledRequests.set(id, (url, mainFrame = true) => {
        if (isAboutBlankUrl(url) || url === 'about:srcdoc') return true
        if (!mainFrame && (url.startsWith('data:') || url.startsWith('blob:null/'))) return true
        const destination = url.replace(/^blob:/, '')
        const allowed = sources.some(source => browserWorkspaceAllowsRedirect(source, destination))
        const blocked = !allowed && mainFrame && browserWorkspaceUrl(url)
        if (work.login && sameLoginSite(work.login.origin, destination)) return true
        if (blocked && isWebsiteLoginUrl(blocked)) {
          tab.loginBlocked = true
          if (work.taskId.startsWith(runLoginPrefix)) tab.loginRedirect = blocked
        }
        return allowed
      })
    }
    let lastInputAt = 0
    const activity = () => {
      const now = Date.now()
      if (now - lastInputAt >= 1000) { lastInputAt = now; this.keepAlive(work) }
    }
    page.on('before-input-event', activity)
    page.on('input-event', activity)
    work.notice = undefined
    work.tabs.set(id, tab)
    partitions.get(partition)!.add(id)
    const canNavigate = (url: string, mainFrame: boolean) => {
      if (!browserWorkspaceAllowsFrame(url, mainFrame, this.fixtureOrigin)) {
        if (mainFrame) notify('导航已拦截。浏览器工作区仅支持打开 HTTP/HTTPS 网页，且不允许访问本机地址。')
        return false
      }
      if (scheduledRequests.get(id)?.(url, mainFrame) === false) {
        if (mainFrame) notify('导航已拦截，此站点超出了定时任务保存的网页来源。')
        return false
      }
      return true
    }
    page.setWindowOpenHandler(({ url }) => {
      if (this.workspaces.get(workKey(work.owner, work.taskId)) !== work) return { action: 'deny' }
      if (work.tabs.size >= maxTabs) { notify('新窗口已拦截，最多可打开 12 个标签页。'); return { action: 'deny' } }
      if (!canNavigate(url, true)) return { action: 'deny' }
      return {
        action: 'allow',
        outlivesOpener: true,
        overrideBrowserWindowOptions: { webPreferences },
        // A renderer-created popup already has WebContents. Adopt it to keep the
        // original navigation and opener instead of substituting a new page.
        createWindow: (options: Electron.BrowserWindowConstructorOptions & { webContents?: WebContents }) => {
          const revision = tab.revision
          const child = this.open(work, !!work.operation && !work.handoff && !work.paused, options.webContents).view.webContents
          const childId = child.id
          const context = {
            opener: page,
            valid: () => work.tabs.get(id) === tab && usable(page) && revision === tab.revision &&
              work.tabs.get(childId)?.view.webContents === child && usable(child),
            close: () => {
              if (!context.valid() || downloadPopups.get(childId) !== context || child.getURL() && child.getURL() !== 'about:blank') return
              if (work.activeId === childId) this.select(work, id)
              this.closeTab(work, childId)
            },
          }
          downloadPopups.set(childId, context)
          return child
        },
      }
    })
    page.on('will-attach-webview', event => event.preventDefault())
    page.on('content-bounds-updated', event => event.preventDefault())
    page.on('select-bluetooth-device', (event, _devices, reply) => { event.preventDefault(); reply('') })
    page.on('certificate-error', (event, _url, _error, _certificate, reply) => {
      event.preventDefault()
      reply(false)
    })
    page.on('will-frame-navigate', event => {
      if (!canNavigate(event.url, event.isMainFrame)) event.preventDefault()
    })
    page.on('will-redirect', (event, url, _inPlace, mainFrame) => {
      if (!canNavigate(url, mainFrame)) event.preventDefault()
    })
    page.on('did-start-navigation', (_event, url, inPlace, mainFrame) => {
      if (!mainFrame) return
      this.keepAlive(work)
      if (browserWorkspaceUrl(url)) tab.lastUrl = url
      tab.notice = undefined
      tab.blockedDataUrl = undefined
      tab.loginRedirect = undefined
      tab.revision++
      if (!inPlace) {
        tab.error = null
        tab.status = undefined
        tab.loginBlocked = false
      }
      changed()
    })
    page.on('did-navigate', (_event, url, status) => {
      if (url && url !== 'about:blank') downloadPopups.delete(id)
      if (browserWorkspaceUrl(url)) tab.lastUrl = url
      tab.status = status
      changed()
    })
    page.on('did-fail-load', (_event, code, _description, url, mainFrame) => {
      if (mainFrame && code === -20 && tab.blockedDataUrl === url) return
      if (mainFrame && code !== -3) { tab.error = browserWorkspaceLoadError(code); changed() }
    })
    page.on('render-process-gone', () => { tab.revision++; tab.error = '网页进程已退出，请刷新重试。'; changed() })
    page.on('did-stop-loading', changed)
    page.on('dom-ready', () => {
      if (this.cursorView === tab.view) void updateCursor(page, 'show')
    })
    page.on('page-title-updated', changed)
    page.once('destroyed', () => {
      downloadPopups.delete(id)
      notices.delete(id)
      scheduledRequests.delete(id)
      const unexpected = this.workspaces.get(workKey(work.owner, work.taskId)) === work && work.tabs.get(id) === tab
      if (unexpected) {
        const host = tab.lastUrl ? browserWorkspaceUrl(tab.lastUrl)?.hostname : undefined
        log.warn('tab.unexpectedlyDestroyed', { tabId: id, host })
        work.notice = '当前标签页已被网页主动关闭，可重新输入网址或新建标签页继续。'
      }
      this.closeTab(work, id)
    })
    this.select(work, id)
    return tab
  }

  private async load(work: Workspace, tab: Tab, url: string): Promise<void> {
    const page = tab.view.webContents
    try { await page.loadURL(url) }
    catch (error) {
      const code = error && typeof error === 'object' && 'errno' in error && typeof error.errno === 'number' ? error.errno : -2
      if (code !== -3 && !(code === -20 && tab.blockedDataUrl) && !page.isDestroyed() && !page.isLoadingMainFrame() && !tab.error && page.getURL() !== url) {
        tab.error = browserWorkspaceLoadError(code)
        this.update(work)
      }
      throw new BrowserWorkspaceNavigationFailed(tab.notice ?? tab.error ?? '网页加载已中断，请核对当前页面。', { cause: error })
    }
  }

  private async waitForMainFrame(
    contents: WebContents,
    signal: AbortSignal,
    trigger?: () => Promise<unknown> | unknown,
    options: { allowInPage?: boolean; ignoreAbortWhileLoading?: boolean } = {},
  ): Promise<{ navigated: boolean }> {
    let navigated = false
    let domReadyTimer: ReturnType<typeof setTimeout> | undefined
    const clearDomTimer = () => {
      if (domReadyTimer !== undefined) {
        clearTimeout(domReadyTimer)
        domReadyTimer = undefined
      }
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearDomTimer()
        signal.removeEventListener('abort', onAbort)
        contents.off('did-navigate', onDidNavigate)
        contents.off('did-navigate-in-page', onDidNavigateInPage)
        contents.off('dom-ready', onDomReady)
        contents.off('did-finish-load', onFinish)
        contents.off('did-stop-loading', onStopLoading)
        contents.off('did-fail-load', onFailLoad)
        contents.off('destroyed', onDestroyed)
        contents.off('render-process-gone', onGone)
      }
      const ok = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const onAbort = () => {
        if (!contents.isDestroyed()) contents.stop()
        fail(signal.reason ?? new Error('Aborted'))
      }
      const onDidNavigate = () => {
        navigated = true
        clearDomTimer()
      }
      const onDidNavigateInPage = (_event: Electron.Event, _url: string, mainFrame: boolean) => {
        if (!mainFrame) return
        navigated = true
        if (options.allowInPage) ok()
      }
      const onDomReady = () => {
        if (!navigated && trigger) return
        clearDomTimer()
        domReadyTimer = setTimeout(() => {
          if (!contents.isDestroyed() && browserWorkspaceAllowsPage(contents.getURL(), this.fixtureOrigin)) ok()
        }, domReadyNavigationFallbackMs)
        domReadyTimer.unref()
      }
      const onFinish = () => ok()
      const onStopLoading = () => {
        if (contents.isDestroyed() || contents.isLoadingMainFrame()) return
        if (!trigger || navigated) ok()
      }
      const onFailLoad = (_event: Electron.Event, code: number, _desc: string, _url: string, mainFrame: boolean) => {
        if (!mainFrame) return
        if (options.ignoreAbortWhileLoading && code === -3 && !contents.isDestroyed() && contents.isLoadingMainFrame()) return
        fail(Object.assign(new Error(`Navigation failed (${code})`), { errno: code }))
      }
      const onDestroyed = () => fail(new BrowserWorkspaceNavigationFailed('当前标签页已被网页关闭。'))
      const onGone = () => fail(new BrowserWorkspaceNavigationFailed('网页进程已退出，请刷新重试。'))
      signal.addEventListener('abort', onAbort, { once: true })
      contents.on('did-navigate', onDidNavigate)
      contents.on('did-navigate-in-page', onDidNavigateInPage)
      contents.on('dom-ready', onDomReady)
      contents.on('did-finish-load', onFinish)
      contents.on('did-stop-loading', onStopLoading)
      contents.on('did-fail-load', onFailLoad)
      contents.once('destroyed', onDestroyed)
      contents.once('render-process-gone', onGone)
      if (!trigger) {
        if (contents.isDestroyed()) return onDestroyed()
        if (!contents.isLoadingMainFrame()) return ok()
        return
      }
      Promise.resolve().then(trigger).then(value => {
        // loadURL returns a promise that resolves when navigation finishes; synchronous triggers (e.g. goBack) wait for events.
        if (value !== undefined) ok()
      }, fail)
    })
    return { navigated }
  }

  private async loadForAgent(work: Workspace, tab: Tab, targetUrl: string, signal: AbortSignal): Promise<void> {
    const contents = tab.view.webContents
    let navigated = false
    let pendingNav = false
    let notifyRedirect: (() => void) | undefined
    const markNavigated = () => { navigated = true }
    const onStartNav = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean) => {
      if (!mainFrame || inPlace) return
      pendingNav = true
      notifyRedirect?.()
    }
    const onEndNav = () => { pendingNav = false }
    const waitForRedirectHop = () => new Promise<boolean>(resolve => {
      if (pendingNav || signal.aborted || contents.isDestroyed()) {
        resolve(pendingNav)
        return
      }
      let settled = false
      const done = (started: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (notifyRedirect === onRedirect) notifyRedirect = undefined
        resolve(started)
      }
      const onRedirect = () => done(true)
      const onAbort = () => done(false)
      const timer = setTimeout(() => done(pendingNav), 60)
      timer.unref()
      notifyRedirect = onRedirect
      signal.addEventListener('abort', onAbort, { once: true })
    })
    const followRedirect = async () => {
      await this.waitForMainFrame(contents, signal, undefined, { ignoreAbortWhileLoading: true }).catch(followError => {
        if (signal.aborted || followError instanceof BrowserWorkspaceNavigationFailed) throw followError
        const followCode = followError && typeof followError === 'object' && 'errno' in followError &&
          typeof followError.errno === 'number' ? followError.errno : -2
        if (followCode === -3 && !tab.notice && !tab.error && !contents.isDestroyed() &&
            browserWorkspaceAllowsPage(contents.getURL(), this.fixtureOrigin)) return
        throw new BrowserWorkspaceNavigationFailed(tab.notice ?? tab.error ?? '网页加载已中断，请核对当前页面。', { cause: followError })
      })
    }
    contents.on('did-navigate', markNavigated)
    contents.on('did-start-navigation', onStartNav)
    contents.on('did-finish-load', onEndNav)
    contents.on('did-stop-loading', onEndNav)
    try {
      await this.waitForMainFrame(contents, signal, async () => {
        await contents.loadURL(targetUrl)
        return true
      })
      // Catch immediate synchronous client-side redirects (e.g. inline location.replace/href)
      // that start right as the initial document finishes loading.
      for (let hops = 0; hops < 3 && !signal.aborted && !contents.isDestroyed(); hops++) {
        if (!await waitForRedirectHop() || signal.aborted || contents.isDestroyed()) break
        if (pendingNav) await followRedirect()
      }
    } catch (error) {
      if (signal.aborted) throw error
      if (tab.agentNavigation?.blockedOrigin || tab.agentNavigation?.jsonStatus !== undefined) return
      if (error instanceof BrowserWorkspaceNavigationFailed) throw error
      if (contents.isDestroyed()) throw new BrowserWorkspaceNavigationFailed('当前标签页已被网页关闭。', { cause: error })
      const code = error && typeof error === 'object' && 'errno' in error && typeof error.errno === 'number' ? error.errno : -2
      // A client-side redirect before window.onload aborts the initial loadURL with ERR_ABORTED (-3)
      // while the redirected main-frame navigation is already active.
      if (code === -3 && !tab.notice && !tab.error &&
          (pendingNav || contents.isLoadingMainFrame() || (navigated && browserWorkspaceAllowsPage(contents.getURL(), this.fixtureOrigin)))) {
        if (pendingNav || contents.isLoadingMainFrame()) await followRedirect()
        if (contents.isDestroyed()) throw new BrowserWorkspaceNavigationFailed('当前标签页已被网页关闭。')
        if (tab.notice || tab.error || !browserWorkspaceAllowsPage(contents.getURL(), this.fixtureOrigin)) {
          throw new BrowserWorkspaceNavigationFailed(tab.notice ?? tab.error ?? '网页加载已中断，请核对当前页面。')
        }
        return
      }
      if (code !== -3 && !(code === -20 && tab.blockedDataUrl) && !contents.isDestroyed() && !contents.isLoadingMainFrame() &&
          !tab.error && contents.getURL() !== targetUrl) {
        tab.error = browserWorkspaceLoadError(code)
        this.update(work)
      }
      throw new BrowserWorkspaceNavigationFailed(tab.notice ?? tab.error ?? '网页加载已中断，请核对当前页面。', { cause: error })
    } finally {
      contents.off('did-navigate', markNavigated)
      contents.off('did-start-navigation', onStartNav)
      contents.off('did-finish-load', onEndNav)
      contents.off('did-stop-loading', onEndNav)
    }
  }

  private page(work: Workspace, tab: Tab): BrowserWorkspacePage {
    const contents = tab.view.webContents
    const operation = work.operation
    const assertActive = (allowBlank = false, expected = operation) => {
      if (!usable(contents) || work.activeId !== contents.id || this.workspaces.get(workKey(work.owner, work.taskId)) !== work) {
        throw new BrowserWorkspaceActionDenied('活动标签页已变化，请重新读取页面。')
      }
      if (work.handoff) throw new BrowserWorkspaceActionDenied('浏览器正在等待用户操作，请完成接管后继续。')
      if (work.paused || !expected || work.operation !== expected || expected.signal.aborted) {
        throw new BrowserWorkspaceActionDenied('浏览器已暂停或本次操作已结束。')
      }
      if (!allowBlank && !browserWorkspaceAllowsPage(contents.getURL(), this.fixtureOrigin)) throw new BrowserWorkspaceActionDenied('请先打开受支持的网页。')
    }
    const assertSameDocument = (revision: number) => {
      assertActive()
      if (tab.revision !== revision) throw new BrowserWorkspaceActionDenied('网页已变化，请重新读取。')
    }
    const inspect = async (input: BrowserPageAction, revision: number): Promise<unknown> => {
      assertSameDocument(revision)
      const value: unknown = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: browserPageScript(input, this.cursorView === tab.view) }])
      assertSameDocument(revision)
      return value
    }
    return {
      id: contents.id,
      get revision() { return tab.revision },
      get url() { return contents.isDestroyed() ? '' : contents.getURL() },
      get status() { return tab.status },
      get error() { return tab.error },
      connect: signal => {
        assertActive(true)
        work.idleConnection?.close()
        let bound = operation
        const control = work.controlRevision
        const transport = connectWorkspacePage(contents, signal, () => assertActive(true, bound), () => this.cursorView === tab.view)
        const { close, suspend, resume } = transport
        transport.close = () => {
          if (work.idleConnection?.close === transport.close) work.idleConnection = undefined
          close()
        }
        transport.suspend = () => {
          if (work.activeId !== contents.id || work.paused || work.handoff || work.controlRevision !== control ||
              !bound || bound !== work.operation || !suspend?.()) return false
          bound = undefined
          work.idleConnection = { id: contents.id, revision: tab.revision, close: transport.close }
          return true
        }
        transport.resume = next => {
          if (work.idleConnection?.close !== transport.close || work.operationSignal !== next || !work.operation ||
              work.controlRevision !== control || tab.revision !== work.idleConnection.revision) return false
          bound = work.operation
          work.idleConnection = undefined
          return resume?.(next) === true
        }
        return transport
      },
      navigate: async (raw, signal, dispatch) => {
        // A newly created tab may still be blank at the first navigation.
        assertActive(true)
        const url = browserWorkspaceUrl(raw)
        if (!url || !browserWorkspaceAllowsPage(url.href, this.fixtureOrigin)) throw new BrowserWorkspacePolicyDenied('浏览器工作区仅支持打开 HTTP/HTTPS 网页，且不允许访问本机地址。')
        if (scheduledRequests.get(contents.id)?.(url.href) === false) throw new BrowserWorkspacePolicyDenied('目标站点超出定时任务的网页来源。')
        if (dispatch && !contents.getURL()) {
          // Playwright needs a committed main frame before attaching to a fresh WebContentsView.
          await contents.loadURL('about:blank')
        }
        assertActive(true)
        signal.throwIfAborted()
        work.notice = undefined
        const navigation: NonNullable<Tab['agentNavigation']> = { origin: url.origin }
        tab.requestedOrigin = url.origin
        tab.agentNavigation = navigation
        const stop = () => {
          if (!contents.isDestroyed() && tab.agentNavigation === navigation) contents.stop()
        }
        signal.addEventListener('abort', stop, { once: true })
        try {
          try {
            if (dispatch) await dispatch()
            else await this.loadForAgent(work, tab, url.href, signal)
          } catch (error) {
            if (!navigation.blockedOrigin && navigation.jsonStatus === undefined) throw error
          }
          if (navigation.blockedOrigin) throw new BrowserWorkspaceRedirectBlocked(navigation.blockedOrigin, navigation.authentication)
          if (navigation.jsonStatus !== undefined) throw new BrowserWorkspaceDataResponse(navigation.jsonStatus)
        } finally {
          if (tab.agentNavigation === navigation) tab.agentNavigation = undefined
          signal.removeEventListener('abort', stop)
        }
      },
      goBack: async signal => {
        assertActive()
        signal.throwIfAborted()
        if (!contents.navigationHistory.canGoBack()) return false
        try {
          await this.waitForMainFrame(contents, signal, () => { contents.navigationHistory.goBack() }, {
            allowInPage: true, ignoreAbortWhileLoading: true,
          })
        } catch (error) {
          if (signal.aborted || error instanceof BrowserWorkspaceNavigationFailed) throw error
          const code = error && typeof error === 'object' && 'errno' in error && typeof error.errno === 'number' ? error.errno : -2
          if (!(code === -3 && !tab.notice && !tab.error && !contents.isDestroyed() &&
              browserWorkspaceAllowsPage(contents.getURL(), this.fixtureOrigin))) {
            throw new BrowserWorkspaceNavigationFailed(tab.notice ?? tab.error ?? '返回上一页失败，请核对当前页面。', { cause: error })
          }
        }
        assertActive()
        return true
      },
      screenshot: async signal => {
        assertActive()
        signal.throwIfAborted()
        await updateCursor(contents)
        try {
          assertActive()
          signal.throwIfAborted()
          const image = await contents.capturePage()
          assertActive()
          signal.throwIfAborted()
          return image.toPNG()
        } finally {
          if (this.cursorView === tab.view) await updateCursor(contents, 'show')
        }
      },
      visualSnapshot: async (signal): Promise<BrowserVisualSnapshot | null> => {
        const revision = tab.revision
        assertSameDocument(revision)
        signal.throwIfAborted()
        const raw = await waitWithSignal(inspect({ action: 'visualMask' }, revision), signal)
        if (!raw || typeof raw !== 'object' || ('protected' in raw && raw.protected !== false)) return null
        const maskInfo = raw as {
          viewport?: { width: number; height: number }
          masks?: Array<{ x: number; y: number; width: number; height: number }>
        }
        const viewport = maskInfo.viewport
        if (!viewport || viewport.width <= 0 || viewport.height <= 0) return null
        assertSameDocument(revision)
        signal.throwIfAborted()
        await updateCursor(contents)
        try {
          assertSameDocument(revision)
          signal.throwIfAborted()
          const image = await waitWithSignal(contents.capturePage(), signal)
          assertSameDocument(revision)
          signal.throwIfAborted()
          const png = image.toPNG()
          if (!png.length) return null
          return { png, viewport, masks: Array.isArray(maskInfo.masks) ? maskInfo.masks : [] }
        } finally {
          if (this.cursorView === tab.view) await updateCursor(contents, 'show')
        }
      },
      interact: async (input: BrowserPageInteract, signal: AbortSignal): Promise<void> => {
        const preserveUiFocus = async <T>(run: () => Promise<T>): Promise<T> => {
          const ui = this.window()
          const restore = !!(ui && !ui.isDestroyed() && this.visibleView !== tab.view && ui.webContents.isFocused())
          try { return await run() }
          finally {
            if (restore && ui && !ui.isDestroyed() && !ui.webContents.isFocused()) ui.webContents.focus()
          }
        }
        const waitForNavigationIfStarted = async (navStarted: () => boolean) => {
          if (!navStarted() || signal.aborted || contents.isDestroyed() || work.activeId !== contents.id || !contents.isLoadingMainFrame()) return
          const navSignal = AbortSignal.any([signal, AbortSignal.timeout(12_000)])
          await this.waitForMainFrame(contents, navSignal, undefined, { allowInPage: true, ignoreAbortWhileLoading: true }).catch(error => {
            if (signal.aborted) throw error
            const code = error && typeof error === 'object' && 'errno' in error && typeof error.errno === 'number' ? error.errno : -2
            if (code === -3 && !tab.error && !tab.notice) return
            if (error instanceof BrowserWorkspaceNavigationFailed && !tab.error && !tab.notice && !contents.isDestroyed()) return
          })
        }
        const waitAck = async (kind: 'mouse' | 'key', timeoutMs = 150) => {
          if (contents.isDestroyed()) return
          await waitWithSignal(contents.executeJavaScriptInIsolatedWorld(1001, [{
            code: browserPageScript({ action: 'waitInputAck', kind, timeoutMs }, false),
          }]), signal).catch(() => undefined)
        }
        const dispatchKey = async (key: string) => {
          const keyCode = electronKeyMap[key]
          if (!keyCode) throw new BrowserWorkspaceActionDenied('不支持的按键。')
          const revision = tab.revision
          assertSameDocument(revision)
          signal.throwIfAborted()
          await waitWithSignal(inspect({ action: 'prepareKeyAck' }, revision), signal).catch(() => undefined)
          assertSameDocument(revision)
          signal.throwIfAborted()
          let navStarted = false
          const onStartNav = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean) => {
            if (mainFrame && !inPlace) navStarted = true
          }
          contents.on('did-start-navigation', onStartNav)
          try {
            await preserveUiFocus(async () => {
              contents.sendInputEvent({ type: 'keyDown', keyCode })
              if (key === 'Enter') contents.sendInputEvent({ type: 'char', keyCode: '\r' })
              contents.sendInputEvent({ type: 'keyUp', keyCode })
            })
            await waitAck('key')
            await waitForNavigationIfStarted(() => navStarted)
          } finally {
            contents.off('did-start-navigation', onStartNav)
          }
        }
        const dispatchClick = async (
          path: string,
          button: 'left' | 'right' | 'middle' = 'left',
          doubleClick = false,
          kind: 'click' | 'checkbox' | 'radio' = 'click',
          want?: boolean,
        ) => {
          const revision = tab.revision
          assertSameDocument(revision)
          signal.throwIfAborted()
          const raw = await waitWithSignal(inspect({ action: 'prepareTarget', path, kind, want, doubleClick }, revision), signal)
          const prepared = raw as { ok?: boolean; done?: boolean; reason?: string; x?: number; y?: number } | null
          if (!prepared?.ok) {
            if (prepared?.reason === 'obscured') {
              throw new BrowserWorkspaceActionDenied('目标元素被遮挡或暂不可交互，本次操作未执行。请滚动页面或核对当前界面。')
            }
            throw new BrowserWorkspaceActionDenied('浏览器页面、标签页或元素已变化，本次操作未执行。请重新读取后再操作。')
          }
          if (prepared.done) return
          assertSameDocument(revision)
          signal.throwIfAborted()
          const cssX = prepared.x ?? 0
          const cssY = prepared.y ?? 0
          if (this.cursorView === tab.view) void updateCursor(contents, { x: cssX, y: cssY, pressed: true })
          const zoom = contents.getZoomFactor()
          const vx = Math.round(cssX * zoom)
          const vy = Math.round(cssY * zoom)
          let navStarted = false
          const onStartNav = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean) => {
            if (mainFrame && !inPlace) navStarted = true
          }
          contents.on('did-start-navigation', onStartNav)
          try {
            await preserveUiFocus(async () => {
              contents.sendInputEvent({ type: 'mouseMove', x: vx, y: vy })
              contents.sendInputEvent({ type: 'mouseDown', x: vx, y: vy, button, clickCount: 1 })
              contents.sendInputEvent({ type: 'mouseUp', x: vx, y: vy, button, clickCount: 1 })
              if (doubleClick) {
                contents.sendInputEvent({ type: 'mouseDown', x: vx, y: vy, button, clickCount: 2 })
                contents.sendInputEvent({ type: 'mouseUp', x: vx, y: vy, button, clickCount: 2 })
              }
            })
            await waitAck('mouse')
            await waitForNavigationIfStarted(() => navStarted)
          } finally {
            contents.off('did-start-navigation', onStartNav)
          }
        }
        const dispatchType = async (path: string, text: string, submit = false, slowly = false) => {
          const revision = tab.revision
          assertSameDocument(revision)
          signal.throwIfAborted()
          const raw = await waitWithSignal(inspect({ action: 'prepareTarget', path, kind: 'type', text, slowly }, revision), signal)
          const prepared = raw as { ok?: boolean; done?: boolean; hadValue?: boolean; reason?: string } | null
          if (!prepared?.ok) {
            if (prepared?.reason === 'readonly') throw new BrowserWorkspaceActionDenied('该控件为只读控件，本次未写入。')
            throw new BrowserWorkspaceActionDenied('浏览器页面、标签页或元素已变化，本次操作未执行。请重新读取后再操作。')
          }
          if (!prepared.done) {
            assertSameDocument(revision)
            signal.throwIfAborted()
            await preserveUiFocus(async () => {
              if (slowly) {
                const chars = [...text]
                for (let i = 0; i < chars.length; i++) {
                  signal.throwIfAborted()
                  assertSameDocument(revision)
                  const ch = chars[i]
                  if (ch === '\n' || ch === '\r') {
                    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
                    contents.sendInputEvent({ type: 'char', keyCode: '\r' })
                    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
                  } else {
                    await waitWithSignal(contents.insertText(ch), signal)
                  }
                  if (i + 1 < chars.length) await delay(20, undefined, { signal })
                }
              } else if (text.length > 0) {
                await waitWithSignal(contents.insertText(text), signal)
              } else if (prepared.hadValue) {
                await waitWithSignal(inspect({ action: 'prepareKeyAck' }, revision), signal).catch(() => undefined)
                contents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
                contents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
                await waitAck('key', 120)
              }
            })
          }
          if (submit) await dispatchKey('Enter')
        }
        const dispatchSelect = async (path: string, values: string[], allowTextFallback = false) => {
          const revision = tab.revision
          assertSameDocument(revision)
          signal.throwIfAborted()
          const raw = await waitWithSignal(inspect({ action: 'selectOption', path, values }, revision), signal)
          const selected = raw as { ok?: boolean; reason?: string } | null
          if (selected?.ok) return
          if (allowTextFallback && selected?.reason === 'not_select') {
            await dispatchType(path, values[0] ?? '', false, false)
            return
          }
          if (selected?.reason === 'option_not_found') {
            throw new BrowserWorkspaceActionDenied('下拉框中未找到匹配的选项，本次操作未执行。')
          }
          throw new BrowserWorkspaceActionDenied('浏览器页面、标签页或元素已变化，本次操作未执行。请重新读取后再操作。')
        }
        switch (input.action) {
          case 'click':
            await dispatchClick(input.path, input.button, input.doubleClick)
            break
          case 'type':
            await dispatchType(input.path, input.text, input.submit, input.slowly)
            break
          case 'select_option':
            await dispatchSelect(input.path, input.values)
            break
          case 'press_key':
            await dispatchKey(input.key)
            break
          case 'fill_form':
            for (const field of input.fields) {
              signal.throwIfAborted()
              if (field.type === 'textbox') await dispatchType(field.path, field.value, false, false)
              else if (field.type === 'checkbox') await dispatchClick(field.path, 'left', false, 'checkbox', /^(?:true|1|yes|on|checked)$/i.test(field.value.trim()))
              else if (field.type === 'radio') await dispatchClick(field.path, 'left', false, 'radio', !/^(?:false|0|no|off|unchecked)$/i.test(field.value.trim()))
              else if (field.type === 'combobox') await dispatchSelect(field.path, [field.value], true)
              else {
                const revision = tab.revision
                assertSameDocument(revision)
                const raw = await waitWithSignal(inspect({ action: 'prepareTarget', path: field.path, kind: 'slider', text: field.value }, revision), signal)
                if (!(raw as { ok?: boolean } | null)?.ok) {
                  throw new BrowserWorkspaceActionDenied('浏览器页面、标签页或元素已变化，本次操作未执行。请重新读取后再操作。')
                }
              }
            }
            break
        }
      },
      inspect: async input => {
        if (input.action !== 'authentication') return inspect(input, tab.revision)
        assertActive()
        const current = browserWorkspaceUrl(contents.getURL())
        if (!current || tab.loginBlocked || isWebsiteLoginUrl(current)) return true
        const result = await inspect(input, tab.revision)
        return tab.loginBlocked || result
      },
      captureDownload: async (signal, dispatch) => {
        const revision = tab.revision
        assertSameDocument(revision)
        // A Content-Disposition response starts a navigation but never commits a new document.
        const original = contents.getURL()
        let changed = false
        const invalidate = () => { changed = true }
        const check = () => {
          if (changed || contents.isDestroyed() || contents.getURL() !== original ||
              work.tabs.get(contents.id) !== tab || work.operation !== operation) {
            throw new BrowserWorkspaceNavigationFailed('下载页面已变化，未保存文件。')
          }
        }
        contents.on('did-navigate', invalidate)
        contents.on('did-navigate-in-page', invalidate)
        contents.on('render-process-gone', invalidate)
        try {
          const bytes = await captureButtonDownload(contents, signal, dispatch, check)
          check()
          assertActive()
          return bytes
        } finally {
          contents.off('did-navigate', invalidate)
          contents.off('did-navigate-in-page', invalidate)
          contents.off('render-process-gone', invalidate)
        }
      },
      download: async (raw, signal) => {
        const revision = tab.revision
        assertSameDocument(revision)
        const url = browserWorkspaceUrl(raw)
        if (!url || !browserWorkspaceAllowsPage(raw, this.fixtureOrigin) || url.origin !== browserWorkspaceUrl(contents.getURL())?.origin) {
          throw new BrowserWorkspacePolicyDenied('仅支持当前站点的文件链接。')
        }
        const response = await tab.partition.fetch(url.href, { redirect: 'error', signal })
        const maxBytes = 32 * 1024 * 1024
        if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > maxBytes ||
          /^(text\/html|application\/xhtml\+xml)/i.test(response.headers.get('content-type') ?? '')) {
          await response.body?.cancel()
          throw new BrowserWorkspaceNavigationFailed('未取得可保存的文件。')
        }
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        let size = 0
        try {
          while (true) {
            const { done, value } = await reader.read()
            signal.throwIfAborted()
            assertSameDocument(revision)
            if (done) break
            size += value.byteLength
            if (size > maxBytes) throw new BrowserWorkspaceNavigationFailed('文件超过 32 MiB。')
            chunks.push(value)
          }
        } finally { await reader.cancel().catch(() => undefined) }
        return Buffer.concat(chunks, size)
      },
    }
  }

  private initialTabBounds(work: Workspace): Electron.Rectangle {
    const fallback = { x: 0, y: 0, width: 1024, height: 768 }
    if (work.scheduledSources && !work.login) return fallback
    const target = this.presented
    if (!target || target.key !== workKey(work.owner, work.taskId)) return fallback
    const window = this.window()
    if (!window || window.isDestroyed()) return fallback
    const [width, height] = window.getContentSize()
    const zoom = window.webContents.getZoomFactor()
    const x = Math.ceil(target.bounds.x * zoom)
    const y = Math.ceil(target.bounds.y * zoom)
    const w = Math.min(Math.floor(target.bounds.width * zoom), width - x)
    const h = Math.min(Math.floor(target.bounds.height * zoom), height - y)
    return w > 0 && h > 0 && x < width && y < height ? { x, y, width: w, height: h } : fallback
  }

  private present(): void {
    const candidate = this.window()
    const window = candidate && !candidate.isDestroyed() ? candidate : null
    const target = this.presented
    const work = target && this.workspaces.get(target.key)
    const tab = work?.activeId == null || (work.scheduledSources && !work.login) ? undefined : work.tabs.get(work.activeId)
    const [width, height] = window?.getContentSize() ?? [0, 0]
    const zoom = window?.webContents.getZoomFactor() ?? 1
    const css = target?.bounds
    const bounds = css && { x: Math.ceil(css.x * zoom), y: Math.ceil(css.y * zoom),
      width: Math.floor(css.width * zoom), height: Math.floor(css.height * zoom) }
    const visible = window && tab && !tab.error && !tab.view.webContents.isDestroyed() && tab.view.webContents.getURL() && bounds && bounds.width > 0 && bounds.height > 0 && bounds.x < width && bounds.y < height &&
      !tab.view.webContents.isDestroyed() ? { window, view: tab.view, bounds: {
        ...bounds, width: Math.min(bounds.width, width - bounds.x), height: Math.min(bounds.height, height - bounds.y),
      } } : undefined
    this.visibleView = visible?.view
    const cursorView = (work?.aiTurn || work?.operation) && !work.paused && !work.handoff && !work.scheduledSources ? visible?.view : undefined
    const showCursor = cursorView && cursorView !== this.cursorView
    if (this.cursorView && this.cursorView !== cursorView) void updateCursor(this.cursorView.webContents)
    this.cursorView = cursorView
    // Detached views stop producing animation frames. Keep only active operations
    // mounted outside the client area so page inspection and native input keep running.
    const views = new Map<WebContentsView, { parent: BrowserWindow; rect: Electron.Rectangle }>()
    let backgroundNeeded = false
      for (const background of this.workspaces.values()) {
        if ((!background.operation && !background.scheduledSources) || background.activeId === null) continue
        const view = background.tabs.get(background.activeId)?.view
        if (!view || view === visible?.view || view.webContents.isDestroyed()) continue
        const { width, height } = view.getBounds()
        if (background.scheduledSources) {
          backgroundNeeded = true
          if (this.backgroundWindow?.isDestroyed()) this.backgroundWindow = undefined
          this.backgroundWindow ??= new BrowserWindow({ show: false, skipTaskbar: true, focusable: false,
            width: 1024, height: 768, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } })
          views.set(view, { parent: this.backgroundWindow, rect: { x: 0, y: 0, width, height } })
        } else if (window) views.set(view, { parent: window, rect: { x: -width - 1, y: 0, width, height } })
      }
    if (visible) views.set(visible.view, { parent: visible.window, rect: visible.bounds })
    for (const [view, entry] of this.attached) {
      if (!entry.parent.isDestroyed() && entry.parent === views.get(view)?.parent && entry.parent.contentView.children.includes(view)) continue
      if (!entry.parent.isDestroyed()) entry.parent.contentView.removeChildView(view)
      this.attached.delete(view)
    }
    for (const [view, { parent, rect }] of views) {
      const existing = this.attached.get(view)
      const sameRect = existing && existing.rect.x === rect.x && existing.rect.y === rect.y &&
        existing.rect.width === rect.width && existing.rect.height === rect.height
      if (!sameRect) view.setBounds(rect)
      if (existing) {
        existing.rect = rect
        continue
      }
      parent.contentView.addChildView(view)
      this.attached.set(view, { parent, rect })
    }
    if (!backgroundNeeded && this.backgroundWindow) {
      const hidden = this.backgroundWindow
      this.backgroundWindow = undefined
      if (!hidden.isDestroyed()) hidden.destroy()
    }
    if (showCursor && cursorView) void updateCursor(cursorView.webContents, 'show')
  }
}
