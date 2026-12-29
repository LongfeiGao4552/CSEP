import type {
  VirtualDesktopCommand,
  VirtualDesktopCommandResponse,
  VirtualDesktopState,
} from '../../shared/virtual-desktop'

export interface VirtualDesktopProbeFeedback {
  tone: 'ok' | 'warn'
  message: string
}

export interface VirtualDesktopToggleResult {
  state: VirtualDesktopState | null
  error?: string
  feedback?: VirtualDesktopProbeFeedback
}

export interface VirtualDesktopLegacyReconcileResult {
  reconciled: boolean
  state: VirtualDesktopState | null
  feedback?: VirtualDesktopProbeFeedback
}

export type VirtualDesktopCommandInvoker = (
  input: VirtualDesktopCommand,
) => Promise<{ success: boolean; data?: VirtualDesktopCommandResponse; error?: { message?: string } }>

export async function reconcileLegacyWindowsVirtualDesktopState(options: {
  currentState: VirtualDesktopState | null
  invoke: VirtualDesktopCommandInvoker
  onState?: (state: VirtualDesktopState) => void
}): Promise<VirtualDesktopLegacyReconcileResult> {
  const { currentState, invoke, onState } = options
  if (
    !currentState ||
    currentState.platform !== 'win32' ||
    !currentState.enabled ||
    currentState.diagnostics?.childSessionsEnabled !== false
  ) {
    return { reconciled: false, state: currentState }
  }
  try {
    const res = await invoke({ action: 'configure', config: { enabled: false } })
    const nextState = res.success && res.data?.state ? res.data.state : currentState
    if (res.success && res.data?.state) {
      onState?.(res.data.state)
    }
    return {
      reconciled: true,
      state: nextState,
      feedback: {
        tone: 'warn',
        message: '检测到本机尚未开启 Windows 本地子会话，已自动重置为未开启；请打开右上角「电脑应用操控」开关并确认系统授权以自动完成启用。',
      },
    }
  } catch {
    return { reconciled: false, state: currentState }
  }
}

export async function toggleVirtualDesktopEnabled(options: {
  nextEnabled: boolean
  currentState: VirtualDesktopState | null
  invoke: VirtualDesktopCommandInvoker
  onProgress?: (status: string | null) => void
  onState?: (state: VirtualDesktopState) => void
}): Promise<VirtualDesktopToggleResult> {
  const { nextEnabled, currentState, invoke, onProgress, onState } = options
  const invokeSafe = async (
    input: VirtualDesktopCommand,
    fallbackError: string,
  ): Promise<{ state: VirtualDesktopState } | { error: string }> => {
    try {
      const res = await invoke(input)
      if (res.success && res.data?.state) {
        onState?.(res.data.state)
        return { state: res.data.state }
      }
      return { error: res.error?.message || fallbackError }
    } catch {
      return { error: '无法连接本地虚拟桌面服务，请重试。' }
    }
  }

  try {
    if (!nextEnabled) {
      const disabled = await invokeSafe(
        { action: 'configure', config: { enabled: false } },
        '电脑操控设置操作失败，请重试。',
      )
      return 'error' in disabled
        ? { state: currentState, error: disabled.error }
        : { state: disabled.state }
    }

    if (currentState?.platform === 'win32') {
      onProgress?.('正在检测本机运行环境…')
      const probed = await invokeSafe({ action: 'probe' }, '环境检测失败，请重试。')
      if ('error' in probed) {
        return { state: currentState, error: probed.error }
      }
      let latest = probed.state
      const diag = latest.diagnostics
      if (diag?.rdpControlAvailable === false || diag?.helperCompiled === false) {
        return {
          state: latest,
          feedback: {
            tone: 'warn',
            message: diag.summary || '当前 Windows 运行环境尚未就绪，暂无法开启电脑应用操控。',
          },
        }
      }
      if (diag?.childSessionsEnabled === false) {
        onProgress?.('正在启用 Windows 本地子会话，请在系统弹窗中确认授权…')
        const enabledChild = await invokeSafe(
          { action: 'enableWindowsChildSessions' },
          '启用 Windows 本地子会话失败，请重试。',
        )
        if ('error' in enabledChild) {
          return { state: latest, error: enabledChild.error }
        }
        latest = enabledChild.state
        if (latest.diagnostics?.childSessionsEnabled !== true) {
          return {
            state: latest,
            feedback: {
              tone: 'warn',
              message: '尚未完成管理员授权，Windows 本地子会话未启用；请再次打开开关并确认系统授权。',
            },
          }
        }
      }

      onProgress?.(null)
      const configured = await invokeSafe(
        { action: 'configure', config: { enabled: true } },
        '电脑操控设置操作失败，请重试。',
      )
      return 'error' in configured
        ? { state: latest, error: configured.error }
        : { state: configured.state }
    }

    const configured = await invokeSafe(
      { action: 'configure', config: { enabled: true } },
      '电脑操控设置操作失败，请重试。',
    )
    if ('error' in configured) {
      return { state: currentState, error: configured.error }
    }
    let updated = configured.state
    if (!updated.diagnostics) {
      const probed = await invokeSafe({ action: 'probe' }, '环境检测失败，请重试。')
      if (!('error' in probed)) {
        updated = probed.state
      }
    }
    return { state: updated }
  } finally {
    onProgress?.(null)
  }
}

export function formatProbeTime(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function describeVirtualDesktopProbeFeedback(
  state: VirtualDesktopState | null,
): VirtualDesktopProbeFeedback {
  const diagnostics = state?.diagnostics
  if (!state || !diagnostics) {
    return {
      tone: 'warn',
      message: '已完成检测，暂未获取到本机环境状态，请稍后重试。',
    }
  }

  if (diagnostics.ready) {
    return {
      tone: 'ok',
      message: '已检测：当前电脑环境与权限均已就绪。',
    }
  }

  if (state.platform === 'darwin' && state.config.macosMode === 'macos-virtual-display') {
    const missingScreen = diagnostics.screenRecordingGranted === false
    const missingAx = diagnostics.accessibilityGranted === false

    if (missingScreen && missingAx) {
      return {
        tone: 'warn',
        message:
          '已检测：仍缺少「屏幕录制」和「辅助功能」权限。若刚开启权限，请按 Command + Q 彻底退出并重启元机AI；如开关已显示开启仍无效，请先在系统设置列表中点「-」移除旧的元机AI，再点「+」重新添加并重启。',
      }
    }
    if (missingScreen) {
      return {
        tone: 'warn',
        message:
          '已检测：仍缺少「屏幕录制」权限。若刚开启「屏幕录制」，请按 Command + Q 彻底退出并重启元机AI 后生效；如开关已显示开启仍无效，请先在系统设置列表中点「-」移除旧的元机AI，再点「+」重新添加并重启。',
      }
    }
    if (missingAx) {
      return {
        tone: 'warn',
        message:
          '已检测：仍缺少「辅助功能」权限。若系统设置中已显示开启仍无法生效，请先在列表中选中元机AI 点「-」移除，再点「+」重新添加并彻底退出重启元机AI。',
      }
    }
  }

  if (state.platform === 'darwin' && state.config.macosMode === 'macos-vnc') {
    return {
      tone: 'warn',
      message: '已检测：暂未检测到本机屏幕共享服务，请确认已在「系统设置 → 通用 → 共享」中打开「屏幕共享」。',
    }
  }

  if (state.platform === 'win32' && diagnostics.childSessionsEnabled === false) {
    return {
      tone: 'warn',
      message: '已检测：当前尚未开启系统子会话功能，请重新打开右上角「电脑应用操控」开关并确认系统授权。',
    }
  }

  return {
    tone: 'warn',
    message: diagnostics.summary ? `已检测：${diagnostics.summary}` : '已完成检测，当前运行环境尚未就绪。',
  }
}
