import type { VirtualDesktopState } from '../../shared/virtual-desktop'

export interface VirtualDesktopProbeFeedback {
  tone: 'ok' | 'warn'
  message: string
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
      message: '已检测：当前尚未开启系统子会话功能，请先点击「一键启用子会话」。',
    }
  }

  return {
    tone: 'warn',
    message: diagnostics.summary ? `已检测：${diagnostics.summary}` : '已完成检测，当前运行环境尚未就绪。',
  }
}
