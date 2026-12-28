import { randomUUID } from 'node:crypto'
import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { logger } from '../../common/logger'
import { describeError } from '../../common/redact'
import type {
  VirtualDesktopAction,
  VirtualDesktopConfig,
  VirtualDesktopCropRect,
  VirtualDesktopDiagnostics,
  VirtualDesktopUiElement,
  VirtualDesktopUiSnapshot,
} from '../../../src/shared/virtual-desktop'
import {
  VirtualDesktopCredentialRequiredError,
  type VirtualDesktopCaptureOptions,
  type VirtualDesktopCapturedFrame,
  type VirtualDesktopDriver,
  type VirtualDesktopDriverStartOptions,
  type VirtualDesktopStreamStartOptions,
} from '../../domain/virtual-desktop'
import { RfbClient } from './rfb-client'

const execFileAsync = promisify(execFile)
const log = logger.child('virtual-desktop-macos')

interface PendingRpc {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

export interface MacVirtualDesktopDriverOptions {
  appPath: string
  resourcesPath: string
  userDataDir: string
  isPackaged: boolean
  encodeRgbaToJpeg: (
    rgba: Buffer,
    srcWidth: number,
    srcHeight: number,
    targetWidth: number,
    targetHeight: number,
    options?: { quality?: number; crop?: VirtualDesktopCropRect },
  ) => Promise<Buffer>
  openExternalUrl?: (url: string) => Promise<void>
}

async function isLocalTcpPortReachable(port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error('无法分配本地环回端口。'))))
    })
  })
}

export class MacVirtualDesktopDriver implements VirtualDesktopDriver {
  readonly platform = 'darwin' as const
  private activeMode: 'macos-vnc' | 'macos-virtual-display' | null = null
  private rfb: RfbClient | null = null
  private sshTunnel: ChildProcess | null = null
  private swiftHost: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<string, PendingRpc>()
  private dimensions = { width: 1280, height: 800 }
  private blockedApps: string[] = []
  private buildPromise: Promise<string> | null = null
  private streamGeneration = 0

  constructor(private readonly options: MacVirtualDesktopDriverOptions) {}

  private swiftBinaryPath(): string {
    return this.options.isPackaged
      ? join(this.options.resourcesPath, 'virtual-desktop', 'csep-virtual-desktop-mac')
      : join(this.options.userDataDir, 'virtual-desktop-bin', 'csep-virtual-desktop-mac')
  }

  private isSwiftBinaryStale(bin: string): boolean {
    if (!existsSync(bin)) return true
    if (this.options.isPackaged) return false
    try {
      const binMtime = statSync(bin).mtimeMs
      const srcPath = join(this.options.appPath, 'native', 'macos-virtual-desktop', 'VirtualDesktopHelper.swift')
      return existsSync(srcPath) && statSync(srcPath).mtimeMs > binMtime
    } catch {
      return true
    }
  }

  private async ensureSwiftBinary(): Promise<string> {
    const bin = this.swiftBinaryPath()
    if (!this.isSwiftBinaryStale(bin)) return bin
    if (this.options.isPackaged) {
      throw new Error('当前 macOS 安装包未包含虚拟显示器辅助组件。')
    }
    if (!this.buildPromise) {
      this.buildPromise = this.compileSwiftBinary().finally(() => {
        this.buildPromise = null
      })
    }
    return this.buildPromise
  }

  private async compileSwiftBinary(): Promise<string> {
    const script = join(this.options.appPath, 'scripts', 'build-macos-virtual-desktop.sh')
    if (!existsSync(script)) throw new Error('找不到 macOS 虚拟显示器编译脚本。')
    const outDir = join(this.options.userDataDir, 'virtual-desktop-bin')
    await mkdir(outDir, { recursive: true })
    await execFileAsync('/bin/bash', [script, outDir], { timeout: 90_000 })
    const bin = this.swiftBinaryPath()
    if (!existsSync(bin)) throw new Error('macOS 虚拟显示器辅助程序编译失败。')
    return bin
  }

  async probe(config: VirtualDesktopConfig): Promise<VirtualDesktopDiagnostics> {
    if (config.macosMode === 'macos-vnc') {
      const reachable = await isLocalTcpPortReachable(config.vncPort)
      return {
        ready: reachable,
        transport: 'macos-vnc',
        screenSharingReachable: reachable,
        summary: reachable
          ? `检测到本机屏幕共享端口 127.0.0.1:${config.vncPort} 已开启，可直接通过本地 VNC 建立独立虚拟桌面连接。`
          : `未检测到本机 127.0.0.1:${config.vncPort} 屏幕共享服务。请在「系统设置 → 通用 → 共享」中开启「屏幕共享」并允许 VNC 密码连接。`,
      }
    }

    try {
      const bin = await this.ensureSwiftBinary()
      const { stdout } = await execFileAsync(bin, ['--probe'], { timeout: 10_000 })
      const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>
      return {
        ready: parsed.ready === true,
        transport: 'macos-virtual-display',
        summary: typeof parsed.summary === 'string' ? parsed.summary : '已完成 macOS 虚拟显示器环境检测。',
        screenRecordingGranted: parsed.screenRecordingGranted === true,
        accessibilityGranted: parsed.accessibilityGranted === true,
        helperCompiled: true,
      }
    } catch (error) {
      log.warn('macos virtual display probe failed', { cause: describeError(error) })
      return {
        ready: false,
        transport: 'macos-virtual-display',
        helperCompiled: false,
        summary: error instanceof Error ? error.message : '无法检测 macOS 虚拟显示器环境。',
      }
    }
  }

  async openSystemSettings(target: 'screen-recording' | 'accessibility' | 'screen-sharing'): Promise<void> {
    const urls: Record<typeof target, string> = {
      'screen-recording': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      'screen-sharing': 'x-apple.systempreferences:com.apple.Sharing-Settings.extension',
    }
    if (this.options.openExternalUrl) {
      await this.options.openExternalUrl(urls[target])
    }
  }

  async start(options: VirtualDesktopDriverStartOptions, signal?: AbortSignal): Promise<{ width: number; height: number; transport: string }> {
    await this.stop()
    this.dimensions = { width: options.width, height: options.height }
    this.blockedApps = [...options.blockedApps]

    if (options.mode === 'macos-virtual-display') {
      return this.startVirtualDisplay(options, signal)
    }
    return this.startLocalVnc(options, signal)
  }

  private async startLocalVnc(options: VirtualDesktopDriverStartOptions, signal?: AbortSignal): Promise<{ width: number; height: number; transport: string }> {
    let connectPort = options.vncPort ?? 5900
    if (options.useSshTunnel) {
      const sshUser = options.vncUsername?.trim() ?? ''
      if (!sshUser) {
        throw new Error('开启本机 SSH 环回隧道需要填写 macOS 副账户用户名。')
      }
      if (!/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/u.test(sshUser)) {
        throw new Error('macOS 副账户用户名包含非法字符，仅支持字母、数字、下划线、点或连字符。')
      }
      const localPort = await allocateLoopbackPort()
      const tunnel = spawn('/usr/bin/ssh', [
        '-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'BatchMode=yes',
        '-L', `127.0.0.1:${localPort}:127.0.0.1:${connectPort}`,
        '--',
        `${sshUser}@127.0.0.1`,
      ], { stdio: ['ignore', 'ignore', 'pipe'] })
      this.sshTunnel = tunnel
      try {
        await new Promise<void>((resolve, reject) => {
          let stderr = ''
          tunnel.stderr?.on('data', chunk => { stderr += chunk.toString('utf8') })
          const timer = setTimeout(async () => {
            if (await isLocalTcpPortReachable(localPort, 1000)) resolve()
            else reject(new Error(stderr.trim() || '本机 SSH 环回隧道未就绪，请检查远程登录与免密配置。'))
          }, 1200)
          tunnel.once('exit', code => {
            clearTimeout(timer)
            reject(new Error(stderr.trim() || `本机 SSH 隧道提前退出（${code ?? 'signal'}）。`))
          })
        })
      } catch (error) {
        if (this.sshTunnel === tunnel) this.sshTunnel = null
        try { tunnel.kill() } catch { /* ignore */ }
        throw error
      }
      connectPort = localPort
    }

    const rfb = new RfbClient()
    try {
      await rfb.connect({
        host: '127.0.0.1',
        port: connectPort,
        password: options.credential,
      }, signal)
    } catch (error) {
      const tunnel = this.sshTunnel
      this.sshTunnel = null
      if (tunnel) { try { tunnel.kill() } catch { /* ignore */ } }
      const msg = error instanceof Error ? error.message : '本机 VNC 密码验证失败。'
      if (/密码|认证|auth|password/iu.test(msg)) {
        throw new VirtualDesktopCredentialRequiredError(msg, {
          accountName: options.vncUsername || '本机屏幕共享 (VNC)',
          isMicrosoftAccount: false,
        })
      }
      throw error
    }
    this.rfb = rfb
    this.activeMode = 'macos-vnc'
    return { width: this.dimensions.width, height: this.dimensions.height, transport: 'macos-vnc' }
  }

  private async startVirtualDisplay(options: VirtualDesktopDriverStartOptions, signal?: AbortSignal): Promise<{ width: number; height: number; transport: string }> {
    const bin = await this.ensureSwiftBinary()
    const proc = spawn(bin, [
      '--width', String(options.width),
      '--height', String(options.height),
      '--host-pid', String(process.pid),
    ], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.swiftHost = proc
    this.activeMode = 'macos-virtual-display'

    const rl = createInterface({ input: proc.stdout })
    let settled = false

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        void this.stop()
        reject(new Error('启动 macOS 虚拟显示器超时。'))
      }, 20_000)

      const onAbort = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void this.stop()
        reject(new Error('已取消启动 macOS 虚拟显示器。'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      rl.on('line', line => {
        let msg: Record<string, unknown>
        try { msg = JSON.parse(line) as Record<string, unknown> } catch { return }

        if (!settled && msg.type === 'ready') {
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve({
            width: typeof msg.width === 'number' ? msg.width : options.width,
            height: typeof msg.height === 'number' ? msg.height : options.height,
            transport: 'macos-virtual-display',
          })
          return
        }
        if (msg.type === 'error') {
          const err = new Error(typeof msg.message === 'string' ? msg.message : 'macOS 虚拟显示器启动失败。')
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
          else waiter.reject(new Error(typeof msg.error === 'string' ? msg.error : '虚拟桌面命令执行失败。'))
        }
      })

      proc.once('exit', code => {
        rl.close()
        const err = new Error(`macOS 虚拟显示器进程已退出（${code ?? 'signal'}）。`)
        if (!settled) {
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        }
        this.rejectAll(err)
        if (this.swiftHost === proc) this.swiftHost = null
      })
    })
  }

  private swiftRpc(payload: Record<string, unknown>, timeoutMs = 12_000, signal?: AbortSignal): Promise<unknown> {
    const proc = this.swiftHost
    if (!proc || proc.killed || !proc.stdin.writable) {
      return Promise.reject(new Error('macOS 虚拟显示器尚未启动。'))
    }
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('macOS 虚拟显示器命令超时。'))
      }, timeoutMs)

      const onAbort = () => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        reject(new Error('macOS 虚拟显示器命令已取消。'))
      }
      if (signal) {
        if (signal.aborted) { clearTimeout(timer); reject(new Error('macOS 虚拟显示器命令已取消。')); return }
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
    const targetW = options?.crop ? options.crop.width : (options?.targetWidth ?? this.dimensions.width)
    const targetH = options?.crop ? options.crop.height : (options?.targetHeight ?? this.dimensions.height)
    if (this.activeMode === 'macos-vnc' && this.rfb) {
      const snapshot = await this.rfb.captureFramebuffer(false, signal)
      const jpeg = await this.options.encodeRgbaToJpeg(
        snapshot.rgba,
        snapshot.width,
        snapshot.height,
        targetW,
        targetH,
        {
          ...(typeof options?.quality === 'number' ? { quality: options.quality } : {}),
          ...(options?.crop ? { crop: options.crop } : {}),
        },
      )
      return {
        width: targetW,
        height: targetH,
        mimeType: 'image/jpeg',
        data: jpeg.toString('base64'),
        capturedAt: Date.now(),
      }
    }
    if (this.activeMode === 'macos-virtual-display') {
      const raw = await this.swiftRpc({
        cmd: 'screenshot',
        width: targetW,
        height: targetH,
        ...(typeof options?.quality === 'number' ? { quality: options.quality } : {}),
        ...(options?.crop ? { crop: options.crop } : {}),
      }, 10_000, signal) as Record<string, unknown>
      return {
        width: typeof raw?.width === 'number' ? raw.width : targetW,
        height: typeof raw?.height === 'number' ? raw.height : targetH,
        mimeType: 'image/jpeg',
        data: typeof raw?.data === 'string' ? raw.data : '',
        capturedAt: typeof raw?.capturedAt === 'number' ? raw.capturedAt : Date.now(),
      }
    }
    throw new Error('macOS 虚拟桌面尚未连接。')
  }

  async inspectUiElements(signal?: AbortSignal): Promise<VirtualDesktopUiSnapshot | null> {
    if (this.activeMode !== 'macos-virtual-display') return null
    try {
      const raw = await this.swiftRpc({ cmd: 'ui_tree' }, 2500, signal) as Record<string, unknown>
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
    if (this.activeMode === 'macos-vnc' && this.rfb) {
      await this.rfb.performAction(action, this.dimensions.width, this.dimensions.height)
      return
    }
    if (this.activeMode === 'macos-virtual-display') {
      await this.swiftRpc({
        cmd: 'action',
        action,
        ...(action.action === 'launch_app' ? { blockedApps: this.blockedApps } : {}),
      }, 15_000, signal)
      return
    }
    throw new Error('macOS 虚拟桌面尚未连接。')
  }

  sendFastInput(action: VirtualDesktopAction): Promise<void> | void {
    if (action.action === 'launch_app') return
    if (this.activeMode === 'macos-vnc' && this.rfb) {
      return this.rfb.performAction(action, this.dimensions.width, this.dimensions.height)
    }
    if (this.activeMode === 'macos-virtual-display') {
      return this.swiftRpc({ cmd: 'action', action }, 5_000).then(() => undefined, () => undefined)
    }
  }

  startFrameStream(options: VirtualDesktopStreamStartOptions): void {
    const gen = ++this.streamGeneration
    const intervalMs = Math.max(33, Math.round(1000 / Math.max(1, options.fps)))
    let firstFrame = true

    const pump = async () => {
      while (this.streamGeneration === gen) {
        const started = Date.now()
        try {
          if (this.activeMode === 'macos-vnc' && this.rfb) {
            const snapshot = await this.rfb.captureFramebuffer(!firstFrame)
            firstFrame = false
            if (this.streamGeneration !== gen) return
            const jpeg = await this.options.encodeRgbaToJpeg(
              snapshot.rgba,
              snapshot.width,
              snapshot.height,
              this.dimensions.width,
              this.dimensions.height,
            )
            if (this.streamGeneration !== gen) return
            options.onFrame({
              width: this.dimensions.width,
              height: this.dimensions.height,
              mimeType: 'image/jpeg',
              data: jpeg,
              capturedAt: Date.now(),
            })
          } else if (this.activeMode === 'macos-virtual-display') {
            const raw = await this.swiftRpc({ cmd: 'screenshot' }, 8_000) as Record<string, unknown>
            if (this.streamGeneration !== gen) return
            const data = typeof raw?.data === 'string' ? Buffer.from(raw.data, 'base64') : null
            if (data && data.length > 0) {
              options.onFrame({
                width: typeof raw?.width === 'number' ? raw.width : this.dimensions.width,
                height: typeof raw?.height === 'number' ? raw.height : this.dimensions.height,
                mimeType: 'image/jpeg',
                data,
                capturedAt: Date.now(),
              })
            }
          } else {
            return
          }
        } catch {
          if (this.streamGeneration !== gen) return
          await new Promise(resolve => setTimeout(resolve, 250))
          continue
        }
        const elapsed = Date.now() - started
        const waitMs = intervalMs - elapsed
        if (waitMs > 4) {
          await new Promise(resolve => setTimeout(resolve, waitMs))
        }
      }
    }
    void pump()
  }

  stopFrameStream(): void {
    this.streamGeneration++
  }

  async stop(): Promise<void> {
    this.stopFrameStream()
    this.activeMode = null
    this.rejectAll(new Error('macOS 虚拟桌面已断开。'))
    const rfb = this.rfb
    this.rfb = null
    if (rfb) await rfb.close()
    const tunnel = this.sshTunnel
    this.sshTunnel = null
    if (tunnel) { try { tunnel.kill() } catch { /* ignore */ } }
    const proc = this.swiftHost
    this.swiftHost = null
    if (proc) {
      try {
        if (proc.stdin.writable) proc.stdin.write(`${JSON.stringify({ id: 'shutdown', cmd: 'shutdown' })}\n`)
      } catch { /* ignore */ }
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { try { proc.kill() } catch { /* ignore */ } resolve() }, 3000)
        proc.once('exit', () => { clearTimeout(timer); resolve() })
      })
    }
  }

  private rejectAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }
}
