import { CheckCircle2, KeyRound, Monitor, Play, RefreshCw, ShieldAlert, Square, Wrench } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type { VirtualDesktopMacMode, VirtualDesktopState } from '../../shared/virtual-desktop'
import '../../styles/virtual-desktop.css'

const RESOLUTION_PRESETS = [
  { label: '1280 × 800（推荐）', width: 1280, height: 800 },
  { label: '1440 × 900', width: 1440, height: 900 },
  { label: '1920 × 1080', width: 1920, height: 1080 },
] as const

function statusText(state: VirtualDesktopState): string {
  switch (state.status) {
    case 'disabled': return '未启用'
    case 'idle': return '已启用 · 待命'
    case 'starting': return '正在连接本地虚拟桌面…'
    case 'auth_required': return '等待验证本机账户'
    case 'ready': return '本地虚拟桌面已连接'
    case 'running': return 'AI 正在操控中'
    case 'takeover': return '人工接管中'
    case 'handoff': return '等待人工处理'
    case 'error': return '连接异常'
  }
}

export function VirtualDesktopSettings() {
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined
  const [state, setState] = useState<VirtualDesktopState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [credentialInput, setCredentialInput] = useState('')
  const [vncUsername, setVncUsername] = useState('')
  const [vncPort, setVncPort] = useState('5900')
  const [blockedText, setBlockedText] = useState('')

  const syncFields = useCallback((next: VirtualDesktopState) => {
    setState(next)
    setVncUsername(next.config.vncUsername)
    setVncPort(String(next.config.vncPort))
    setBlockedText(next.config.blockedApps.join(', '))
  }, [])

  const runCommand = useCallback(async (input: Parameters<NonNullable<NonNullable<typeof api>['virtualDesktopCommand']>>[0]) => {
    if (!api?.virtualDesktopCommand) return null
    setBusy(true)
    setError(null)
    try {
      const res = await api.virtualDesktopCommand(input)
      if (res.success && res.data?.state) {
        syncFields(res.data.state)
        return res.data.state
      }
      setError(res.error?.message || '虚拟桌面设置操作失败，请重试。')
      return null
    } catch {
      setError('无法连接本地虚拟桌面服务，请重试。')
      return null
    } finally {
      setBusy(false)
    }
  }, [api, syncFields])

  useEffect(() => {
    if (!api?.virtualDesktopCommand) return
    void runCommand({ action: 'state' })
    const off = api.onVirtualDesktopChanged?.(next => syncFields(next))
    return () => { off?.() }
  }, [api, runCommand, syncFields])

  if (!api?.virtualDesktopCommand) {
    return <p className="ent-hint">当前环境不支持本地虚拟桌面操控。</p>
  }

  const supported = state?.supported ?? false
  const isWin = state?.platform === 'win32'
  const isMac = state?.platform === 'darwin'
  const connected = state ? ['ready', 'running', 'takeover', 'handoff'].includes(state.status) : false

  const saveBlockedApps = async () => {
    const list = blockedText
      .split(/[,，\n]+/u)
      .map(item => item.trim())
      .filter(Boolean)
    await runCommand({ action: 'configure', config: { blockedApps: list } })
  }

  const saveCredential = async () => {
    if (!credentialInput.trim()) return
    const updated = await runCommand({ action: 'configure', config: {}, credential: credentialInput })
    if (updated) setCredentialInput('')
  }

  const saveMacConnection = async (macosMode?: VirtualDesktopMacMode, useSshTunnel?: boolean) => {
    const parsedPort = Number.parseInt(vncPort, 10)
    const safePort = Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535 ? parsedPort : 5900
    await runCommand({
      action: 'configure',
      config: {
        ...(macosMode ? { macosMode } : {}),
        ...(typeof useSshTunnel === 'boolean' ? { useSshTunnel } : {}),
        vncPort: safePort,
        vncUsername: vncUsername.trim(),
      },
    })
  }

  return (
    <div className="ent-vd-settings">
      <div className="ent-vd-banner">
        <Monitor size={18} aria-hidden />
        <div>
          <strong>纯本地隔离虚拟桌面 · 无需远程服务器</strong>
          <div>
            Windows 通过本机环回子会话（Child Session），macOS 通过本机屏幕共享（VNC 副账户）或虚拟显示器运行隔离桌面；AI 不抢占主桌面鼠标和键盘，且随时支持一键「接管操作」。
          </div>
        </div>
      </div>

      {error && <p className="ent-profile-error" role="alert">{error}</p>}
      {state?.errorMessage && !error && <p className="ent-profile-error" role="status">{state.errorMessage}</p>}

      <section className="ent-vd-card" aria-label="开关与运行状态">
        <div className="ent-vd-row">
          <div className="ent-vd-row-text">
            <strong>启用本地虚拟桌面电脑操控</strong>
            <small>
              开启后，对话中支持视觉理解的硅基员工可在隔离的 1280×800 本地虚拟桌面中操作桌面客户端软件；登录、扫码、验证码和敏感提交会暂停并请您接管。
            </small>
          </div>
          <div className="ent-vd-actions">
            {state && (
              <span className={`ent-vd-pill${connected ? ' ok' : state.status === 'error' ? ' err' : ''}`}>
                {statusText(state)}
              </span>
            )}
            <button
              type="button"
              className={`ent-btn sm${state?.enabled ? '' : ' primary'}`}
              disabled={busy || !supported}
              onClick={() => void runCommand({ action: 'configure', config: { enabled: !state?.enabled } })}
            >
              {state?.enabled ? '关闭操控' : '开启操控'}
            </button>
          </div>
        </div>

        <div className="ent-vd-row">
          <div className="ent-vd-row-text">
            <strong>虚拟桌面分辨率与连接测试</strong>
            <small>1280×800 兼顾文字清晰度与视觉推理速度。</small>
          </div>
          <div className="ent-vd-actions">
            <select
              aria-label="虚拟桌面分辨率"
              value={`${state?.config.width ?? 1280}x${state?.config.height ?? 800}`}
              disabled={busy || !supported}
              onChange={event => {
                const [w, h] = event.target.value.split('x').map(Number)
                if (w && h) void runCommand({ action: 'configure', config: { width: w, height: h } })
              }}
            >
              {RESOLUTION_PRESETS.map(item => (
                <option key={item.label} value={`${item.width}x${item.height}`}>{item.label}</option>
              ))}
            </select>
            <button type="button" className="ent-btn sm" disabled={busy || !supported} onClick={() => void runCommand({ action: 'probe' })}>
              <RefreshCw size={14} className={busy ? 'ent-spin' : undefined} aria-hidden />
              检测本机环境
            </button>
            {connected ? (
              <button type="button" className="ent-btn danger sm" disabled={busy} onClick={() => void runCommand({ action: 'stop' })}>
                <Square size={13} aria-hidden />
                断开虚拟桌面
              </button>
            ) : (
              <button type="button" className="ent-btn sm" disabled={busy || !state?.enabled} onClick={() => void runCommand({ action: 'start' })}>
                <Play size={13} aria-hidden />
                测试连接
              </button>
            )}
          </div>
        </div>

        {state?.diagnostics && (
          <div className="ent-vd-row">
            <span className={`ent-vd-pill${state.diagnostics.ready ? ' ok' : ' warn'}`}>
              {state.diagnostics.ready ? <CheckCircle2 size={13} aria-hidden /> : <ShieldAlert size={13} aria-hidden />}
              {state.diagnostics.summary}
            </span>
            {isWin && state.diagnostics.childSessionsEnabled === false && (
              <button
                type="button"
                className="ent-btn sm"
                disabled={busy}
                onClick={() => void runCommand({ action: 'enableWindowsChildSessions' })}
              >
                <Wrench size={13} aria-hidden />
                启用 Windows 本地子会话
              </button>
            )}
          </div>
        )}
      </section>

      {isWin && (
        <section className="ent-vd-card" aria-label="Windows 本地凭据">
          <div className="ent-vd-row-text">
            <strong>Windows 本地登录凭据（可选）</strong>
            <small>
              若当前 Windows 账号使用 Windows Hello PIN/人脸登录导致本地子会话鉴权等待，可在此保存一次本机账户密码。密码仅使用操作系统原生加密（DPAPI）保存在本机，绝不上传。
            </small>
          </div>
          <div className="ent-vd-actions">
            <input
              type="password"
              aria-label="本机 Windows 登录密码"
              placeholder={state?.hasSavedCredential ? '已加密保存（输入新密码可更新）' : '输入本机 Windows 密码（可选）'}
              value={credentialInput}
              onChange={event => setCredentialInput(event.target.value)}
            />
            <button type="button" className="ent-btn sm" disabled={busy || !credentialInput.trim()} onClick={() => void saveCredential()}>
              <KeyRound size={13} aria-hidden />
              保存凭据
            </button>
            {state?.hasSavedCredential && (
              <button type="button" className="ent-btn danger ghost sm" disabled={busy} onClick={() => void runCommand({ action: 'configure', config: {}, clearCredential: true })}>
                清除已保存凭据
              </button>
            )}
          </div>
        </section>
      )}

      {isMac && (
        <section className="ent-vd-card" aria-label="macOS 虚拟桌面模式">
          <div className="ent-vd-row">
            <div className="ent-vd-row-text">
              <strong>macOS 隔离方式</strong>
              <small>推荐使用「本机屏幕共享 VNC（副账户）」实现 100% 零抢鼠隔离；也可选「虚拟显示器」直接复用当前账号。</small>
            </div>
            <select
              aria-label="macOS 虚拟桌面模式"
              value={state?.config.macosMode ?? 'macos-vnc'}
              disabled={busy}
              onChange={event => void saveMacConnection(event.target.value as VirtualDesktopMacMode)}
            >
              <option value="macos-vnc">本机屏幕共享 VNC（副账户零抢鼠）</option>
              <option value="macos-virtual-display">虚拟显示器（同账户 CGVirtualDisplay）</option>
            </select>
          </div>

          {(state?.config.macosMode ?? 'macos-vnc') === 'macos-vnc' ? (
            <>
              <div className="ent-vd-field-grid">
                <label className="ent-vd-field">
                  <span>本机 VNC 端口（127.0.0.1）</span>
                  <input type="number" min={1024} max={65535} value={vncPort} onChange={event => setVncPort(event.target.value)} />
                </label>
                <label className="ent-vd-field">
                  <span>副账户用户名（开启 SSH 隧道时填写）</span>
                  <input type="text" placeholder="例如 ai-sandbox" value={vncUsername} onChange={event => setVncUsername(event.target.value)} />
                </label>
              </div>
              <div className="ent-vd-actions">
                <label className="ent-vd-actions">
                  <input
                    type="checkbox"
                    checked={state?.config.useSshTunnel ?? false}
                    onChange={event => void saveMacConnection(undefined, event.target.checked)}
                  />
                  <span>通过本机 SSH 环回转发端口</span>
                </label>
                <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void saveMacConnection()}>保存连接参数</button>
                <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void runCommand({ action: 'openSystemSettings', target: 'screen-sharing' })}>打开屏幕共享设置</button>
              </div>
              <div className="ent-vd-actions">
                <input
                  type="password"
                  aria-label="VNC 屏幕共享密码"
                  placeholder={state?.hasSavedCredential ? 'VNC 密码已加密保存在本机钥匙串' : '输入 macOS 屏幕共享 VNC 密码'}
                  value={credentialInput}
                  onChange={event => setCredentialInput(event.target.value)}
                />
                <button type="button" className="ent-btn sm" disabled={busy || !credentialInput.trim()} onClick={() => void saveCredential()}>
                  <KeyRound size={13} aria-hidden />
                  保存 VNC 密码
                </button>
                {state?.hasSavedCredential && (
                  <button type="button" className="ent-btn danger ghost sm" disabled={busy} onClick={() => void runCommand({ action: 'configure', config: {}, clearCredential: true })}>
                    清除密码
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className="ent-vd-actions">
              <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void runCommand({ action: 'openSystemSettings', target: 'screen-recording' })}>授权屏幕录制</button>
              <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void runCommand({ action: 'openSystemSettings', target: 'accessibility' })}>授权辅助功能</button>
            </div>
          )}
        </section>
      )}

      <section className="ent-vd-card" aria-label="安全黑名单">
        <label className="ent-vd-field">
          <span>禁止虚拟桌面启动的应用（逗号或换行分隔）</span>
          <textarea value={blockedText} onChange={event => setBlockedText(event.target.value)} />
        </label>
        <div className="ent-vd-actions">
          <button type="button" className="ent-btn sm" disabled={busy || !supported} onClick={() => void saveBlockedApps()}>
            保存禁止名单
          </button>
        </div>
      </section>
    </div>
  )
}
