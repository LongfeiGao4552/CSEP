import { CheckCircle2, Circle, KeyRound, Monitor, Play, RefreshCw, ShieldAlert, Sparkles, Square, Wrench } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { VirtualDesktopMacMode, VirtualDesktopState } from '../../shared/virtual-desktop'
import '../../styles/virtual-desktop.css'

const RESOLUTION_PRESETS = [
  { label: '1280 × 800（推荐）', width: 1280, height: 800 },
  { label: '1440 × 900', width: 1440, height: 900 },
  { label: '1920 × 1080', width: 1920, height: 1080 },
] as const

function statusText(state: VirtualDesktopState): string {
  switch (state.status) {
    case 'disabled': return '待开启'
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
  const pendingSettingsReturnRef = useRef(false)

  const syncFields = useCallback((next: VirtualDesktopState) => {
    setState(next)
    setVncUsername(next.config.vncUsername)
    setVncPort(String(next.config.vncPort))
    setBlockedText(next.config.blockedApps.join(', '))
  }, [])

  const runCommand = useCallback(async (
    input: Parameters<NonNullable<NonNullable<typeof api>['virtualDesktopCommand']>>[0],
    quiet = false,
  ) => {
    if (!api?.virtualDesktopCommand) return null
    if (!quiet) {
      setBusy(true)
      setError(null)
    }
    try {
      const res = await api.virtualDesktopCommand(input)
      if (res.success && res.data?.state) {
        syncFields(res.data.state)
        return res.data.state
      }
      if (!quiet) setError(res.error?.message || '虚拟桌面设置操作失败，请重试。')
      return null
    } catch {
      if (!quiet) setError('无法连接本地虚拟桌面服务，请重试。')
      return null
    } finally {
      if (!quiet) setBusy(false)
    }
  }, [api, syncFields])

  useEffect(() => {
    if (!api?.virtualDesktopCommand) return
    void runCommand({ action: 'state' }).then(loaded => {
      if (loaded && loaded.supported && !loaded.diagnostics) {
        void runCommand({ action: 'probe' }, true)
      }
    })
    const off = api.onVirtualDesktopChanged?.(next => syncFields(next))
    return () => { off?.() }
  }, [api, runCommand, syncFields])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onFocus = () => {
      if (!pendingSettingsReturnRef.current) return
      pendingSettingsReturnRef.current = false
      void runCommand({ action: 'probe' }, true)
    }
    window.addEventListener('focus', onFocus)
    return () => { window.removeEventListener('focus', onFocus) }
  }, [runCommand])

  if (!api?.virtualDesktopCommand) {
    return <p className="ent-hint">当前环境不支持本地虚拟桌面操控。</p>
  }

  const supported = state?.supported ?? false
  const isWin = state?.platform === 'win32'
  const isMac = state?.platform === 'darwin'
  const macMode = state?.config.macosMode ?? 'macos-virtual-display'
  const connected = state ? ['ready', 'running', 'takeover', 'handoff'].includes(state.status) : false
  const envReady = state?.diagnostics?.ready === true

  const openMacSettings = (target: 'screen-recording' | 'accessibility' | 'screen-sharing') => {
    pendingSettingsReturnRef.current = true
    void runCommand({ action: 'openSystemSettings', target }, true)
  }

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

  const saveMacConnection = async (nextMacMode?: VirtualDesktopMacMode, useSshTunnel?: boolean) => {
    const parsedPort = Number.parseInt(vncPort, 10)
    const safePort = Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535 ? parsedPort : 5900
    const updated = await runCommand({
      action: 'configure',
      config: {
        ...(nextMacMode ? { macosMode: nextMacMode } : {}),
        ...(typeof useSshTunnel === 'boolean' ? { useSshTunnel } : {}),
        vncPort: safePort,
        vncUsername: vncUsername.trim(),
      },
    })
    if (updated && nextMacMode) {
      await runCommand({ action: 'probe' }, true)
    }
  }

  return (
    <div className="ent-vd-settings">
      <div className="ent-vd-banner">
        <Monitor size={18} aria-hidden />
        <div>
          <strong>纯本地隔离虚拟桌面 · 开箱即用，无需远程服务器</strong>
          <div>
            Windows 自动使用本机子会话（Child Session），macOS 默认自动创建本机虚拟副屏（免配置 VNC 与密码）；AI 操作不抢占日常工作流，遇扫码或登录可随时一键「接管操作」。
          </div>
        </div>
      </div>

      {error && <p className="ent-profile-error" role="alert">{error}</p>}
      {state?.errorMessage && !error && <p className="ent-profile-error" role="status">{state.errorMessage}</p>}

      <section className="ent-vd-card" aria-label="快速上手与环境准备">
        <div className="ent-vd-row">
          <div className="ent-vd-row-text">
            <strong>3 步快速开启本地虚拟桌面</strong>
            <small>完成以下准备后，在任意对话右上角点显示器图标，或直接发消息让 AI 操作浏览器和桌面软件。</small>
          </div>
          <div className="ent-vd-actions">
            {state && (
              <span className={`ent-vd-pill${connected ? ' ok' : state.status === 'error' ? ' err' : ''}`}>
                {statusText(state)}
              </span>
            )}
            <button
              type="button"
              className="ent-btn sm"
              disabled={busy || !supported}
              onClick={() => void runCommand({ action: 'probe' })}
            >
              <RefreshCw size={13} className={busy ? 'ent-spin' : undefined} aria-hidden />
              检测环境
            </button>
          </div>
        </div>

        <ol className="ent-vd-checklist" aria-label="配置引导步骤">
          <li className={`ent-vd-check-item${state?.enabled ? ' done' : ''}`}>
            <span className="ent-vd-check-icon" aria-hidden>
              {state?.enabled ? <CheckCircle2 size={16} /> : <Circle size={16} />}
            </span>
            <div className="ent-vd-check-body">
              <strong>1. 启用本地虚拟桌面操控</strong>
              <small>开启后，支持视觉理解的硅基员工可在隔离桌面中执行操作，并在扫码、登录和敏感提交前自动暂停请您接管。</small>
            </div>
            <button
              type="button"
              className={`ent-btn sm${state?.enabled ? '' : ' primary'}`}
              disabled={busy || !supported}
              onClick={() => void runCommand({ action: 'configure', config: { enabled: !state?.enabled } })}
            >
              {state?.enabled ? '关闭操控' : '开启操控'}
            </button>
          </li>

          <li className={`ent-vd-check-item${envReady ? ' done' : ''}`}>
            <span className="ent-vd-check-icon" aria-hidden>
              {envReady ? <CheckCircle2 size={16} /> : <Circle size={16} />}
            </span>
            <div className="ent-vd-check-body">
              <strong>
                {isMac
                  ? macMode === 'macos-virtual-display'
                    ? '2. 授予 macOS 屏幕录制与辅助功能权限'
                    : '2. 开启 macOS 本机屏幕共享'
                  : '2. 启用 Windows 本地子会话'}
              </strong>
              <small>
                {state?.diagnostics
                  ? state.diagnostics.summary
                  : '正在检测本机运行环境…'}
              </small>
              {isMac && macMode === 'macos-virtual-display' && (
                <div className="ent-vd-perm-row">
                  <span className={`ent-vd-pill${state?.diagnostics?.screenRecordingGranted ? ' ok' : ' warn'}`}>
                    {state?.diagnostics?.screenRecordingGranted ? <CheckCircle2 size={12} aria-hidden /> : <ShieldAlert size={12} aria-hidden />}
                    屏幕录制：{state?.diagnostics?.screenRecordingGranted ? '已授权' : '待授权'}
                  </span>
                  {!state?.diagnostics?.screenRecordingGranted && (
                    <button type="button" className="ent-btn sm" disabled={busy} onClick={() => openMacSettings('screen-recording')}>
                      前往授权
                    </button>
                  )}
                  <span className={`ent-vd-pill${state?.diagnostics?.accessibilityGranted ? ' ok' : ' warn'}`}>
                    {state?.diagnostics?.accessibilityGranted ? <CheckCircle2 size={12} aria-hidden /> : <ShieldAlert size={12} aria-hidden />}
                    辅助功能：{state?.diagnostics?.accessibilityGranted ? '已授权' : '待授权'}
                  </span>
                  {!state?.diagnostics?.accessibilityGranted && (
                    <button type="button" className="ent-btn sm" disabled={busy} onClick={() => openMacSettings('accessibility')}>
                      前往授权
                    </button>
                  )}
                </div>
              )}
            </div>
            {isWin && state?.diagnostics?.childSessionsEnabled === false && (
              <button
                type="button"
                className="ent-btn sm primary"
                disabled={busy}
                onClick={() => void runCommand({ action: 'enableWindowsChildSessions' })}
              >
                <Wrench size={13} aria-hidden />
                一键启用
              </button>
            )}
          </li>

          <li className={`ent-vd-check-item${connected ? ' done' : ''}`}>
            <span className="ent-vd-check-icon" aria-hidden>
              {connected ? <CheckCircle2 size={16} /> : <Sparkles size={16} />}
            </span>
            <div className="ent-vd-check-body">
              <strong>3. 测试连接并在对话中使用</strong>
              <small>
                {isWin
                  ? '首次启动若遇微软账户或 PIN 验证，系统会在对话区直接引导填写一次密码并加密保存；之后可直接对话让 AI 操作，或随时点「接管操作」。'
                  : '权限就绪后点击测试连接即可体验虚拟副屏；对话中直接告诉 AI 需要操作的网页或桌面应用即可自动启动。'}
              </small>
            </div>
            {connected ? (
              <button type="button" className="ent-btn danger sm" disabled={busy} onClick={() => void runCommand({ action: 'stop' })}>
                <Square size={13} aria-hidden />
                断开虚拟桌面
              </button>
            ) : (
              <button type="button" className="ent-btn sm primary" disabled={busy || !state?.enabled} onClick={() => void runCommand({ action: 'start' })}>
                <Play size={13} aria-hidden />
                测试连接
              </button>
            )}
          </li>
        </ol>

        <div className="ent-vd-tips-card">
          <strong>日常使用提示</strong>
          <ul>
            <li><strong>直接对话触发</strong>：例如发送“在虚拟桌面打开浏览器，帮我查询……”，AI 会自动打开右侧虚拟桌面并执行。</li>
            <li><strong>随时接管操作</strong>：需要输入验证码、扫码登录或人工核对时，点击虚拟桌面顶部「接管操作」，完成后点「交还 AI」。</li>
            <li><strong>多开与隔离说明</strong>：虚拟桌面中直接点击 Chrome / Edge / 夸克会自动以独立配置打开，互不干扰；微信/钉钉如需主桌面保持登录，建议优先在虚拟桌面浏览器中使用网页版。</li>
          </ul>
        </div>
      </section>

      {isMac && (
        <section className="ent-vd-card" aria-label="macOS 虚拟桌面模式">
          <div className="ent-vd-row">
            <div className="ent-vd-row-text">
              <strong>macOS 隔离方式</strong>
              <small>默认推荐「虚拟副屏（开箱即用）」：免配置 VNC 与密码，自动创建 1280×800 虚拟显示器；如需独立副账户彻底隔离光标，可切到 VNC 模式。</small>
            </div>
            <select
              aria-label="macOS 虚拟桌面模式"
              value={macMode}
              disabled={busy}
              onChange={event => void saveMacConnection(event.target.value as VirtualDesktopMacMode)}
            >
              <option value="macos-virtual-display">虚拟副屏（推荐 · 开箱即用）</option>
              <option value="macos-vnc">本机屏幕共享 VNC（进阶 · 副账户零抢鼠）</option>
            </select>
          </div>

          {macMode === 'macos-vnc' && (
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
                <button type="button" className="ent-btn sm" disabled={busy} onClick={() => openMacSettings('screen-sharing')}>打开屏幕共享设置</button>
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
          )}
        </section>
      )}

      <details className="ent-vd-advanced">
        <summary>进阶设置（分辨率{isWin ? '、本机登录凭据' : ''}与禁止启动名单）</summary>
        <div className="ent-vd-advanced-body">
          <div className="ent-vd-row">
            <div className="ent-vd-row-text">
              <strong>虚拟桌面分辨率</strong>
              <small>1280×800 兼顾文字清晰度与视觉推理速度。</small>
            </div>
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
          </div>

          {isWin && (
            <div className="ent-vd-field">
              <span>Windows 本地登录凭据（通常无需提前填写，首次连接时可在对话中内联输入；仅通过系统 DPAPI 加密保存于本机）</span>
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
            </div>
          )}

          <label className="ent-vd-field">
            <span>禁止虚拟桌面启动的应用（逗号或换行分隔）</span>
            <textarea value={blockedText} onChange={event => setBlockedText(event.target.value)} />
          </label>
          <div className="ent-vd-actions">
            <button type="button" className="ent-btn sm" disabled={busy || !supported} onClick={() => void saveBlockedApps()}>
              保存禁止名单
            </button>
          </div>
        </div>
      </details>
    </div>
  )
}
