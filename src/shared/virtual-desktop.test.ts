import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
  DEFAULT_BLOCKED_APPS,
  VIRTUAL_DESKTOP_ACTION_SEQUENCE_TOOL,
  describeVirtualDesktopAction,
  findBlockedLaunchArg,
  findUnsafeLaunchReason,
  isBlockedAppTarget,
  isVirtualDesktopTool,
  virtualDesktopActionSchema,
  virtualDesktopActionSequenceSchema,
  virtualDesktopCommandSchema,
  virtualDesktopScreenshotOptionsSchema,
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

  it('rejects unsafe launch targets, shells, script extensions, URI schemes in args, UNC paths, and dangerous browser flags', () => {
    assert.ok(findUnsafeLaunchReason('\\\\evil-host\\share\\payload.exe'))
    assert.ok(findUnsafeLaunchReason('file:///C:/Windows/System32/calc.exe'))
    assert.ok(findUnsafeLaunchReason('ms-msdt:id'))
    assert.ok(findUnsafeLaunchReason('-oProxyCommand=evil'))
    assert.ok(findUnsafeLaunchReason('C:\\temp\\dropper.vbs'))
    assert.ok(findUnsafeLaunchReason('C:\\temp\\run.bat'))
    assert.ok(findUnsafeLaunchReason('C:\\temp\\run.ps1'))
    assert.ok(findUnsafeLaunchReason('/tmp/script.sh'))
    assert.ok(findUnsafeLaunchReason('cmd'))
    assert.ok(findUnsafeLaunchReason('C:\\Windows\\System32\\cmd.exe'))
    assert.ok(findUnsafeLaunchReason('powershell.exe'))
    assert.ok(findUnsafeLaunchReason('pwsh'))
    assert.ok(findUnsafeLaunchReason('wscript.exe'))
    assert.ok(findUnsafeLaunchReason('mshta'))
    assert.ok(findUnsafeLaunchReason('rundll32.exe'))
    assert.ok(findUnsafeLaunchReason('/System/Applications/Utilities/Terminal.app'))
    assert.ok(findUnsafeLaunchReason('osascript'))
    assert.ok(findUnsafeLaunchReason('chrome', ['--gpu-launcher=cmd /c calc']))
    assert.ok(findUnsafeLaunchReason('chrome', ['--user-data-dir=C:\\Users\\real\\Chrome']))
    assert.ok(findUnsafeLaunchReason('chrome', ['--no-sandbox']))
    assert.ok(findUnsafeLaunchReason('chrome', ['file:///C:/Users/me/.ssh/id_rsa']))
    assert.ok(findUnsafeLaunchReason('chrome', ['--app=file:///etc/passwd']))
    assert.ok(findUnsafeLaunchReason('chrome', ['javascript:alert(1)']))
    assert.ok(findUnsafeLaunchReason('chrome', ['chrome://settings/passwords']))
    assert.ok(findUnsafeLaunchReason('chrome', ['\\\\evil-host\\share\\page.html']))
    assert.ok(findUnsafeLaunchReason('notepad', ['C:\\temp\\evil.ps1']))
    assert.equal(findUnsafeLaunchReason('https://example.com/path'), undefined)
    assert.equal(findUnsafeLaunchReason('chrome', ['https://example.com']), undefined)
    assert.equal(findUnsafeLaunchReason('chrome', ['--app=https://example.com']), undefined)
    assert.equal(findUnsafeLaunchReason('notepad', ['C:\\Users\\demo\\notes.txt']), undefined)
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

  it('validates element actions, action sequences, and screenshot detail/crop options cleanly', () => {
    assert.equal(isVirtualDesktopTool(VIRTUAL_DESKTOP_ACTION_SEQUENCE_TOOL), true)

    const clickEl = virtualDesktopActionSchema.parse({ action: 'click_element', elementId: 'e3', doubleClick: true })
    assert.equal(describeVirtualDesktopAction(clickEl), '正在双击控件')
    assert.doesNotMatch(describeVirtualDesktopAction(clickEl), /e3/u)

    const rightClickEl = virtualDesktopActionSchema.parse({ action: 'click_element', name: '提交订单', button: 'right' })
    assert.equal(describeVirtualDesktopAction(rightClickEl), '正在右键点击控件')
    assert.doesNotMatch(describeVirtualDesktopAction(rightClickEl), /提交订单/u)

    const fillEl = virtualDesktopActionSchema.parse({ action: 'fill_element', name: '搜索框', text: 'secret-query', submit: true })
    assert.equal(describeVirtualDesktopAction(fillEl), '正在填写输入框')
    assert.doesNotMatch(describeVirtualDesktopAction(fillEl), /secret-query|搜索框/u)

    const seq = virtualDesktopActionSequenceSchema.parse({
      steps: [
        { action: 'fill_element', elementId: 'e1', text: '书包', submit: true },
        { action: 'wait', ms: 600 },
      ],
      detail: 'standard',
    })
    assert.equal(seq.steps.length, 2)
    assert.throws(() => virtualDesktopActionSequenceSchema.parse({ steps: [] }))
    assert.throws(() => virtualDesktopActionSequenceSchema.parse({
      steps: Array.from({ length: 13 }, () => ({ action: 'wait', ms: 100 })),
    }))

    const shotOpts = virtualDesktopScreenshotOptionsSchema.parse({
      detail: 'high',
      crop: { x: 100, y: 120, width: 320, height: 240 },
      includeElements: true,
    })
    assert.equal(shotOpts.crop?.width, 320)
    assert.throws(() => virtualDesktopScreenshotOptionsSchema.parse({
      crop: { x: 0, y: 0, width: 16, height: 16 },
    }))
  })
})
