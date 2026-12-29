import { setTimeout as delay } from 'node:timers/promises'
import { logger } from '../../common/logger'
import { describeError, redactText } from '../../common/redact'
import {
  VIRTUAL_DESKTOP_MAX_SEQUENCE_STEPS,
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
  type VirtualDesktopCropRect,
  type VirtualDesktopDiagnostics,
  type VirtualDesktopFrame,
  type VirtualDesktopScreenshotDetail,
  type VirtualDesktopScreenshotOptions,
  type VirtualDesktopState,
  type VirtualDesktopStatus,
  type VirtualDesktopUiElement,
  type VirtualDesktopUiSnapshot,
} from '../../../src/shared/virtual-desktop'
import {
  VirtualDesktopBlockedError,
  VirtualDesktopBusyError,
  VirtualDesktopChildSessionsDisabledError,
  VirtualDesktopCredentialRequiredError,
  VirtualDesktopStopped,
  type VirtualDesktopAgent,
  type VirtualDesktopCaptureOptions,
  type VirtualDesktopDriver,
  type VirtualDesktopObservation,
  type VirtualDesktopRuntimePort,
  type VirtualDesktopSettingsPort,
} from '../../domain/virtual-desktop'
import { LocalVirtualDesktopStreamServer } from './local-stream-server'

const log = logger.child('virtual-desktop')

const STANDARD_MAX_WIDTH = 1024
const STANDARD_JPEG_QUALITY = 62
const HIGH_JPEG_QUALITY = 86
const CROP_JPEG_QUALITY = 88
const SEQUENCE_STEP_SETTLE_MS = 90
const FILL_FOCUS_SETTLE_MS = 60

function safeUiText(value: string | undefined, maxLength: number): string | undefined {
  if (!value) return undefined
  const redacted = redactText(value, maxLength)
  return redacted.length <= maxLength ? redacted : redacted.slice(0, maxLength)
}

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
  private activeCoordWidth: number = this.config.width
  private activeCoordHeight: number = this.config.height
  private lastNativeUiSnapshot: VirtualDesktopUiSnapshot | null = null
  private activeTaskId: string | null = null
  private currentActivity: string | null = null
  private handoffReason: string | null = null
  private lastCursor: { x: number; y: number } | null = null
  private errorMessage: string | null = null
  private diagnostics: VirtualDesktopDiagnostics | null = null
  private authPrompt: VirtualDesktopAuthPrompt | null = null
  private awaitingSystemElevation = false
  private frameSequence = 0
  private lastFrame: VirtualDesktopFrame | null = null
  private lastFrameStale = false
  private connected = false
  private starting: Promise<void> | null = null
  private pauseBarrier: PauseBarrier | null = null
  private authBarrier: PauseBarrier | null = null
  private activeTurnAbort: AbortController | null = null
  private sessionGeneration = 0
  private opChain: Promise<unknown> = Promise.resolve()
  private opInFlight = 0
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
    this.activeCoordWidth = stored.config.width
    this.activeCoordHeight = stored.config.height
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
      ...(this.awaitingSystemElevation ? { awaitingSystemElevation: true } : {}),
      stream: this.connected && this.streamServer ? this.streamServer.endpoint : null,
    }
  }

  private notify(): VirtualDesktopState {
    const state = this.buildState()
    this.options.onStateChanged?.(state)
    return state
  }

  private enqueueOp<T>(work: () => Promise<T>): Promise<T> {
    this.opInFlight++
    const run = async (): Promise<T> => {
      try {
        return await work()
      } finally {
        this.opInFlight = Math.max(0, this.opInFlight - 1)
      }
    }
    const next = this.opChain.then(run, run)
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
        if (!this.connected) {
          this.activeCoordWidth = nextConfig.width
          this.activeCoordHeight = nextConfig.height
        }
        this.errorMessage = null

        if (disabledNow || modeOrSizeChanged) {
          await this.stopSession(
            disabledNow ? new VirtualDesktopStopped('已在设置中关闭虚拟桌面操控。') : undefined,
            { preserveApps: !disabledNow },
          )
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
        this.notify()
        const frame = this.streamServer?.hasActiveIngest
          ? null
          : this.lastFrameStale
            ? (this.opInFlight === 0 ? await this.refreshFrame().catch(() => this.lastFrame) : null)
            : this.lastFrame
        return { state: this.buildState(), frame }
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
        const frame = this.streamServer?.hasActiveIngest || this.lastFrameStale ? null : this.lastFrame
        return { state: this.buildState(), frame }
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
      screenshot: async (callSignal?: AbortSignal, options?: VirtualDesktopScreenshotOptions) => {
        const opSignal = combinedSignal(callSignal)
        opSignal.throwIfAborted()
        this.claimTask(taskId, turnAbort)
        await waitIfPaused(opSignal)
        await this.ensureConnected(taskId, opSignal)
        opSignal.throwIfAborted()
        this.status = 'running'
        this.currentActivity = options?.crop ? '放大查看虚拟桌面区域' : '截取虚拟桌面画面'
        this.notify()
        return this.enqueueOp(() => this.captureObservationInternal(opSignal, options))
      },
      act: async (action: VirtualDesktopAction, callSignal?: AbortSignal, options?: VirtualDesktopScreenshotOptions) => {
        const opSignal = combinedSignal(callSignal)
        opSignal.throwIfAborted()
        this.claimTask(taskId, turnAbort)
        this.assertActionAllowed(action)
        await waitIfPaused(opSignal)
        await this.ensureConnected(taskId, opSignal)
        opSignal.throwIfAborted()
        this.status = 'running'
        this.currentActivity = describeVirtualDesktopAction(action)
        this.notify()
        log.info('virtual desktop action', { taskId, action: action.action })
        return this.enqueueOp(async () => {
          await this.executeSingleStep(action, opSignal)
          if (action.action !== 'wait' && this.settleMs > 0) {
            await delay(this.settleMs, undefined, { signal: opSignal })
          }
          return this.captureObservationInternal(opSignal, options)
        })
      },
      actSequence: async (
        steps: readonly VirtualDesktopAction[],
        callSignal?: AbortSignal,
        options?: VirtualDesktopScreenshotOptions,
      ) => {
        const opSignal = combinedSignal(callSignal)
        opSignal.throwIfAborted()
        this.claimTask(taskId, turnAbort)
        if (!Array.isArray(steps) || steps.length === 0 || steps.length > VIRTUAL_DESKTOP_MAX_SEQUENCE_STEPS) {
          throw new Error(`批量操作步数必须在 1 到 ${VIRTUAL_DESKTOP_MAX_SEQUENCE_STEPS} 之间。`)
        }
        for (const step of steps) {
          this.assertActionAllowed(step)
        }
        await waitIfPaused(opSignal)
        await this.ensureConnected(taskId, opSignal)
        opSignal.throwIfAborted()
        log.info('virtual desktop action sequence', { taskId, steps: steps.length })
        let completedSteps = 0
        for (let i = 0; i < steps.length; i++) {
          opSignal.throwIfAborted()
          await waitIfPaused(opSignal)
          opSignal.throwIfAborted()
          const step = steps[i]
          this.status = 'running'
          this.currentActivity = describeVirtualDesktopAction(step)
          this.notify()
          try {
            await this.enqueueOp(() => this.executeSingleStep(step, opSignal))
          } catch (error) {
            if (
              error instanceof VirtualDesktopStopped ||
              error instanceof VirtualDesktopBlockedError ||
              error instanceof VirtualDesktopBusyError ||
              opSignal.aborted
            ) {
              throw error
            }
            const msg = error instanceof Error ? error.message : String(error)
            throw new Error(`批量操作第 ${i + 1}/${steps.length} 步失败：${msg}`)
          }
          completedSteps = i + 1
          if (i < steps.length - 1) {
            const pacingMs = step.action === 'wait' || step.action === 'move'
              ? 0
              : Math.min(this.settleMs, SEQUENCE_STEP_SETTLE_MS)
            if (pacingMs > 0) {
              await delay(pacingMs, undefined, { signal: opSignal })
            }
          }
        }
        const lastStep = steps[steps.length - 1]
        if (lastStep.action !== 'wait' && this.settleMs > 0) {
          await delay(this.settleMs, undefined, { signal: opSignal })
        }
        opSignal.throwIfAborted()
        await waitIfPaused(opSignal)
        opSignal.throwIfAborted()
        const observation = await this.enqueueOp(() => this.captureObservationInternal(opSignal, options))
        return {
          ...observation,
          completedSteps,
          totalSteps: steps.length,
        }
      },
      requestHandoff: async (reason: string, callSignal?: AbortSignal) => {
        const opSignal = combinedSignal(callSignal)
        opSignal.throwIfAborted()
        this.claimTask(taskId, turnAbort)
        await this.ensureConnected(taskId, opSignal)
        opSignal.throwIfAborted()
        if (!this.streamServer?.hasActiveIngest) {
          await this.refreshFrame(opSignal).catch(() => undefined)
        }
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
        const observation = await this.enqueueOp(() => this.captureObservationInternal(opSignal))
        return {
          resumed: true,
          frame: observation.frame,
          ...(observation.ui ? { ui: observation.ui } : {}),
          note: '用户已完成人工操作并交还控制权，请根据最新虚拟桌面截图核对状态后再继续。',
        }
      },
      release: async () => {
        if (this.activeTaskId !== taskId || this.activeTurnAbort !== turnAbort) return
        await this.releaseTask(taskId)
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
        const startDriver = () => this.options.driver.start({
          width: this.config.width,
          height: this.config.height,
          mode,
          vncPort: this.config.vncPort,
          vncUsername: this.config.vncUsername,
          useSshTunnel: this.config.useSshTunnel,
          credential,
          blockedApps: this.config.blockedApps,
        }, signal)
        let info: { width: number; height: number; transport: string }
        try {
          info = await startDriver()
        } catch (startError) {
          if (
            startError instanceof VirtualDesktopChildSessionsDisabledError &&
            this.options.driver.enableWindowsChildSessions
          ) {
            if (this.sessionGeneration !== gen) throw new VirtualDesktopStopped()
            signal?.throwIfAborted()
            this.awaitingSystemElevation = true
            this.currentActivity = '正在启用 Windows 本地子会话，请在系统弹窗中确认授权'
            this.notify()
            let enableDiag: VirtualDesktopDiagnostics
            try {
              enableDiag = await this.options.driver.enableWindowsChildSessions()
            } catch (enableError) {
              this.awaitingSystemElevation = false
              if (this.sessionGeneration !== gen || signal?.aborted) throw enableError
              const errMsg = enableError instanceof Error ? enableError.message : '启用 Windows 本地子会话失败，请重试。'
              await this.disableLegacyChildSessionConfig(errMsg)
              throw enableError
            } finally {
              this.awaitingSystemElevation = false
            }
            if (this.sessionGeneration !== gen) throw new VirtualDesktopStopped()
            signal?.throwIfAborted()
            this.diagnostics = enableDiag
            if (enableDiag.childSessionsEnabled !== true) {
              const msg = '尚未完成管理员授权，Windows 本地子会话未启用；请前往「设置 → 电脑操控」重新打开开关并确认系统授权。'
              await this.disableLegacyChildSessionConfig(msg)
              throw new VirtualDesktopChildSessionsDisabledError(msg)
            }
            this.currentActivity = 'Windows 本地子会话已启用，正在连接虚拟桌面'
            this.notify()
            info = await startDriver()
          } else {
            throw startError
          }
        }
        if (this.sessionGeneration !== gen) {
          try { await this.options.driver.stop() } catch { /* ignore */ }
          throw new VirtualDesktopStopped()
        }
        this.width = info.width
        this.height = info.height
        this.activeCoordWidth = info.width
        this.activeCoordHeight = info.height
        this.lastNativeUiSnapshot = null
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
        if (!this.config.enabled) {
          log.warn('virtual desktop disabled after child session enable did not complete', {
            mode,
            cause: describeError(error),
          })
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

  private async disableLegacyChildSessionConfig(message: string): Promise<void> {
    const nextConfig: VirtualDesktopConfig = {
      ...this.config,
      enabled: false,
    }
    try {
      await this.options.settings.writeConfig(nextConfig)
    } catch (writeErr) {
      log.warn('failed to persist disabled state after child session check', { cause: describeError(writeErr) })
    }
    this.config = nextConfig
    this.authPrompt = null
    this.activeTaskId = null
    this.activeTurnAbort = null
    this.status = 'disabled'
    this.currentActivity = null
    this.errorMessage = redactText(message, 360)
    this.notify()
  }

  private async refreshFrame(signal?: AbortSignal): Promise<VirtualDesktopFrame> {
    return this.enqueueOp(() => this.captureInternal(signal))
  }

  private async captureMaybeUnchanged(
    signal?: AbortSignal,
    options?: VirtualDesktopCaptureOptions,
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
    const isNativeFullFrame = !options?.crop && frame.width === this.width && frame.height === this.height
    if (isNativeFullFrame) {
      this.lastFrame = frame
      this.lastFrameStale = false
      if (this.streamServer && !this.streamServer.hasActiveIngest && frame.mimeType === 'image/jpeg' && frame.data) {
        this.streamServer.pushFrame(frame.width, frame.height, Buffer.from(frame.data, 'base64'))
      }
    } else {
      this.lastFrameStale = true
    }
    return { unchanged: false, frame }
  }

  private async captureInternal(
    signal?: AbortSignal,
    options?: VirtualDesktopCaptureOptions,
  ): Promise<VirtualDesktopFrame> {
    const result = await this.captureMaybeUnchanged(signal, options ?? { quality: 80 })
    if (result.unchanged) {
      if (this.lastFrame && !options?.crop) return this.lastFrame
      throw new Error('无法获取虚拟桌面画面。')
    }
    return result.frame
  }

  private computeTierDimensions(detail: VirtualDesktopScreenshotDetail): { width: number; height: number; quality: number } {
    if (detail === 'high') {
      return { width: this.width, height: this.height, quality: HIGH_JPEG_QUALITY }
    }
    const width = Math.min(this.width, STANDARD_MAX_WIDTH)
    const height = Math.max(32, Math.round(this.height * (width / Math.max(1, this.width))))
    return { width, height, quality: STANDARD_JPEG_QUALITY }
  }

  private clampCropRect(crop: VirtualDesktopCropRect, boundW: number, boundH: number): VirtualDesktopCropRect {
    const safeBoundW = Math.max(32, boundW)
    const safeBoundH = Math.max(32, boundH)
    const w = Math.max(32, Math.min(Math.round(crop.width), safeBoundW))
    const h = Math.max(32, Math.min(Math.round(crop.height), safeBoundH))
    const x = Math.max(0, Math.min(Math.round(crop.x), Math.max(0, safeBoundW - w)))
    const y = Math.max(0, Math.min(Math.round(crop.y), Math.max(0, safeBoundH - h)))
    return { x, y, width: w, height: h }
  }

  private sanitizeNativeUiSnapshot(snapshot: VirtualDesktopUiSnapshot): VirtualDesktopUiSnapshot {
    return {
      ...(snapshot.windowTitle ? { windowTitle: safeUiText(snapshot.windowTitle, 160) } : {}),
      ...(snapshot.processName ? { processName: safeUiText(snapshot.processName, 80) } : {}),
      elements: snapshot.elements.map(el => ({
        id: el.id,
        role: el.role,
        name: safeUiText(el.name, 120) ?? '',
        x: Math.max(0, Math.min(this.width, Math.round(el.x))),
        y: Math.max(0, Math.min(this.height, Math.round(el.y))),
        width: Math.max(1, Math.min(this.width, Math.round(el.width))),
        height: Math.max(1, Math.min(this.height, Math.round(el.height))),
        ...(el.value ? { value: safeUiText(el.value, 120) } : {}),
        ...(typeof el.enabled === 'boolean' ? { enabled: el.enabled } : {}),
      })),
      ...(snapshot.truncated ? { truncated: true } : {}),
    }
  }

  private projectUiSnapshot(
    nativeSnapshot: VirtualDesktopUiSnapshot,
    logicalCrop?: VirtualDesktopCropRect,
  ): VirtualDesktopUiSnapshot {
    const scaleX = this.activeCoordWidth / Math.max(1, this.width)
    const scaleY = this.activeCoordHeight / Math.max(1, this.height)
    const clamp = (val: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(val)))
    const elements: VirtualDesktopUiElement[] = []
    for (const el of nativeSnapshot.elements) {
      const x = clamp(el.x * scaleX, 0, this.activeCoordWidth)
      const y = clamp(el.y * scaleY, 0, this.activeCoordHeight)
      const w = clamp(el.width * scaleX, 1, this.activeCoordWidth)
      const h = clamp(el.height * scaleY, 1, this.activeCoordHeight)
      if (logicalCrop) {
        const insideX = x >= logicalCrop.x && x <= logicalCrop.x + logicalCrop.width
        const insideY = y >= logicalCrop.y && y <= logicalCrop.y + logicalCrop.height
        if (!insideX || !insideY) continue
      }
      elements.push({
        id: el.id,
        role: el.role,
        name: el.name,
        x,
        y,
        width: w,
        height: h,
        ...(el.value ? { value: el.value } : {}),
        ...(typeof el.enabled === 'boolean' ? { enabled: el.enabled } : {}),
      })
    }
    return {
      ...(nativeSnapshot.windowTitle ? { windowTitle: nativeSnapshot.windowTitle } : {}),
      ...(nativeSnapshot.processName ? { processName: nativeSnapshot.processName } : {}),
      elements,
      ...(nativeSnapshot.truncated ? { truncated: true } : {}),
    }
  }

  private async captureObservationInternal(
    opSignal: AbortSignal,
    options?: VirtualDesktopScreenshotOptions,
  ): Promise<VirtualDesktopObservation> {
    const hasCrop = Boolean(options?.crop)
    const detail: VirtualDesktopScreenshotDetail = hasCrop ? 'high' : (options?.detail ?? 'standard')
    let logicalCrop: VirtualDesktopCropRect | undefined
    let captureOpts: VirtualDesktopCaptureOptions

    if (options?.crop) {
      logicalCrop = this.clampCropRect(options.crop, this.activeCoordWidth, this.activeCoordHeight)
      const scaleX = this.width / Math.max(1, this.activeCoordWidth)
      const scaleY = this.height / Math.max(1, this.activeCoordHeight)
      const nativeCrop = this.clampCropRect({
        x: Math.round(logicalCrop.x * scaleX),
        y: Math.round(logicalCrop.y * scaleY),
        width: Math.round(logicalCrop.width * scaleX),
        height: Math.round(logicalCrop.height * scaleY),
      }, this.width, this.height)
      captureOpts = {
        quality: CROP_JPEG_QUALITY,
        crop: nativeCrop,
        targetWidth: nativeCrop.width,
        targetHeight: nativeCrop.height,
      }
    } else {
      const tier = this.computeTierDimensions(detail)
      captureOpts = {
        quality: tier.quality,
        targetWidth: tier.width,
        targetHeight: tier.height,
      }
    }

    const frame = await this.captureInternal(opSignal, captureOpts)
    if (!hasCrop && frame.width > 0 && frame.height > 0) {
      this.activeCoordWidth = frame.width
      this.activeCoordHeight = frame.height
    }

    let ui: VirtualDesktopUiSnapshot | null = null
    if (options?.includeElements !== false && this.options.driver.inspectUiElements) {
      const rawUi = await this.options.driver.inspectUiElements(opSignal).catch(() => null)
      if (rawUi) {
        this.lastNativeUiSnapshot = this.sanitizeNativeUiSnapshot(rawUi)
        ui = this.projectUiSnapshot(this.lastNativeUiSnapshot, logicalCrop)
      }
    }

    return {
      frame,
      state: this.buildState(),
      detail,
      desktopWidth: this.width,
      desktopHeight: this.height,
      coordWidth: this.activeCoordWidth,
      coordHeight: this.activeCoordHeight,
      ...(logicalCrop ? { crop: logicalCrop } : {}),
      ...(ui ? { ui } : {}),
    }
  }

  private scaleCoordX(x: number): number {
    if (this.activeCoordWidth === this.width || this.activeCoordWidth <= 0) {
      return Math.max(0, Math.min(this.width, Math.round(x)))
    }
    return Math.max(0, Math.min(this.width, Math.round((x * this.width) / this.activeCoordWidth)))
  }

  private scaleCoordY(y: number): number {
    if (this.activeCoordHeight === this.height || this.activeCoordHeight <= 0) {
      return Math.max(0, Math.min(this.height, Math.round(y)))
    }
    return Math.max(0, Math.min(this.height, Math.round((y * this.height) / this.activeCoordHeight)))
  }

  private scaleActionToNative(action: VirtualDesktopAction): VirtualDesktopAction {
    switch (action.action) {
      case 'click':
      case 'mouse_down':
      case 'mouse_up':
      case 'double_click':
      case 'right_click':
      case 'move':
      case 'scroll':
        return { ...action, x: this.scaleCoordX(action.x), y: this.scaleCoordY(action.y) }
      case 'drag':
        return {
          ...action,
          fromX: this.scaleCoordX(action.fromX),
          fromY: this.scaleCoordY(action.fromY),
          toX: this.scaleCoordX(action.toX),
          toY: this.scaleCoordY(action.toY),
        }
      default:
        return action
    }
  }

  private findMatchingUiElement(
    snapshot: VirtualDesktopUiSnapshot | null,
    query: { elementId?: string; name?: string; role?: string },
    allowIdMatch: boolean,
  ): VirtualDesktopUiElement | undefined {
    if (!snapshot || snapshot.elements.length === 0) return undefined
    const targetId = allowIdMatch ? query.elementId?.trim().toLowerCase() : undefined
    if (targetId) {
      const byId = snapshot.elements.find(el => el.id.toLowerCase() === targetId)
      if (byId) return byId
    }
    const targetName = query.name?.trim().toLowerCase()
    if (!targetName) return undefined
    const targetRole = query.role?.trim().toLowerCase()
    const roleMatches = (el: VirtualDesktopUiElement) =>
      !targetRole || el.role.toLowerCase() === targetRole || el.role.toLowerCase().includes(targetRole)
    const sortByEnabled = (list: VirtualDesktopUiElement[]) =>
      [...list].sort((a, b) => Number(b.enabled !== false) - Number(a.enabled !== false))
    const exact = sortByEnabled(snapshot.elements.filter(el => roleMatches(el) && el.name.trim().toLowerCase() === targetName))
    if (exact.length > 0) return exact[0]
    const partial = sortByEnabled(snapshot.elements.filter(el => roleMatches(el) && el.name.trim().toLowerCase().includes(targetName)))
    return partial[0]
  }

  private async resolveNativeUiElement(
    query: { elementId?: string; name?: string; role?: string },
    opSignal: AbortSignal,
  ): Promise<VirtualDesktopUiElement> {
    const cached = this.findMatchingUiElement(this.lastNativeUiSnapshot, query, true)
    if (cached) return cached
    if (query.name?.trim() && this.options.driver.inspectUiElements) {
      const fresh = await this.options.driver.inspectUiElements(opSignal).catch(() => null)
      if (fresh) {
        this.lastNativeUiSnapshot = this.sanitizeNativeUiSnapshot(fresh)
        const matched = this.findMatchingUiElement(this.lastNativeUiSnapshot, query, false)
        if (matched) return matched
      }
    }
    const label = safeUiText(query.elementId || query.name || '', 60) ?? ''
    const count = this.lastNativeUiSnapshot?.elements.length ?? 0
    throw new Error(
      count > 0
        ? `未在当前窗口控件树中找到目标控件「${label}」（当前可见 ${count} 个控件），请先查看最新截图或改用像素坐标操作。`
        : `未在当前窗口读取到匹配控件「${label}」，请改用截图坐标操作。`,
    )
  }

  private async executeSingleStep(action: VirtualDesktopAction, opSignal: AbortSignal): Promise<void> {
    if (action.action === 'click_element') {
      const el = await this.resolveNativeUiElement(action, opSignal)
      const nativeAction: VirtualDesktopAction = action.doubleClick
        ? { action: 'double_click', x: el.x, y: el.y }
        : action.button === 'right'
          ? { action: 'right_click', x: el.x, y: el.y }
          : { action: 'click', x: el.x, y: el.y, ...(action.button ? { button: action.button } : {}) }
      this.trackCursor(nativeAction)
      await this.options.driver.performAction(nativeAction, opSignal)
      return
    }
    if (action.action === 'fill_element') {
      const el = await this.resolveNativeUiElement(action, opSignal)
      const focusClick: VirtualDesktopAction = { action: 'click', x: el.x, y: el.y, button: 'left' }
      this.trackCursor(focusClick)
      await this.options.driver.performAction(focusClick, opSignal)
      const focusSettleMs = Math.min(this.settleMs, FILL_FOCUS_SETTLE_MS)
      if (focusSettleMs > 0) {
        await delay(focusSettleMs, undefined, { signal: opSignal })
      }
      if (action.clear !== false) {
        const selectAllKey = this.options.driver.platform === 'darwin' ? 'cmd' : 'ctrl'
        await this.options.driver.performAction({ action: 'hotkey', keys: [selectAllKey, 'a'] }, opSignal)
        await this.options.driver.performAction({ action: 'press_key', key: 'Backspace' }, opSignal)
      }
      await this.options.driver.performAction({ action: 'type_text', text: action.text }, opSignal)
      if (action.submit === true) {
        await this.options.driver.performAction({ action: 'press_key', key: 'Enter' }, opSignal)
      }
      return
    }
    const nativeAction = this.scaleActionToNative(action)
    this.trackCursor(nativeAction)
    await this.options.driver.performAction(nativeAction, opSignal)
  }

  private async stopSession(reason?: Error, options?: { preserveApps?: boolean }): Promise<void> {
    this.sessionGeneration++
    const turnAbort = this.activeTurnAbort
    this.activeTurnAbort = null
    this.activeTaskId = null
    this.handoffReason = null
    this.authPrompt = null
    this.awaitingSystemElevation = false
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
    this.lastFrameStale = false
    this.lastNativeUiSnapshot = null
    this.activeCoordWidth = this.width
    this.activeCoordHeight = this.height
    this.stopDriverStream()
    const streamServer = this.streamServer
    this.streamServer = null
    if (streamServer) {
      try { await streamServer.close() } catch { /* ignore */ }
    }
    try {
      await this.options.driver.stop({ preserveApps: options?.preserveApps !== false })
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
      onIngestClosed: () => {
        if (!this.driverStreamActive) return
        this.driverStreamActive = false
        if (this.connected && this.streamServer === server && server.clientCount > 0) {
          setTimeout(() => {
            if (this.connected && this.streamServer === server && server.clientCount > 0 && !this.driverStreamActive) {
              this.startDriverStream()
            }
          }, 300)
        }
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
    if (event.action === 'click_element' || event.action === 'fill_element') {
      throw new Error('人工手动操作请直接在虚拟桌面画面中点击或输入。')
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
    if (action.action === 'click_element' || action.action === 'fill_element') {
      if (!action.elementId?.trim() && !action.name?.trim()) {
        throw new Error('控件定位操作必须提供 elementId 或 name。')
      }
      return
    }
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
