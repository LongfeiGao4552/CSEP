import { createConnection, type Socket } from 'node:net'
import type { VirtualDesktopAction } from '../../../src/shared/virtual-desktop'

/**
 * Pure TypeScript RFC 6143 (RFB 3.8) local VNC client for macOS Screen Sharing
 * (secondary user isolated session on 127.0.0.1).
 *
 * Includes a self-contained single-block DES implementation (RFC 6143 §7.2.2
 * bit-reversed key schedule) so VNC Auth works on modern Node/Electron builds
 * where OpenSSL legacy DES-ECB is disabled.
 */

// Standard FIPS 46-3 DES tables for RFB VNC Auth (2× 8-byte ECB blocks).
const IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4,
  62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3,
  61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
]
const FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31,
  38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29,
  36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27,
  34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
]
const PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18,
  10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22,
  14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
]
const PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10,
  23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2,
  41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48,
  44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
]
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1]
const E = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9,
  8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17,
  16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25,
  24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
]
const P = [
  16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10,
  2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25,
]
const SBOX: readonly (readonly number[])[] = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
]

function reverseByteBits(byte: number): number {
  let result = 0
  for (let i = 0; i < 8; i++) {
    result = (result << 1) | ((byte >> i) & 1)
  }
  return result
}

function permuteBits(src: Uint8Array, table: readonly number[]): Uint8Array {
  const out = new Uint8Array(table.length)
  for (let i = 0; i < table.length; i++) {
    out[i] = src[table[i] - 1]
  }
  return out
}

function bytesToBits(bytes: Uint8Array): Uint8Array {
  const bits = new Uint8Array(bytes.length * 8)
  for (let i = 0; i < bytes.length; i++) {
    for (let b = 0; b < 8; b++) {
      bits[i * 8 + b] = (bytes[i] >> (7 - b)) & 1
    }
  }
  return bits
}

function bitsToBytes(bits: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(bits.length / 8)
  for (let i = 0; i < bytes.length; i++) {
    let val = 0
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i * 8 + b]
    bytes[i] = val
  }
  return bytes
}

function leftRotate28(half: Uint8Array, amount: number): Uint8Array {
  const out = new Uint8Array(28)
  for (let i = 0; i < 28; i++) out[i] = half[(i + amount) % 28]
  return out
}

function desSubkeys(key8: Uint8Array): Uint8Array[] {
  const keyBits = bytesToBits(key8)
  const k56 = permuteBits(keyBits, PC1)
  let c: Uint8Array = k56.slice(0, 28)
  let d: Uint8Array = k56.slice(28, 56)
  const subkeys: Uint8Array[] = []
  for (let round = 0; round < 16; round++) {
    c = leftRotate28(c, SHIFTS[round])
    d = leftRotate28(d, SHIFTS[round])
    const cd = new Uint8Array(56)
    cd.set(c, 0)
    cd.set(d, 28)
    subkeys.push(permuteBits(cd, PC2))
  }
  return subkeys
}

function desEncryptBlock(block8: Uint8Array, subkeys: readonly Uint8Array[]): Uint8Array {
  const bits = permuteBits(bytesToBits(block8), IP)
  let left: Uint8Array = bits.slice(0, 32)
  let right: Uint8Array = bits.slice(32, 64)
  for (let round = 0; round < 16; round++) {
    const expanded = permuteBits(right, E)
    const key = subkeys[round]
    const sOut = new Uint8Array(32)
    for (let box = 0; box < 8; box++) {
      const base = box * 6
      const b0 = expanded[base] ^ key[base]
      const b1 = expanded[base + 1] ^ key[base + 1]
      const b2 = expanded[base + 2] ^ key[base + 2]
      const b3 = expanded[base + 3] ^ key[base + 3]
      const b4 = expanded[base + 4] ^ key[base + 4]
      const b5 = expanded[base + 5] ^ key[base + 5]
      const row = (b0 << 1) | b5
      const col = (b1 << 3) | (b2 << 2) | (b3 << 1) | b4
      const val = SBOX[box][row * 16 + col]
      sOut[box * 4] = (val >> 3) & 1
      sOut[box * 4 + 1] = (val >> 2) & 1
      sOut[box * 4 + 2] = (val >> 1) & 1
      sOut[box * 4 + 3] = val & 1
    }
    const f = permuteBits(sOut, P)
    const nextRight = new Uint8Array(32)
    for (let i = 0; i < 32; i++) nextRight[i] = left[i] ^ f[i]
    left = right
    right = nextRight
  }
  const combined = new Uint8Array(64)
  combined.set(right, 0)
  combined.set(left, 32)
  return bitsToBytes(permuteBits(combined, FP))
}

/** RFC 6143 §7.2.2 VNC Authentication challenge response (16-byte challenge -> 16-byte response). */
export function encryptVncChallenge(password: string, challenge: Buffer): Buffer {
  if (challenge.length !== 16) throw new Error('VNC challenge must be 16 bytes.')
  const key = new Uint8Array(8)
  const raw = Buffer.from(password, 'latin1')
  for (let i = 0; i < 8; i++) {
    key[i] = reverseByteBits(i < raw.length ? raw[i] : 0)
  }
  const subkeys = desSubkeys(key)
  const out = Buffer.alloc(16)
  out.set(desEncryptBlock(challenge.subarray(0, 8), subkeys), 0)
  out.set(desEncryptBlock(challenge.subarray(8, 16), subkeys), 8)
  return out
}

export function resolveX11Keysym(rawKey: string): number | null {
  const key = rawKey.trim()
  if (!key) return null
  if (key.length === 1) {
    const cp = key.codePointAt(0)!
    if (cp >= 0x20 && cp <= 0x7e) return cp
    return 0x01000000 | cp
  }
  switch (key.toLowerCase()) {
    case 'backspace': return 0xff08
    case 'tab': return 0xff09
    case 'enter': case 'return': return 0xff0d
    case 'escape': case 'esc': return 0xff1b
    case 'home': return 0xff50
    case 'left': case 'arrowleft': return 0xff51
    case 'up': case 'arrowup': return 0xff52
    case 'right': case 'arrowright': return 0xff53
    case 'down': case 'arrowdown': return 0xff54
    case 'pageup': case 'page_up': return 0xff55
    case 'pagedown': case 'page_down': return 0xff56
    case 'end': return 0xff57
    case 'insert': return 0xff63
    case 'delete': case 'del': return 0xffff
    case 'space': return 0x0020
    case 'shift': return 0xffe1
    case 'ctrl': case 'control': return 0xffe3
    case 'alt': case 'option': return 0xffe9
    case 'cmd': case 'command': case 'meta': case 'super': case 'win': return 0xffeb
    case 'f1': return 0xffbe
    case 'f2': return 0xffbf
    case 'f3': return 0xffc0
    case 'f4': return 0xffc1
    case 'f5': return 0xffc2
    case 'f6': return 0xffc3
    case 'f7': return 0xffc4
    case 'f8': return 0xffc5
    case 'f9': return 0xffc6
    case 'f10': return 0xffc7
    case 'f11': return 0xffc8
    case 'f12': return 0xffc9
    default: return null
  }
}

export interface RfbConnectOptions {
  host: string
  port: number
  password?: string
  timeoutMs?: number
}

export interface RfbFramebufferSnapshot {
  width: number
  height: number
  rgba: Buffer
}

class SocketByteReader {
  private chunks: Buffer[] = []
  private buffered = 0
  private waiters: Array<{ need: number; resolve: (buf: Buffer) => void; reject: (err: Error) => void }> = []
  private failure: Error | null = null

  constructor(socket: Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.chunks.push(chunk)
      this.buffered += chunk.length
      this.drain()
    })
    socket.on('error', (error: Error) => this.fail(error))
    socket.on('close', () => this.fail(new Error('本地 VNC 连接已关闭。')))
  }

  readExact(length: number, signal?: AbortSignal): Promise<Buffer> {
    if (length === 0) return Promise.resolve(Buffer.alloc(0))
    if (this.buffered >= length) return Promise.resolve(this.consume(length))
    if (this.failure) return Promise.reject(this.failure)
    return new Promise<Buffer>((resolve, reject) => {
      const waiter = { need: length, resolve, reject }
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(new Error('本地 VNC 读取已取消。'))
      }
      if (signal) {
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
        waiter.resolve = buf => { signal.removeEventListener('abort', onAbort); resolve(buf) }
        waiter.reject = err => { signal.removeEventListener('abort', onAbort); reject(err) }
      }
      this.waiters.push(waiter)
    })
  }

  private consume(length: number): Buffer {
    const out = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length && this.chunks.length > 0) {
      const head = this.chunks[0]
      const take = Math.min(head.length, length - offset)
      head.copy(out, offset, 0, take)
      offset += take
      this.buffered -= take
      if (take === head.length) this.chunks.shift()
      else this.chunks[0] = head.subarray(take)
    }
    return out
  }

  private drain(): void {
    while (this.waiters.length > 0 && this.buffered >= this.waiters[0].need) {
      const next = this.waiters.shift()!
      next.resolve(this.consume(next.need))
    }
  }

  private fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(error)
    }
  }
}

const MAX_RFB_DIM = 8192
const MAX_RFB_RECT_BYTES = 32 * 1024 * 1024
const MAX_RFB_CUT_TEXT_BYTES = 1024 * 1024

export class RfbClient {
  private socket: Socket | null = null
  private reader: SocketByteReader | null = null
  private fbWidth = 0
  private fbHeight = 0
  private framebuffer: Buffer = Buffer.alloc(0)
  private connected = false
  private lastX = 0
  private lastY = 0
  private buttonMask = 0
  private pendingFrame: Promise<RfbFramebufferSnapshot> | null = null

  get width(): number { return this.fbWidth }
  get height(): number { return this.fbHeight }
  get isConnected(): boolean { return this.connected }

  async connect(options: RfbConnectOptions, signal?: AbortSignal): Promise<{ width: number; height: number }> {
    if (this.connected) return { width: this.fbWidth, height: this.fbHeight }
    const timeoutMs = options.timeoutMs ?? 12_000
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = createConnection({ host: options.host, port: options.port })
      const cleanup = () => {
        s.removeListener('connect', onConnect)
        s.removeListener('error', onError)
        combined.removeEventListener('abort', onAbort)
      }
      const onConnect = () => { cleanup(); resolve(s) }
      const onError = (err: Error) => { cleanup(); s.destroy(); reject(err) }
      const onAbort = () => { cleanup(); s.destroy(); reject(new Error('连接本地 VNC 超时或已取消。')) }
      s.once('connect', onConnect)
      s.once('error', onError)
      combined.addEventListener('abort', onAbort, { once: true })
    })

    socket.setNoDelay(true)
    this.socket = socket
    this.reader = new SocketByteReader(socket)

    try {
      // 1. ProtocolVersion handshake
      const serverVer = (await this.reader.readExact(12, combined)).toString('ascii')
      if (!serverVer.startsWith('RFB ')) {
        throw new Error('目标端口不是有效的 VNC / 屏幕共享服务。')
      }
      socket.write(Buffer.from('RFB 003.008\n', 'ascii'))

      // 2. Security negotiation
      const secCountBuf = await this.reader.readExact(1, combined)
      const secCount = secCountBuf[0]
      if (secCount === 0) {
        const reasonLen = (await this.reader.readExact(4, combined)).readUInt32BE(0)
        const reason = (await this.reader.readExact(Math.min(reasonLen, 512), combined)).toString('utf8')
        throw new Error(`本地 VNC 服务拒绝连接：${reason || '未知原因'}`)
      }
      const secTypes = [...(await this.reader.readExact(secCount, combined))]
      if (secTypes.includes(1) && !options.password) {
        socket.write(Buffer.from([1])) // SecurityType None
      } else if (secTypes.includes(2)) {
        if (!options.password) {
          throw new Error('macOS 屏幕共享需要 VNC 密码，请先在「设置 → 虚拟桌面操控」中填写并保存。')
        }
        socket.write(Buffer.from([2])) // SecurityType VNC Authentication
        const challenge = await this.reader.readExact(16, combined)
        socket.write(encryptVncChallenge(options.password, challenge))
      } else if (secTypes.includes(1)) {
        socket.write(Buffer.from([1]))
      } else {
        throw new Error('macOS 屏幕共享尚未启用标准 VNC 密码鉴权（请在「系统设置 → 共享 → 屏幕共享 → VNC 观察者可使用密码控制屏幕」中开启）。')
      }

      // 3. SecurityResult
      const secResult = (await this.reader.readExact(4, combined)).readUInt32BE(0)
      if (secResult !== 0) {
        let reason = 'VNC 密码验证失败，请核对设置中的屏幕共享密码。'
        try {
          const len = (await this.reader.readExact(4, combined)).readUInt32BE(0)
          if (len > 0 && len <= 512) {
            const msg = (await this.reader.readExact(len, combined)).toString('utf8').trim()
            if (msg) reason = `VNC 认证失败：${msg}`
          }
        } catch { /* ignore trailing reason read errors */ }
        throw new Error(reason)
      }

      // 4. ClientInit (shared = 1)
      socket.write(Buffer.from([1]))

      // 5. ServerInit
      const initHeader = await this.reader.readExact(24, combined)
      this.fbWidth = initHeader.readUInt16BE(0)
      this.fbHeight = initHeader.readUInt16BE(2)
      const nameLen = initHeader.readUInt32BE(20)
      if (nameLen > 0) await this.reader.readExact(Math.min(nameLen, 4096), combined)
      if (this.fbWidth <= 0 || this.fbHeight <= 0 || this.fbWidth > 8192 || this.fbHeight > 8192) {
        throw new Error('本地 VNC 桌面分辨率无效。')
      }
      this.framebuffer = Buffer.alloc(this.fbWidth * this.fbHeight * 4)

      // 6. Request clean 32-bit RGBA pixel format (red=0, green=8, blue=16)
      const pixelFmt = Buffer.alloc(20)
      pixelFmt[0] = 0 // SetPixelFormat
      pixelFmt[4] = 32 // bits-per-pixel
      pixelFmt[5] = 24 // depth
      pixelFmt[6] = 0 // little-endian
      pixelFmt[7] = 1 // true-colour
      pixelFmt.writeUInt16BE(255, 8)  // red-max
      pixelFmt.writeUInt16BE(255, 10) // green-max
      pixelFmt.writeUInt16BE(255, 12) // blue-max
      pixelFmt[14] = 0  // red-shift
      pixelFmt[15] = 8  // green-shift
      pixelFmt[16] = 16 // blue-shift
      socket.write(pixelFmt)

      // 7. Advertise encodings: Raw (0), CopyRect (1), DesktopSize (-223)
      const encodings = Buffer.alloc(4 + 3 * 4)
      encodings[0] = 2 // SetEncodings
      encodings.writeUInt16BE(3, 2)
      encodings.writeInt32BE(0, 4)
      encodings.writeInt32BE(1, 8)
      encodings.writeInt32BE(-223, 12)
      socket.write(encodings)

      this.connected = true
      return { width: this.fbWidth, height: this.fbHeight }
    } catch (error) {
      await this.close()
      throw error
    }
  }

  async captureFramebuffer(incremental = false, signal?: AbortSignal): Promise<RfbFramebufferSnapshot> {
    if (!this.connected || !this.socket || !this.reader) {
      throw new Error('本地 VNC 虚拟桌面未连接。')
    }
    if (this.pendingFrame) return this.pendingFrame
    const task = this.requestAndReadFrame(incremental, signal).finally(() => {
      if (this.pendingFrame === task) this.pendingFrame = null
    })
    this.pendingFrame = task
    return task
  }

  private async requestAndReadFrame(incremental: boolean, signal?: AbortSignal): Promise<RfbFramebufferSnapshot> {
    const socket = this.socket!
    const reader = this.reader!
    const req = Buffer.alloc(10)
    req[0] = 3 // FramebufferUpdateRequest
    req[1] = incremental ? 1 : 0
    req.writeUInt16BE(0, 2)
    req.writeUInt16BE(0, 4)
    req.writeUInt16BE(this.fbWidth, 6)
    req.writeUInt16BE(this.fbHeight, 8)
    socket.write(req)

    const timeout = AbortSignal.timeout(10_000)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

    while (true) {
      const msgType = (await reader.readExact(1, combined))[0]
      if (msgType === 0) {
        // FramebufferUpdate
        await reader.readExact(1, combined) // padding
        const rectCount = (await reader.readExact(2, combined)).readUInt16BE(0)
        for (let r = 0; r < rectCount; r++) {
          const header = await reader.readExact(12, combined)
          const rx = header.readUInt16BE(0)
          const ry = header.readUInt16BE(2)
          const rw = header.readUInt16BE(4)
          const rh = header.readUInt16BE(6)
          const encoding = header.readInt32BE(8)

          if (encoding === -223) {
            // DesktopSize pseudo-encoding
            if (rw <= 0 || rh <= 0 || rw > MAX_RFB_DIM || rh > MAX_RFB_DIM) {
              throw new Error('本地 VNC 桌面分辨率超出允许范围。')
            }
            this.fbWidth = rw
            this.fbHeight = rh
            this.framebuffer = Buffer.alloc(rw * rh * 4)
          } else if (encoding === 0) {
            // Raw 32-bit RGBA
            const byteLen = rw * rh * 4
            if (byteLen > MAX_RFB_RECT_BYTES) {
              throw new Error('本地 VNC 画面区块超出允许大小。')
            }
            const bytes = await reader.readExact(byteLen, combined)
            for (let row = 0; row < rh; row++) {
              const dstY = ry + row
              if (dstY >= this.fbHeight) break
              const copyPixels = Math.min(rw, this.fbWidth - rx)
              if (copyPixels <= 0) continue
              const srcOffset = row * rw * 4
              const dstOffset = (dstY * this.fbWidth + rx) * 4
              bytes.copy(this.framebuffer, dstOffset, srcOffset, srcOffset + copyPixels * 4)
              // Force opaque alpha channel
              for (let p = 0; p < copyPixels; p++) {
                this.framebuffer[dstOffset + p * 4 + 3] = 255
              }
            }
          } else if (encoding === 1) {
            // CopyRect
            const srcPos = await reader.readExact(4, combined)
            const sx = srcPos.readUInt16BE(0)
            const sy = srcPos.readUInt16BE(2)
            const byteLen = rw * rh * 4
            if (byteLen > MAX_RFB_RECT_BYTES) {
              throw new Error('本地 VNC 复制区块超出允许大小。')
            }
            const temp = Buffer.alloc(byteLen)
            for (let row = 0; row < rh; row++) {
              if (sy + row >= this.fbHeight) break
              const copyPixels = Math.min(rw, this.fbWidth - sx)
              if (copyPixels <= 0) continue
              const srcOff = ((sy + row) * this.fbWidth + sx) * 4
              this.framebuffer.copy(temp, row * rw * 4, srcOff, srcOff + copyPixels * 4)
            }
            for (let row = 0; row < rh; row++) {
              if (ry + row >= this.fbHeight) break
              const copyPixels = Math.min(rw, this.fbWidth - rx)
              if (copyPixels <= 0) continue
              const dstOff = ((ry + row) * this.fbWidth + rx) * 4
              temp.copy(this.framebuffer, dstOff, row * rw * 4, row * rw * 4 + copyPixels * 4)
            }
          } else {
            throw new Error(`收到不支持的 VNC 编码格式：${encoding}`)
          }
        }
        return { width: this.fbWidth, height: this.fbHeight, rgba: Buffer.from(this.framebuffer) }
      }
      if (msgType === 1) {
        // SetColourMapEntries
        const header = await reader.readExact(5, combined)
        const colors = header.readUInt16BE(3)
        await reader.readExact(colors * 6, combined)
        continue
      }
      if (msgType === 2) {
        // Bell
        continue
      }
      if (msgType === 3) {
        // ServerCutText
        const header = await reader.readExact(7, combined)
        const len = header.readUInt32BE(3)
        if (len > MAX_RFB_CUT_TEXT_BYTES) {
          throw new Error('本地 VNC 剪贴板数据超出允许大小。')
        }
        if (len > 0) await reader.readExact(len, combined)
        continue
      }
      throw new Error(`未知 VNC 服务端消息类型：${msgType}`)
    }
  }

  sendPointerEvent(x: number, y: number, buttonMask: number): void {
    if (!this.connected || !this.socket) throw new Error('本地 VNC 虚拟桌面未连接。')
    const clampedX = Math.max(0, Math.min(Math.max(0, this.fbWidth - 1), Math.round(x)))
    const clampedY = Math.max(0, Math.min(Math.max(0, this.fbHeight - 1), Math.round(y)))
    this.lastX = clampedX
    this.lastY = clampedY
    const buf = Buffer.alloc(6)
    buf[0] = 5 // PointerEvent
    buf[1] = buttonMask & 0xff
    buf.writeUInt16BE(clampedX, 2)
    buf.writeUInt16BE(clampedY, 4)
    this.socket.write(buf)
  }

  sendKeyEvent(keysym: number, down: boolean): void {
    if (!this.connected || !this.socket) throw new Error('本地 VNC 虚拟桌面未连接。')
    const buf = Buffer.alloc(8)
    buf[0] = 4 // KeyEvent
    buf[1] = down ? 1 : 0
    buf.writeUInt32BE(keysym >>> 0, 4)
    this.socket.write(buf)
  }

  sendClientCutText(text: string): void {
    if (!this.connected || !this.socket) throw new Error('本地 VNC 虚拟桌面未连接。')
    const data = Buffer.from(text, 'latin1')
    const buf = Buffer.alloc(8 + data.length)
    buf[0] = 6 // ClientCutText
    buf.writeUInt32BE(data.length, 4)
    data.copy(buf, 8)
    this.socket.write(buf)
  }

  async performAction(action: VirtualDesktopAction, logicalWidth: number, logicalHeight: number): Promise<void> {
    const scaleX = this.fbWidth / Math.max(1, logicalWidth)
    const scaleY = this.fbHeight / Math.max(1, logicalHeight)
    const mapX = (x: number) => Math.round(x * scaleX)
    const mapY = (y: number) => Math.round(y * scaleY)
    const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

    switch (action.action) {
      case 'move':
        this.sendPointerEvent(mapX(action.x), mapY(action.y), this.buttonMask)
        return
      case 'mouse_down': {
        const mask = action.button === 'right' ? 4 : action.button === 'middle' ? 2 : 1
        this.buttonMask |= mask
        this.sendPointerEvent(mapX(action.x), mapY(action.y), this.buttonMask)
        return
      }
      case 'mouse_up': {
        const mask = action.button === 'right' ? 4 : action.button === 'middle' ? 2 : 1
        this.buttonMask &= ~mask
        this.sendPointerEvent(mapX(action.x), mapY(action.y), this.buttonMask)
        return
      }
      case 'click': {
        const mask = action.button === 'right' ? 4 : action.button === 'middle' ? 2 : 1
        const px = mapX(action.x)
        const py = mapY(action.y)
        this.buttonMask = 0
        this.sendPointerEvent(px, py, 0)
        this.sendPointerEvent(px, py, mask)
        await pause(25)
        this.sendPointerEvent(px, py, 0)
        return
      }
      case 'double_click': {
        const px = mapX(action.x)
        const py = mapY(action.y)
        for (let i = 0; i < 2; i++) {
          this.sendPointerEvent(px, py, 1)
          await pause(20)
          this.sendPointerEvent(px, py, 0)
          if (i === 0) await pause(55)
        }
        return
      }
      case 'right_click': {
        const px = mapX(action.x)
        const py = mapY(action.y)
        this.sendPointerEvent(px, py, 4)
        await pause(25)
        this.sendPointerEvent(px, py, 0)
        return
      }
      case 'drag': {
        const fx = mapX(action.fromX)
        const fy = mapY(action.fromY)
        const tx = mapX(action.toX)
        const ty = mapY(action.toY)
        this.sendPointerEvent(fx, fy, 1)
        const steps = 10
        for (let i = 1; i <= steps; i++) {
          this.sendPointerEvent(fx + ((tx - fx) * i) / steps, fy + ((ty - fy) * i) / steps, 1)
          await pause(14)
        }
        this.sendPointerEvent(tx, ty, 0)
        return
      }
      case 'scroll': {
        const px = mapX(action.x)
        const py = mapY(action.y)
        const clicks = Math.max(1, Math.min(12, Math.round(Math.abs(action.deltaY) / 100)))
        const mask = action.deltaY >= 0 ? 16 : 8 // RFB button 5 (down) / button 4 (up)
        for (let i = 0; i < clicks; i++) {
          this.sendPointerEvent(px, py, mask)
          this.sendPointerEvent(px, py, 0)
          await pause(15)
        }
        return
      }
      case 'type_text': {
        for (const char of action.text) {
          if (char === '\r') continue
          const keysym = char === '\n' ? 0xff0d : resolveX11Keysym(char)
          if (keysym !== null) {
            this.sendKeyEvent(keysym, true)
            this.sendKeyEvent(keysym, false)
          }
        }
        return
      }
      case 'press_key': {
        const keysym = resolveX11Keysym(action.key)
        if (keysym === null) throw new Error(`不支持的按键：${action.key}`)
        this.sendKeyEvent(keysym, true)
        await pause(20)
        this.sendKeyEvent(keysym, false)
        return
      }
      case 'hotkey': {
        const keysyms = action.keys.map(k => {
          const sym = resolveX11Keysym(k)
          if (sym === null) throw new Error(`不支持的组合键：${k}`)
          return sym
        })
        for (const sym of keysyms) this.sendKeyEvent(sym, true)
        await pause(25)
        for (let i = keysyms.length - 1; i >= 0; i--) this.sendKeyEvent(keysyms[i], false)
        return
      }
      case 'launch_app': {
        // Trigger Spotlight (Cmd+Space) inside the isolated macOS VNC user session.
        this.sendKeyEvent(0xffeb, true)
        this.sendKeyEvent(0x0020, true)
        await pause(30)
        this.sendKeyEvent(0x0020, false)
        this.sendKeyEvent(0xffeb, false)
        await pause(280)
        for (const ch of action.target) {
          const sym = resolveX11Keysym(ch)
          if (sym !== null) {
            this.sendKeyEvent(sym, true)
            this.sendKeyEvent(sym, false)
          }
        }
        await pause(250)
        this.sendKeyEvent(0xff0d, true)
        this.sendKeyEvent(0xff0d, false)
        return
      }
      case 'wait':
        await pause(action.ms)
        return
    }
  }

  get lastCursor(): { x: number; y: number } {
    return { x: this.lastX, y: this.lastY }
  }

  async close(): Promise<void> {
    this.connected = false
    this.buttonMask = 0
    const socket = this.socket
    this.socket = null
    this.reader = null
    this.pendingFrame = null
    if (socket) {
      try { socket.end(); socket.destroy() } catch { /* ignore */ }
    }
  }
}
