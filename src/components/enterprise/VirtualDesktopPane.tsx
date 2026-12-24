import { CheckCircle2, Eye, EyeOff, HelpCircle, LoaderCircle, Lock, Maximize2, Minimize2, Monitor, Play, RefreshCw, RotateCcw, Send, ShieldCheck, Square, Wrench, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import type { VirtualDesktopAction, VirtualDesktopFrame, VirtualDesktopState } from '../../shared/virtual-desktop'
import '../../styles/virtual-desktop.css'

export function useVirtualDesktop(taskId?: string) {
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined
  const available = Boolean(api?.virtualDesktopCommand)
  const [state, setState] = useState<VirtualDesktopState | null>(null)
  const [frame, setFrame] = useState<VirtualDesktopFrame | null>(null)
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [streamActive, setStreamActive] = useState(false)
  const lastFrameHashRef = useRef<string | undefined>(undefined)
  const activeBurstUntilRef = useRef(0)

  const markInteractiveBurst = useCallback(() => {
    activeBurstUntilRef.current = Date.now() + 3000
  }, [])

  const command = useCallback(async (input: Parameters<NonNullable<NonNullable<typeof api>['virtualDesktopCommand']>>[0], quiet = false) => {
    if (!api?.virtualDesktopCommand) return null
    if (!quiet) {
      setBusy(true)
      setError(null)
    }
    try {
      const res = await api.virtualDesktopCommand(input)
      if (res.success && res.data) {
        if (input.action !== 'captureFrame' && input.action !== 'input') {
          setState(res.data.state)
        }
        if (res.data.frame) {
          lastFrameHashRef.current = res.data.frame.hash
          setFrame(res.data.frame)
        }
        return res.data
      }
      if (!quiet) setError(res.error?.message || '虚拟桌面操作失败，请重试。')
      return null
    } catch {
      if (!quiet) setError('无法连接虚拟桌面服务，请重试。')
      return null
    } finally {
      if (!quiet) setBusy(false)
    }
  }, [api])

  useEffect(() => {
    if (!available) return
    const isTaskActiveStatus = (s: VirtualDesktopState['status']) =>
      s === 'starting' || s === 'running' || s === 'handoff' || s === 'takeover'
    void command({ action: 'state' }, true).then(data => {
      const current = data?.state
      if (!current) return
      setState(current)
      if (taskId && current.activeTaskId === taskId && isTaskActiveStatus(current.status)) {
        setOpen(true)
      }
    })
    const off = api?.onVirtualDesktopChanged?.(next => {
      setState(next)
      if (taskId && next.activeTaskId === taskId && isTaskActiveStatus(next.status)) {
        setOpen(true)
      } else if (next.status === 'idle' || next.status === 'disabled') {
        lastFrameHashRef.current = undefined
        setFrame(null)
        setStreamActive(false)
        setOpen(false)
        setExpanded(false)
      }
    })
    return () => { off?.() }
  }, [api, available, command, taskId])

  const connected = Boolean(state && ['ready', 'running', 'takeover', 'handoff'].includes(state.status))
  const autoProbedRef = useRef(false)

  // Auto-probe environment readiness as soon as the panel opens while disconnected,
  // so users immediately see an accurate setup checklist without visiting Settings.
  useEffect(() => {
    if (!available || !open || connected || !state || state.diagnostics || autoProbedRef.current) return
    autoProbedRef.current = true
    void command({ action: 'probe' }, true)
  }, [available, command, connected, open, state])

  // Fallback IPC preview loop: runs only when the local binary WebSocket stream is not active.
  useEffect(() => {
    if (!open || !connected || streamActive || !api?.virtualDesktopCommand) return
    let disposed = false
    let timer = 0
    const tick = async () => {
      if (disposed) return
      const res = await api.virtualDesktopCommand!({
        action: 'captureFrame',
        preview: true,
        ...(lastFrameHashRef.current ? { knownHash: lastFrameHashRef.current } : {}),
      }).catch(() => null)
      if (disposed) return
      if (res?.success && res.data?.frame) {
        lastFrameHashRef.current = res.data.frame.hash
        setFrame(res.data.frame)
      }
      const fastMode =
        state?.status === 'running' ||
        state?.status === 'takeover' ||
        state?.status === 'handoff' ||
        Date.now() < activeBurstUntilRef.current
      const delayMs = fastMode ? 65 : 240
      timer = window.setTimeout(() => { void tick() }, delayMs)
    }
    void tick()
    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [api, connected, open, state?.status, streamActive])

  return {
    available,
    state,
    frame,
    open,
    expanded,
    busy,
    error,
    waiting: state?.status === 'handoff' || state?.status === 'auth_required',
    setStreamActive,
    markInteractiveBurst,
    toggle: () => {
      setOpen(v => !v)
      setExpanded(false)
    },
    close: () => {
      setOpen(false)
      setExpanded(false)
    },
    expand: () => setExpanded(v => !v),
    command,
  }
}

function mapMouseButton(button: number): 'left' | 'middle' | 'right' {
  if (button === 2) return 'right'
  if (button === 1) return 'middle'
  return 'left'
}

interface PanelProps {
  taskId?: string
  desktop: ReturnType<typeof useVirtualDesktop>
  onClosed?: () => void
}

/** 对话框内联本机账户验证卡片：替代系统 Windows 安全中心弹窗，填写后本机加密保存并继续虚拟桌面任务。 */
export function VirtualDesktopAuthCard({ taskId, desktop }: { taskId?: string; desktop: ReturnType<typeof useVirtualDesktop> }) {
  const { state, busy, command } = desktop
  const authPrompt = state?.status === 'auth_required' ? state.authPrompt : null
  const [account, setAccount] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const passwordInputRef = useRef<HTMLInputElement | null>(null)

  const isAuthRequired = state?.status === 'auth_required' && Boolean(authPrompt)
  const promptAccountName = authPrompt?.accountName ?? ''
  const savedUsername = state?.config.vncUsername ?? ''

  useEffect(() => {
    if (!isAuthRequired) {
      setPassword('')
      setLocalError(null)
      return
    }
    setAccount(promptAccountName || savedUsername)
    setLocalError(null)
    requestAnimationFrame(() => passwordInputRef.current?.focus())
  }, [isAuthRequired, promptAccountName, savedUsername])

  if (!state || state.status !== 'auth_required' || !authPrompt) return null

  const isMac = state.platform === 'darwin'
  const isMsAccount = authPrompt.isMicrosoftAccount === true
  const disabled = busy || submitting
  const errorText = localError || authPrompt.lastError || null

  const submit = async () => {
    const trimmedPassword = password
    if (!trimmedPassword) {
      setLocalError('请输入登录密码。')
      passwordInputRef.current?.focus()
      return
    }
    setSubmitting(true)
    setLocalError(null)
    try {
      const res = await command({
        action: 'submitCredential',
        ...(account.trim() ? { username: account.trim() } : {}),
        password: trimmedPassword,
        ...(taskId ? { taskId } : {}),
      }, true)
      if (!res) {
        setLocalError('提交验证失败，请重试。')
      } else if (res.state.status === 'auth_required') {
        setPassword('')
        requestAnimationFrame(() => passwordInputRef.current?.focus())
      } else {
        setPassword('')
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section className="ent-vd-auth-card" role="region" aria-label="验证本机账户以启动虚拟桌面">
      <div className="ent-vd-auth-head">
        <Lock size={15} aria-hidden />
        <strong>{isMac ? '需要验证本机屏幕共享密码以启动虚拟桌面' : '需要验证本机 Windows 账户以启动虚拟桌面'}</strong>
        <span className="ent-vd-pill ok">
          <ShieldCheck size={12} aria-hidden />
          仅本机加密保存
        </span>
      </div>
      <p className="ent-vd-auth-desc">
        {isMac
          ? '请输入 macOS「系统设置 → 通用 → 共享 → 屏幕共享」中设置的本机 VNC 密码。'
          : isMsAccount
            ? `检测到当前为 Microsoft 账户（${authPrompt.accountName || '当前账户'}）。如果平时用开机 PIN / Windows Hello 登录，请填写该微软账号的登录密码（不是 PIN 码）。`
            : authPrompt.reason || '请输入当前 Windows 账户的登录密码，以便在本机创建独立的虚拟桌面子会话。'}
      </p>
      <div className="ent-vd-auth-fields">
        <label className="ent-vd-field">
          <span>{isMac ? '本机账户（可选）' : 'Windows 账户'}</span>
          <input
            type="text"
            value={account}
            disabled={disabled}
            placeholder={isMac ? '默认当前用户' : '例如 MicrosoftAccount\\you@example.com'}
            onChange={event => setAccount(event.target.value)}
          />
        </label>
        <label className="ent-vd-field">
          <span>{isMac ? '屏幕共享密码' : isMsAccount ? 'Microsoft 账户密码（非 PIN 码）' : '本机登录密码'}</span>
          <div className="ent-vd-password-wrap">
            <input
              ref={passwordInputRef}
              type={showPassword ? 'text' : 'password'}
              value={password}
              disabled={disabled}
              autoComplete="current-password"
              placeholder={isMac ? '请输入 VNC 密码' : isMsAccount ? '请输入微软账户密码' : '请输入本机登录密码'}
              onChange={event => setPassword(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void submit()
                }
              }}
            />
            <button
              type="button"
              className="ent-vd-eye-btn"
              aria-label={showPassword ? '隐藏密码' : '显示密码'}
              onClick={() => setShowPassword(v => !v)}
            >
              {showPassword ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
            </button>
          </div>
        </label>
      </div>
      {errorText && <p className="ent-vd-auth-error" role="alert">{errorText}</p>}
      <div className="ent-vd-auth-foot">
        <small>密码仅通过系统安全加密保存在本机，不会上传服务器或发送给 AI。</small>
        <div className="ent-vd-actions">
          <button type="button" className="ent-btn sm ghost" disabled={disabled} onClick={() => void command({ action: 'cancelAuth' })}>
            取消
          </button>
          <button type="button" className="ent-btn sm primary" disabled={disabled || !password} onClick={() => void submit()}>
            {submitting ? '正在验证并连接…' : '保存并启动虚拟桌面'}
          </button>
        </div>
      </div>
    </section>
  )
}

export function VirtualDesktopPanel({ taskId, desktop, onClosed }: PanelProps) {
  const { state, frame, expanded, busy, error, command, markInteractiveBurst, setStreamActive } = desktop
  const stageRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const pressedButtonsRef = useRef<Set<'left' | 'middle' | 'right'>>(new Set())
  const lastPointRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null)
  const moveRafRef = useRef<number | null>(null)
  const lastSentMoveRef = useRef<{ x: number; y: number } | null>(null)
  const wheelAccumRef = useRef<{ x: number; y: number; deltaX: number; deltaY: number; raf: number | null }>({
    x: 0, y: 0, deltaX: 0, deltaY: 0, raf: null,
  })
  const [textInput, setTextInput] = useState('')
  const [hasPaintedFrame, setHasPaintedFrame] = useState(false)
  const [streamDimensions, setStreamDimensions] = useState<{ width: number; height: number } | null>(null)
  const [showGuide, setShowGuide] = useState(false)
  const [takeoverHintVisible, setTakeoverHintVisible] = useState(false)
  const takeoverHintTimerRef = useRef<number | null>(null)
  const pendingSettingsReturnRef = useRef(false)

  const width = streamDimensions?.width ?? frame?.width ?? state?.width ?? 1280
  const height = streamDimensions?.height ?? frame?.height ?? state?.height ?? 800
  const connected = Boolean(state && ['ready', 'running', 'takeover', 'handoff'].includes(state.status))
  const interactive = Boolean(state && (state.status === 'takeover' || state.status === 'handoff'))
  const streamUrl = state?.stream?.url
  const streamToken = state?.stream?.token
  const isWin = state?.platform === 'win32'
  const isMac = state?.platform === 'darwin'
  const macMode = state?.config.macosMode ?? 'macos-virtual-display'
  const envReady = state?.diagnostics?.ready === true

  // Automatically re-probe once when the user switches back from OS System Settings (e.g., macOS permissions).
  useEffect(() => {
    if (typeof window === 'undefined' || connected) return
    const onFocus = () => {
      if (!pendingSettingsReturnRef.current) return
      pendingSettingsReturnRef.current = false
      void command({ action: 'probe' }, true)
    }
    window.addEventListener('focus', onFocus)
    return () => { window.removeEventListener('focus', onFocus) }
  }, [command, connected])

  const openMacPermissionSettings = useCallback((target: 'screen-recording' | 'accessibility' | 'screen-sharing') => {
    pendingSettingsReturnRef.current = true
    void command({ action: 'openSystemSettings', target }, true)
  }, [command])

  const handleToggleEnabled = useCallback(async (nextEnabled: boolean) => {
    const updated = await command({ action: 'configure', config: { enabled: nextEnabled } })
    if (updated && nextEnabled && !updated.state.diagnostics) {
      await command({ action: 'probe' }, true)
    }
  }, [command])

  const flashTakeoverHint = useCallback(() => {
    setTakeoverHintVisible(true)
    if (takeoverHintTimerRef.current !== null) {
      window.clearTimeout(takeoverHintTimerRef.current)
    }
    takeoverHintTimerRef.current = window.setTimeout(() => {
      takeoverHintTimerRef.current = null
      setTakeoverHintVisible(false)
    }, 2400)
  }, [])

  useEffect(() => {
    if (interactive || !connected) {
      setTakeoverHintVisible(false)
      if (takeoverHintTimerRef.current !== null) {
        window.clearTimeout(takeoverHintTimerRef.current)
        takeoverHintTimerRef.current = null
      }
    }
  }, [connected, interactive])

  useEffect(() => () => {
    if (takeoverHintTimerRef.current !== null) {
      window.clearTimeout(takeoverHintTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!connected) {
      setHasPaintedFrame(false)
      setStreamDimensions(null)
    }
  }, [connected])

  // High-FPS local loopback WebSocket binary video stream + low-latency input socket.
  useEffect(() => {
    if (!connected || !streamUrl || !streamToken || typeof WebSocket === 'undefined') {
      setStreamActive(false)
      return
    }

    let disposed = false
    let reconnectTimer = 0
    let decoding = false
    let latestPending: { width: number; height: number; blob: Blob } | null = null

    const paintBlob = (next: { width: number; height: number; blob: Blob }) => {
      if (decoding) {
        latestPending = next
        return
      }
      decoding = true
      const finish = () => {
        decoding = false
        if (!disposed && latestPending) {
          const queued = latestPending
          latestPending = null
          paintBlob(queued)
        }
      }

      if (typeof createImageBitmap === 'function') {
        void createImageBitmap(next.blob).then(bitmap => {
          try {
            if (!disposed) {
              const canvas = canvasRef.current
              if (canvas) {
                if (canvas.width !== next.width || canvas.height !== next.height) {
                  canvas.width = next.width
                  canvas.height = next.height
                  setStreamDimensions({ width: next.width, height: next.height })
                }
                const ctx = canvas.getContext('2d')
                if (ctx) {
                  ctx.drawImage(bitmap, 0, 0, next.width, next.height)
                  setHasPaintedFrame(true)
                }
              }
            }
          } finally {
            bitmap.close()
            finish()
          }
        }).catch(() => {
          finish()
        })
      } else {
        const url = URL.createObjectURL(next.blob)
        const img = new Image()
        img.onload = () => {
          URL.revokeObjectURL(url)
          if (!disposed) {
            const canvas = canvasRef.current
            if (canvas) {
              if (canvas.width !== next.width || canvas.height !== next.height) {
                canvas.width = next.width
                canvas.height = next.height
                setStreamDimensions({ width: next.width, height: next.height })
              }
              const ctx = canvas.getContext('2d')
              if (ctx) {
                ctx.drawImage(img, 0, 0, next.width, next.height)
                setHasPaintedFrame(true)
              }
            }
          }
          finish()
        }
        img.onerror = () => {
          URL.revokeObjectURL(url)
          finish()
        }
        img.src = url
      }
    }

    const connect = () => {
      if (disposed) return
      const ws = new WebSocket(`${streamUrl}?token=${encodeURIComponent(streamToken)}`)
      ws.binaryType = 'arraybuffer'
      wsRef.current = ws

      ws.onopen = () => {
        if (disposed) { ws.close(); return }
      }
      ws.onmessage = event => {
        if (disposed || !(event.data instanceof ArrayBuffer) || event.data.byteLength <= 8) return
        const view = new DataView(event.data)
        const fw = view.getUint32(0, false)
        const fh = view.getUint32(4, false)
        if (fw === 0 || fh === 0) return
        // Only suppress IPC fallback polling after real binary frames are actively flowing.
        setStreamActive(true)
        const blob = new Blob([event.data.slice(8)], { type: 'image/jpeg' })
        paintBlob({ width: fw, height: fh, blob })
      }
      ws.onerror = () => {
        try { ws.close() } catch { /* ignore */ }
      }
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null
        setStreamActive(false)
        if (!disposed) {
          reconnectTimer = window.setTimeout(connect, 600)
        }
      }
    }

    connect()
    return () => {
      disposed = true
      window.clearTimeout(reconnectTimer)
      setStreamActive(false)
      const ws = wsRef.current
      wsRef.current = null
      if (ws) {
        try { ws.close() } catch { /* ignore */ }
      }
    }
  }, [connected, setStreamActive, streamToken, streamUrl])

  // Fallback double-buffered Image decode -> canvas draw when frames arrive over IPC.
  useEffect(() => {
    if (!frame?.data) return
    let cancelled = false
    const img = new Image()
    img.onload = () => {
      if (cancelled) return
      const canvas = canvasRef.current
      if (!canvas) return
      if (canvas.width !== frame.width || canvas.height !== frame.height) {
        canvas.width = frame.width
        canvas.height = frame.height
      }
      const ctx = canvas.getContext('2d')
      if (ctx) {
        ctx.drawImage(img, 0, 0, frame.width, frame.height)
        setHasPaintedFrame(true)
      }
    }
    img.src = `data:${frame.mimeType};base64,${frame.data}`
    return () => { cancelled = true }
  }, [frame])

  const sendInput = useCallback((event: VirtualDesktopAction) => {
    if (!interactive) return
    markInteractiveBurst()
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'input', event }))
      return
    }
    void command({ action: 'input', event }, true)
  }, [command, interactive, markInteractiveBurst])

  const toDesktopPoint = useCallback((clientX: number, clientY: number): { x: number; y: number } | null => {
    const el = stageRef.current
    if (!el) return null
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const x = Math.max(0, Math.min(width - 1, Math.round(((clientX - rect.left) / rect.width) * width)))
    const y = Math.max(0, Math.min(height - 1, Math.round(((clientY - rect.top) / rect.height) * height)))
    return { x, y }
  }, [height, width])

  const flushPendingMove = useCallback(() => {
    if (moveRafRef.current !== null) {
      window.cancelAnimationFrame(moveRafRef.current)
      moveRafRef.current = null
    }
    const pending = pendingMoveRef.current
    if (!pending) return
    pendingMoveRef.current = null
    const last = lastSentMoveRef.current
    if (last && last.x === pending.x && last.y === pending.y) return
    lastSentMoveRef.current = pending
    sendInput({ action: 'move', x: pending.x, y: pending.y })
  }, [sendInput])

  const scheduleMove = useCallback((pt: { x: number; y: number }) => {
    lastPointRef.current = pt
    pendingMoveRef.current = pt
    if (moveRafRef.current !== null) return
    moveRafRef.current = window.requestAnimationFrame(() => {
      moveRafRef.current = null
      const pending = pendingMoveRef.current
      if (!pending) return
      pendingMoveRef.current = null
      const last = lastSentMoveRef.current
      if (last && last.x === pending.x && last.y === pending.y) return
      lastSentMoveRef.current = pending
      sendInput({ action: 'move', x: pending.x, y: pending.y })
    })
  }, [sendInput])

  const releaseAllButtons = useCallback(() => {
    if (pressedButtonsRef.current.size === 0) return
    const pt = lastPointRef.current
    for (const btn of pressedButtonsRef.current) {
      sendInput({ action: 'mouse_up', x: pt.x, y: pt.y, button: btn })
    }
    pressedButtonsRef.current.clear()
  }, [sendInput])

  // Non-passive wheel listener so scrolling inside the virtual desktop never scrolls the outer container.
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (event: WheelEvent) => {
      if (!interactive) return
      const pt = toDesktopPoint(event.clientX, event.clientY)
      if (!pt) return
      event.preventDefault()
      const wheel = wheelAccumRef.current
      wheel.x = pt.x
      wheel.y = pt.y
      wheel.deltaX = Math.max(-2000, Math.min(2000, wheel.deltaX + Math.round(event.deltaX)))
      wheel.deltaY = Math.max(-2000, Math.min(2000, wheel.deltaY + Math.round(event.deltaY)))
      if (wheel.raf === null) {
        wheel.raf = window.requestAnimationFrame(() => {
          wheel.raf = null
          const { x, y, deltaX, deltaY } = wheelAccumRef.current
          wheelAccumRef.current.deltaX = 0
          wheelAccumRef.current.deltaY = 0
          if (deltaY !== 0 || deltaX !== 0) {
            sendInput({
              action: 'scroll',
              x,
              y,
              deltaY,
              ...(deltaX !== 0 ? { deltaX } : {}),
            })
          }
        })
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
    }
  }, [interactive, sendInput, toDesktopPoint])

  useEffect(() => {
    const wheel = wheelAccumRef.current
    return () => {
      if (moveRafRef.current !== null) window.cancelAnimationFrame(moveRafRef.current)
      if (wheel.raf !== null) window.cancelAnimationFrame(wheel.raf)
    }
  }, [])

  useEffect(() => {
    if (!interactive) releaseAllButtons()
  }, [interactive, releaseAllButtons])

  const sendTypedText = () => {
    const value = textInput
    if (!value || !interactive) return
    setTextInput('')
    sendInput({ action: 'type_text', text: value })
  }

  const statusBadge = !state ? '未初始化'
    : state.status === 'disabled' ? '待开启'
      : state.status === 'idle' ? '待命'
        : state.status === 'starting' ? '正在连接…'
          : state.status === 'auth_required' ? '等待验证本机账户'
            : state.status === 'ready' ? '已连接'
              : state.status === 'running' ? '元机AI 操作中'
                : state.status === 'takeover' ? '人工接管中'
                  : state.status === 'handoff' ? '等待人工处理'
                    : '连接异常'

  const statusTone = state?.status === 'running' ? 'active'
    : state?.status === 'ready' ? 'ok'
      : state?.status === 'takeover' || state?.status === 'handoff' || state?.status === 'auth_required' ? 'warn'
        : state?.status === 'error' ? 'err' : 'neutral'

  const showLiveDot = state?.status === 'running' || state?.status === 'ready' || state?.status === 'takeover' || state?.status === 'handoff'
  const stageRatio = height > 0 ? width / height : 1.6

  return (
    <aside className={`ent-vd-pane${expanded ? ' expanded' : ''}`} aria-label="本地虚拟桌面">
      <header className="ent-vd-pane-chrome">
        <div className="ent-vd-pane-tab">
          <Monitor size={14} aria-hidden />
          <span>虚拟桌面</span>
        </div>
        <span className="ent-vd-pane-gap" />
        <div className="ent-vd-chrome-actions">
          {connected && (
            <>
              <button
                type="button"
                className="ent-vd-icon-btn"
                aria-label="刷新画面"
                title="刷新画面"
                disabled={busy}
                onClick={() => void command({ action: 'captureFrame' })}
              >
                <RefreshCw size={14} aria-hidden />
              </button>
              <button
                type="button"
                className="ent-vd-icon-btn danger"
                aria-label="停止虚拟桌面"
                title="停止虚拟桌面"
                disabled={busy}
                onClick={() => void command({ action: 'stop' })}
              >
                <Square size={13} aria-hidden />
              </button>
            </>
          )}
          <button
            type="button"
            className={`ent-vd-icon-btn${showGuide ? ' active' : ''}`}
            aria-label="虚拟桌面使用指南"
            aria-expanded={showGuide}
            title="使用指南"
            onClick={() => setShowGuide(v => !v)}
          >
            <HelpCircle size={15} aria-hidden />
          </button>
          <button
            type="button"
            className="ent-vd-icon-btn"
            aria-label={expanded ? '恢复并排视图' : '放大虚拟桌面'}
            title={expanded ? '恢复并排视图' : '放大虚拟桌面'}
            onClick={desktop.expand}
          >
            {expanded ? <Minimize2 size={15} aria-hidden /> : <Maximize2 size={15} aria-hidden />}
          </button>
          <button
            type="button"
            className="ent-vd-icon-btn"
            aria-label="关闭虚拟桌面面板"
            title="收起面板"
            onClick={() => { desktop.close(); onClosed?.() }}
          >
            <X size={15} aria-hidden />
          </button>
        </div>
      </header>

      <div className="ent-vd-stage-bar">
        <div className="ent-vd-stage-bar-left">
          <strong className="ent-vd-stage-title">虚拟桌面</strong>
          <span className={`ent-vd-status-chip ${statusTone}`}>
            {state?.status === 'starting' ? (
              <LoaderCircle size={12} className="ent-spin" aria-hidden />
            ) : showLiveDot ? (
              <span className={`ent-vd-status-dot${state?.status === 'running' || state?.status === 'handoff' ? ' pulse' : ''}`} aria-hidden />
            ) : null}
            <span>{statusBadge}</span>
          </span>
          {state?.status === 'running' && state.currentActivity && (
            <span className="ent-vd-stage-activity" title={state.currentActivity}>{state.currentActivity}</span>
          )}
        </div>
        <div className="ent-vd-stage-bar-right">
          {!connected ? (
            state?.enabled ? (
              <button
                type="button"
                className="ent-vd-takeover-btn primary"
                disabled={busy || state.status === 'starting' || (state.diagnostics !== null && !envReady)}
                onClick={() => void command({ action: 'start', ...(taskId ? { taskId } : {}) })}
              >
                <Play size={13} aria-hidden />
                {state.status === 'starting' ? '启动中…' : '启动虚拟桌面'}
              </button>
            ) : null
          ) : state?.status === 'takeover' ? (
            <button
              type="button"
              className="ent-vd-takeover-btn active"
              disabled={busy}
              onClick={() => void command({ action: 'resume' })}
            >
              <RotateCcw size={13} aria-hidden />
              {state.activeTaskId ? '交还 AI' : '结束接管'}
            </button>
          ) : state?.status === 'handoff' ? (
            <div className="ent-vd-actions">
              <button
                type="button"
                className="ent-vd-takeover-btn active"
                disabled={busy}
                onClick={() => void command({ action: 'resume' })}
              >
                <RotateCcw size={13} aria-hidden />
                完成并交还 AI
              </button>
              <button
                type="button"
                className="ent-vd-takeover-btn"
                disabled={busy}
                onClick={() => void command({ action: 'cancelHandoff' })}
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="ent-vd-takeover-btn"
              disabled={busy}
              onClick={() => void command({ action: 'takeover' })}
            >
              接管操作
            </button>
          )}
        </div>
      </div>

      {state?.status === 'handoff' && (
        <section className="ent-vd-handoff-bar" role="status">
          <span>{state.handoffReason || '请在下方虚拟桌面中完成登录、扫码或验证操作，完成后点击「完成并交还 AI」。'}</span>
        </section>
      )}

      {showGuide && (
        <section className="ent-vd-guide-popover" aria-label="虚拟桌面使用说明">
          <div className="ent-vd-guide-popover-head">
            <strong>虚拟桌面使用指南</strong>
            <button type="button" className="ent-vd-icon-btn" aria-label="关闭使用指南" onClick={() => setShowGuide(false)}>
              <X size={14} aria-hidden />
            </button>
          </div>
          <ol className="ent-vd-guide-list">
            <li><strong>对话直接操控</strong>：在左侧对话框直接提出需求（例如“在虚拟桌面打开浏览器帮我查……”），AI 会自动连接并在右侧操作。</li>
            <li><strong>只读预览与接管</strong>：未接管前画面为只读预览；遇到登录、扫码或验证码时，点击右上角「接管操作」即可操作鼠键（输入中文可用底部输入框），完成后点「交还 AI」。</li>
            <li><strong>多开与隔离提示</strong>：点击虚拟桌面里的 Chrome / Edge / 夸克会自动以独立配置启动，不与主桌面冲突；钉钉、微信若需主桌面保持在线，建议在虚拟桌面浏览器中使用网页版。</li>
          </ol>
        </section>
      )}

      {state?.status === 'auth_required' && expanded && (
        <div className="ent-vd-pane-auth-wrap">
          <VirtualDesktopAuthCard taskId={taskId} desktop={desktop} />
        </div>
      )}

      {(error || state?.errorMessage) && (
        <p className="ent-vd-error" role="alert">{error || state?.errorMessage}</p>
      )}

      {!connected ? (
        <div className="ent-vd-onboarding-wrap">
          <section className="ent-vd-onboarding" aria-label="电脑操控引导与开关">
            <div className="ent-vd-wb-heading">
              <span>电脑操控</span>
            </div>

            {state?.status === 'starting' && (
              <div className="ent-vd-onboarding-status" role="status">
                <LoaderCircle size={15} className="ent-spin" aria-hidden />
                <span>{state.currentActivity || '正在建立本机隔离会话并准备桌面画面…'}</span>
              </div>
            )}

            {state?.status === 'auth_required' && (
              <div className="ent-vd-onboarding-status warn" role="status">
                <Lock size={15} aria-hidden />
                <span>请在左侧对话框上方的验证卡片中输入一次本机账户密码（加密保存后后续免输）。</span>
              </div>
            )}

            <div className="ent-vd-wb-card compact">
              <div className="ent-vd-wb-row">
                <div className="ent-vd-wb-copy">
                  <strong>电脑应用操控</strong>
                  <p>
                    开启后，元机AI 可在本机隔离虚拟桌面中使用电脑操控能力，你可以随时接管或停止。使用过程中可能会截屏或读取窗口内容，相关权限可在「设置 → 电脑操控」中随时收回。
                  </p>
                  <div className="ent-vd-wb-meta">
                    {!state?.diagnostics ? (
                      <span>正在检测本机运行环境…</span>
                    ) : envReady ? (
                      <span className="ok">
                        <CheckCircle2 size={13} aria-hidden />
                        {isMac
                          ? macMode === 'macos-virtual-display'
                            ? '已就绪 · macOS 虚拟副屏（免配置 VNC）'
                            : '已就绪 · macOS 本机屏幕共享 (VNC)'
                          : '已就绪 · Windows 本地子会话（无需服务器）'}
                      </span>
                    ) : (
                      <span className="warn">{state.diagnostics.summary}</span>
                    )}

                    {isWin && state?.diagnostics?.childSessionsEnabled === false && (
                      <button
                        type="button"
                        className="ent-vd-inline-action"
                        disabled={busy}
                        onClick={() => void command({ action: 'enableWindowsChildSessions' })}
                      >
                        <Wrench size={12} aria-hidden />
                        一键启用子会话
                      </button>
                    )}

                    {isMac && macMode === 'macos-virtual-display' && state?.diagnostics && !envReady && (
                      <>
                        {!state.diagnostics.screenRecordingGranted && (
                          <button type="button" className="ent-vd-inline-action" disabled={busy} onClick={() => openMacPermissionSettings('screen-recording')}>
                            授权屏幕录制
                          </button>
                        )}
                        {!state.diagnostics.accessibilityGranted && (
                          <button type="button" className="ent-vd-inline-action" disabled={busy} onClick={() => openMacPermissionSettings('accessibility')}>
                            授权辅助功能
                          </button>
                        )}
                      </>
                    )}

                    {isMac && macMode === 'macos-vnc' && state?.diagnostics && !envReady && (
                      <>
                        <button type="button" className="ent-vd-inline-action" disabled={busy} onClick={() => openMacPermissionSettings('screen-sharing')}>
                          打开屏幕共享设置
                        </button>
                        <button
                          type="button"
                          className="ent-vd-inline-action ghost"
                          disabled={busy}
                          onClick={async () => {
                            await command({ action: 'configure', config: { macosMode: 'macos-virtual-display' } })
                            await command({ action: 'probe' }, true)
                          }}
                        >
                          改用免配虚拟副屏
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      className="ent-vd-inline-action ghost"
                      disabled={busy || !state?.supported}
                      onClick={() => void command({ action: 'probe' })}
                    >
                      <RefreshCw size={11} className={busy ? 'ent-spin' : undefined} aria-hidden />
                      重新检测
                    </button>
                  </div>
                </div>

                <label className="ent-vd-toggle" aria-label="开启或关闭电脑应用操控">
                  <input
                    type="checkbox"
                    role="switch"
                    checked={Boolean(state?.enabled)}
                    disabled={busy || !state?.supported}
                    onChange={event => void handleToggleEnabled(event.target.checked)}
                  />
                  <span className="ent-vd-toggle-track" aria-hidden />
                </label>
              </div>

              {state?.enabled && (
                <div className="ent-vd-wb-launch-bar">
                  <button
                    type="button"
                    className="ent-btn primary sm"
                    disabled={busy || state.status === 'starting' || (state.diagnostics !== null && !envReady)}
                    onClick={() => void command({ action: 'start', ...(taskId ? { taskId } : {}) })}
                  >
                    <Play size={13} aria-hidden />
                    {state.status === 'starting' ? '正在启动虚拟桌面…' : '启动虚拟桌面'}
                  </button>
                  <small>
                    {isWin
                      ? '首次连接如遇本机登录验证，将在左侧对话内联提示填写一次密码。'
                      : '启动后将自动创建独立虚拟副屏并实时推送画面。'}
                  </small>
                </div>
              )}

              <div className="ent-vd-wb-guide">
                <strong>使用指引</strong>
                <ul>
                  <li><strong>开启后对话即用</strong>：打开上方开关（或在「设置 → 电脑操控」开启）后，直接发消息如“在虚拟桌面打开浏览器查……”即可自动运行。</li>
                  <li><strong>只读预览与接管</strong>：连接后默认只读不可误触；遇扫码、登录或验证码时，点击顶部「接管操作」亲自操作，完成后交还 AI。</li>
                  <li><strong>多开与隔离提示</strong>：点击虚拟桌面里的 Chrome / Edge / 夸克会自动以独立配置打开；微信/钉钉如需主桌面保持在线，建议在虚拟桌面浏览器使用网页版。</li>
                </ul>
              </div>
            </div>
          </section>
        </div>
      ) : (
        <div className="ent-vd-stage-wrap">
          <div
            ref={stageRef}
            tabIndex={interactive ? 0 : -1}
            role="application"
            aria-label={interactive ? '可交互虚拟桌面画面（鼠标移动、点击、拖拽和按键会实时发送到虚拟桌面）' : '只读虚拟桌面预览画面（请先点击接管操作）'}
            className={`ent-vd-stage${interactive ? ' interactive' : ' locked'}${hasPaintedFrame ? ' painted' : ''}`}
            style={{ '--vd-ratio': String(stageRatio) } as CSSProperties}
            onPointerMove={event => {
              if (!interactive) return
              const pt = toDesktopPoint(event.clientX, event.clientY)
              if (pt) scheduleMove(pt)
            }}
            onPointerDown={event => {
              if (!interactive) {
                if (connected) {
                  event.preventDefault()
                  flashTakeoverHint()
                }
                return
              }
              if (event.button > 2) return
              if (event.button === 1) event.preventDefault()
              stageRef.current?.focus()
              try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
              const pt = toDesktopPoint(event.clientX, event.clientY)
              if (!pt) return
              lastPointRef.current = pt
              pendingMoveRef.current = null
              lastSentMoveRef.current = pt
              const btn = mapMouseButton(event.button)
              pressedButtonsRef.current.add(btn)
              sendInput({ action: 'mouse_down', x: pt.x, y: pt.y, button: btn })
            }}
            onPointerUp={event => {
              if (!interactive) return
              if (event.button > 2) return
              try {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId)
                }
              } catch { /* ignore */ }
              flushPendingMove()
              const pt = toDesktopPoint(event.clientX, event.clientY) ?? lastPointRef.current
              lastPointRef.current = pt
              const btn = mapMouseButton(event.button)
              pressedButtonsRef.current.delete(btn)
              sendInput({ action: 'mouse_up', x: pt.x, y: pt.y, button: btn })
            }}
            onLostPointerCapture={() => {
              releaseAllButtons()
            }}
            onContextMenu={event => {
              if (connected) event.preventDefault()
            }}
            onKeyDown={event => {
              if (!interactive) return
              if (event.metaKey || event.ctrlKey || event.altKey) {
                const mods: string[] = []
                if (event.ctrlKey) mods.push('ctrl')
                if (event.altKey) mods.push('alt')
                if (event.shiftKey) mods.push('shift')
                if (event.metaKey) mods.push('cmd')
                if (!['Control', 'Alt', 'Shift', 'Meta'].includes(event.key)) {
                  event.preventDefault()
                  sendInput({ action: 'hotkey', keys: [...mods, event.key] })
                }
                return
              }
              if (event.key.length === 1) {
                event.preventDefault()
                sendInput({ action: 'type_text', text: event.key })
              } else if (['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
                event.preventDefault()
                sendInput({ action: 'press_key', key: event.key })
              }
            }}
          >
            <canvas
              ref={canvasRef}
              width={width}
              height={height}
              aria-label="本地虚拟桌面实时画面"
              style={{ display: hasPaintedFrame ? 'block' : 'none', width: '100%', height: '100%', objectFit: 'contain', pointerEvents: 'none' }}
            />
            {hasPaintedFrame ? (
              <>
                {state?.lastCursor && state.status === 'running' ? (
                  <span
                    className="ent-vd-cursor"
                    aria-hidden
                    style={{
                      left: `${(state.lastCursor.x / width) * 100}%`,
                      top: `${(state.lastCursor.y / height) * 100}%`,
                    }}
                  />
                ) : null}
                {!interactive && takeoverHintVisible ? (
                  <div className="ent-vd-stage-lock-toast" role="status">
                    请先点击右上角「接管操作」后再手动操作虚拟桌面
                  </div>
                ) : null}
              </>
            ) : (
              <div className="ent-vd-placeholder">
                <LoaderCircle size={22} className="ent-spin" aria-hidden />
                <strong>正在加载虚拟桌面画面…</strong>
                <span>画面就绪后将实时显示，如需手动操作请点击右上角「接管操作」。</span>
              </div>
            )}
          </div>
        </div>
      )}

      {interactive && (
        <div className="ent-vd-input-bar">
          <input
            type="text"
            aria-label="向虚拟桌面发送文字"
            placeholder="输入中文或文本发送到虚拟桌面…"
            value={textInput}
            onChange={event => setTextInput(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                sendTypedText()
              }
            }}
          />
          <button type="button" className="ent-btn sm" disabled={!textInput} onClick={sendTypedText}>
            <Send size={13} aria-hidden />
            发送
          </button>
          <button type="button" className="ent-btn sm" onClick={() => sendInput({ action: 'press_key', key: 'Enter' })}>回车</button>
          <button type="button" className="ent-btn sm" onClick={() => sendInput({ action: 'press_key', key: 'Backspace' })}>退格</button>
          <button type="button" className="ent-btn sm" onClick={() => sendInput({ action: 'press_key', key: 'Escape' })}>Esc</button>
        </div>
      )}
    </aside>
  )
}
