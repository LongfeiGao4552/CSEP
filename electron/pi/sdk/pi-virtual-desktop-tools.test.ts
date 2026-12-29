import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
  VIRTUAL_DESKTOP_ACTION_SEQUENCE_TOOL,
  VIRTUAL_DESKTOP_ACTION_TOOL,
  VIRTUAL_DESKTOP_HANDOFF_TOOL,
  VIRTUAL_DESKTOP_SCREENSHOT_TOOL,
  defaultVirtualDesktopConfig,
  type VirtualDesktopAction,
  type VirtualDesktopScreenshotOptions,
} from '../../../src/shared/virtual-desktop'
import type { VirtualDesktopAgent, VirtualDesktopObservation } from '../../domain/virtual-desktop'
import type { PiMessage } from './pi-coding-agent-adapter'
import {
  VIRTUAL_DESKTOP_DISABLED_GUIDELINES,
  VIRTUAL_DESKTOP_GUIDELINES,
  compactVirtualDesktopHistory,
  virtualDesktopToolDefinitions,
} from './pi-virtual-desktop-tools'

describe('pi-virtual-desktop-tools', () => {
  it('executes screenshot, action, action_sequence, and handoff tools with UI elements and image outputs', async () => {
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
    const ui = {
      windowTitle: 'Chrome',
      elements: [{ id: 'e1', role: 'edit', name: '搜索', x: 400, y: 80, width: 300, height: 32, enabled: true }],
    }
    const baseFrame = { sequence: 1, width: 1024, height: 640, mimeType: 'image/jpeg' as const, data: 'AAAA', capturedAt: 100 }
    const recordedShotOpts: Array<VirtualDesktopScreenshotOptions | undefined> = []
    const recordedActCalls: Array<{ action: VirtualDesktopAction; options?: VirtualDesktopScreenshotOptions }> = []
    const recordedSeqCalls: Array<{ steps: readonly VirtualDesktopAction[]; options?: VirtualDesktopScreenshotOptions }> = []

    const makeObs = (seq: number, opts?: VirtualDesktopScreenshotOptions): VirtualDesktopObservation => ({
      frame: { ...baseFrame, sequence: seq, width: opts?.detail === 'high' ? 1280 : 1024, height: opts?.detail === 'high' ? 800 : 640 },
      state,
      detail: opts?.crop ? 'high' : (opts?.detail ?? 'standard'),
      desktopWidth: 1280,
      desktopHeight: 800,
      coordWidth: opts?.detail === 'high' ? 1280 : 1024,
      coordHeight: opts?.detail === 'high' ? 800 : 640,
      ...(opts?.crop ? { crop: opts.crop } : {}),
      ui,
    })

    const agent: VirtualDesktopAgent = {
      width: 1280,
      height: 800,
      async screenshot(_signal, opts) {
        recordedShotOpts.push(opts)
        return makeObs(1, opts)
      },
      async act(action, _signal, opts) {
        recordedActCalls.push({ action, options: opts })
        return makeObs(2, opts)
      },
      async actSequence(steps, _signal, opts) {
        recordedSeqCalls.push({ steps, options: opts })
        return { ...makeObs(3, opts), completedSteps: steps.length, totalSteps: steps.length }
      },
      async requestHandoff() {
        return { resumed: true, frame: { ...baseFrame, sequence: 4 }, ui, note: 'ok' }
      },
    }

    const defs = virtualDesktopToolDefinitions(agent)
    assert.deepEqual(defs.map(d => d.name), [
      VIRTUAL_DESKTOP_SCREENSHOT_TOOL,
      VIRTUAL_DESKTOP_ACTION_TOOL,
      VIRTUAL_DESKTOP_ACTION_SEQUENCE_TOOL,
      VIRTUAL_DESKTOP_HANDOFF_TOOL,
    ])

    const shotRes = await defs[0].execute('c1', { detail: 'high', crop: { x: 100, y: 100, width: 200, height: 120 } }, undefined, undefined, undefined as never)
    assert.equal(shotRes.content.length, 2)
    assert.equal(shotRes.content[1].type, 'image')
    const shotJson = JSON.parse((shotRes.content[0] as { type: 'text'; text: string }).text)
    assert.equal(shotJson.detail, 'high')
    assert.deepEqual(shotJson.crop, { x: 100, y: 100, width: 200, height: 120 })
    assert.equal(shotJson.ui.elements[0].id, 'e1')
    assert.equal(recordedShotOpts[0]?.crop?.width, 200)

    const actRes = await defs[1].execute('c2', { action: 'click_element', elementId: 'e1', detail: 'high' }, undefined, undefined, undefined as never)
    assert.equal(actRes.content.length, 2)
    assert.equal(recordedActCalls[0]?.action.action, 'click_element')
    assert.equal(recordedActCalls[0]?.options?.detail, 'high')

    const seqRes = await defs[2].execute('c3', {
      steps: [
        { action: 'fill_element', elementId: 'e1', text: '通勤双肩包', submit: true },
        { action: 'wait', ms: 500 },
      ],
      detail: 'standard',
    }, undefined, undefined, undefined as never)
    assert.equal(seqRes.content.length, 2)
    assert.equal(seqRes.content[1].type, 'image')
    const seqJson = JSON.parse((seqRes.content[0] as { type: 'text'; text: string }).text)
    assert.equal(seqJson.completedSteps, 2)
    assert.equal(seqJson.totalSteps, 2)
    assert.equal(seqJson.ui.elements[0].name, '搜索')
    assert.equal(recordedSeqCalls[0]?.steps.length, 2)

    const handoffRes = await defs[3].execute('c4', { reason: '请扫码登录' }, undefined, undefined, undefined as never)
    assert.equal(handoffRes.content.length, 2)
    const handoffJson = JSON.parse((handoffRes.content[0] as { type: 'text'; text: string }).text)
    assert.equal(handoffJson.ui.elements[0].id, 'e1')
  })

  it('compacts older virtual desktop screenshots across single and batched tools while retaining the latest N frames', () => {
    const makeResult = (idx: number, toolName: string): PiMessage => ({
      role: 'toolResult',
      toolCallId: `id-${idx}`,
      toolName,
      isError: false,
      timestamp: idx,
      content: [
        { type: 'text', text: `step-${idx}` },
        { type: 'image', mimeType: 'image/jpeg', data: `IMG_${idx}` },
      ],
    })
    const history = [
      makeResult(1, VIRTUAL_DESKTOP_SCREENSHOT_TOOL),
      makeResult(2, VIRTUAL_DESKTOP_ACTION_TOOL),
      makeResult(3, VIRTUAL_DESKTOP_ACTION_SEQUENCE_TOOL),
      makeResult(4, VIRTUAL_DESKTOP_ACTION_SEQUENCE_TOOL),
      makeResult(5, VIRTUAL_DESKTOP_ACTION_TOOL),
    ]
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

  it('instructs the model on connector fallback, UI elements, batching, crop zoom, and busy/stopped states', () => {
    const prompt = VIRTUAL_DESKTOP_GUIDELINES.join('\n')
    assert.match(prompt, /Windows 隔离会话不抢占主桌面键鼠/u)
    assert.match(prompt, /macOS 默认虚拟副屏.*临时占用键鼠/u)
    assert.match(prompt, /连接器或内置浏览器/u)
    assert.match(prompt, /严禁仅以“连接器不支持 \/ 未连接 \/ 无法打开”为由直接结束/u)
    assert.match(prompt, /主动询问用户是否需要改用「电脑操控（本地虚拟桌面）」/u)
    assert.match(prompt, /用户确认改用电脑操控后，直接执行虚拟桌面工具/u)
    assert.match(prompt, /正被其他任务使用/u)
    assert.match(prompt, /虚拟桌面操控已停止/u)
    assert.match(prompt, /virtual_desktop_action_sequence/u)
    assert.match(prompt, /click_element/u)
    assert.match(prompt, /fill_element/u)
    assert.match(prompt, /crop/u)
    assert.match(prompt, /ui\.elements/u)
    assert.match(prompt, /自动复用虚拟桌面内已登录的微信/u)
  })
})
