import * as assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { describe, it } from 'node:test'
import type { VirtualDesktopAction } from '../../../src/shared/virtual-desktop'
import { LocalVirtualDesktopStreamServer } from './local-stream-server'

function encodeMaskedClientText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const mask = randomBytes(4)
  const len = payload.length
  const headerLen = len < 126 ? 2 : 4
  const frame = Buffer.alloc(headerLen + 4 + len)
  frame[0] = 0x81 // FIN + Text
  if (len < 126) {
    frame[1] = 0x80 | len
  } else {
    frame[1] = 0x80 | 126
    frame.writeUInt16BE(len, 2)
  }
  mask.copy(frame, headerLen)
  for (let i = 0; i < len; i++) {
    frame[headerLen + 4 + i] = payload[i] ^ mask[i & 3]
  }
  return frame
}

function connectRawWs(port: number, pathAndQuery: string, extraHeaders = ''): Promise<{ socket: Socket; head: string; remainder: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.once('error', reject)
    socket.once('connect', () => {
      const key = randomBytes(16).toString('base64')
      socket.write(
        `GET ${pathAndQuery} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        extraHeaders +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
      )
    })
    let buf: Buffer = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx >= 0) {
        socket.off('data', onData)
        resolve({
          socket,
          head: buf.subarray(0, idx).toString('utf8'),
          remainder: buf.subarray(idx + 4),
        })
      }
    }
    socket.on('data', onData)
  })
}

function readNextServerBinaryFrame(socket: Socket, initial: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf: Buffer = initial
    const tryParse = (): boolean => {
      if (buf.length < 2) return false
      const opcode = buf[0] & 0x0f
      let len = buf[1] & 0x7f
      let offset = 2
      if (len === 126) {
        if (buf.length < 4) return false
        len = buf.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (buf.length < 10) return false
        len = buf.readUInt32BE(6)
        offset = 10
      }
      if (buf.length < offset + len) return false
      const payload = buf.subarray(offset, offset + len)
      socket.off('data', onData)
      socket.off('error', reject)
      assert.equal(opcode, 0x02)
      resolve(payload)
      return true
    }
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      tryParse()
    }
    if (!tryParse()) {
      socket.on('data', onData)
      socket.once('error', reject)
    }
  })
}

describe('LocalVirtualDesktopStreamServer', () => {
  it('rejects invalid token, streams binary ingest frames, and forwards mouse inputs', async () => {
  const receivedInputs: VirtualDesktopAction[] = []
  const clientCounts: number[] = []
  const server = new LocalVirtualDesktopStreamServer({
    onInput: action => receivedInputs.push(action),
    onClientsChanged: count => clientCounts.push(count),
  })
  await server.start()

  try {
    const endpoint = server.endpoint
    const ingest = server.ingestInfo
    assert.ok(endpoint)
    assert.ok(ingest)
    if (!endpoint || !ingest) throw new Error('expected stream endpoint and ingest info')
    const wsPort = Number(new URL(endpoint.url).port)

    // 1. Rejects unauthorized token and remote web origins
    const bad = await connectRawWs(wsPort, '/stream?token=wrong-token')
    assert.match(bad.head, /^HTTP\/1\.1 401/u)
    bad.socket.destroy()

    const evilOrigin = await connectRawWs(
      wsPort,
      `/stream?token=${encodeURIComponent(endpoint.token)}`,
      'Origin: https://evil.example.com\r\n',
    )
    assert.match(evilOrigin.head, /^HTTP\/1\.1 403/u)
    evilOrigin.socket.destroy()

    // 2. Accepts valid WebSocket upgrade
    const good = await connectRawWs(wsPort, `/stream?token=${encodeURIComponent(endpoint.token)}`)
    assert.match(good.head, /^HTTP\/1\.1 101/u)
    assert.deepEqual(clientCounts, [1])

    // 3. Streams binary JPEG frame from TCP ingest -> WebSocket client
    const framePromise = readNextServerBinaryFrame(good.socket, good.remainder)
    const ingestSocket = createConnection({ host: '127.0.0.1', port: ingest.port })
    await new Promise<void>(resolve => ingestSocket.once('connect', () => resolve()))
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0x33, 0xff, 0xd9])
    const header = Buffer.alloc(8)
    header.writeUInt32BE(fakeJpeg.length, 0)
    header.writeUInt16BE(1280, 4)
    header.writeUInt16BE(800, 6)
    ingestSocket.write(Buffer.concat([Buffer.from(`${ingest.token}\n`, 'utf8'), header, fakeJpeg]))

    const wsPayload = await framePromise
    assert.equal(wsPayload.readUInt32BE(0), 1280)
    assert.equal(wsPayload.readUInt32BE(4), 800)
    assert.deepEqual(wsPayload.subarray(8), fakeJpeg)

    // 4. Forwards masked WebSocket input messages
    good.socket.write(encodeMaskedClientText(JSON.stringify({
      type: 'input',
      event: { action: 'mouse_down', x: 320, y: 240, button: 'left' },
    })))
    good.socket.write(encodeMaskedClientText(JSON.stringify({
      type: 'input',
      event: { action: 'move', x: 500, y: 400 },
    })))
    good.socket.write(encodeMaskedClientText(JSON.stringify({
      type: 'input',
      event: { action: 'mouse_up', x: 500, y: 400, button: 'left' },
    })))

    await new Promise(resolve => setTimeout(resolve, 40))
    assert.deepEqual(receivedInputs, [
      { action: 'mouse_down', x: 320, y: 240, button: 'left' },
      { action: 'move', x: 500, y: 400 },
      { action: 'mouse_up', x: 500, y: 400, button: 'left' },
    ])

    ingestSocket.destroy()
    good.socket.end()
    good.socket.destroy()
    for (let i = 0; i < 20 && server.clientCount > 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    assert.equal(server.clientCount, 0)
  } finally {
    await server.close()
  }
  })
})
