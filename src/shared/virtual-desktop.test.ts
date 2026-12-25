import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
  DEFAULT_BLOCKED_APPS,
  describeVirtualDesktopAction,
  findBlockedLaunchArg,
  findUnsafeLaunchReason,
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
    assert.ok(findBlockedLaunchArg(['/c', 'regedit.exe'], DEFAULT_BLOCKED_APPS))
    assert.equal(findBlockedLaunchArg(['https://example.com'], DEFAULT_BLOCKED_APPS), undefined)
  })

  it('rejects unsafe launch targets, URI schemes, UNC paths, and dangerous browser flags', () => {
    assert.ok(findUnsafeLaunchReason('\\\\evil-host\\share\\payload.exe'))
    assert.ok(findUnsafeLaunchReason('file:///C:/Windows/System32/calc.exe'))
    assert.ok(findUnsafeLaunchReason('ms-msdt:id'))
    assert.ok(findUnsafeLaunchReason('-oProxyCommand=evil'))
    assert.ok(findUnsafeLaunchReason('C:\\temp\\dropper.vbs'))
    assert.ok(findUnsafeLaunchReason('chrome', ['--gpu-launcher=cmd /c calc']))
    assert.ok(findUnsafeLaunchReason('chrome', ['--user-data-dir=C:\\Users\\real\\Chrome']))
    assert.ok(findUnsafeLaunchReason('chrome', ['--no-sandbox']))
    assert.equal(findUnsafeLaunchReason('https://example.com/path'), undefined)
    assert.equal(findUnsafeLaunchReason('chrome', ['https://example.com']), undefined)
    assert.equal(findUnsafeLaunchReason('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'), undefined)
  })

  it('validates action, stream endpoint, and IPC command schemas strictly without exposing raw coordinates or delays', () => {
    const click = virtualDesktopActionSchema.parse({ action: 'click', x: 640, y: 400 })
    assert.equal(describeVirtualDesktopAction(click), '正在点击页面')
    assert.doesNotMatch(describeVirtualDesktopAction(click), /640|400/u)

    const down = virtualDesktopActionSchema.parse({ action: 'mouse_down', x: 100, y: 200, button: 'left' })
    const up = virtualDesktopActionSchema.parse({ action: 'mouse_up', x: 120, y: 220, button: 'left' })
    const wait = virtualDesktopActionSchema.parse({ action: 'wait', ms: 1500 })
    assert.equal(describeVirtualDesktopAction(down), '正在按住鼠标')
    assert.equal(describeVirtualDesktopAction(up), '正在释放鼠标')
    assert.equal(describeVirtualDesktopAction(wait), '正在等待页面响应')
    assert.doesNotMatch(describeVirtualDesktopAction(wait), /1500|ms/u)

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
