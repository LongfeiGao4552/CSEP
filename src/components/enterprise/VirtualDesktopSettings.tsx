import { CheckCircle2, Info, KeyRound, Laptop, Monitor, Play, Plus, RefreshCw, Square, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  describeVirtualDesktopProbeFeedback,
  formatProbeTime,
  reconcileLegacyWindowsVirtualDesktopState,
  toggleVirtualDesktopEnabled,
  type VirtualDesktopProbeFeedback,
} from '../../features/enterprise/virtual-desktop-probe-feedback'
import type { VirtualDesktopMacMode, VirtualDesktopState } from '../../shared/virtual-desktop'
import '../../styles/virtual-desktop.css'

const MIN_PROBE_FEEDBACK_MS = 300

const RESOLUTION_PRESETS = [
  { label: '1280 × 800（推荐）', width: 1280, height: 800 },
  { label: '1440 × 900', width: 1440, height: 900 },
  { label: '1920 × 1080', width: 1920, height: 1080 },
] as const

const QUICK_BLOCK_SUGGESTIONS = [
  '1Password',
  '钥匙串访问',
  '微信',
  '钉钉',
  '企业微信',
  '支付宝',
] as const

function statusText(state: VirtualDesktopState): string {
  switch (state.status) {
    case 'disabled': return '未开启'
    case 'idle': return '已开启 · 待命'
    case 'starting': return '正在连接本地虚拟桌面…'
    case 'auth_required': return '等待验证本机账户'
    case 'ready': return '已连接（只读预览）'
    case 'running': return 'AI 操控中'
    case 'takeover': return '已人工接管'
    case 'handoff': return '等待人工处理'
    case 'error': return '连接异常'
  }
}

export function VirtualDesktopSettings() {
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined
  const [state, setState] = useState<VirtualDesktopState | null>(null)
  const [busy, setBusy] = useState(false)
  const [togglingStatus, setTogglingStatus] = useState<string | null>(null)
  const [probing, setProbing] = useState(false)
  const [probeFeedback, setProbeFeedback] = useState<(VirtualDesktopProbeFeedback & { seq: number; time: string }) | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [credentialInput, setCredentialInput] = useState('')
  const [vncUsername, setVncUsername] = useState('')
  const [vncPort, setVncPort] = useState('5900')
  const [addingApp, setAddingApp] = useState(false)
  const [newAppInput, setNewAppInput] = useState('')
  const addAppInputRef = useRef<HTMLInputElement | null>(null)
  const pendingSettingsReturnRef = useRef(false)
  const probingRef = useRef(false)
  const probeSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const syncFields = useCallback((next: VirtualDesktopState) => {
    setState(next)
    setVncUsername(next.config.vncUsername)
    setVncPort(String(next.config.vncPort))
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
      if (!quiet) setError(res.error?.message || '电脑操控设置操作失败，请重试。')
      return null
    } catch {
      if (!quiet) setError('无法连接本地虚拟桌面服务，请重试。')
      return null
    } finally {
      if (!quiet) setBusy(false)
    }
  }, [api, syncFields])

  const handleProbe = useCallback(async () => {
    if (!api?.virtualDesktopCommand || probingRef.current) return
    probingRef.current = true
    setProbing(true)
    setError(null)
    try {
      const [res] = await Promise.all([
        api.virtualDesktopCommand({ action: 'probe' }),
        new Promise<void>(resolve => { setTimeout(resolve, MIN_PROBE_FEEDBACK_MS) }),
      ])
      if (!mountedRef.current) return
      if (res.success && res.data?.state) {
        syncFields(res.data.state)
        const reconciled = await reconcileLegacyWindowsVirtualDesktopState({
          currentState: res.data.state,
          invoke: input => api.virtualDesktopCommand!(input),
          onState: next => {
            if (mountedRef.current) syncFields(next)
          },
        })
        if (!mountedRef.current) return
        const feedback = reconciled.reconciled && reconciled.feedback
          ? reconciled.feedback
          : describeVirtualDesktopProbeFeedback(res.data.state)
        probeSeqRef.current += 1
        setProbeFeedback({
          ...feedback,
          seq: probeSeqRef.current,
          time: formatProbeTime(new Date()),
        })
      } else {
        setError(res.error?.message || '环境检测失败，请重试。')
      }
    } catch {
      if (mountedRef.current) setError('无法连接本地虚拟桌面服务，请重试。')
    } finally {
      probingRef.current = false
      if (mountedRef.current) setProbing(false)
    }
  }, [api, syncFields])

  useEffect(() => {
    if (!api?.virtualDesktopCommand) return
    let cancelled = false
    const reconcileIfNeeded = async (candidate: VirtualDesktopState) => {
      const reconciled = await reconcileLegacyWindowsVirtualDesktopState({
        currentState: candidate,
        invoke: input => api.virtualDesktopCommand!(input),
        onState: next => {
          if (!cancelled && mountedRef.current) syncFields(next)
        },
      })
      if (!cancelled && mountedRef.current && reconciled.reconciled && reconciled.feedback) {
        probeSeqRef.current += 1
        setProbeFeedback({
          ...reconciled.feedback,
          seq: probeSeqRef.current,
          time: formatProbeTime(new Date()),
        })
      }
    }
    void runCommand({ action: 'state' }).then(async loaded => {
      if (cancelled || !loaded || !loaded.supported || !loaded.enabled) return
      if (!loaded.diagnostics) {
        const probed = await runCommand({ action: 'probe' }, true)
        if (!cancelled && probed) {
          await reconcileIfNeeded(probed)
        }
        return
      }
      await reconcileIfNeeded(loaded)
    })
    const off = api.onVirtualDesktopChanged?.(next => syncFields(next))
    return () => {
      cancelled = true
      off?.()
    }
  }, [api, runCommand, syncFields])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onFocus = () => {
      if (!pendingSettingsReturnRef.current) return
      pendingSettingsReturnRef.current = false
      void handleProbe()
    }
    window.addEventListener('focus', onFocus)
    return () => { window.removeEventListener('focus', onFocus) }
  }, [handleProbe])

  useEffect(() => {
    if (addingApp) {
      requestAnimationFrame(() => addAppInputRef.current?.focus())
    }
  }, [addingApp])

  if (!api?.virtualDesktopCommand) {
    return <p className="ent-hint">当前环境不支持电脑操控（本地虚拟桌面）。</p>
  }

  const supported = state?.supported ?? false
  const isWin = state?.platform === 'win32'
  const isMac = state?.platform === 'darwin'
  const macMode = state?.config.macosMode ?? 'macos-virtual-display'
  const connected = state ? ['ready', 'running', 'takeover', 'handoff'].includes(state.status) : false
  const envReady = state?.diagnostics?.ready === true
  const blockedApps = state?.config.blockedApps ?? []

  const openMacSettings = (target: 'screen-recording' | 'accessibility' | 'screen-sharing') => {
    pendingSettingsReturnRef.current = true
    void runCommand({ action: 'openSystemSettings', target }, true)
  }

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (!api?.virtualDesktopCommand) return
    setBusy(true)
    setError(null)
    setProbeFeedback(null)
    try {
      const result = await toggleVirtualDesktopEnabled({
        nextEnabled,
        currentState: state,
        invoke: input => api.virtualDesktopCommand!(input),
        onProgress: status => {
          if (mountedRef.current) setTogglingStatus(status)
        },
        onState: next => {
          if (mountedRef.current) syncFields(next)
        },
      })
      if (!mountedRef.current) return
      if (result.error) {
        setError(result.error)
      } else if (result.feedback) {
        probeSeqRef.current += 1
        setProbeFeedback({
          ...result.feedback,
          seq: probeSeqRef.current,
          time: formatProbeTime(new Date()),
        })
      }
    } finally {
      if (mountedRef.current) {
        setTogglingStatus(null)
        setBusy(false)
      }
    }
  }

  const addBlockedApp = async (rawName: string) => {
    const trimmed = rawName.trim()
    if (!trimmed) return
    const exists = blockedApps.some(item => item.toLowerCase() === trimmed.toLowerCase())
    if (exists) {
      setNewAppInput('')
      return
    }
    const updated = await runCommand({
      action: 'configure',
      config: { blockedApps: [...blockedApps, trimmed] },
    })
    if (updated) {
      setNewAppInput('')
      setAddingApp(false)
    }
  }

  const removeBlockedApp = async (target: string) => {
    await runCommand({
      action: 'configure',
      config: { blockedApps: blockedApps.filter(item => item !== target) },
    })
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
      setProbeFeedback(null)
      await runCommand({ action: 'probe' }, true)
    }
  }

  const remainingSuggestions = QUICK_BLOCK_SUGGESTIONS.filter(
    name => !blockedApps.some(existing => existing.toLowerCase() === name.toLowerCase()),
  )
  const visibleProbeFeedback =
    probeFeedback && !(probeFeedback.tone === 'warn' && envReady)
      ? probeFeedback
      : null

  return (
    <div className="ent-vd-settings">
      {error && <p className="ent-profile-error" role="alert">{error}</p>}
      {state?.errorMessage && !error && <p className="ent-profile-error" role="status">{state.errorMessage}</p>}

      <section className="ent-vd-wb-card" aria-label="电脑应用操控与限制名单">
        <div className="ent-vd-wb-row">
          <div className="ent-vd-wb-copy">
            <strong>电脑应用操控</strong>
            <p>
              开启后，元机AI 可在本机隔离虚拟桌面中使用电脑操控能力，你可以随时接管或停止。使用过程中可能会截屏或读取窗口内容，相关权限可在系统设置中随时收回。
            </p>
            <div className="ent-vd-wb-meta">
              {!state ? (
                <span>正在读取状态…</span>
              ) : togglingStatus ? (
                <span>{togglingStatus}</span>
              ) : !state.enabled ? (
                <span>未开启</span>
              ) : !state.diagnostics ? (
                <span>正在检测本机运行环境…</span>
              ) : envReady ? (
                <span className="ok">
                  <CheckCircle2 size={13} aria-hidden />
                  已就绪
                </span>
              ) : (
                <span className="warn">{state.diagnostics.summary}</span>
              )}

              {state?.enabled && isMac && macMode === 'macos-virtual-display' && state.diagnostics && !envReady && (
                <>
                  {!state.diagnostics.screenRecordingGranted && (
                    <button type="button" className="ent-vd-inline-action" disabled={busy || probing} onClick={() => openMacSettings('screen-recording')}>
                      授权屏幕录制
                    </button>
                  )}
                  {!state.diagnostics.accessibilityGranted && (
                    <button type="button" className="ent-vd-inline-action" disabled={busy || probing} onClick={() => openMacSettings('accessibility')}>
                      授权辅助功能
                    </button>
                  )}
                  <button
                    type="button"
                    className="ent-vd-inline-action ghost"
                    disabled={busy || probing}
                    aria-busy={probing || undefined}
                    onClick={() => void handleProbe()}
                  >
                    <RefreshCw size={12} className={probing ? 'ent-spin' : undefined} aria-hidden />
                    {probing ? '检测中…' : '重新检测'}
                  </button>
                </>
              )}

              {state?.enabled && isMac && macMode === 'macos-vnc' && state.diagnostics && !envReady && (
                <>
                  <button type="button" className="ent-vd-inline-action" disabled={busy || probing} onClick={() => openMacSettings('screen-sharing')}>
                    打开屏幕共享设置
                  </button>
                  <button
                    type="button"
                    className="ent-vd-inline-action ghost"
                    disabled={busy || probing}
                    aria-busy={probing || undefined}
                    onClick={() => void handleProbe()}
                  >
                    <RefreshCw size={12} className={probing ? 'ent-spin' : undefined} aria-hidden />
                    {probing ? '检测中…' : '重新检测'}
                  </button>
                </>
              )}
            </div>

            {visibleProbeFeedback && (
              <div
                key={visibleProbeFeedback.seq}
                className={`ent-vd-wb-probe-feedback ${visibleProbeFeedback.tone}`}
                role="status"
                aria-live="polite"
              >
                {visibleProbeFeedback.tone === 'ok' ? (
                  <CheckCircle2 size={14} aria-hidden />
                ) : (
                  <Info size={14} aria-hidden />
                )}
                <span>
                  {visibleProbeFeedback.message}
                  <time className="ent-vd-wb-probe-time">{visibleProbeFeedback.time}</time>
                </span>
              </div>
            )}
          </div>

          <label className="ent-vd-toggle" aria-label="开启或关闭电脑应用操控">
            <input
              type="checkbox"
              role="switch"
              checked={Boolean(state?.enabled)}
              disabled={busy || !supported}
              onChange={event => void handleToggleEnabled(event.target.checked)}
            />
            <span className="ent-vd-toggle-track" aria-hidden />
          </label>
        </div>

        <div className="ent-vd-wb-section">
          <div className="ent-vd-wb-row center">
            <strong>禁止元机AI 操作的应用</strong>
            <button
              type="button"
              className="ent-vd-wb-add-btn"
              disabled={busy || !supported}
              onClick={() => setAddingApp(v => !v)}
            >
              添加应用
            </button>
          </div>

          {addingApp && (
            <div className="ent-vd-wb-add-panel">
              <div className="ent-vd-wb-add-form">
                <input
                  ref={addAppInputRef}
                  type="text"
                  aria-label="要禁止的应用名称"
                  placeholder="输入应用名或进程名，如 微信、1Password、Keychain Access"
                  value={newAppInput}
                  disabled={busy}
                  onChange={event => setNewAppInput(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void addBlockedApp(newAppInput)
                    } else if (event.key === 'Escape') {
                      setAddingApp(false)
                      setNewAppInput('')
                    }
                  }}
                />
                <button type="button" className="ent-btn sm primary" disabled={busy || !newAppInput.trim()} onClick={() => void addBlockedApp(newAppInput)}>
                  添加
                </button>
                <button type="button" className="ent-btn sm ghost" onClick={() => { setAddingApp(false); setNewAppInput('') }}>
                  取消
                </button>
              </div>
              {remainingSuggestions.length > 0 && (
                <div className="ent-vd-wb-suggestions">
                  <span>常用推荐：</span>
                  {remainingSuggestions.map(name => (
                    <button
                      key={name}
                      type="button"
                      className="ent-vd-wb-suggest-chip"
                      disabled={busy}
                      onClick={() => void addBlockedApp(name)}
                    >
                      <Plus size={11} aria-hidden />
                      {name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {blockedApps.length === 0 ? (
            <p className="ent-vd-wb-empty">尚未添加应用</p>
          ) : (
            <div className="ent-vd-app-chips" role="list" aria-label="已禁止的应用列表">
              {blockedApps.map(app => (
                <span key={app} className="ent-vd-app-chip" role="listitem">
                  <span>{app}</span>
                  <button
                    type="button"
                    aria-label={`移除禁止应用 ${app}`}
                    disabled={busy}
                    onClick={() => void removeBlockedApp(app)}
                  >
                    <X size={12} aria-hidden />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      </section>

      <section className="ent-vd-compat-card" aria-label="支持的电脑配置">
        <div className="ent-vd-compat-head">
          <strong>支持的电脑配置</strong>
          <span>操控过程全部在您的电脑本地完成，请确认设备满足以下基本要求</span>
        </div>
        <div className="ent-vd-compat-grid">
          <div className={`ent-vd-compat-os${isWin ? ' current' : ''}`}>
            <div className="ent-vd-compat-os-title">
              <Monitor size={15} aria-hidden />
              <strong>Windows 电脑</strong>
              {isWin && <span className="ent-vd-compat-badge">当前设备</span>}
            </div>
            <ul className="ent-vd-compat-list">
              <li><strong>系统版本：</strong>Windows 10 / Windows 11（64 位）</li>
              <li><strong>电脑配置：</strong>建议 8 GB 及以上内存（16 GB 运行更流畅）</li>
              <li><strong>使用说明：</strong>首次打开开关时会自动引导开启本地子会话；请保持电脑亮屏唤醒，避免与其他电脑操控类软件同时运行</li>
            </ul>
          </div>

          <div className={`ent-vd-compat-os${isMac ? ' current' : ''}`}>
            <div className="ent-vd-compat-os-title">
              <Laptop size={15} aria-hidden />
              <strong>Mac 电脑（macOS）</strong>
              {isMac && <span className="ent-vd-compat-badge">当前设备</span>}
            </div>
            <ul className="ent-vd-compat-list">
              <li><strong>系统版本：</strong>macOS 12 及以上</li>
              <li><strong>电脑配置：</strong>支持 Apple M 系列芯片与 Intel 芯片，建议 8 GB 及以上内存（16 GB 运行更流畅）</li>
              <li><strong>使用说明：</strong>首次使用需开启「屏幕录制」与「辅助功能」权限；AI 执行期间会临时占用键鼠，可随时暂停或接管</li>
            </ul>
          </div>
        </div>
      </section>

      <details className="ent-vd-advanced">
        <summary>更多设置（环境检测、分辨率与进阶选项）</summary>
        <div className="ent-vd-advanced-body">
          <div className="ent-vd-row">
            <div className="ent-vd-row-text">
              <strong>当前状态与连接测试</strong>
              <small>开启后可在任意对话直接让 AI 操控，任务启动时会自动展开右侧虚拟桌面画面并支持随时「接管操作」。</small>
            </div>
            <div className="ent-vd-actions">
              {state && (
                <span className={`ent-vd-pill${connected ? ' ok' : state.status === 'error' ? ' err' : ''}`}>
                  {statusText(state)}
                </span>
              )}
              <button type="button" className="ent-btn sm" disabled={busy || probing || !supported} aria-busy={probing || undefined} onClick={() => void handleProbe()}>
                <RefreshCw size={13} className={probing ? 'ent-spin' : undefined} aria-hidden />
                {probing ? '检测中…' : '检测环境'}
              </button>
              {connected ? (
                <button type="button" className="ent-btn danger sm" disabled={busy} onClick={() => void runCommand({ action: 'stop' })}>
                  <Square size={12} aria-hidden />
                  停止
                </button>
              ) : (
                <button type="button" className="ent-btn sm" disabled={busy || !state?.enabled} onClick={() => void runCommand({ action: 'start' })}>
                  <Play size={13} aria-hidden />
                  测试连接
                </button>
              )}
            </div>
          </div>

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

          {isMac && (
            <div className="ent-vd-field">
              <div className="ent-vd-row">
                <div className="ent-vd-row-text">
                  <strong>macOS 隔离方式</strong>
                  <small>默认「虚拟副屏」开箱即用；如需独立副账户彻底隔离光标，可切换至本机屏幕共享 VNC。</small>
                </div>
                <select
                  aria-label="macOS 虚拟桌面模式"
                  value={macMode}
                  disabled={busy}
                  onChange={event => void saveMacConnection(event.target.value as VirtualDesktopMacMode)}
                >
                  <option value="macos-virtual-display">虚拟副屏（推荐 · 开箱即用）</option>
                  <option value="macos-vnc">本机屏幕共享 VNC（进阶）</option>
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
                    <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void saveMacConnection()}>保存参数</button>
                    <button type="button" className="ent-btn sm" disabled={busy} onClick={() => openMacSettings('screen-sharing')}>屏幕共享设置</button>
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
                      保存密码
                    </button>
                    {state?.hasSavedCredential && (
                      <button type="button" className="ent-btn danger ghost sm" disabled={busy} onClick={() => void runCommand({ action: 'configure', config: {}, clearCredential: true })}>
                        清除密码
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {isWin && (
            <div className="ent-vd-field">
              <span>Windows 本地登录凭据（通常无需提前填写，首次启动如遇验证将在对话区提示填写，仅通过系统 DPAPI 加密保存于本机）</span>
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
        </div>
      </details>
    </div>
  )
}
