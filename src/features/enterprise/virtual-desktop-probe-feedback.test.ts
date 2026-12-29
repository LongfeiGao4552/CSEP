import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultVirtualDesktopConfig, type VirtualDesktopState } from '../../shared/virtual-desktop'
import { describeVirtualDesktopProbeFeedback, formatProbeTime } from './virtual-desktop-probe-feedback'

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
  assert.match(win.message, /一键启用子会话/)

  const empty = describeVirtualDesktopProbeFeedback(null)
  assert.equal(empty.tone, 'warn')
  assert.match(empty.message, /暂未获取到/)
})
