import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
  VIRTUAL_DESKTOP_ACTION_TOOL,
  VIRTUAL_DESKTOP_HANDOFF_TOOL,
  VIRTUAL_DESKTOP_SCREENSHOT_TOOL,
  defaultVirtualDesktopConfig,
} from '../../../src/shared/virtual-desktop'
import type { VirtualDesktopAgent } from '../../domain/virtual-desktop'
import type { PiMessage } from './pi-coding-agent-adapter'
import {
  VIRTUAL_DESKTOP_DISABLED_GUIDELINES,
  VIRTUAL_DESKTOP_GUIDELINES,
  compactVirtualDesktopHistory,
  virtualDesktopToolDefinitions,
} from './pi-virtual-desktop-tools'

describe('pi-virtual-desktop-tools', () => {
  it('executes screenshot, action, and handoff tools with image + text outputs', async () => {
    const state = {
      supported: true,
      platform: 'win32' as const,
      backendMode: 'windows-child-session' as const,
      enabled: true,
      status: 'running' as const,
      width: 1280,
      height: 800,
      activeTaskId: 't1',
      currentActivity: null,
      handoffReason: null,
      lastCursor: null,
      frameSequence: 1,
      hasSavedCredential: false,
      errorMessage: null,
      config: { ...defaultVirtualDesktopConfig(), enabled: true },
      diagnostics: null,
    }
    const frame = { sequence: 1, width: 1280, height: 800, mimeType: 'image/jpeg' as const, data: 'AAAA', capturedAt: 100 }
    const agent: VirtualDesktopAgent = {
      width: 1280,
      height: 800,
      async screenshot() { return { frame, state } },
      async act() { return { frame: { ...frame, sequence: 2 }, state } },
      async requestHandoff() { return { resumed: true, frame: { ...frame, sequence: 3 }, note: 'ok' } },
    }
    const defs = virtualDesktopToolDefinitions(agent)
    assert.deepEqual(defs.map(d => d.name), [
      VIRTUAL_DESKTOP_SCREENSHOT_TOOL,
      VIRTUAL_DESKTOP_ACTION_TOOL,
      VIRTUAL_DESKTOP_HANDOFF_TOOL,
    ])

    const shotRes = await defs[0].execute('c1', {}, undefined, undefined, undefined as never)
    assert.equal(shotRes.content.length, 2)
    assert.equal(shotRes.content[1].type, 'image')

    const actRes = await defs[1].execute('c2', { action: 'click', x: 10, y: 20 }, undefined, undefined, undefined as never)
    assert.equal(actRes.content.length, 2)

    const handoffRes = await defs[2].execute('c3', { reason: '请扫码登录' }, undefined, undefined, undefined as never)
    assert.equal(handoffRes.content.length, 2)
  })

  it('compacts older virtual desktop screenshots while retaining the latest N frames', () => {
    const makeResult = (idx: number): PiMessage => ({
      role: 'toolResult',
      toolCallId: `id-${idx}`,
      toolName: VIRTUAL_DESKTOP_ACTION_TOOL,
      isError: false,
      timestamp: idx,
      content: [
        { type: 'text', text: `step-${idx}` },
        { type: 'image', mimeType: 'image/jpeg', data: `IMG_${idx}` },
      ],
    })
    const history = [makeResult(1), makeResult(2), makeResult(3), makeResult(4), makeResult(5)]
    const compacted = compactVirtualDesktopHistory(history, 2)
    assert.equal(compacted[0].role === 'toolResult' && compacted[0].content.some(p => p.type === 'image'), false)
    assert.equal(compacted[2].role === 'toolResult' && compacted[2].content.some(p => p.type === 'image'), false)
    assert.equal(compacted[3].role === 'toolResult' && compacted[3].content.some(p => p.type === 'image'), true)
    assert.equal(compacted[4].role === 'toolResult' && compacted[4].content.some(p => p.type === 'image'), true)
  })

  it('guides the user to enable Computer Control in Settings when virtual desktop is disabled', () => {
    const prompt = VIRTUAL_DESKTOP_DISABLED_GUIDELINES.join('\n')
    assert.match(prompt, /设置 → 电脑操控/u)
    assert.match(prompt, /电脑应用操控/u)
    assert.match(prompt, /连接器/u)
    assert.match(prompt, /询问用户是否愿意/u)
  })

  it('instructs the model to offer virtual desktop fallback instead of stopping silently when a connector cannot fulfill a request', () => {
    const prompt = VIRTUAL_DESKTOP_GUIDELINES.join('\n')
    assert.match(prompt, /连接器或内置浏览器/u)
    assert.match(prompt, /严禁仅以“连接器不支持 \/ 未连接 \/ 无法打开”为由直接结束/u)
    assert.match(prompt, /主动询问用户是否需要改用「电脑操控（本地虚拟桌面）」/u)
    assert.match(prompt, /用户确认改用电脑操控后，直接执行虚拟桌面工具/u)
    assert.match(prompt, /正被其他任务使用/u)
    assert.match(prompt, /虚拟桌面操控已停止/u)
  })
})
