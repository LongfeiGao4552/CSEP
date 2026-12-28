import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { createServer, type Socket } from 'node:net'
import { encryptVncChallenge, resolveX11Keysym, RfbClient } from './rfb-client'

describe('RfbClient (local macOS VNC protocol)', () => {
  it('computes deterministic RFC 6143 bit-reversed DES challenge response', () => {
    const challenge = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
    const res1 = encryptVncChallenge('secret12', challenge)
    const res2 = encryptVncChallenge('secret12', challenge)
    const resOther = encryptVncChallenge('different', challenge)
    assert.equal(res1.length, 16)
    assert.deepEqual(res1, res2)
    assert.notDeepEqual(res1, resOther)
    // Truncates passwords beyond 8 chars per RFC 6143
    assert.deepEqual(encryptVncChallenge('secret12EXTRA', challenge), res1)
  })

  it('maps ASCII, control keys, and Unicode characters to X11 keysyms', () => {
    assert.equal(resolveX11Keysym('Enter'), 0xff0d)
    assert.equal(resolveX11Keysym('Cmd'), 0xffeb)
    assert.equal(resolveX11Keysym('a'), 0x61)
    assert.equal(resolveX11Keysym('杭'), 0x01000000 | '杭'.codePointAt(0)!)
    assert.equal(resolveX11Keysym('UnknownKey999'), null)
  })

  it('completes RFB 3.8 VNC-Auth handshake, framebuffer capture, and pointer/key events over localhost', async () => {
    const password = 'testpass'
    const challenge = Buffer.from('102030405060708090a0b0c0d0e0f000', 'hex')
    const expectedResp = encryptVncChallenge(password, challenge)
    const receivedInputs: Array<{ kind: string; payload: number[] }> = []

    const server = createServer((socket: Socket) => {
      let stage: 'version' | 'secType' | 'auth' | 'clientInit' | 'messages' = 'version'
      let buf = Buffer.alloc(0)
      socket.write(Buffer.from('RFB 003.008\n', 'ascii'))

      const processBuf = () => {
        while (true) {
          if (stage === 'version') {
            if (buf.length < 12) return
            buf = buf.subarray(12)
            socket.write(Buffer.from([1, 2])) // 1 security type: VNC Auth (2)
            stage = 'secType'
          } else if (stage === 'secType') {
            if (buf.length < 1) return
            const chosen = buf[0]
            buf = buf.subarray(1)
            assert.equal(chosen, 2)
            socket.write(challenge)
            stage = 'auth'
          } else if (stage === 'auth') {
            if (buf.length < 16) return
            const clientResp = buf.subarray(0, 16)
            buf = buf.subarray(16)
            const ok = clientResp.equals(expectedResp)
            const res = Buffer.alloc(4)
            res.writeUInt32BE(ok ? 0 : 1, 0)
            socket.write(res)
            if (!ok) { socket.end(); return }
            stage = 'clientInit'
          } else if (stage === 'clientInit') {
            if (buf.length < 1) return
            buf = buf.subarray(1)
            // ServerInit: 4x4 framebuffer
            const init = Buffer.alloc(24 + 4)
            init.writeUInt16BE(4, 0)
            init.writeUInt16BE(4, 2)
            init[4] = 32; init[5] = 24; init[6] = 0; init[7] = 1
            init.writeUInt16BE(255, 8); init.writeUInt16BE(255, 10); init.writeUInt16BE(255, 12)
            init[14] = 0; init[15] = 8; init[16] = 16
            init.writeUInt32BE(4, 20)
            init.write('TEST', 24, 'ascii')
            socket.write(init)
            stage = 'messages'
          } else {
            if (buf.length < 1) return
            const type = buf[0]
            if (type === 0) {
              if (buf.length < 20) return
              buf = buf.subarray(20)
            } else if (type === 2) {
              if (buf.length < 4) return
              const count = buf.readUInt16BE(2)
              if (buf.length < 4 + count * 4) return
              buf = buf.subarray(4 + count * 4)
            } else if (type === 3) {
              if (buf.length < 10) return
              buf = buf.subarray(10)
              // Reply with 1 Raw rect covering 4x4 with solid RGBA (12, 34, 56, 255)
              const header = Buffer.alloc(16)
              header[0] = 0 // FramebufferUpdate
              header.writeUInt16BE(1, 2) // 1 rect
              header.writeUInt16BE(0, 4)
              header.writeUInt16BE(0, 6)
              header.writeUInt16BE(4, 8)
              header.writeUInt16BE(4, 10)
              header.writeInt32BE(0, 12) // Raw
              const pixels = Buffer.alloc(4 * 4 * 4)
              for (let i = 0; i < 16; i++) {
                pixels[i * 4] = 12
                pixels[i * 4 + 1] = 34
                pixels[i * 4 + 2] = 56
                pixels[i * 4 + 3] = 0
              }
              socket.write(Buffer.concat([header, pixels]))
            } else if (type === 4) {
              if (buf.length < 8) return
              receivedInputs.push({ kind: 'key', payload: [buf[1], buf.readUInt32BE(4)] })
              buf = buf.subarray(8)
            } else if (type === 5) {
              if (buf.length < 6) return
              receivedInputs.push({ kind: 'pointer', payload: [buf[1], buf.readUInt16BE(2), buf.readUInt16BE(4)] })
              buf = buf.subarray(6)
            } else {
              return
            }
          }
        }
      }

      socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk])
        processBuf()
      })
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const client = new RfbClient()
    try {
      const info = await client.connect({ host: '127.0.0.1', port, password })
      assert.deepEqual(info, { width: 4, height: 4 })

      const frame = await client.captureFramebuffer(false)
      assert.equal(frame.width, 4)
      assert.equal(frame.height, 4)
      assert.equal(frame.rgba[0], 12)
      assert.equal(frame.rgba[1], 34)
      assert.equal(frame.rgba[2], 56)
      assert.equal(frame.rgba[3], 255) // opaque alpha forced

      await client.performAction({ action: 'click', x: 640, y: 400 }, 1280, 800)
      await client.performAction({ action: 'press_key', key: 'Enter' }, 1280, 800)
      await new Promise(resolve => setTimeout(resolve, 50))

      assert.ok(receivedInputs.some(ev => ev.kind === 'pointer' && ev.payload[0] === 1 && ev.payload[1] === 2 && ev.payload[2] === 2))
      assert.ok(receivedInputs.some(ev => ev.kind === 'key' && ev.payload[0] === 1 && ev.payload[1] === 0xff0d))
    } finally {
      await client.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('refuses silent downgrade to unauthenticated SecurityType None when password is configured', async () => {
    const server = createServer((socket: Socket) => {
      socket.write(Buffer.from('RFB 003.008\n', 'ascii'))
      socket.once('data', () => {
        socket.write(Buffer.from([1, 1])) // Only advertises SecurityType None (1)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const client = new RfbClient()
    try {
      await assert.rejects(
        () => client.connect({ host: '127.0.0.1', port, password: 'configured-password' }),
        /标准 VNC 密码鉴权/u,
      )
    } finally {
      await client.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
