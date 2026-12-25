import type {
  VirtualDesktopAction,
  VirtualDesktopBackendMode,
  VirtualDesktopCommand,
  VirtualDesktopCommandResponse,
  VirtualDesktopConfig,
  VirtualDesktopDiagnostics,
  VirtualDesktopFrame,
  VirtualDesktopPlatform,
  VirtualDesktopState,
} from '../../src/shared/virtual-desktop'

export class VirtualDesktopStopped extends Error {
  constructor(message = '虚拟桌面操控已停止。') {
    super(message)
    this.name = 'VirtualDesktopStopped'
  }
}

export class VirtualDesktopBlockedError extends Error {
  constructor(readonly blockedApp: string) {
    super(`应用「${blockedApp}」位于虚拟桌面禁止操作名单中，已阻止启动。`)
    this.name = 'VirtualDesktopBlockedError'
  }
}

export class VirtualDesktopBusyError extends Error {
  constructor(readonly activeTaskId: string) {
    super('当前虚拟桌面正被其他任务使用，请等待该任务完成后重试，或先暂停该任务的虚拟桌面操作。')
    this.name = 'VirtualDesktopBusyError'
  }
}

export class VirtualDesktopCredentialRequiredError extends Error {
  readonly accountName: string
  readonly isMicrosoftAccount: boolean
  constructor(message: string, options?: { accountName?: string; isMicrosoftAccount?: boolean }) {
    super(message)
    this.name = 'VirtualDesktopCredentialRequiredError'
    this.accountName = options?.accountName ?? ''
    this.isMicrosoftAccount = options?.isMicrosoftAccount === true
  }
}

export interface VirtualDesktopDriverStartOptions {
  width: number
  height: number
  mode: VirtualDesktopBackendMode
  vncPort?: number
  vncUsername?: string
  useSshTunnel?: boolean
  credential?: string
  blockedApps: readonly string[]
}

export interface VirtualDesktopCaptureOptions {
  quality?: number
  knownHash?: string
}

export type VirtualDesktopCapturedFrame =
  | (Omit<VirtualDesktopFrame, 'sequence'> & { unchanged?: false })
  | { unchanged: true; hash?: string }

export interface VirtualDesktopBinaryFrame {
  width: number
  height: number
  mimeType: 'image/jpeg' | 'image/png'
  data: Buffer
  capturedAt: number
}

export interface VirtualDesktopStreamStartOptions {
  fps: number
  quality: number
  ingestPort?: number
  ingestToken?: string
  onFrame: (frame: VirtualDesktopBinaryFrame) => void
}

export interface VirtualDesktopDriver {
  readonly platform: VirtualDesktopPlatform
  probe(config: VirtualDesktopConfig): Promise<VirtualDesktopDiagnostics>
  start(options: VirtualDesktopDriverStartOptions, signal?: AbortSignal): Promise<{ width: number; height: number; transport: string }>
  captureFrame(signal?: AbortSignal, options?: VirtualDesktopCaptureOptions): Promise<VirtualDesktopCapturedFrame>
  performAction(action: VirtualDesktopAction, signal?: AbortSignal): Promise<void>
  /** Non-blocking low-latency input dispatch for human takeover (bypasses screenshot serialization). */
  sendFastInput?(action: VirtualDesktopAction): Promise<void> | void
  /** Starts continuous binary frame pushing for interactive preview. */
  startFrameStream?(options: VirtualDesktopStreamStartOptions): void
  stopFrameStream?(): void
  stop(): Promise<void>
  enableWindowsChildSessions?(): Promise<VirtualDesktopDiagnostics>
  openSystemSettings?(target: 'screen-recording' | 'accessibility' | 'screen-sharing'): Promise<void>
}

export interface StoredVirtualDesktopSettings {
  config: VirtualDesktopConfig
  hasSavedCredential: boolean
}

export interface VirtualDesktopSettingsPort {
  read(): Promise<StoredVirtualDesktopSettings>
  writeConfig(config: VirtualDesktopConfig): Promise<void>
  readCredential(): Promise<string | undefined>
  writeCredential(secret: string): Promise<void>
  clearCredential(): Promise<void>
}

export interface VirtualDesktopAgent {
  readonly width: number
  readonly height: number
  screenshot(signal?: AbortSignal): Promise<{ frame: VirtualDesktopFrame; state: VirtualDesktopState }>
  act(action: VirtualDesktopAction, signal?: AbortSignal): Promise<{ frame: VirtualDesktopFrame; state: VirtualDesktopState }>
  requestHandoff(reason: string, signal?: AbortSignal): Promise<{ resumed: boolean; frame?: VirtualDesktopFrame; note: string }>
}

export interface VirtualDesktopRuntimePort {
  getState(): Promise<VirtualDesktopState>
  command(input: VirtualDesktopCommand): Promise<VirtualDesktopCommandResponse>
  acquireAgent(taskId: string, signal: AbortSignal): Promise<VirtualDesktopAgent | undefined>
  releaseTask(taskId: string): Promise<void>
  stopAll(reason?: Error): Promise<void>
}
