import { setTimeout as delay } from 'node:timers/promises'
import { logger } from '../../common/logger'
import { describeError, redactText } from '../../common/redact'
import {
  defaultVirtualDesktopConfig,
  describeVirtualDesktopAction,
  findBlockedLaunchArg,
  findUnsafeLaunchReason,
  isBlockedAppTarget,
  type VirtualDesktopAction,
  type VirtualDesktopAuthPrompt,
  type VirtualDesktopBackendMode,
  type VirtualDesktopCommand,
  type VirtualDesktopCommandResponse,
  type VirtualDesktopConfig,
  type VirtualDesktopDiagnostics,
  type VirtualDesktopFrame,
  type VirtualDesktopState,
  type VirtualDesktopStatus,
} from '../../../src/shared/virtual-desktop'
import {
  VirtualDesktopBlockedError,
  VirtualDesktopBusyError,
  VirtualDesktopCredentialRequiredError,
  VirtualDesktopStopped,
  type VirtualDesktopAgent,
  type VirtualDesktopDriver,
  type VirtualDesktopRuntimePort,
  type VirtualDesktopSettingsPort,
} from '../../domain/virtual-desktop'
import { LocalVirtualDesktopStreamServer } from './local-stream-server'

const log = logger.child('virtual-desktop')

interface PauseBarrier {
  promise: Promise<boolean>
  resolve(resumed: boolean): void
}

function createBarrier(): PauseBarrier {
  let resolve!: (resumed: boolean) => void
  const promise = new Promise<boolean>(res => { resolve = res })
  return { promise, resolve }
}

function resolveBackendMode(platform: VirtualDesktopDriver['platform'], config: VirtualDesktopConfig): VirtualDesktopBackendMode {
  if (platform === 'win32') return 'windows-child-session'
  if (platform === 'darwin') return config.macosMode
  return 'unsupported'
}

export interface VirtualDesktopManagerOptions {
  driver: VirtualDesktopDriver
  settings: VirtualDesktopSettingsPort
  onStateChanged?: (state: VirtualDesktopState) => void
  settleAfterActionMs?: number
}

export class VirtualDesktopManager implements VirtualDesktopRuntimePort {
  private config: VirtualDesktopConfig = defaultVirtualDesktopConfig()
  private hasSavedCredential = false
  private settingsLoaded = false
  private status: VirtualDesktopStatus = 'disabled'
  private width: number = this.config.width
  private height: number = this.config.height
  private activeTaskId: string | null = null
  private currentActivity: string | null = null
  private handoffReason: string | null = null
  private lastCursor: { x: number; y: number } | null = null
  private errorMessage: string | null = null
  private diagnostics: VirtualDesktopDiagnostics | null = null
  private authPrompt: VirtualDesktopAuthPrompt | null = null
  private frameSequence = 0
  private lastFrame: VirtualDesktopFrame | null = null
  private connected = false
  private starting: Promise<void> | null = null
  private pauseBarrier: PauseBarrier | null = null
  private authBarrier: PauseBarrier | null = null
  private activeTurnAbort: AbortController | null = null
  private sessionGeneration = 0
  private opChain: Promise<unknown> = Promise.resolve()
  private previewCaptureInFlight = false
  private streamServer: LocalVirtualDesktopStreamServer | null = null
  private driverStreamActive = false
  private readonly settleMs: number

  constructor(private readonly options: VirtualDesktopManagerOptions) {
    this.settleMs = options.settleAfterActionMs ?? 320
  }

  private async ensureSettingsLoaded(): Promise<void> {
    if (this.settingsLoaded) return
    const stored = await this.options.settings.read()
    this.config = stored.config
    this.hasSavedCredential = stored.hasSavedCredential
    this.width = stored.config.width
    this.height = stored.config.height
    this.status = this.options.driver.platform === 'unsupported'
      ? 'disabled'
      : stored.config.enabled ? 'idle' : 'disabled'
    this.settingsLoaded = true
  }

  private buildState(): VirtualDesktopState {
    const supported = this.options.driver.platform !== 'unsupported'
    return {
      supported,
      platform: this.options.driver.platform,
      backendMode: resolveBackendMode(this.options.driver.platform, this.config),
      enabled: supported && this.config.enabled,
      status: supported ? this.status : 'disabled',
      width: this.width,
      height: this.height,
      activeTaskId: this.activeTaskId,
      currentActivity: this.currentActivity,
      handoffReason: this.handoffReason,
      lastCursor: this.lastCursor,
      frameSequence: this.frameSequence,
      hasSavedCredential: this.hasSavedCredential,
      errorMessage: this.errorMessage,
      config: { ...this.config, blockedApps: [...this.config.blockedApps] },
      diagnostics: this.diagnostics ? { ...this.diagnostics } : null,
      authPrompt: this.authPrompt ? { ...this.authPrompt } : null,
      stream: this.connected && this.streamServer ? this.streamServer.endpoint : null,
    }
  }

  private notify(): VirtualDesktopState {
    const state = this.buildState()
    this.options.onStateChanged?.(state)
    return state
  }

  private enqueueOp<T>(work: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(work, work)
    this.opChain = next.then(() => undefined, () => undefined)
    return next
  }

  async getState(): Promise<VirtualDesktopState> {
    await this.ensureSettingsLoaded()
    return this.buildState()
  }

  async command(input: VirtualDesktopCommand): Promise<VirtualDesktopCommandResponse> {
    await this.ensureSettingsLoaded()

    switch (input.action) {
      case 'state':
        return { state: this.buildState() }

      case 'probe': {
        this.diagnostics = await this.options.driver.probe(this.config)
        return { state: this.notify() }
      }

      case 'configure': {
        const nextConfig: VirtualDesktopConfig = {
          ...this.config,
          ...input.config,
          blockedApps: input.config.blockedApps ?? this.config.blockedApps,
        }
        await this.options.settings.writeConfig(nextConfig)
        if (input.clearCredential) {
          await this.options.settings.clearCredential()
          this.hasSavedCredential = false
        } else if (typeof input.credential === 'string' && input.credential.length > 0) {
          await this.options.settings.writeCredential(input.credential)
          this.hasSavedCredential = true
        }
        const disabledNow = this.config.enabled && !nextConfig.enabled
        const modeOrSizeChanged = this.connected && (
          this.config.macosMode !== nextConfig.macosMode ||
          this.config.width !== nextConfig.width ||
          this.config.height !== nextConfig.height ||
          this.config.vncPort !== nextConfig.vncPort ||
          this.config.useSshTunnel !== nextConfig.useSshTunnel
        )
        this.config = nextConfig
        this.width = nextConfig.width
        this.height = nextConfig.height
        this.errorMessage = null

        if (disabledNow || modeOrSizeChanged) {
          await this.stopSession(disabledNow ? new VirtualDesktopStopped('已在设置中关闭虚拟桌面操控。') : undefined)
        } else if (!this.connected) {
          this.status = nextConfig.enabled ? 'idle' : 'disabled'
        }
        return { state: this.notify() }
      }

      case 'start': {
        if (!this.config.enabled) {
          throw new Error('请先在设置中开启「虚拟桌面电脑操控」。')
        }
        if (input.taskId && this.activeTaskId && this.activeTaskId !== input.taskId) {
          throw new VirtualDesktopBusyError(this.activeTaskId)
        }
        try {
          await this.ensureConnected(input.taskId ?? this.activeTaskId ?? undefined, undefined, false)
        } catch (error) {
          if (error instanceof VirtualDesktopCredentialRequiredError) {
            return { state: this.buildState() }
          }
          throw error
        }
        const frame = await this.refreshFrame().catch(() => this.lastFrame)
        return { state: this.buildState(), frame }
      }

      case 'submitCredential': {
        if (!this.config.enabled) {
          throw new Error('请先在设置中开启「虚拟桌面电脑操控」。')
        }
        if (input.taskId && this.activeTaskId && this.activeTaskId !== input.taskId) {
          throw new VirtualDesktopBusyError(this.activeTaskId)
        }
        if (typeof input.username === 'string' && input.username.trim() !== this.config.vncUsername) {
          const nextConfig: VirtualDesktopConfig = {
            ...this.config,
            vncUsername: input.username.trim(),
          }
          await this.options.settings.writeConfig(nextConfig)
          this.config = nextConfig
        }
        await this.options.settings.writeCredential(input.password)
        this.hasSavedCredential = true
        this.errorMessage = null
        try {
          await this.attemptConnect(input.taskId ?? this.activeTaskId ?? undefined, undefined, true)
        } catch (error) {
          if (error instanceof VirtualDesktopCredentialRequiredError) {
            return { state: this.buildState() }
          }
          throw error
        }
        const barrier = this.authBarrier
        this.authBarrier = null
        barrier?.resolve(true)
        const frame = await this.refreshFrame().catch(() => this.lastFrame)
        return { state: this.buildState(), frame }
      }

      case 'cancelAuth': {
        this.authPrompt = null
        this.errorMessage = null
        const barrier = this.authBarrier
        this.authBarrier = null
        barrier?.resolve(false)
        this.status = this.connected ? 'ready' : this.config.enabled ? 'idle' : 'disabled'
        this.currentActivity = null
        return { state: this.notify() }
      }

      case 'stop': {
        await this.stopSession(new VirtualDesktopStopped())
        return { state: this.buildState() }
      }

      case 'takeover': {
        if (!this.connected) {
          if (!this.config.enabled) throw new Error('虚拟桌面尚未启用。')
          await this.ensureConnected(this.activeTaskId ?? undefined)
        }
        if (!this.pauseBarrier) this.pauseBarrier = createBarrier()
        this.status = 'takeover'
        this.currentActivity = '人工接管中'
        this.errorMessage = null
        return { state: this.notify(), frame: this.lastFrame }
      }

      case 'resume': {
        if (this.status === 'takeover' || this.status === 'handoff') {
          this.handoffReason = null
          this.status = this.activeTaskId ? 'running' : this.connected ? 'ready' : 'idle'
          this.currentActivity = this.activeTaskId ? '已交还 AI 继续执行' : null
          const barrier = this.pauseBarrier
          this.pauseBarrier = null
          barrier?.resolve(true)
          this.notify()
        }
        return { state: this.buildState(), frame: this.lastFrame }
      }

      case 'cancelHandoff': {
        this.handoffReason = null
        const barrier = this.pauseBarrier
        this.pauseBarrier = null
        barrier?.resolve(false)
        this.status = this.connected ? 'ready' : this.config.enabled ? 'idle' : 'disabled'
        this.currentActivity = null
        return { state: this.notify() }
      }

      case 'captureFrame': {
        if (!this.connected) {
          return { state: this.buildState(), frame: this.lastFrame }
        }
        if (input.preview && this.previewCaptureInFlight) {
          return { state: this.buildState(), unchanged: true }
        }
        if (input.preview) this.previewCaptureInFlight = true
        try {
          const captured = await this.enqueueOp(() =>
            this.captureMaybeUnchanged(undefined, {
              quality: input.preview ? 62 : 80,
              knownHash: input.preview ? input.knownHash : undefined,
            }),
          )
          if (captured.unchanged) {
            return { state: this.buildState(), unchanged: true }
          }
          return { state: this.buildState(), frame: captured.frame }
        } finally {
          if (input.preview) this.previewCaptureInFlight = false
        }
      }

      case 'input': {
        await this.dispatchHumanInput(input.event)
        return { state: this.buildState() }
      }

      case 'enableWindowsChildSessions': {
        if (!this.options.driver.enableWindowsChildSessions) {
          throw new Error('当前平台不支持 Windows 子会话配置。')
        }
        this.diagnostics = await this.options.driver.enableWindowsChildSessions()
        return { state: this.notify() }
      }

      case 'openSystemSettings': {
        if (!this.options.driver.openSystemSettings) {
          throw new Error('当前平台不支持系统设置跳转。')
        }
        await this.options.driver.openSystemSettings(input.target)
        return { state: this.buildState() }
      }
    }
  }

  private claimTask(taskId: string, turnAbort: AbortController): void {
    if (this.options.driver.platform === 'unsupported' || !this.config.enabled) {
      throw new VirtualDesktopStopped('虚拟桌面电脑操控未开启。')
    }
    if (this.activeTaskId && this.activeTaskId !== taskId) {
      throw new VirtualDesktopBusyError(this.activeTaskId)
    }
    if (
      this.activeTaskId === taskId &&
      this.activeTurnAbort &&
      this.activeTurnAbort !== turnAbort &&
      !this.activeTurnAbort.signal.aborted
    ) {
      throw new VirtualDesktopBusyError(this.activeTaskId)
    }
    this.activeTaskId = taskId
    this.activeTurnAbort = turnAbort
  }

  async acquireAgent(taskId: string, signal: AbortSignal): Promise<VirtualDesktopAgent | undefined> {
    await this.ensureSettingsLoaded()
    if (this.options.driver.platform === 'unsupported' || !this.config.enabled) {
      return undefined
    }
    if (signal.aborted) return undefined

    // Lazy, non-preemptive binding: ordinary conversations that never invoke virtual
    // desktop tools never claim activeTaskId or interrupt another active desktop task.
    const turnAbort = new AbortController()
    const combinedSignal = (callSignal?: AbortSignal): AbortSignal =>
      callSignal
        ? AbortSignal.any([signal, turnAbort.signal, callSignal])
        : AbortSignal.any([signal, turnAbort.signal])

    const waitIfPaused = async (opSignal: AbortSignal): Promise<void> => {
      while (this.pauseBarrier) {
        const barrier = this.pauseBarrier
        const resumed = await new Promise<boolean>((resolve, reject) => {
          const onAbort = () => reject(opSignal.reason instanceof Error ? opSignal.reason : new VirtualDesktopStopped())
          if (opSignal.aborted) { onAbort(); return }
          opSignal.addEventListener('abort', onAbort, { once: true })
          void barrier.promise.then(
            val => { opSignal.removeEventListener('abort', onAbort); resolve(val) },
            err => { opSignal.removeEventListener('abort', onAbort); reject(err) },
          )
        })
        if (!resumed) throw new VirtualDesktopStopped('人工接管已取消本次操作。')
      }
    }

    const readWidth = () => this.width
    const readHeight = () => this.height
    return {
      get width() { return readWidth() },
      get height() { return readHeight() },
      screenshot: async (callSignal?: AbortSignal) => {
        const opSignal = combinedSignal(callSignal)
        opSignal.throwIfAborted()
        this.claimTask(taskId, turnAbort)
        await waitIfPaused(opSignal)
        await this.ensureConnected(taskId, opSignal)
        opSignal.throwIfAborted()
        this.status = 'running'
        this.currentActivity = '截取虚拟桌面画面'
        this.notify()
        const frame = await this.enqueueOp(() => this.captureInternal(opSignal))
        return { frame, state: this.buildState() }
      },
      act: async (action: VirtualDesktopAction, callSignal?: AbortSignal) => {
        const opSignal = combinedSignal(callSignal)
        opSignal.throwIfAborted()
        this.claimTask(taskId, turnAbort)
        this.assertActionAllowed(action)
        await waitIfPaused(opSignal)
        await this.ensureConnected(taskId, opSignal)
        opSignal.throwIfAborted()
        this.status = 'running'
        this.currentActivity = describeVirtualDesktopAction(action)
        this.trackCursor(action)
        this.notify()
        log.info('virtual desktop action', { taskId, action: action.action })
        const frame = await this.enqueueOp(async () => {
          await this.options.driver.performAction(action, opSignal)
          if (action.action !== 'wait' && this.settleMs > 0) {
            await delay(this.settleMs, undefined, { signal: opSignal })
          }
          return this.captureInternal(opSignal)
        })
        return { frame, state: this.buildState() }
      },
      requestHandoff: async (reason: string, callSignal?: AbortSignal) => {
        const opSignal = combinedSignal(callSignal)
        opSignal.throwIfAborted()
        this.claimTask(taskId, turnAbort)
        await this.ensureConnected(taskId, opSignal)
        opSignal.throwIfAborted()
        const safeReason = redactText(reason.trim() || '请人工完成登录、验证或敏感确认。', 360)
        if (!this.pauseBarrier) this.pauseBarrier = createBarrier()
        const barrier = this.pauseBarrier
        this.status = 'handoff'
        this.handoffReason = safeReason
        this.currentActivity = '等待人工接管'
        this.notify()
        log.info('virtual desktop handoff requested', { taskId })

        const resumed = await new Promise<boolean>((resolve, reject) => {
          const onAbort = () => {
            if (this.pauseBarrier === barrier) this.pauseBarrier = null
            reject(opSignal.reason instanceof Error ? opSignal.reason : new VirtualDesktopStopped())
          }
          if (opSignal.aborted) { onAbort(); return }
          opSignal.addEventListener('abort', onAbort, { once: true })
          void barrier.promise.then(val => {
            opSignal.removeEventListener('abort', onAbort)
            resolve(val)
          })
        })

        this.handoffReason = null
        if (!resumed) {
          this.status = this.connected ? 'ready' : 'idle'
          this.currentActivity = null
          this.notify()
          return { resumed: false, note: '用户取消了本次人工接管，请停止后续敏感操作并向用户反馈当前状态。' }
        }
        this.status = 'running'
        this.currentActivity = '人工已完成处理，刷新画面'
        this.notify()
        const frame = await this.enqueueOp(() => this.captureInternal(opSignal))
        return { resumed: true, frame, note: '用户已完成人工操作并交还控制权，请根据最新虚拟桌面截图核对状态后再继续。' }
      },
    }
  }

  async releaseTask(taskId: string): Promise<void> {
    if (this.activeTaskId !== taskId) return
    const shouldStopSession =
      this.connected ||
      this.starting !== null ||
      (this.status !== 'idle' && this.status !== 'disabled')
    if (shouldStopSession) {
      await this.stopSession(new VirtualDesktopStopped('任务已结束，已自动关闭虚拟桌面。'))
      return
    }
    this.activeTaskId = null
    this.activeTurnAbort = null
    this.handoffReason = null
    this.notify()
  }

  async stopAll(reason?: Error): Promise<void> {
    await this.stopSession(reason ?? new VirtualDesktopStopped())
  }

  private async ensureConnected(taskId?: string, signal?: AbortSignal, waitForAuth = true): Promise<void> {
    if (this.connected) return
    try {
      await this.attemptConnect(taskId, signal, false)
    } catch (error) {
      if (!(error instanceof VirtualDesktopCredentialRequiredError) || !waitForAuth) {
        throw error
      }
      if (!this.authBarrier) this.authBarrier = createBarrier()
      const barrier = this.authBarrier
      const authorized = await new Promise<boolean>((resolve, reject) => {
        const onAbort = () => {
          if (this.authBarrier === barrier) this.authBarrier = null
          reject(signal?.reason instanceof Error ? signal.reason : new VirtualDesktopStopped('已取消本机账户验证。'))
        }
        if (signal?.aborted) { onAbort(); return }
        signal?.addEventListener('abort', onAbort, { once: true })
        void barrier.promise.then(val => {
          signal?.removeEventListener('abort', onAbort)
          resolve(val)
        })
      })
      if (!authorized || !this.connected) {
        throw new VirtualDesktopStopped('已取消本机账户验证，未启动虚拟桌面。')
      }
    }
  }

  private async attemptConnect(taskId?: string, signal?: AbortSignal, isRetryAfterSubmit = false): Promise<void> {
    if (this.connected) return
    if (this.starting) {
      await this.starting
      return
    }
    const mode = resolveBackendMode(this.options.driver.platform, this.config)
    if (mode === 'unsupported') {
      throw new Error('当前操作系统暂不支持本地虚拟桌面操控。')
    }
    const gen = this.sessionGeneration
    const startTask = (async () => {
      this.status = 'starting'
      this.errorMessage = null
      this.currentActivity = isRetryAfterSubmit ? '正在验证本机账户并连接虚拟桌面' : '正在建立本地虚拟桌面连接'
      if (taskId) this.activeTaskId = taskId
      this.notify()
      try {
        const credential = await this.options.settings.readCredential()
        const info = await this.options.driver.start({
          width: this.config.width,
          height: this.config.height,
          mode,
          vncPort: this.config.vncPort,
          vncUsername: this.config.vncUsername,
          useSshTunnel: this.config.useSshTunnel,
          credential,
          blockedApps: this.config.blockedApps,
        }, signal)
        if (this.sessionGeneration !== gen) {
          try { await this.options.driver.stop() } catch { /* ignore */ }
          throw new VirtualDesktopStopped()
        }
        this.width = info.width
        this.height = info.height
        this.connected = true
        this.authPrompt = null
        await this.ensureStreamServer()
        if (this.sessionGeneration !== gen) {
          this.connected = false
          const leakedServer = this.streamServer
          this.streamServer = null
          if (leakedServer) { try { await leakedServer.close() } catch { /* ignore */ } }
          try { await this.options.driver.stop() } catch { /* ignore */ }
          throw new VirtualDesktopStopped()
        }
        this.status = this.activeTaskId ? 'running' : 'ready'
        this.currentActivity = null
        this.diagnostics = {
          ...(this.diagnostics ?? { ready: true, summary: '本地虚拟桌面已连接。' }),
          ready: true,
          transport: info.transport,
        }
        this.notify()
        log.info('virtual desktop connected', { mode, transport: info.transport, width: info.width, height: info.height })
      } catch (error) {
        this.connected = false
        if (this.sessionGeneration !== gen) {
          throw error
        }
        if (error instanceof VirtualDesktopCredentialRequiredError) {
          const safeMsg = redactText(error.message, 360)
          const accountName = error.accountName || this.config.vncUsername || this.diagnostics?.accountName || ''
          this.status = 'auth_required'
          this.currentActivity = '等待输入本机账户密码'
          this.errorMessage = null
          this.authPrompt = {
            accountName,
            isMicrosoftAccount: error.isMicrosoftAccount,
            reason: isRetryAfterSubmit && this.authPrompt?.reason ? this.authPrompt.reason : safeMsg,
            lastError: isRetryAfterSubmit || this.hasSavedCredential ? safeMsg : null,
          }
          this.notify()
          log.info('virtual desktop credential required', { mode, isMicrosoftAccount: error.isMicrosoftAccount })
          throw error
        }
        this.authPrompt = null
        this.status = 'error'
        this.currentActivity = null
        this.errorMessage = redactText(error instanceof Error ? error.message : '本地虚拟桌面启动失败。', 360)
        this.notify()
        log.warn('virtual desktop start failed', { mode, cause: describeError(error) })
        throw error
      }
    })()

    const tracked = startTask.finally(() => {
      if (this.starting === tracked) this.starting = null
    })
    this.starting = tracked
    await tracked
  }

  private async refreshFrame(signal?: AbortSignal): Promise<VirtualDesktopFrame> {
    return this.enqueueOp(() => this.captureInternal(signal))
  }

  private async captureMaybeUnchanged(
    signal?: AbortSignal,
    options?: { quality?: number; knownHash?: string },
  ): Promise<{ unchanged: true } | { unchanged: false; frame: VirtualDesktopFrame }> {
    const raw = await this.options.driver.captureFrame(signal, options)
    if (raw.unchanged === true) return { unchanged: true }
    const frame: VirtualDesktopFrame = {
      width: raw.width,
      height: raw.height,
      mimeType: raw.mimeType,
      data: raw.data,
      capturedAt: raw.capturedAt,
      ...(raw.hash ? { hash: raw.hash } : {}),
      sequence: ++this.frameSequence,
    }
    this.lastFrame = frame
    if (this.streamServer && frame.mimeType === 'image/jpeg' && frame.data) {
      this.streamServer.pushFrame(frame.width, frame.height, Buffer.from(frame.data, 'base64'))
    }
    return { unchanged: false, frame }
  }

  private async captureInternal(signal?: AbortSignal): Promise<VirtualDesktopFrame> {
    const result = await this.captureMaybeUnchanged(signal, { quality: 80 })
    if (result.unchanged) {
      if (this.lastFrame) return this.lastFrame
      throw new Error('无法获取虚拟桌面画面。')
    }
    return result.frame
  }

  private async stopSession(reason?: Error): Promise<void> {
    this.sessionGeneration++
    const turnAbort = this.activeTurnAbort
    this.activeTurnAbort = null
    this.activeTaskId = null
    this.handoffReason = null
    this.authPrompt = null
    this.currentActivity = null
    const barrier = this.pauseBarrier
    this.pauseBarrier = null
    barrier?.resolve(false)
    const authBarrier = this.authBarrier
    this.authBarrier = null
    authBarrier?.resolve(false)
    if (turnAbort && !turnAbort.signal.aborted) {
      turnAbort.abort(reason ?? new VirtualDesktopStopped())
    }
    this.connected = false
    this.lastFrame = null
    this.stopDriverStream()
    const streamServer = this.streamServer
    this.streamServer = null
    if (streamServer) {
      try { await streamServer.close() } catch { /* ignore */ }
    }
    try {
      await this.options.driver.stop()
    } catch (error) {
      log.warn('virtual desktop stop error', { cause: describeError(error) })
    }
    this.status = this.options.driver.platform === 'unsupported'
      ? 'disabled'
      : this.config.enabled ? 'idle' : 'disabled'
    this.errorMessage = null
    this.notify()
  }

  private async ensureStreamServer(): Promise<void> {
    if (!this.options.driver.startFrameStream) return
    if (this.streamServer) return
    const server = new LocalVirtualDesktopStreamServer({
      onInput: action => {
        void this.dispatchHumanInput(action).catch(() => undefined)
      },
      onClientsChanged: count => {
        if (count > 0) this.startDriverStream()
        else this.stopDriverStream()
      },
    })
    try {
      await server.start()
      this.streamServer = server
    } catch (error) {
      log.warn('local virtual desktop stream server failed to start', { cause: describeError(error) })
      try { await server.close() } catch { /* ignore */ }
    }
  }

  private startDriverStream(): void {
    if (!this.connected || !this.streamServer || this.driverStreamActive) return
    if (!this.options.driver.startFrameStream) return
    const ingest = this.streamServer.ingestInfo
    this.driverStreamActive = true
    this.options.driver.startFrameStream({
      fps: 30,
      quality: 62,
      ...(ingest ? { ingestPort: ingest.port, ingestToken: ingest.token } : {}),
      onFrame: frame => {
        this.streamServer?.pushFrame(frame.width, frame.height, frame.data)
      },
    })
  }

  private stopDriverStream(): void {
    if (!this.driverStreamActive) return
    this.driverStreamActive = false
    try {
      this.options.driver.stopFrameStream?.()
    } catch { /* ignore */ }
  }

  private async dispatchHumanInput(event: VirtualDesktopAction): Promise<void> {
    if (!this.connected) throw new Error('虚拟桌面尚未连接。')
    if (this.status !== 'takeover' && this.status !== 'handoff') {
      throw new Error('请先点击「接管操作」再手动操作虚拟桌面。')
    }
    this.assertActionAllowed(event)
    this.trackCursor(event)
    if (this.options.driver.sendFastInput && event.action !== 'launch_app') {
      // Bypass opChain so mouse move/down/up/scroll never block behind screenshot captures.
      // launch_app stays on performAction so isolation / single-instance errors surface cleanly to the UI.
      await this.options.driver.sendFastInput(event)
      return
    }
    await this.enqueueOp(async () => {
      await this.options.driver.performAction(event)
    })
  }

  private assertActionAllowed(action: VirtualDesktopAction): void {
    if (action.action !== 'launch_app') return
    const unsafeReason = findUnsafeLaunchReason(action.target, action.args)
    if (unsafeReason) throw new Error(unsafeReason)
    const blocked =
      isBlockedAppTarget(action.target, this.config.blockedApps) ??
      findBlockedLaunchArg(action.args, this.config.blockedApps)
    if (blocked) throw new VirtualDesktopBlockedError(blocked)
  }

  private trackCursor(action: VirtualDesktopAction): void {
    if ('x' in action && 'y' in action) {
      this.lastCursor = { x: action.x, y: action.y }
    } else if (action.action === 'drag') {
      this.lastCursor = { x: action.toX, y: action.toY }
    }
  }
}
