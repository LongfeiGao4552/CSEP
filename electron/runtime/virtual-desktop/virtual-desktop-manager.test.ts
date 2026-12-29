import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
  VIRTUAL_DESKTOP_ACTION_SEQUENCE_TOOL,
  VIRTUAL_DESKTOP_ACTION_TOOL,
  VIRTUAL_DESKTOP_HANDOFF_TOOL,
  VIRTUAL_DESKTOP_SCREENSHOT_TOOL,
  defaultVirtualDesktopConfig,
  type VirtualDesktopAction,
  type VirtualDesktopConfig,
  type VirtualDesktopState,
  type VirtualDesktopUiSnapshot,
} from '../../../src/shared/virtual-desktop'
import { trackToolProgress } from '../arrangement-tool-progress'
import {
  VirtualDesktopBlockedError,
  VirtualDesktopBusyError,
  VirtualDesktopChildSessionsDisabledError,
  VirtualDesktopCredentialRequiredError,
  VirtualDesktopStopped,
  type VirtualDesktopCaptureOptions,
  type VirtualDesktopDriver,
  type VirtualDesktopSettingsPort,
} from '../../domain/virtual-desktop'
import { VirtualDesktopManager } from './virtual-desktop-manager'

function createFakeSettings(initial?: Partial<VirtualDesktopConfig>): VirtualDesktopSettingsPort & { secret?: string } {
  let config: VirtualDesktopConfig = { ...defaultVirtualDesktopConfig(), ...initial }
  const store: VirtualDesktopSettingsPort & { secret?: string } = {
    secret: undefined,
    async read() {
      return { config: { ...config, blockedApps: [...config.blockedApps] }, hasSavedCredential: !!store.secret }
    },
    async writeConfig(next) {
      config = { ...next, blockedApps: [...next.blockedApps] }
    },
    async readCredential() { return store.secret },
    async writeCredential(secret) { store.secret = secret },
    async clearCredential() { store.secret = undefined },
  }
  return store
}

function createFakeDriver() {
  const actions: VirtualDesktopAction[] = []
  let started = 0
  let stopped = 0
  let frames = 0
  let lastCredential: string | undefined

  const driver: VirtualDesktopDriver = {
    platform: 'win32',
    async probe() {
      return { ready: true, summary: 'ready', childSessionsEnabled: true, rdpControlAvailable: true, helperCompiled: true }
    },
    async start(options) {
      started++
      lastCredential = options.credential
      return { width: options.width, height: options.height, transport: 'in-session-pipe' }
    },
    async captureFrame() {
      frames++
      return { width: 1280, height: 800, mimeType: 'image/jpeg', data: Buffer.from(`frame-${frames}`).toString('base64'), capturedAt: Date.now() }
    },
    async performAction(action) {
      actions.push(action)
    },
    async stop() {
      stopped++
    },
  }

  return { driver, actions, getStats: () => ({ started, stopped, frames, lastCredential }) }
}

describe('VirtualDesktopManager', () => {
  it('connects locally, executes actions, blocks sensitive apps, and never leaks credentials into state', async () => {
    const settings = createFakeSettings({ enabled: true })
    const { driver, actions, getStats } = createFakeDriver()
    const states: VirtualDesktopState[] = []
    const manager = new VirtualDesktopManager({
      driver,
      settings,
      settleAfterActionMs: 0,
      onStateChanged: s => states.push(s),
    })

    const cfg = await manager.command({ action: 'configure', config: { enabled: true }, credential: 'top-secret-pw' })
    assert.equal(cfg.state.hasSavedCredential, true)
    assert.equal(JSON.stringify(cfg.state).includes('top-secret-pw'), false)

    const abort = new AbortController()
    const agent = await manager.acquireAgent('task-1', abort.signal)
    assert.ok(agent)

    const shot = await agent.screenshot()
    assert.equal(shot.frame.sequence, 1)
    assert.equal(getStats().started, 1)
    assert.equal(getStats().lastCredential, 'top-secret-pw')

    const clicked = await agent.act({ action: 'click', x: 320, y: 240 })
    assert.equal(clicked.frame.sequence, 2)
    assert.equal(actions.length, 1)
    assert.deepEqual(clicked.state.lastCursor, { x: 320, y: 240 })

    await assert.rejects(
      () => agent.act({ action: 'launch_app', target: '1Password.exe' }),
      VirtualDesktopBlockedError,
    )
    await assert.rejects(
      () => agent.act({ action: 'launch_app', target: 'explorer', args: ['regedit.exe'] }),
      VirtualDesktopBlockedError,
    )
    await assert.rejects(
      () => agent.act({ action: 'launch_app', target: 'powershell', args: ['-Command', 'whoami'] }),
      /命令行、脚本解释器/u,
    )
    await assert.rejects(
      () => agent.act({ action: 'launch_app', target: 'chrome', args: ['file:///C:/Windows/win.ini'] }),
      /高风险协议/u,
    )
    await assert.rejects(
      () => agent.act({ action: 'launch_app', target: '\\\\attacker\\share\\evil.exe' }),
      /网络共享路径/u,
    )
    await assert.rejects(
      () => agent.act({ action: 'launch_app', target: 'chrome', args: ['--gpu-launcher=calc'] }),
      /受限制的浏览器或调试选项/u,
    )
    assert.equal(actions.length, 1)

    await manager.stopAll()
    assert.equal(getStats().stopped, 1)
    assert.ok(states.length > 0)
  })

  it('pauses AI cleanly during human takeover and resumes when handed back', async () => {
    const settings = createFakeSettings({ enabled: true })
    const { driver, actions } = createFakeDriver()
    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })

    const abort = new AbortController()
    const agent = await manager.acquireAgent('task-2', abort.signal)
    assert.ok(agent)
    await agent.screenshot()

    const taken = await manager.command({ action: 'takeover' })
    assert.equal(taken.state.status, 'takeover')

    // AI action blocks while in human takeover
    let aiCompleted = false
    const aiPromise = agent.act({ action: 'click', x: 100, y: 100 }).then(res => {
      aiCompleted = true
      return res
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(aiCompleted, false)

    // User manual input works during takeover
    await manager.command({ action: 'input', event: { action: 'type_text', text: '验证码1234' } })
    assert.equal(actions.length, 1)
    assert.equal(actions[0].action, 'type_text')

    // Hand control back to AI
    await manager.command({ action: 'resume' })
    const aiRes = await aiPromise
    assert.equal(aiCompleted, true)
    assert.equal(actions.length, 2)
    assert.equal(actions[1].action, 'click')
    assert.equal(aiRes.state.status, 'running')
  })

  it('supports AI handoff request with resume and cancel paths', async () => {
    const settings = createFakeSettings({ enabled: true })
    const { driver } = createFakeDriver()
    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })

    const abort = new AbortController()
    const agent = await manager.acquireAgent('task-3', abort.signal)
    assert.ok(agent)

    const handoffPromise = agent.requestHandoff('请扫码登录 BOSS 直聘')
    await new Promise(resolve => setTimeout(resolve, 20))
    const midState = await manager.getState()
    assert.equal(midState.status, 'handoff')
    assert.equal(midState.handoffReason, '请扫码登录 BOSS 直聘')

    await manager.command({ action: 'resume' })
    const outcome = await handoffPromise
    assert.equal(outcome.resumed, true)
    assert.ok(outcome.frame)

    const cancelPromise = agent.requestHandoff('请确认支付')
    await new Promise(resolve => setTimeout(resolve, 20))
    await manager.command({ action: 'cancelHandoff' })
    const cancelled = await cancelPromise
    assert.equal(cancelled.resumed, false)
  })

  it('dispatches fast human inputs without waiting behind an in-flight screenshot and exposes local stream endpoint', async () => {
    const settings = createFakeSettings({ enabled: true })
    const fastInputs: VirtualDesktopAction[] = []
    let releaseCapture!: () => void
    let streamStarts = 0
    let streamStops = 0
    let firstCapture = true

    const driver: VirtualDesktopDriver = {
      platform: 'win32',
      async probe() {
        return { ready: true, summary: 'ready' }
      },
      async start(options) {
        return { width: options.width, height: options.height, transport: 'in-session-pipe' }
      },
      async captureFrame() {
        if (firstCapture) {
          firstCapture = false
          return { width: 1280, height: 800, mimeType: 'image/jpeg', data: Buffer.from('init').toString('base64'), capturedAt: Date.now() }
        }
        await new Promise<void>(resolve => { releaseCapture = resolve })
        return { width: 1280, height: 800, mimeType: 'image/jpeg', data: Buffer.from('slow').toString('base64'), capturedAt: Date.now() }
      },
      async performAction() {
        return
      },
      sendFastInput(action) {
        fastInputs.push(action)
      },
      startFrameStream() {
        streamStarts++
      },
      stopFrameStream() {
        streamStops++
      },
      async stop() {
        return
      },
    }

    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })
    try {
      const started = await manager.command({ action: 'start' })
      assert.ok(started.state.stream?.url.startsWith('ws://127.0.0.1:'))
      assert.ok((started.state.stream?.token.length ?? 0) >= 16)

      // Human input must be blocked in read-only 'ready' preview until user explicitly clicks takeover
      await assert.rejects(
        () => manager.command({ action: 'input', event: { action: 'click', x: 120, y: 180 } }),
        /接管操作/u,
      )
      assert.equal(fastInputs.length, 0)

      await manager.command({ action: 'takeover' })

      // Hold opChain with a slow screenshot capture
      const pendingShot = manager.command({ action: 'captureFrame' })
      await new Promise(resolve => setTimeout(resolve, 15))

      // Fast mouse move/down/up must complete immediately without waiting for releaseCapture
      await manager.command({ action: 'input', event: { action: 'move', x: 120, y: 180 } })
      await manager.command({ action: 'input', event: { action: 'mouse_down', x: 120, y: 180, button: 'left' } })
      await manager.command({ action: 'input', event: { action: 'mouse_up', x: 120, y: 180, button: 'left' } })
      assert.equal(fastInputs.length, 3)

      releaseCapture()
      await pendingShot

      // launch_app routes through performAction (not fire-and-forget fast input) so errors surface cleanly
      await manager.command({ action: 'input', event: { action: 'launch_app', target: 'chrome' } })
      assert.equal(fastInputs.length, 3)

      // Ending takeover locks manual input again
      await manager.command({ action: 'resume' })
      await assert.rejects(
        () => manager.command({ action: 'input', event: { action: 'click', x: 120, y: 180 } }),
        /接管操作/u,
      )
    } finally {
      await manager.stopAll()
      assert.equal(streamStarts, 0)
      assert.equal(streamStops, 0)
    }
  })

  it('pauses AI in auth_required state on credential error and resumes automatically after inline submitCredential', async () => {
    const settings = createFakeSettings({ enabled: true })
    let attempts = 0
    const driver: VirtualDesktopDriver = {
      platform: 'win32',
      async probe() {
        return { ready: true, summary: 'ready' }
      },
      async start(options) {
        attempts++
        if (options.credential !== 'correct-ms-pass') {
          throw new VirtualDesktopCredentialRequiredError('需要输入 Microsoft 账户密码', {
            accountName: 'MicrosoftAccount\\user@example.com',
            isMicrosoftAccount: true,
          })
        }
        return { width: options.width, height: options.height, transport: 'in-session-pipe' }
      },
      async captureFrame() {
        return { width: 1280, height: 800, mimeType: 'image/jpeg', data: Buffer.from('ok').toString('base64'), capturedAt: Date.now() }
      },
      async performAction() { return },
      async stop() { return },
    }

    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })
    try {
      const abort = new AbortController()
      const agent = await manager.acquireAgent('task-auth', abort.signal)
      assert.ok(agent)

      const shotPromise = agent.screenshot()
      await new Promise(resolve => setTimeout(resolve, 25))
      const waitingState = await manager.getState()
      assert.equal(waitingState.status, 'auth_required')
      assert.equal(waitingState.authPrompt?.accountName, 'MicrosoftAccount\\user@example.com')
      assert.equal(waitingState.authPrompt?.isMicrosoftAccount, true)

      // Wrong password stays in auth_required with inline error without breaking the paused AI task
      const badRes = await manager.command({ action: 'submitCredential', username: 'MicrosoftAccount\\user@example.com', password: 'wrong' })
      assert.equal(badRes.state.status, 'auth_required')
      assert.ok(badRes.state.authPrompt?.lastError)
      assert.equal(JSON.stringify(badRes.state).includes('wrong'), false)

      // Correct password saves encrypted credential, connects, and resumes the waiting AI call
      const goodRes = await manager.command({ action: 'submitCredential', username: 'MicrosoftAccount\\user@example.com', password: 'correct-ms-pass' })
      assert.equal(goodRes.state.status, 'running')
      assert.equal(goodRes.state.authPrompt, null)
      assert.equal(JSON.stringify(goodRes.state).includes('correct-ms-pass'), false)

      const shot = await shotPromise
      assert.equal(shot.frame.sequence, 2)
      assert.equal(attempts, 3)
    } finally {
      await manager.stopAll()
    }
  })

  it('defaults macOS to zero-config virtual display and forwards permission settings actions', async () => {
    const settings = createFakeSettings()
    const openedTargets: string[] = []
    const driver: VirtualDesktopDriver = {
      platform: 'darwin',
      async probe() {
        return {
          ready: false,
          transport: 'macos-virtual-display',
          screenRecordingGranted: false,
          accessibilityGranted: true,
          summary: '请在 macOS 系统设置中授权屏幕录制。',
        }
      },
      async openSystemSettings(target) {
        openedTargets.push(target)
      },
      async start(options) {
        return { width: options.width, height: options.height, transport: options.mode }
      },
      async captureFrame() {
        return { width: 1280, height: 800, mimeType: 'image/jpeg', data: Buffer.from('mac').toString('base64'), capturedAt: Date.now() }
      },
      async performAction() { return },
      async stop() { return },
    }
    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })
    const initial = await manager.getState()
    assert.equal(initial.backendMode, 'macos-virtual-display')
    assert.equal(initial.config.macosMode, 'macos-virtual-display')

    const probed = await manager.command({ action: 'probe' })
    assert.equal(probed.state.diagnostics?.screenRecordingGranted, false)
    assert.equal(probed.state.diagnostics?.accessibilityGranted, true)

    await manager.command({ action: 'openSystemSettings', target: 'screen-recording' })
    assert.deepEqual(openedTargets, ['screen-recording'])
  })

  it('automatically closes the virtual desktop session when the owning task finishes, without stopping unused sessions', async () => {
    const settings = createFakeSettings({ enabled: true })
    const { driver, getStats } = createFakeDriver()
    const states: VirtualDesktopState[] = []
    const manager = new VirtualDesktopManager({
      driver,
      settings,
      settleAfterActionMs: 0,
      onStateChanged: s => states.push(s),
    })

    // Turn 1: ordinary chat turn that acquires agent but never opens virtual desktop -> releaseTask does not call driver.stop()
    const abort1 = new AbortController()
    const agent1 = await manager.acquireAgent('task-text-only', abort1.signal)
    assert.ok(agent1)
    await manager.releaseTask('task-text-only')
    assert.equal(getStats().started, 0)
    assert.equal(getStats().stopped, 0)
    assert.equal((await manager.getState()).status, 'idle')
    assert.equal((await manager.getState()).activeTaskId, null)

    // Turn 2: task uses virtual desktop -> releaseTask automatically stops session and clears activeTaskId/stream
    const abort2 = new AbortController()
    const agent2 = await manager.acquireAgent('task-vd-run', abort2.signal)
    assert.ok(agent2)
    await agent2.screenshot()
    assert.equal(getStats().started, 1)
    assert.equal((await manager.getState()).status, 'running')

    // Releasing an unrelated task id must not close the active session
    await manager.releaseTask('task-stale')
    assert.equal(getStats().stopped, 0)
    assert.equal((await manager.getState()).status, 'running')

    // Finishing the owning task closes the virtual desktop cleanly
    await manager.releaseTask('task-vd-run')
    assert.equal(getStats().stopped, 1)
    const after = await manager.getState()
    assert.equal(after.status, 'idle')
    assert.equal(after.activeTaskId, null)
    assert.equal(after.stream, null)
    assert.equal(states.at(-1)?.status, 'idle')
  })

  it('cancels an in-flight start cleanly when releaseTask runs before driver.start finishes', async () => {
    const settings = createFakeSettings({ enabled: true })
    let resolveStart!: (val: { width: number; height: number; transport: string }) => void
    let stops = 0
    const driver: VirtualDesktopDriver = {
      platform: 'win32',
      async probe() { return { ready: true, summary: 'ready' } },
      start() {
        return new Promise(resolve => { resolveStart = resolve })
      },
      async captureFrame() {
        return { width: 1280, height: 800, mimeType: 'image/jpeg', data: '', capturedAt: Date.now() }
      },
      async performAction() { return },
      async stop() { stops++ },
    }
    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })
    const abort = new AbortController()
    const agent = await manager.acquireAgent('task-cancel-start', abort.signal)
    assert.ok(agent)

    const shotPromise = agent.screenshot().catch(() => null)
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal((await manager.getState()).status, 'starting')

    await manager.releaseTask('task-cancel-start')
    assert.equal((await manager.getState()).status, 'idle')

    // Even when the superseded driver.start resolves afterwards, it must be torn down and never flip state back to running
    resolveStart({ width: 1280, height: 800, transport: 'in-session-pipe' })
    await shotPromise
    await new Promise(resolve => setTimeout(resolve, 15))
    const finalState = await manager.getState()
    assert.equal(finalState.status, 'idle')
    assert.equal(finalState.activeTaskId, null)
    assert.ok(stops >= 2)
  })

  it('does not let concurrent ordinary chats interrupt or close an active virtual desktop task', async () => {
    const settings = createFakeSettings({ enabled: true })
    const { driver, actions, getStats } = createFakeDriver()
    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })

    const abortA = new AbortController()
    const agentA = await manager.acquireAgent('task-a', abortA.signal)
    assert.ok(agentA)
    await agentA.screenshot()
    assert.equal((await manager.getState()).activeTaskId, 'task-a')

    // Task B starts and finishes an ordinary text-only turn without touching virtual desktop tools
    const abortB = new AbortController()
    const agentB = await manager.acquireAgent('task-chat-only', abortB.signal)
    assert.ok(agentB)
    assert.equal((await manager.getState()).activeTaskId, 'task-a')
    await manager.releaseTask('task-chat-only')

    // Task A must remain completely unaffected and continue operating
    assert.equal(getStats().stopped, 0)
    assert.equal((await manager.getState()).activeTaskId, 'task-a')
    assert.equal((await manager.getState()).status, 'running')
    const actRes = await agentA.act({ action: 'click', x: 100, y: 200 })
    assert.equal(actRes.state.activeTaskId, 'task-a')
    assert.equal(actions.length, 1)

    await manager.releaseTask('task-a')
    assert.equal(getStats().stopped, 1)
    assert.equal((await manager.getState()).activeTaskId, null)
  })

  it('rejects a second task with VirtualDesktopBusyError without preempting the active owner, then allows it after release or stop', async () => {
    const settings = createFakeSettings({ enabled: true })
    const { driver, actions, getStats } = createFakeDriver()
    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })

    const abortA = new AbortController()
    const abortB = new AbortController()
    const agentA = await manager.acquireAgent('task-a', abortA.signal)
    const agentB = await manager.acquireAgent('task-b', abortB.signal)
    assert.ok(agentA && agentB)

    // Task A claims the virtual desktop on first real use
    await agentA.screenshot()
    assert.equal((await manager.getState()).activeTaskId, 'task-a')

    // Task B is immediately rejected across all entrypoints without disturbing Task A
    await assert.rejects(() => agentB.screenshot(), (err: unknown) => {
      assert.ok(err instanceof VirtualDesktopBusyError)
      assert.equal(err.activeTaskId, 'task-a')
      assert.match(err.message, /当前虚拟桌面正被其他任务使用/u)
      return true
    })
    await assert.rejects(() => agentB.act({ action: 'click', x: 10, y: 10 }), VirtualDesktopBusyError)
    await assert.rejects(() => agentB.requestHandoff('请登录'), VirtualDesktopBusyError)
    await assert.rejects(() => manager.command({ action: 'start', taskId: 'task-b' }), VirtualDesktopBusyError)

    // Even when Task A is paused in manual takeover, Task B rejects immediately rather than blocking on Task A's barrier
    await manager.command({ action: 'takeover' })
    await assert.rejects(() => agentB.screenshot(), VirtualDesktopBusyError)
    await manager.command({ action: 'resume' })

    // Task A still owns the session and can continue without interruption
    const continued = await agentA.act({ action: 'click', x: 240, y: 180 })
    assert.equal(continued.state.activeTaskId, 'task-a')
    assert.equal(actions.length, 1)

    // User clicks stop on Task A: Task A's same turn stays stopped, while Task B can now cleanly claim the desktop
    await manager.command({ action: 'stop' })
    assert.equal(getStats().stopped, 1)
    await assert.rejects(() => agentA.screenshot(), VirtualDesktopStopped)

    const shotB = await agentB.screenshot()
    assert.equal(shotB.state.activeTaskId, 'task-b')
    assert.equal(shotB.state.status, 'running')
    assert.equal(getStats().started, 2)

    await manager.releaseTask('task-b')
    assert.equal((await manager.getState()).activeTaskId, null)
  })

  it('allows only one winner when two tasks invoke virtual desktop concurrently on the same tick', async () => {
    const settings = createFakeSettings({ enabled: true })
    const { driver, getStats } = createFakeDriver()
    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })

    const abortA = new AbortController()
    const abortB = new AbortController()
    const agentA = await manager.acquireAgent('task-race-a', abortA.signal)
    const agentB = await manager.acquireAgent('task-race-b', abortB.signal)
    assert.ok(agentA && agentB)

    const [resA, resB] = await Promise.allSettled([agentA.screenshot(), agentB.screenshot()])
    assert.equal(resA.status, 'fulfilled')
    assert.equal(resB.status, 'rejected')
    assert.ok(resB.reason instanceof VirtualDesktopBusyError)
    assert.equal(getStats().started, 1)
    assert.equal((await manager.getState()).activeTaskId, 'task-race-a')

    await manager.releaseTask('task-race-a')
  })

  it('projects specific user-facing tool timeline labels without exposing coordinates, text, or delays', () => {
    const project = trackToolProgress()
    const start = (toolId: string, toolName: string, input: Record<string, unknown>, toolSummary?: string) =>
      project({
        taskId: 't1',
        runId: 'r1',
        subscriptionId: 's1',
        sequence: 1,
        occurredAt: 1,
        type: 'tool_execution_start',
        data: { toolId, toolName, input, ...(toolSummary ? { toolSummary } : {}) },
      }).data as { toolDetail?: { label?: string; summary?: string } }

    assert.deepEqual(start('1', VIRTUAL_DESKTOP_SCREENSHOT_TOOL, {}).toolDetail, { label: '查看虚拟桌面画面' })
    assert.deepEqual(start('2', VIRTUAL_DESKTOP_ACTION_TOOL, { action: 'click', x: 1231, y: 718 }).toolDetail, { label: '点击虚拟桌面页面' })
    assert.deepEqual(start('3', VIRTUAL_DESKTOP_ACTION_TOOL, { action: 'wait', ms: 2000 }).toolDetail, { label: '等待虚拟桌面响应' })
    assert.deepEqual(start('4', VIRTUAL_DESKTOP_ACTION_TOOL, { action: 'type_text', text: 'secret-123' }).toolDetail, { label: '向虚拟桌面输入文字' })
    assert.deepEqual(start('5', VIRTUAL_DESKTOP_ACTION_TOOL, { action: 'scroll', x: 500, y: 400, deltaY: 300 }).toolDetail, { label: '向下滚动虚拟桌面' })
    assert.deepEqual(start('6', VIRTUAL_DESKTOP_ACTION_TOOL, { action: 'launch_app', target: 'https://www.taobao.com/item?token=secret' }).toolDetail, { label: '打开虚拟桌面网页 www.taobao.com' })
    assert.deepEqual(start('7', VIRTUAL_DESKTOP_ACTION_TOOL, { action: 'launch_app', target: 'chrome' }, '打开浏览器搜索选品').toolDetail, { summary: '打开浏览器搜索选品', label: '打开虚拟桌面应用' })
    assert.deepEqual(start('8', VIRTUAL_DESKTOP_HANDOFF_TOOL, { reason: '请扫码' }).toolDetail, { label: '等待你接管虚拟桌面' })
    assert.deepEqual(start('9', VIRTUAL_DESKTOP_SCREENSHOT_TOOL, { detail: 'high' }).toolDetail, { label: '高清查看虚拟桌面画面' })
    assert.deepEqual(start('10', VIRTUAL_DESKTOP_SCREENSHOT_TOOL, { crop: { x: 100, y: 120, width: 200, height: 150 } }).toolDetail, { label: '放大查看虚拟桌面区域' })
    assert.deepEqual(start('11', VIRTUAL_DESKTOP_ACTION_TOOL, { action: 'click_element', elementId: 'e2', detail: 'high' }).toolDetail, { label: '点击虚拟桌面控件' })
    assert.deepEqual(start('12', VIRTUAL_DESKTOP_ACTION_TOOL, { action: 'click_element', name: '确认', doubleClick: true }).toolDetail, { label: '双击虚拟桌面控件' })
    assert.deepEqual(start('13', VIRTUAL_DESKTOP_ACTION_TOOL, { action: 'fill_element', name: '搜索', text: 'secret-text' }).toolDetail, { label: '填写虚拟桌面输入框' })
    assert.deepEqual(start('14', VIRTUAL_DESKTOP_ACTION_SEQUENCE_TOOL, {
      steps: [
        { action: 'fill_element', elementId: 'e1', text: '敏感词' },
        { action: 'press_key', key: 'Enter' },
        { action: 'wait', ms: 500 },
      ],
    }).toolDetail, { label: '连续执行 3 步虚拟桌面操作' })
  })

  it('scales standard/high/cropped screenshots, maps AI coordinates back to native desktop pixels, and redacts UI snapshots', async () => {
    const settings = createFakeSettings({ enabled: true })
    const captureCalls: Array<VirtualDesktopCaptureOptions | undefined> = []
    const performedActions: VirtualDesktopAction[] = []
    let uiSnapshot: VirtualDesktopUiSnapshot = {
      windowTitle: 'ERP 控制台 https://erp.internal/?token=topsecret123',
      processName: 'chrome',
      elements: [
        { id: 'e1', role: 'edit', name: '搜索框', x: 640, y: 200, width: 400, height: 40, value: 'https://a.test/?api_key=abc999', enabled: true },
        { id: 'e2', role: 'button', name: '查询', x: 1120, y: 720, width: 100, height: 40, enabled: true },
      ],
    }

    const driver: VirtualDesktopDriver = {
      platform: 'win32',
      async probe() { return { ready: true, summary: 'ready' } },
      async start(options) { return { width: options.width, height: options.height, transport: 'in-session-pipe' } },
      async captureFrame(_signal, options) {
        captureCalls.push(options)
        const w = options?.crop ? options.crop.width : (options?.targetWidth ?? 1280)
        const h = options?.crop ? options.crop.height : (options?.targetHeight ?? 800)
        return { width: w, height: h, mimeType: 'image/jpeg', data: Buffer.from(`${w}x${h}`).toString('base64'), capturedAt: Date.now() }
      },
      async performAction(action) { performedActions.push(action) },
      async inspectUiElements() { return uiSnapshot },
      async stop() { return },
    }

    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })
    const abort = new AbortController()
    const agent = await manager.acquireAgent('task-scale', abort.signal)
    assert.ok(agent)

    // Default standard tier: captures 1024x640 at quality 62 and projects UI elements into 1024x640 space
    const standardObs = await agent.screenshot()
    assert.equal(standardObs.detail, 'standard')
    assert.equal(standardObs.frame.width, 1024)
    assert.equal(standardObs.frame.height, 640)
    assert.equal(standardObs.coordWidth, 1024)
    assert.equal(standardObs.coordHeight, 640)
    assert.equal(standardObs.desktopWidth, 1280)
    assert.equal(standardObs.desktopHeight, 800)
    assert.equal(captureCalls[0]?.quality, 62)
    assert.equal(captureCalls[0]?.targetWidth, 1024)
    assert.equal(captureCalls[0]?.targetHeight, 640)
    assert.equal(standardObs.ui?.elements[0]?.x, 512)
    assert.equal(standardObs.ui?.elements[0]?.y, 160)
    assert.doesNotMatch(standardObs.ui?.windowTitle ?? '', /topsecret123/u)
    assert.doesNotMatch(standardObs.ui?.elements[0]?.value ?? '', /abc999/u)

    // Clicking at (512, 320) in 1024x640 space maps accurately to (640, 400) in native 1280x800 desktop
    await agent.act({ action: 'click', x: 512, y: 320 })
    assert.deepEqual(performedActions[0], { action: 'click', x: 640, y: 400 })
    assert.deepEqual((await manager.getState()).lastCursor, { x: 640, y: 400 })

    // Regional crop maps logical (400, 100, 240, 120) -> native (500, 125, 300, 150) at quality 88,
    // preserves 1024x640 full-screen coord space, and filters UI elements inside the crop
    const cropObs = await agent.screenshot(undefined, { crop: { x: 400, y: 100, width: 240, height: 120 } })
    assert.equal(cropObs.detail, 'high')
    assert.deepEqual(captureCalls.at(-1)?.crop, { x: 500, y: 125, width: 300, height: 150 })
    assert.equal(captureCalls.at(-1)?.quality, 88)
    assert.equal(cropObs.frame.width, 300)
    assert.equal(cropObs.frame.height, 150)
    assert.equal(cropObs.coordWidth, 1024)
    assert.equal(cropObs.coordHeight, 640)
    assert.deepEqual(cropObs.ui?.elements.map(e => e.id), ['e1'])

    // High-res full screenshot switches active coord space to 1280x800 at quality 86
    const highObs = await agent.screenshot(undefined, { detail: 'high' })
    assert.equal(highObs.frame.width, 1280)
    assert.equal(highObs.frame.height, 800)
    assert.equal(highObs.coordWidth, 1280)
    assert.equal(highObs.coordHeight, 800)
    assert.equal(captureCalls.at(-1)?.quality, 86)

    await agent.act({ action: 'click', x: 640, y: 400 })
    assert.deepEqual(performedActions[1], { action: 'click', x: 640, y: 400 })

    // Downscaled standard (1024x640) and cropped AI screenshots must never replace the native preview frame
    await agent.screenshot(undefined, { detail: 'standard' })
    const takeoverAfterStandard = await manager.command({ action: 'takeover' })
    assert.equal(takeoverAfterStandard.frame?.width, 1280)
    assert.equal(takeoverAfterStandard.frame?.height, 800)
    await manager.command({ action: 'resume' })

    // Silence unused-assignment lint
    uiSnapshot = { elements: [] }
    assert.equal(uiSnapshot.elements.length, 0)
    await manager.stopAll()
  })

  it('resolves click_element and fill_element from UIA/AX control trees with live refresh fallback and exact native coordinates', async () => {
    const settings = createFakeSettings({ enabled: true })
    const performedActions: VirtualDesktopAction[] = []
    let inspectCalls = 0
    let currentUi: VirtualDesktopUiSnapshot = {
      windowTitle: '采购系统',
      elements: [
        { id: 'e1', role: 'edit', name: '商品搜索', x: 641, y: 183, width: 320, height: 34, enabled: true },
        { id: 'e2', role: 'button', name: '筛选', x: 960, y: 183, width: 80, height: 34, enabled: true },
      ],
    }

    const driver: VirtualDesktopDriver = {
      platform: 'win32',
      async probe() { return { ready: true, summary: 'ready' } },
      async start(options) { return { width: options.width, height: options.height, transport: 'in-session-pipe' } },
      async captureFrame(_signal, options) {
        const w = options?.targetWidth ?? 1280
        const h = options?.targetHeight ?? 800
        return { width: w, height: h, mimeType: 'image/jpeg', data: Buffer.from('img').toString('base64'), capturedAt: Date.now() }
      },
      async performAction(action) { performedActions.push(action) },
      async inspectUiElements() {
        inspectCalls++
        return currentUi
      },
      async stop() { return },
    }

    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })
    const abort = new AbortController()
    const agent = await manager.acquireAgent('task-ui', abort.signal)
    assert.ok(agent)

    await agent.screenshot()
    assert.equal(inspectCalls, 1)

    // fill_element by elementId hits cached exact native coordinates (641, 183) without an extra inspect call
    await agent.act({ action: 'fill_element', elementId: 'e1', text: '笔记本电脑', clear: true, submit: true })
    assert.deepEqual(performedActions.slice(0, 5), [
      { action: 'click', x: 641, y: 183, button: 'left' },
      { action: 'hotkey', keys: ['ctrl', 'a'] },
      { action: 'press_key', key: 'Backspace' },
      { action: 'type_text', text: '笔记本电脑' },
      { action: 'press_key', key: 'Enter' },
    ])

    // Dynamic dialog appears with a new button not in the cached snapshot: name lookup triggers live UI refresh once
    currentUi = {
      windowTitle: '确认弹窗',
      elements: [{ id: 'e1', role: 'button', name: '确认导出', x: 700, y: 480, width: 90, height: 32, enabled: true }],
    }
    await agent.act({ action: 'click_element', name: '确认导出', doubleClick: true })
    assert.deepEqual(performedActions[5], { action: 'double_click', x: 700, y: 480 })

    // Missing selector fields or unknown element rejects cleanly
    await assert.rejects(
      () => agent.act({ action: 'click_element' }),
      /elementId 或 name/u,
    )
    await assert.rejects(
      () => agent.act({ action: 'click_element', name: '不存在的按钮' }),
      /未在当前窗口控件树中找到目标控件/u,
    )

    // Human input rejects element-selector actions
    await manager.command({ action: 'takeover' })
    await assert.rejects(
      () => manager.command({ action: 'input', event: { action: 'click_element', elementId: 'e1' } }),
      /人工手动操作/u,
    )

    await manager.stopAll()
  })

  it('executes actSequence in one capture, validates all steps up front, and pauses cleanly mid-batch on takeover', async () => {
    const settings = createFakeSettings({ enabled: true })
    const performedActions: VirtualDesktopAction[] = []
    let captureCount = 0
    let onStep1!: () => void
    const step1Started = new Promise<void>(resolve => { onStep1 = resolve })
    let releaseStep1!: () => void
    const step1Gate = new Promise<void>(resolve => { releaseStep1 = resolve })

    const driver: VirtualDesktopDriver = {
      platform: 'win32',
      async probe() { return { ready: true, summary: 'ready' } },
      async start(options) { return { width: options.width, height: options.height, transport: 'in-session-pipe' } },
      async captureFrame(_signal, options) {
        captureCount++
        const w = options?.targetWidth ?? 1280
        const h = options?.targetHeight ?? 800
        return { width: w, height: h, mimeType: 'image/jpeg', data: Buffer.from(`f-${captureCount}`).toString('base64'), capturedAt: Date.now() }
      },
      async performAction(action) {
        performedActions.push(action)
        if (action.action === 'type_text' && action.text === 'hold-step') {
          onStep1()
          await step1Gate
        }
      },
      async inspectUiElements() {
        return {
          windowTitle: '搜索页',
          elements: [{ id: 'e1', role: 'edit', name: '关键词', x: 500, y: 120, width: 280, height: 32, enabled: true }],
        }
      },
      async stop() { return },
    }

    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })
    const abortA = new AbortController()
    const abortB = new AbortController()
    const agentA = await manager.acquireAgent('task-seq-a', abortA.signal)
    const agentB = await manager.acquireAgent('task-seq-b', abortB.signal)
    assert.ok(agentA && agentB)

    await agentA.screenshot()
    assert.equal(captureCount, 1)

    // Pre-validation rejects a batch containing a blocked app BEFORE step 1 runs
    await assert.rejects(
      () => agentA.actSequence([
        { action: 'click', x: 100, y: 100 },
        { action: 'launch_app', target: '1Password.exe' },
      ]),
      VirtualDesktopBlockedError,
    )
    assert.equal(performedActions.length, 0)
    assert.equal(captureCount, 1)

    // Normal 3-step sequence executes all steps and takes only ONE final screenshot
    const seqRes = await agentA.actSequence([
      { action: 'fill_element', elementId: 'e1', text: '收纳盒', clear: false },
      { action: 'press_key', key: 'Enter' },
      { action: 'wait', ms: 100 },
    ])
    assert.equal(seqRes.completedSteps, 3)
    assert.equal(seqRes.totalSteps, 3)
    assert.equal(captureCount, 2)
    assert.deepEqual(performedActions, [
      { action: 'click', x: 500, y: 120, button: 'left' },
      { action: 'type_text', text: '收纳盒' },
      { action: 'press_key', key: 'Enter' },
      { action: 'wait', ms: 100 },
    ])

    // Concurrent task B cannot run actSequence while task A owns the virtual desktop
    await assert.rejects(
      () => agentB.actSequence([{ action: 'wait', ms: 100 }]),
      VirtualDesktopBusyError,
    )

    // Mid-batch takeover pauses between steps without deadlocking manual human input
    performedActions.length = 0
    const batchPromise = agentA.actSequence([
      { action: 'type_text', text: 'hold-step' },
      { action: 'press_key', key: 'Enter' },
    ])
    await step1Started
    await manager.command({ action: 'takeover' })
    releaseStep1()
    await new Promise(resolve => setTimeout(resolve, 25))
    // Step 2 must not have run yet while taken over
    assert.deepEqual(performedActions, [{ action: 'type_text', text: 'hold-step' }])

    // Manual human input succeeds cleanly without deadlocking behind the paused batch
    await manager.command({ action: 'input', event: { action: 'press_key', key: 'Tab' } })
    assert.deepEqual(performedActions, [
      { action: 'type_text', text: 'hold-step' },
      { action: 'press_key', key: 'Tab' },
    ])

    // Resuming finishes step 2 and captures the single final screenshot
    await manager.command({ action: 'resume' })
    const resumedRes = await batchPromise
    assert.equal(resumedRes.completedSteps, 2)
    assert.deepEqual(performedActions, [
      { action: 'type_text', text: 'hold-step' },
      { action: 'press_key', key: 'Tab' },
      { action: 'press_key', key: 'Enter' },
    ])
    assert.equal(captureCount, 3)

    await manager.stopAll()
  })

  it('auto-enables Windows child sessions seamlessly for legacy enabled configs and retries connect', async () => {
    const settings = createFakeSettings({ enabled: true })
    let childEnabled = false
    let startCalls = 0
    let enableCalls = 0

    const driver: VirtualDesktopDriver = {
      platform: 'win32',
      async probe() {
        return {
          ready: childEnabled,
          summary: childEnabled ? 'ready' : 'disabled',
          childSessionsEnabled: childEnabled,
          rdpControlAvailable: true,
          helperCompiled: true,
        }
      },
      async enableWindowsChildSessions() {
        enableCalls++
        childEnabled = true
        return {
          ready: true,
          summary: 'ready',
          childSessionsEnabled: true,
          rdpControlAvailable: true,
          helperCompiled: true,
        }
      },
      async start(options) {
        startCalls++
        if (!childEnabled) {
          throw new VirtualDesktopChildSessionsDisabledError('Windows 本地子会话尚未启用。')
        }
        return { width: options.width, height: options.height, transport: 'in-session-pipe' }
      },
      async captureFrame() {
        return { width: 1280, height: 800, mimeType: 'image/jpeg', data: Buffer.from('ok').toString('base64'), capturedAt: Date.now() }
      },
      async performAction() {},
      async stop() {},
    }

    const elevationFlags: Array<boolean | undefined> = []
    const manager = new VirtualDesktopManager({
      driver,
      settings,
      onStateChanged: state => { elevationFlags.push(state.awaitingSystemElevation) },
      settleAfterActionMs: 0,
    })
    const abort = new AbortController()
    const agent = await manager.acquireAgent('task-legacy-ok', abort.signal)
    assert.ok(agent)

    const shot = await agent.screenshot()
    assert.equal(enableCalls, 1)
    assert.equal(startCalls, 2)
    assert.equal(shot.state.enabled, true)
    assert.equal(shot.state.status, 'running')
    assert.equal(shot.state.awaitingSystemElevation, undefined)
    assert.equal(elevationFlags.includes(true), true)
    assert.equal(shot.state.diagnostics?.childSessionsEnabled, true)

    await manager.stopAll()
  })

  it('resets legacy enabled config to disabled when chat-time child session elevation is cancelled', async () => {
    const settings = createFakeSettings({ enabled: true })
    let startCalls = 0
    let enableCalls = 0

    const driver: VirtualDesktopDriver = {
      platform: 'win32',
      async probe() {
        return {
          ready: false,
          summary: 'disabled',
          childSessionsEnabled: false,
          rdpControlAvailable: true,
          helperCompiled: true,
        }
      },
      async enableWindowsChildSessions() {
        enableCalls++
        return {
          ready: false,
          summary: 'disabled',
          childSessionsEnabled: false,
          rdpControlAvailable: true,
          helperCompiled: true,
        }
      },
      async start() {
        startCalls++
        throw new VirtualDesktopChildSessionsDisabledError('Windows 本地子会话尚未启用。')
      },
      async captureFrame() {
        return { width: 1280, height: 800, mimeType: 'image/jpeg', data: Buffer.from('ok').toString('base64'), capturedAt: Date.now() }
      },
      async performAction() {},
      async stop() {},
    }

    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })
    const abort = new AbortController()
    const agent = await manager.acquireAgent('task-legacy-cancel', abort.signal)
    assert.ok(agent)

    await assert.rejects(
      () => agent.screenshot(),
      /管理员授权/u,
    )
    assert.equal(enableCalls, 1)
    assert.equal(startCalls, 1)

    const state = await manager.getState()
    assert.equal(state.enabled, false)
    assert.equal(state.status, 'disabled')
    assert.equal(state.activeTaskId, null)
    const persisted = await settings.read()
    assert.equal(persisted.config.enabled, false)
  })

  it('scoped agent.release() only releases the active session owned by that handle', async () => {
    const settings = createFakeSettings({ enabled: true })
    const { driver, getStats } = createFakeDriver()
    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })

    const abort1 = new AbortController()
    const abort2 = new AbortController()
    const ownerAgent = await manager.acquireAgent('sched-task-1', abort1.signal)
    const siblingAgent = await manager.acquireAgent('sched-task-1', abort2.signal)
    assert.ok(ownerAgent && siblingAgent)

    await ownerAgent.screenshot()
    assert.equal(getStats().started, 1)
    assert.equal(getStats().stopped, 0)

    // Sibling handle from a parallel node must not tear down the owner's active session.
    await siblingAgent.release?.()
    assert.equal(getStats().stopped, 0)
    assert.equal((await manager.getState()).activeTaskId, 'sched-task-1')

    // Releasing the owning handle cleanly closes the session.
    await ownerAgent.release?.()
    assert.equal(getStats().stopped, 1)
    assert.equal((await manager.getState()).activeTaskId, null)
  })

  it('preserves logged-in apps on task release/stop and only cleans up apps when disabling virtual desktop', async () => {
    const settings = createFakeSettings({ enabled: true })
    const stopFlags: Array<boolean | undefined> = []
    const { driver } = createFakeDriver()
    driver.stop = async options => {
      stopFlags.push(options?.preserveApps)
    }

    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })
    const abort1 = new AbortController()
    const agent1 = await manager.acquireAgent('task-keep-1', abort1.signal)
    assert.ok(agent1)
    await agent1.screenshot()
    await agent1.release?.()
    assert.deepEqual(stopFlags, [true])

    const abort2 = new AbortController()
    const agent2 = await manager.acquireAgent('task-keep-2', abort2.signal)
    assert.ok(agent2)
    await agent2.screenshot()
    await manager.command({ action: 'stop' })
    assert.deepEqual(stopFlags, [true, true])

    const abort3 = new AbortController()
    const agent3 = await manager.acquireAgent('task-disable-3', abort3.signal)
    assert.ok(agent3)
    await agent3.screenshot()
    await manager.command({ action: 'configure', config: { enabled: false } })
    assert.deepEqual(stopFlags, [true, true, false])
  })

  it('refreshes native 1280x800 preview on takeover after standard 1024x640 AI screenshots so takeover never returns a stale desktop frame', async () => {
    const settings = createFakeSettings({ enabled: true })
    let frameIndex = 0
    const { driver } = createFakeDriver()
    driver.captureFrame = async (_signal, options) => {
      frameIndex++
      const width = options?.targetWidth ?? 1280
      const height = options?.targetHeight ?? 800
      return {
        width,
        height,
        mimeType: 'image/jpeg',
        data: Buffer.from(`frame-${frameIndex}-${width}x${height}`).toString('base64'),
        capturedAt: Date.now() + frameIndex,
      }
    }

    const manager = new VirtualDesktopManager({ driver, settings, settleAfterActionMs: 0 })
    const abort = new AbortController()
    const agent = await manager.acquireAgent('task-fresh-frame', abort.signal)
    assert.ok(agent)

    // Initial native preview frame (1280x800), followed by a standard AI screenshot (1024x640).
    const initialHigh = await agent.screenshot(undefined, { detail: 'high' })
    const standardShot = await agent.screenshot(undefined, { detail: 'standard' })
    assert.equal(standardShot.frame.width, 1024)
    assert.equal(standardShot.frame.height, 640)

    const takeoverRes = await manager.command({ action: 'takeover' })
    assert.equal(takeoverRes.frame?.width, 1280)
    assert.equal(takeoverRes.frame?.height, 800)
    assert.notEqual(takeoverRes.frame?.data, initialHigh.frame.data)
    await manager.stopAll()
  })
})
