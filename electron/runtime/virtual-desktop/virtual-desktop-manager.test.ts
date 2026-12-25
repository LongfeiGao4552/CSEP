import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
  VIRTUAL_DESKTOP_ACTION_TOOL,
  VIRTUAL_DESKTOP_HANDOFF_TOOL,
  VIRTUAL_DESKTOP_SCREENSHOT_TOOL,
  defaultVirtualDesktopConfig,
  type VirtualDesktopAction,
  type VirtualDesktopConfig,
  type VirtualDesktopState,
} from '../../../src/shared/virtual-desktop'
import { trackToolProgress } from '../arrangement-tool-progress'
import {
  VirtualDesktopBlockedError,
  VirtualDesktopBusyError,
  VirtualDesktopCredentialRequiredError,
  VirtualDesktopStopped,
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
      () => agent.act({ action: 'launch_app', target: 'cmd', args: ['/c', 'regedit.exe'] }),
      VirtualDesktopBlockedError,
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
  })
})
