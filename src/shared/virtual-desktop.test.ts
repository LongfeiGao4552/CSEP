import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
  DEFAULT_BLOCKED_APPS,
  describeVirtualDesktopAction,
  isBlockedAppTarget,
  virtualDesktopActionSchema,
  virtualDesktopCommandSchema,
  virtualDesktopStreamSchema,
} from './virtual-desktop'

describe('shared virtual-desktop contracts', () => {
  it('matches blocked applications case-insensitively across extensions and paths', () => {
    assert.ok(isBlockedAppTarget('1Password.exe', DEFAULT_BLOCKED_APPS))
    assert.ok(isBlockedAppTarget('C:\\Program Files\\KeePass\\KeePass.exe', DEFAULT_BLOCKED_APPS))
    assert.ok(isBlockedAppTarget('/System/Applications/Utilities/Keychain Access.app', DEFAULT_BLOCKED_APPS))
    assert.equal(isBlockedAppTarget('chrome.exe', DEFAULT_BLOCKED_APPS), undefined)
  })

  it('validates action, stream endpoint, and IPC command schemas strictly', () => {
    const click = virtualDesktopActionSchema.parse({ action: 'click', x: 640, y: 400 })
    assert.equal(describeVirtualDesktopAction(click), '点击 (640, 400)')

    const down = virtualDesktopActionSchema.parse({ action: 'mouse_down', x: 100, y: 200, button: 'left' })
    const up = virtualDesktopActionSchema.parse({ action: 'mouse_up', x: 120, y: 220, button: 'left' })
    assert.equal(describeVirtualDesktopAction(down), '按下鼠标 (100, 200)')
    assert.equal(describeVirtualDesktopAction(up), '释放鼠标 (120, 220)')

    assert.ok(virtualDesktopStreamSchema.parse({
      url: 'ws://127.0.0.1:45123/stream',
      token: '0123456789abcdef0123456789abcdef',
    }))
    assert.throws(() => virtualDesktopStreamSchema.parse({
      url: 'ws://192.168.1.5:45123/stream',
      token: '0123456789abcdef0123456789abcdef',
    }))

    assert.throws(() => virtualDesktopActionSchema.parse({ action: 'click', x: -1, y: 10 }))
    assert.throws(() => virtualDesktopCommandSchema.parse({ action: 'unknown' }))

    const cfg = virtualDesktopCommandSchema.parse({
      action: 'configure',
      config: { enabled: true, width: 1280, height: 800, macosMode: 'macos-vnc', vncPort: 5900 },
    })
    assert.equal(cfg.action, 'configure')
  })
})
