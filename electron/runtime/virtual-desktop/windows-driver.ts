import { randomBytes, randomUUID } from 'node:crypto'
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { logger } from '../../common/logger'
import { describeError } from '../../common/redact'
import {
  defaultVirtualDesktopConfig,
  type VirtualDesktopAction,
  type VirtualDesktopConfig,
  type VirtualDesktopDiagnostics,
  type VirtualDesktopUiElement,
  type VirtualDesktopUiSnapshot,
} from '../../../src/shared/virtual-desktop'
import {
  VirtualDesktopChildSessionsDisabledError,
  VirtualDesktopCredentialRequiredError,
  type VirtualDesktopCaptureOptions,
  type VirtualDesktopCapturedFrame,
  type VirtualDesktopDriver,
  type VirtualDesktopDriverStartOptions,
  type VirtualDesktopStreamStartOptions,
} from '../../domain/virtual-desktop'

const execFileAsync = promisify(execFile)
const log = logger.child('virtual-desktop-windows')

// Paths are passed solely through environment variables, never interpolated into PowerShell source.
const WINDOWS_VERIFY_ELEVATION_SIGNATURES_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$hostSig = Get-AuthenticodeSignature -LiteralPath $env:CSEP_HOST_EXE
$helperSig = Get-AuthenticodeSignature -LiteralPath $env:CSEP_VD_BIN
[ordered]@{
  hostValid = ($hostSig.Status -eq [System.Management.Automation.SignatureStatus]::Valid)
  hostThumbprint = if ($null -ne $hostSig.SignerCertificate) { $hostSig.SignerCertificate.Thumbprint } else { '' }
  helperValid = ($helperSig.Status -eq [System.Management.Automation.SignatureStatus]::Valid)
  helperThumbprint = if ($null -ne $helperSig.SignerCertificate) { $helperSig.SignerCertificate.Thumbprint } else { '' }
} | ConvertTo-Json -Compress
`

const WINDOWS_ELEVATE_CHILD_SESSIONS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($env:CSEP_VD_BIN)) { throw 'Missing CSEP_VD_BIN' }
Start-Process -FilePath $env:CSEP_VD_BIN -ArgumentList '--enable-child-sessions' -Verb RunAs -Wait -WindowStyle Hidden
`

export type WindowsExecRunner = (
  file: string,
  args: readonly string[],
  options: { windowsHide?: boolean; timeout?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>

function cleanPowerShellEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'),
  )
  return { ...base, ...extra }
}

function isContainedInDir(baseDir: string, targetFile: string): boolean {
  try {
    const meta = lstatSync(targetFile)
    if (!meta.isFile() || meta.isSymbolicLink()) return false
    const realBase = realpathSync(baseDir)
    const realTarget = realpathSync(targetFile)
    const diff = relative(realBase, realTarget)
    return diff !== '' && diff !== '..' && !diff.startsWith(`..${sep}`) && !isAbsolute(diff)
  } catch {
    return false
  }
}

interface PendingRpc {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

export interface WindowsVirtualDesktopDriverOptions {
  appPath: string
  resourcesPath: string
  userDataDir: string
  isPackaged: boolean
  hostExecPath?: string
  execRunner?: WindowsExecRunner
}

export class WindowsVirtualDesktopDriver implements VirtualDesktopDriver {
  readonly platform = 'win32' as const
  private hostProc: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<string, PendingRpc>()
  private dimensions = { width: 1280, height: 800 }
  private blockedApps: string[] = []
  private buildPromise: Promise<string> | null = null

  constructor(private readonly options: WindowsVirtualDesktopDriverOptions) {}

  private packagedBinaryPath(): string {
    return join(this.options.resourcesPath, 'virtual-desktop', 'Computer-Use.exe')
  }

  private packagedWorkerBinaryPath(): string {
    return join(this.options.resourcesPath, 'virtual-desktop', 'Computer-Use-worker.exe')
  }

  private devBinaryDir(): string {
    return join(this.options.userDataDir, 'virtual-desktop-bin')
  }

  private devBinaryPath(): string {
    return join(this.devBinaryDir(), 'Computer-Use.exe')
  }

  private devWorkerBinaryPath(): string {
    return join(this.devBinaryDir(), 'Computer-Use-worker.exe')
  }

  private isDevBinaryStale(): boolean {
    const hostBin = this.devBinaryPath()
    const workerBin = this.devWorkerBinaryPath()
    if (!existsSync(hostBin) || !existsSync(workerBin)) return true
    try {
      const oldestBin = Math.min(statSync(hostBin).mtimeMs, statSync(workerBin).mtimeMs)
      const srcDir = join(this.options.appPath, 'native', 'windows-virtual-desktop')
      for (const file of ['Program.cs', 'InSessionWorker.cs', 'ChildSessionHost.cs']) {
        const srcPath = join(srcDir, file)
        if (existsSync(srcPath) && statSync(srcPath).mtimeMs > oldestBin) return true
      }
      return false
    } catch {
      return true
    }
  }

  private async ensureBinary(): Promise<string> {
    if (this.options.isPackaged) {
      const packaged = this.packagedBinaryPath()
      const packagedWorker = this.packagedWorkerBinaryPath()
      if (!existsSync(packaged) || !existsSync(packagedWorker)) {
        throw new Error('当前安装包未包含完整的 Windows 虚拟桌面组件。')
      }
      return packaged
    }
    const devBin = this.devBinaryPath()
    if (!this.isDevBinaryStale()) return devBin
    if (!this.buildPromise) {
      this.buildPromise = this.compileDevBinary().finally(() => {
        this.buildPromise = null
      })
    }
    return this.buildPromise
  }

  private async compileDevBinary(): Promise<string> {
    const script = join(this.options.appPath, 'scripts', 'build-windows-virtual-desktop.ps1')
    if (!existsSync(script)) {
      throw new Error('找不到 Windows 虚拟桌面编译脚本。')
    }
    const outDir = this.devBinaryDir()
    await mkdir(outDir, { recursive: true })
    const systemRoot = process.env.SystemRoot || 'C:\\Windows'
    const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    await execFileAsync(powershell, [
      '-NoProfile', '-NonInteractive', '-File', script, '-OutputDirectory', outDir,
    ], { windowsHide: true, timeout: 60_000 })
    const bin = this.devBinaryPath()
    if (!existsSync(bin)) {
      throw new Error('Windows 虚拟桌面辅助程序编译完成但未找到输出文件。')
    }
    return bin
  }

  async probe(_config: VirtualDesktopConfig): Promise<VirtualDesktopDiagnostics> {
    try {
      const bin = await this.ensureBinary()
      const { stdout } = await this.runExec(bin, ['--probe'], { windowsHide: true, timeout: 10_000 })
      const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>
      return {
        ready: parsed.ready === true,
        summary: typeof parsed.summary === 'string' ? parsed.summary : '已完成本机 Windows 环境检测。',
        childSessionsEnabled: parsed.childSessionsEnabled === true,
        activeChildSessionId: typeof parsed.activeChildSessionId === 'number' ? parsed.activeChildSessionId : null,
        rdpControlAvailable: parsed.rdpControlAvailable === true,
        helperCompiled: true,
        ...(typeof parsed.accountName === 'string' && parsed.accountName ? { accountName: parsed.accountName } : {}),
        ...(typeof parsed.isMicrosoftAccount === 'boolean' ? { isMicrosoftAccount: parsed.isMicrosoftAccount } : {}),
      }
    } catch (error) {
      log.warn('windows virtual desktop probe failed', { cause: describeError(error) })
      return {
        ready: false,
        summary: error instanceof Error ? error.message : '无法检测 Windows 虚拟桌面环境。',
        helperCompiled: false,
      }
    }
  }

  private runExec(
    file: string,
    args: readonly string[],
    options: { windowsHide?: boolean; timeout?: number; env?: NodeJS.ProcessEnv },
  ): Promise<{ stdout: string; stderr: string }> {
    if (this.options.execRunner) {
      return this.options.execRunner(file, args, options)
    }
    return execFileAsync(file, [...args], { ...options, encoding: 'utf8' })
  }

  private async verifyPackagedElevationTarget(powershell: string, bin: string): Promise<void> {
    if (!this.options.isPackaged) return
    const expectedDir = join(this.options.resourcesPath, 'virtual-desktop')
    if (!isContainedInDir(expectedDir, bin)) {
      throw new Error('Windows 虚拟桌面组件路径异常，已阻止管理员提权操作，请重新安装官方客户端。')
    }
    const hostExe = this.options.hostExecPath || process.execPath
    const { stdout } = await this.runExec(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_VERIFY_ELEVATION_SIGNATURES_SCRIPT],
      {
        windowsHide: true,
        timeout: 20_000,
        env: cleanPowerShellEnv({ CSEP_HOST_EXE: hostExe, CSEP_VD_BIN: bin }),
      },
    )
    let parsed: { hostValid?: boolean; hostThumbprint?: string; helperValid?: boolean; helperThumbprint?: string }
    try {
      parsed = JSON.parse(stdout.replace(/^\uFEFF/u, '').trim()) as typeof parsed
    } catch {
      throw new Error('无法校验 Windows 虚拟桌面组件数字签名，已阻止管理员提权操作。')
    }
    if (parsed.hostValid && parsed.hostThumbprint) {
      const sameThumbprint =
        typeof parsed.helperThumbprint === 'string' &&
        parsed.helperThumbprint.length > 0 &&
        parsed.helperThumbprint.toUpperCase() === parsed.hostThumbprint.toUpperCase()
      if (!parsed.helperValid || !sameThumbprint) {
        throw new Error('Windows 虚拟桌面组件数字签名校验未通过，已阻止管理员提权操作，请重新安装官方客户端。')
      }
    }
  }

  async enableWindowsChildSessions(): Promise<VirtualDesktopDiagnostics> {
    const bin = await this.ensureBinary()
    const systemRoot = process.env.SystemRoot || 'C:\\Windows'
    const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    await this.verifyPackagedElevationTarget(powershell, bin)
    try {
      await this.runExec(
        powershell,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_ELEVATE_CHILD_SESSIONS_SCRIPT],
        {
          windowsHide: true,
          timeout: 60_000,
          env: cleanPowerShellEnv({ CSEP_VD_BIN: bin }),
        },
      )
    } catch (error) {
      log.warn('elevated child session enable cancelled or failed', { cause: describeError(error) })
    }
    return this.probe({
      ...defaultVirtualDesktopConfig(),
      enabled: true,
    })
  }

  async start(options: VirtualDesktopDriverStartOptions, signal?: AbortSignal): Promise<{ width: number; height: number; transport: string }> {
    await this.stop()
    const bin = await this.ensureBinary()
    const pipeName = `csep-vdesktop-${randomBytes(8).toString('hex')}`
    const token = randomBytes(16).toString('hex')
    const proc = spawn(bin, [
      '--host',
      '--width', String(options.width),
      '--height', String(options.height),
      '--pipe', pipeName,
      '--token', token,
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    this.hostProc = proc
    this.dimensions = { width: options.width, height: options.height }
    this.blockedApps = [...options.blockedApps]

    const rl = createInterface({ input: proc.stdout })
    let settled = false

    const readyInfo = await new Promise<{ width: number; height: number; transport: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        void this.stop()
        reject(new Error('启动 Windows 本地虚拟桌面超时，请重试。'))
      }, 36_000)

      const onAbort = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void this.stop()
        reject(new Error('已取消启动本地虚拟桌面。'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      rl.on('line', line => {
        let msg: Record<string, unknown>
        try { msg = JSON.parse(line) as Record<string, unknown> } catch { return }

        if (!settled && msg.type === 'ready') {
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          if (msg.workerConnected === false) {
            const detail = typeof msg.workerError === 'string' && msg.workerError ? `（${msg.workerError}）` : ''
            log.warn('windows virtual desktop ready without worker', {
              sessionId: msg.sessionId,
              workerError: msg.workerError,
            })
            void this.stop()
            reject(new Error(`虚拟桌面子会话内部画面采集进程未能启动${detail}，请重试。`))
            return
          }
          const width = typeof msg.width === 'number' ? msg.width : options.width
          const height = typeof msg.height === 'number' ? msg.height : options.height
          const transport = typeof msg.transport === 'string' ? msg.transport : 'in-session-pipe'
          log.info('windows virtual desktop host ready', {
            sessionId: msg.sessionId,
            transport,
            inputPipeConnected: msg.inputPipeConnected === true,
          })
          this.dimensions = { width, height }
          resolve({ width, height, transport })
          return
        }

        if (msg.type === 'error' || msg.type === 'disconnected') {
          const errMsg = typeof msg.message === 'string' ? msg.message : '本地虚拟桌面连接已中断。'
          const err = msg.code === 'CREDENTIAL_REQUIRED'
            ? new VirtualDesktopCredentialRequiredError(errMsg, {
                accountName: typeof msg.accountName === 'string' ? msg.accountName : '',
                isMicrosoftAccount: msg.isMicrosoftAccount === true,
              })
            : msg.code === 'CHILD_SESSIONS_DISABLED'
              ? new VirtualDesktopChildSessionsDisabledError(errMsg)
              : new Error(errMsg)
          if (!settled) {
            settled = true
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            reject(err)
          } else {
            this.rejectAll(err)
          }
          return
        }

        if (typeof msg.id === 'string') {
          const waiter = this.pending.get(msg.id)
          if (!waiter) return
          this.pending.delete(msg.id)
          clearTimeout(waiter.timer)
          if (msg.ok === true) waiter.resolve(msg.data)
          else waiter.reject(new Error(typeof msg.error === 'string' ? msg.error : '虚拟桌面操作失败。'))
        }
      })

      proc.once('exit', code => {
        rl.close()
        const err = new Error(`本地虚拟桌面进程已退出（${code ?? 'signal'}）。`)
        if (!settled) {
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        }
        this.rejectAll(err)
        if (this.hostProc === proc) this.hostProc = null
      })

      // Pass optional local credential strictly over stdin JSON, never in argv/env.
      // Leave username empty when unconfigured so ChildSessionHost auto-detects MicrosoftAccount / local SAM identity.
      proc.stdin.write(`${JSON.stringify({
        cmd: 'init',
        username: options.vncUsername || '',
        password: options.credential ?? '',
        blockedApps: this.blockedApps,
      })}\n`)
    })

    return readyInfo
  }

  private rpc(payload: Record<string, unknown>, timeoutMs = 15_000, signal?: AbortSignal): Promise<unknown> {
    const proc = this.hostProc
    if (!proc || proc.killed || !proc.stdin.writable) {
      return Promise.reject(new Error('本地虚拟桌面尚未启动。'))
    }
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('虚拟桌面命令执行超时。'))
      }, timeoutMs)

      const onAbort = () => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        reject(new Error('虚拟桌面命令已取消。'))
      }
      if (signal) {
        if (signal.aborted) { clearTimeout(timer); reject(new Error('虚拟桌面命令已取消。')); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      this.pending.set(id, {
        resolve: val => { signal?.removeEventListener('abort', onAbort); resolve(val) },
        reject: err => { signal?.removeEventListener('abort', onAbort); reject(err) },
        timer,
      })
      proc.stdin.write(`${JSON.stringify({ ...payload, id })}\n`)
    })
  }

  async captureFrame(signal?: AbortSignal, options?: VirtualDesktopCaptureOptions): Promise<VirtualDesktopCapturedFrame> {
    const targetW = options?.targetWidth ?? this.dimensions.width
    const targetH = options?.targetHeight ?? this.dimensions.height
    const raw = await this.rpc({
      cmd: 'screenshot',
      width: targetW,
      height: targetH,
      ...(typeof options?.quality === 'number' ? { quality: options.quality } : {}),
      ...(options?.knownHash ? { knownHash: options.knownHash } : {}),
      ...(options?.crop ? { crop: options.crop } : {}),
    }, 10_000, signal) as Record<string, unknown>
    if (raw?.unchanged === true) {
      return {
        unchanged: true,
        ...(typeof raw.hash === 'string' ? { hash: raw.hash } : {}),
      }
    }
    return {
      width: typeof raw?.width === 'number' ? raw.width : targetW,
      height: typeof raw?.height === 'number' ? raw.height : targetH,
      mimeType: raw?.mimeType === 'image/png' ? 'image/png' : 'image/jpeg',
      data: typeof raw?.data === 'string' ? raw.data : '',
      capturedAt: typeof raw?.capturedAt === 'number' ? raw.capturedAt : Date.now(),
      ...(typeof raw?.hash === 'string' ? { hash: raw.hash } : {}),
    }
  }

  async inspectUiElements(signal?: AbortSignal): Promise<VirtualDesktopUiSnapshot | null> {
    try {
      const raw = await this.rpc({ cmd: 'ui_tree' }, 2500, signal) as Record<string, unknown>
      if (!raw || !Array.isArray(raw.elements)) return null
      const elements: VirtualDesktopUiElement[] = []
      for (const item of raw.elements) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const role = typeof rec.role === 'string' ? rec.role.trim() : ''
        const name = typeof rec.name === 'string' ? rec.name.trim() : ''
        const x = typeof rec.x === 'number' ? Math.round(rec.x) : -1
        const y = typeof rec.y === 'number' ? Math.round(rec.y) : -1
        const width = typeof rec.width === 'number' ? Math.max(1, Math.round(rec.width)) : 0
        const height = typeof rec.height === 'number' ? Math.max(1, Math.round(rec.height)) : 0
        if (!role || x < 0 || y < 0 || width <= 0 || height <= 0) continue
        elements.push({
          id: `e${elements.length + 1}`,
          role,
          name,
          x,
          y,
          width,
          height,
          ...(typeof rec.value === 'string' && rec.value ? { value: rec.value } : {}),
          ...(typeof rec.enabled === 'boolean' ? { enabled: rec.enabled } : {}),
        })
      }
      return {
        ...(typeof raw.windowTitle === 'string' && raw.windowTitle ? { windowTitle: raw.windowTitle } : {}),
        ...(typeof raw.processName === 'string' && raw.processName ? { processName: raw.processName } : {}),
        elements,
        ...(raw.truncated === true ? { truncated: true } : {}),
      }
    } catch {
      return null
    }
  }

  async performAction(action: VirtualDesktopAction, signal?: AbortSignal): Promise<void> {
    await this.rpc({
      cmd: 'action',
      action,
      ...(action.action === 'launch_app' ? { blockedApps: this.blockedApps } : {}),
    }, 15_000, signal)
  }

  sendFastInput(action: VirtualDesktopAction): void {
    const proc = this.hostProc
    if (!proc || proc.killed || !proc.stdin.writable) return
    proc.stdin.write(`${JSON.stringify({ cmd: 'fast_input', action })}\n`)
  }

  startFrameStream(options: VirtualDesktopStreamStartOptions): void {
    const proc = this.hostProc
    if (!proc || proc.killed || !proc.stdin.writable) return
    if (!options.ingestPort || !options.ingestToken) return
    proc.stdin.write(`${JSON.stringify({
      cmd: 'stream_start',
      port: options.ingestPort,
      token: options.ingestToken,
      fps: options.fps,
      quality: options.quality,
      width: this.dimensions.width,
      height: this.dimensions.height,
    })}\n`)
  }

  stopFrameStream(): void {
    const proc = this.hostProc
    if (!proc || proc.killed || !proc.stdin.writable) return
    proc.stdin.write(`${JSON.stringify({ cmd: 'stream_stop' })}\n`)
  }

  async stop(options?: { preserveApps?: boolean }): Promise<void> {
    const proc = this.hostProc
    this.hostProc = null
    this.rejectAll(new Error('本地虚拟桌面已断开。'))
    if (!proc) return
    const preserveApps = options?.preserveApps !== false
    try {
      if (proc.stdin.writable) {
        proc.stdin.write(`${JSON.stringify({ id: 'shutdown', cmd: 'shutdown', preserveApps })}\n`)
      }
    } catch { /* ignore */ }
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        try { proc.kill() } catch { /* ignore */ }
        resolve()
      }, 4000)
      proc.once('exit', () => { clearTimeout(timer); resolve() })
    })
  }

  private rejectAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }
}
