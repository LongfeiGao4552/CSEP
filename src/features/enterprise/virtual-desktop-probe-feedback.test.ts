import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultVirtualDesktopConfig, type VirtualDesktopState } from '../../shared/virtual-desktop'
import {
  describeVirtualDesktopProbeFeedback,
  formatProbeTime,
  reconcileLegacyWindowsVirtualDesktopState,
  toggleVirtualDesktopEnabled,
} from './virtual-desktop-probe-feedback'

function makeState(overrides: Partial<VirtualDesktopState> = {}): VirtualDesktopState {
  return {
    supported: true,
    platform: 'darwin',
    backendMode: 'macos-virtual-display',
    enabled: true,
    status: 'idle',
    width: 1280,
    height: 800,
    activeTaskId: null,
    currentActivity: null,
    handoffReason: null,
    lastCursor: null,
    frameSequence: 0,
    hasSavedCredential: false,
    errorMessage: null,
    config: { ...defaultVirtualDesktopConfig(), enabled: true, macosMode: 'macos-virtual-display' },
    diagnostics: null,
    authPrompt: null,
    stream: null,
    ...overrides,
  }
}

test('formatProbeTime formats local clock time with zero padding', () => {
  const sample = new Date(2026, 11, 25, 9, 5, 7)
  assert.equal(formatProbeTime(sample), '09:05:07')
})

test('reports ready feedback when diagnostics are ready', () => {
  const feedback = describeVirtualDesktopProbeFeedback(makeState({
    diagnostics: {
      ready: true,
      summary: '已就绪',
      screenRecordingGranted: true,
      accessibilityGranted: true,
    },
  }))
  assert.equal(feedback.tone, 'ok')
  assert.match(feedback.message, /已就绪/)
})

test('guides macOS users to quit and reopen when screen recording is still missing', () => {
  const feedback = describeVirtualDesktopProbeFeedback(makeState({
    diagnostics: {
      ready: false,
      summary: '请在 macOS「系统设置 → 隐私与安全性 → 屏幕录制」中授权元机AI。',
      screenRecordingGranted: false,
      accessibilityGranted: true,
    },
  }))
  assert.equal(feedback.tone, 'warn')
  assert.match(feedback.message, /屏幕录制/)
  assert.match(feedback.message, /Command \+ Q/)
  assert.match(feedback.message, /重启元机AI/)
  assert.doesNotMatch(feedback.message, /辅助功能/)
})

test('guides macOS users to remove and re-add when accessibility is still missing', () => {
  const feedback = describeVirtualDesktopProbeFeedback(makeState({
    diagnostics: {
      ready: false,
      summary: '请在 macOS「系统设置 → 隐私与安全性 → 辅助功能」中授权元机AI。',
      screenRecordingGranted: true,
      accessibilityGranted: false,
    },
  }))
  assert.equal(feedback.tone, 'warn')
  assert.match(feedback.message, /辅助功能/)
  assert.match(feedback.message, /「-」移除/)
  assert.doesNotMatch(feedback.message, /屏幕录制/)
})

test('mentions both permissions when both macOS grants are missing', () => {
  const feedback = describeVirtualDesktopProbeFeedback(makeState({
    diagnostics: {
      ready: false,
      summary: '请在系统设置中授权元机AI。',
      screenRecordingGranted: false,
      accessibilityGranted: false,
    },
  }))
  assert.equal(feedback.tone, 'warn')
  assert.match(feedback.message, /屏幕录制/)
  assert.match(feedback.message, /辅助功能/)
  assert.match(feedback.message, /Command \+ Q/)
})

test('handles macOS VNC, Windows child sessions, and missing diagnostics clearly', () => {
  const vnc = describeVirtualDesktopProbeFeedback(makeState({
    backendMode: 'macos-vnc',
    config: { ...defaultVirtualDesktopConfig(), enabled: true, macosMode: 'macos-vnc' },
    diagnostics: { ready: false, summary: '未检测到屏幕共享', screenSharingReachable: false },
  }))
  assert.equal(vnc.tone, 'warn')
  assert.match(vnc.message, /屏幕共享/)

  const win = describeVirtualDesktopProbeFeedback(makeState({
    platform: 'win32',
    backendMode: 'windows-child-session',
    diagnostics: { ready: false, summary: '未开启子会话', childSessionsEnabled: false },
  }))
  assert.equal(win.tone, 'warn')
  assert.match(win.message, /重新打开右上角「电脑应用操控」开关/)

  const empty = describeVirtualDesktopProbeFeedback(null)
  assert.equal(empty.tone, 'warn')
  assert.match(empty.message, /暂未获取到/)
})

test('toggleVirtualDesktopEnabled auto-enables Windows child sessions when turning on', async () => {
  const initial = makeState({
    platform: 'win32',
    backendMode: 'windows-child-session',
    enabled: false,
    status: 'disabled',
    config: { ...defaultVirtualDesktopConfig(), enabled: false },
    diagnostics: null,
  })
  const calls: string[] = []
  const progressLog: Array<string | null> = []

  const result = await toggleVirtualDesktopEnabled({
    nextEnabled: true,
    currentState: initial,
    onProgress: status => progressLog.push(status),
    invoke: async input => {
      calls.push(input.action)
      if (input.action === 'probe') {
        return {
          success: true,
          data: {
            state: makeState({
              ...initial,
              diagnostics: { ready: false, summary: '未开启子会话', childSessionsEnabled: false, rdpControlAvailable: true, helperCompiled: true },
            }),
          },
        }
      }
      if (input.action === 'enableWindowsChildSessions') {
        return {
          success: true,
          data: {
            state: makeState({
              ...initial,
              diagnostics: { ready: true, summary: '已就绪', childSessionsEnabled: true, rdpControlAvailable: true, helperCompiled: true },
            }),
          },
        }
      }
      if (input.action === 'configure') {
        return {
          success: true,
          data: {
            state: makeState({
              ...initial,
              enabled: true,
              status: 'idle',
              config: { ...defaultVirtualDesktopConfig(), enabled: true },
              diagnostics: { ready: true, summary: '已就绪', childSessionsEnabled: true, rdpControlAvailable: true, helperCompiled: true },
            }),
          },
        }
      }
      throw new Error(`unexpected action: ${input.action}`)
    },
  })

  assert.deepEqual(calls, ['probe', 'enableWindowsChildSessions', 'configure'])
  assert.equal(result.error, undefined)
  assert.equal(result.feedback, undefined)
  assert.equal(result.state?.enabled, true)
  assert.equal(result.state?.diagnostics?.ready, true)
  assert.ok(progressLog.some(item => item?.includes('正在启用 Windows 本地子会话')))
  assert.equal(progressLog.at(-1), null)
})

test('toggleVirtualDesktopEnabled skips elevation when Windows child sessions are already enabled', async () => {
  const initial = makeState({
    platform: 'win32',
    backendMode: 'windows-child-session',
    enabled: false,
    status: 'disabled',
    config: { ...defaultVirtualDesktopConfig(), enabled: false },
  })
  const calls: string[] = []

  const result = await toggleVirtualDesktopEnabled({
    nextEnabled: true,
    currentState: initial,
    invoke: async input => {
      calls.push(input.action)
      if (input.action === 'probe') {
        return {
          success: true,
          data: {
            state: makeState({
              ...initial,
              diagnostics: { ready: true, summary: '已就绪', childSessionsEnabled: true, rdpControlAvailable: true, helperCompiled: true },
            }),
          },
        }
      }
      return {
        success: true,
        data: {
          state: makeState({
            ...initial,
            enabled: true,
            status: 'idle',
            config: { ...defaultVirtualDesktopConfig(), enabled: true },
            diagnostics: { ready: true, summary: '已就绪', childSessionsEnabled: true, rdpControlAvailable: true, helperCompiled: true },
          }),
        },
      }
    },
  })

  assert.deepEqual(calls, ['probe', 'configure'])
  assert.equal(result.state?.enabled, true)
})

test('toggleVirtualDesktopEnabled keeps Windows toggle off with clear guidance when UAC is cancelled', async () => {
  const initial = makeState({
    platform: 'win32',
    backendMode: 'windows-child-session',
    enabled: false,
    status: 'disabled',
    config: { ...defaultVirtualDesktopConfig(), enabled: false },
  })
  const calls: string[] = []

  const result = await toggleVirtualDesktopEnabled({
    nextEnabled: true,
    currentState: initial,
    invoke: async input => {
      calls.push(input.action)
      return {
        success: true,
        data: {
          state: makeState({
            ...initial,
            diagnostics: { ready: false, summary: '未开启子会话', childSessionsEnabled: false, rdpControlAvailable: true, helperCompiled: true },
          }),
        },
      }
    },
  })

  assert.deepEqual(calls, ['probe', 'enableWindowsChildSessions'])
  assert.equal(result.state?.enabled, false)
  assert.equal(result.error, undefined)
  assert.equal(result.feedback?.tone, 'warn')
  assert.match(result.feedback?.message ?? '', /管理员授权/)
})

test('toggleVirtualDesktopEnabled blocks Windows toggle when mstscax is unavailable without prompting UAC', async () => {
  const initial = makeState({
    platform: 'win32',
    backendMode: 'windows-child-session',
    enabled: false,
    status: 'disabled',
    config: { ...defaultVirtualDesktopConfig(), enabled: false },
  })
  const calls: string[] = []

  const result = await toggleVirtualDesktopEnabled({
    nextEnabled: true,
    currentState: initial,
    invoke: async input => {
      calls.push(input.action)
      return {
        success: true,
        data: {
          state: makeState({
            ...initial,
            diagnostics: { ready: false, summary: '缺少 mstscax.dll', childSessionsEnabled: false, rdpControlAvailable: false, helperCompiled: true },
          }),
        },
      }
    },
  })

  assert.deepEqual(calls, ['probe'])
  assert.equal(result.state?.enabled, false)
  assert.equal(result.feedback?.tone, 'warn')
  assert.match(result.feedback?.message ?? '', /mstscax\.dll/)
})

test('reconcileLegacyWindowsVirtualDesktopState resets stale enabled toggle when child sessions are disabled', async () => {
  const stale = makeState({
    platform: 'win32',
    backendMode: 'windows-child-session',
    enabled: true,
    status: 'idle',
    config: { ...defaultVirtualDesktopConfig(), enabled: true },
    diagnostics: { ready: false, summary: '未开启子会话', childSessionsEnabled: false, rdpControlAvailable: true, helperCompiled: true },
  })
  const calls: string[] = []
  let synced: VirtualDesktopState | null = null

  const result = await reconcileLegacyWindowsVirtualDesktopState({
    currentState: stale,
    onState: next => { synced = next },
    invoke: async input => {
      calls.push(input.action)
      return {
        success: true,
        data: {
          state: makeState({
            ...stale,
            enabled: false,
            status: 'disabled',
            config: { ...defaultVirtualDesktopConfig(), enabled: false },
          }),
        },
      }
    },
  })

  assert.deepEqual(calls, ['configure'])
  assert.equal(result.reconciled, true)
  assert.equal(result.state?.enabled, false)
  assert.equal((synced as VirtualDesktopState | null)?.enabled, false)
  assert.equal(result.feedback?.tone, 'warn')
  assert.match(result.feedback?.message ?? '', /已自动重置为未开启/)
})

test('reconcileLegacyWindowsVirtualDesktopState does nothing for ready Windows or macOS states', async () => {
  const readyWin = makeState({
    platform: 'win32',
    backendMode: 'windows-child-session',
    enabled: true,
    diagnostics: { ready: true, summary: '已就绪', childSessionsEnabled: true },
  })
  let called = 0
  const winRes = await reconcileLegacyWindowsVirtualDesktopState({
    currentState: readyWin,
    invoke: async () => { called++; return { success: true } },
  })
  assert.equal(winRes.reconciled, false)
  assert.equal(called, 0)

  const macState = makeState({
    platform: 'darwin',
    enabled: true,
    diagnostics: { ready: false, summary: '缺少屏幕录制权限', screenRecordingGranted: false },
  })
  const macRes = await reconcileLegacyWindowsVirtualDesktopState({
    currentState: macState,
    invoke: async () => { called++; return { success: true } },
  })
  assert.equal(macRes.reconciled, false)
  assert.equal(called, 0)
})
