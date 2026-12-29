import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net'
import { logger } from '../../common/logger'
import {
  virtualDesktopActionSchema,
  type VirtualDesktopAction,
  type VirtualDesktopStreamEndpoint,
} from '../../../src/shared/virtual-desktop'

const log = logger.child('virtual-desktop-stream')
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_WS_INBOUND_BYTES = 64 * 1024
const MAX_WS_CLIENTS = 4
const MAX_INGEST_FRAME_BYTES = 8 * 1024 * 1024
const MAX_CLIENT_BACKPRESSURE_BYTES = 128 * 1024
const INGEST_AUTH_TIMEOUT_MS = 5_000

function isAllowedLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin || origin === 'null') return true
  if (origin.startsWith('file://') || origin.startsWith('app://')) return true
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
  } catch {
    return false
  }
}

function safeTokenEquals(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let headerLen = 2
  if (len >= 126 && len <= 0xffff) headerLen = 4
  else if (len > 0xffff) headerLen = 10

  const frame = Buffer.allocUnsafe(headerLen + len)
  frame[0] = 0x80 | (opcode & 0x0f) // FIN=1 + opcode
  if (len < 126) {
    frame[1] = len
  } else if (len <= 0xffff) {
    frame[1] = 126
    frame.writeUInt16BE(len, 2)
  } else {
    frame[1] = 127
    frame.writeUInt32BE(0, 2)
    frame.writeUInt32BE(len >>> 0, 6)
  }
  payload.copy(frame, headerLen)
  return frame
}

function encodeBinaryVideoPacket(width: number, height: number, jpeg: Buffer): Buffer {
  const payload = Buffer.allocUnsafe(8 + jpeg.length)
  payload.writeUInt32BE(width >>> 0, 0)
  payload.writeUInt32BE(height >>> 0, 4)
  jpeg.copy(payload, 8)
  return encodeWsFrame(0x02, payload)
}

export interface LocalVirtualDesktopStreamServerOptions {
  onInput: (action: VirtualDesktopAction) => void
  onClientsChanged?: (count: number) => void
  onIngestClosed?: () => void
}

/**
 * Pure Node.js loopback-only (127.0.0.1) binary WebSocket + TCP frame ingest server.
 *
 * - Renderer connects via `ws://127.0.0.1:<wsPort>/stream?token=<wsToken>`:
 *   - Server -> Client: binary frames `[uint32BE width][uint32BE height][raw JPEG bytes]`
 *   - Client -> Server: JSON text frames `{"type":"input","event":<VirtualDesktopAction>}`
 * - Native helper (Windows InSessionWorker) streams raw JPEG bytes over loopback TCP
 *   `127.0.0.1:<ingestPort>` authenticated with `ingestToken`, avoiding Base64/JSON/IPC overhead.
 */
export class LocalVirtualDesktopStreamServer {
  private wsServer: HttpServer | null = null
  private ingestServer: TcpServer | null = null
  private wsPort = 0
  private ingestPort = 0
  private readonly wsToken = randomBytes(24).toString('hex')
  private readonly ingestToken = randomBytes(24).toString('hex')
  private readonly clients = new Set<Socket>()
  private ingestSocket: Socket | null = null
  private latestFramePacket: Buffer | null = null
  private started = false

  constructor(private readonly options: LocalVirtualDesktopStreamServerOptions) {}

  get endpoint(): VirtualDesktopStreamEndpoint | null {
    if (!this.started || !this.wsPort) return null
    return {
      url: `ws://127.0.0.1:${this.wsPort}/stream`,
      token: this.wsToken,
    }
  }

  get ingestInfo(): { port: number; token: string } | null {
    if (!this.started || !this.ingestPort) return null
    return {
      port: this.ingestPort,
      token: this.ingestToken,
    }
  }

  get clientCount(): number {
    return this.clients.size
  }

  get hasActiveIngest(): boolean {
    return Boolean(this.ingestSocket && !this.ingestSocket.destroyed)
  }

  async start(): Promise<void> {
    if (this.started) return

    const wsServer = createHttpServer((_req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Upgrade Required')
    })
    wsServer.on('upgrade', (req, socket) => this.handleWsUpgrade(req, socket as Socket))

    const ingestServer = createTcpServer(socket => this.handleIngestConnection(socket))

    await new Promise<void>((resolve, reject) => {
      wsServer.once('error', reject)
      wsServer.listen(0, '127.0.0.1', () => {
        wsServer.off('error', reject)
        resolve()
      })
    })
    await new Promise<void>((resolve, reject) => {
      ingestServer.once('error', reject)
      ingestServer.listen(0, '127.0.0.1', () => {
        ingestServer.off('error', reject)
        resolve()
      })
    })

    const wsAddr = wsServer.address()
    const ingestAddr = ingestServer.address()
    wsServer.unref()
    ingestServer.unref()
    this.wsPort = typeof wsAddr === 'object' && wsAddr ? wsAddr.port : 0
    this.ingestPort = typeof ingestAddr === 'object' && ingestAddr ? ingestAddr.port : 0
    this.wsServer = wsServer
    this.ingestServer = ingestServer
    this.started = true
  }

  pushFrame(width: number, height: number, jpeg: Buffer): void {
    if (!this.started || jpeg.length === 0) return
    const packet = encodeBinaryVideoPacket(width, height, jpeg)
    this.latestFramePacket = packet
    for (const client of this.clients) {
      if (client.destroyed || !client.writable) continue
      // Drop stale frame for congested client so latency never accumulates.
      if (client.writableLength > MAX_CLIENT_BACKPRESSURE_BYTES) continue
      client.write(packet)
    }
  }

  async close(): Promise<void> {
    if (!this.started) return
    this.started = false
    this.latestFramePacket = null
    this.wsPort = 0
    this.ingestPort = 0

    const hadClients = this.clients.size > 0
    for (const client of this.clients) {
      try { client.end(encodeWsFrame(0x08, Buffer.alloc(0))) } catch { /* ignore */ }
      try { client.destroy() } catch { /* ignore */ }
    }
    this.clients.clear()
    if (hadClients) this.options.onClientsChanged?.(0)

    if (this.ingestSocket) {
      try { this.ingestSocket.destroy() } catch { /* ignore */ }
      this.ingestSocket = null
    }

    const closeServer = (srv: HttpServer | TcpServer | null) =>
      srv ? new Promise<void>(resolve => srv.close(() => resolve())) : Promise.resolve()

    const ws = this.wsServer
    const ingest = this.ingestServer
    this.wsServer = null
    this.ingestServer = null
    await Promise.all([closeServer(ws), closeServer(ingest)])
  }

  private handleWsUpgrade(req: IncomingMessage, socket: Socket): void {
    const rejectUpgrade = (status: number, text: string) => {
      try {
        socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`)
      } catch { /* ignore */ }
      socket.destroy()
    }

    let parsedUrl: URL
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      rejectUpgrade(400, 'Bad Request')
      return
    }

    if (parsedUrl.pathname !== '/stream') {
      rejectUpgrade(404, 'Not Found')
      return
    }
    if (!isAllowedLoopbackOrigin(req.headers.origin)) {
      rejectUpgrade(403, 'Forbidden')
      return
    }
    if (this.clients.size >= MAX_WS_CLIENTS) {
      rejectUpgrade(503, 'Service Unavailable')
      return
    }
    const token = parsedUrl.searchParams.get('token') ?? ''
    if (!safeTokenEquals(token, this.wsToken)) {
      rejectUpgrade(401, 'Unauthorized')
      return
    }
    const wsKey = req.headers['sec-websocket-key']
    if (typeof wsKey !== 'string' || !wsKey) {
      rejectUpgrade(400, 'Bad Request')
      return
    }

    const accept = createHash('sha1').update(wsKey + WS_GUID).digest('base64')
    socket.setNoDelay(true)
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )

    this.clients.add(socket)
    this.options.onClientsChanged?.(this.clients.size)

    if (this.latestFramePacket && socket.writable) {
      socket.write(this.latestFramePacket)
    }

    let buffer: Buffer = Buffer.alloc(0)
    const cleanup = () => {
      if (this.clients.delete(socket)) {
        this.options.onClientsChanged?.(this.clients.size)
      }
    }

    socket.on('end', () => {
      cleanup()
      socket.destroy()
    })
    socket.on('close', cleanup)
    socket.on('error', cleanup)
    socket.on('data', (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      if (buffer.length > MAX_WS_INBOUND_BYTES * 2) {
        socket.destroy()
        return
      }
      while (buffer.length >= 2) {
        const b0 = buffer[0]
        const b1 = buffer[1]
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        let payloadLen = b1 & 0x7f
        let offset = 2

        if (payloadLen === 126) {
          if (buffer.length < 4) return
          payloadLen = buffer.readUInt16BE(2)
          offset = 4
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return
          const hi = buffer.readUInt32BE(2)
          const lo = buffer.readUInt32BE(6)
          if (hi !== 0 || lo > MAX_WS_INBOUND_BYTES) {
            socket.destroy()
            return
          }
          payloadLen = lo
          offset = 10
        }

        if (payloadLen > MAX_WS_INBOUND_BYTES) {
          socket.destroy()
          return
        }

        const maskLen = masked ? 4 : 0
        const frameLen = offset + maskLen + payloadLen
        if (buffer.length < frameLen) return

        const payload = Buffer.allocUnsafe(payloadLen)
        if (masked) {
          const m0 = buffer[offset]
          const m1 = buffer[offset + 1]
          const m2 = buffer[offset + 2]
          const m3 = buffer[offset + 3]
          const mask = [m0, m1, m2, m3]
          const dataStart = offset + 4
          for (let i = 0; i < payloadLen; i++) {
            payload[i] = buffer[dataStart + i] ^ mask[i & 3]
          }
        } else {
          buffer.copy(payload, 0, offset, offset + payloadLen)
        }
        buffer = buffer.subarray(frameLen)

        if (opcode === 0x08) {
          // Close frame
          try { socket.end(encodeWsFrame(0x08, Buffer.alloc(0))) } catch { /* ignore */ }
          socket.destroy()
          return
        }
        if (opcode === 0x09) {
          // Ping -> Pong
          if (socket.writable) socket.write(encodeWsFrame(0x0a, payload))
          continue
        }
        if (opcode === 0x01) {
          this.handleClientText(payload.toString('utf8'))
        }
      }
    })
  }

  private handleClientText(raw: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const msg = parsed as { type?: unknown; event?: unknown }
    if (msg.type !== 'input') return
    const validated = virtualDesktopActionSchema.safeParse(msg.event)
    if (!validated.success) return
    try {
      this.options.onInput(validated.data)
    } catch (error) {
      log.warn('stream input dispatch rejected', { reason: error instanceof Error ? error.message : 'unknown' })
    }
  }

  private handleIngestConnection(socket: Socket): void {
    socket.setNoDelay(true)
    let authenticated = false
    let buffer: Buffer = Buffer.alloc(0)
    socket.setTimeout(INGEST_AUTH_TIMEOUT_MS, () => {
      if (!authenticated) socket.destroy()
    })

    const cleanup = () => {
      if (this.ingestSocket === socket) {
        this.ingestSocket = null
        if (this.started && this.clients.size > 0) {
          this.options.onIngestClosed?.()
        }
      }
    }
    socket.on('end', () => {
      cleanup()
      socket.destroy()
    })
    socket.on('close', cleanup)
    socket.on('error', cleanup)

    socket.on('data', (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])

      if (!authenticated) {
        const nl = buffer.indexOf(0x0a)
        if (nl < 0) {
          if (buffer.length > 256) socket.destroy()
          return
        }
        const tokenLine = buffer.subarray(0, nl).toString('utf8').trim()
        if (!safeTokenEquals(tokenLine, this.ingestToken)) {
          socket.destroy()
          return
        }
        authenticated = true
        socket.setTimeout(0)
        if (this.ingestSocket && this.ingestSocket !== socket) {
          try { this.ingestSocket.destroy() } catch { /* ignore */ }
        }
        this.ingestSocket = socket
        buffer = buffer.subarray(nl + 1)
      }

      // Parse framed binary packets: [uint32BE jpegLen][uint16BE width][uint16BE height][jpeg bytes]
      while (buffer.length >= 8) {
        const jpegLen = buffer.readUInt32BE(0)
        const width = buffer.readUInt16BE(4)
        const height = buffer.readUInt16BE(6)
        if (jpegLen === 0 || jpegLen > MAX_INGEST_FRAME_BYTES || width === 0 || height === 0) {
          socket.destroy()
          return
        }
        const packetLen = 8 + jpegLen
        if (buffer.length < packetLen) return
        const jpeg = Buffer.from(buffer.subarray(8, packetLen))
        buffer = buffer.subarray(packetLen)
        this.pushFrame(width, height, jpeg)
      }
    })
  }
}
