import { AppWindow, Eye, EyeOff, Globe, Hand, Lock, Maximize2, Minimize2, Monitor, Play, RefreshCw, RotateCcw, Send, ShieldCheck, Square, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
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
    void command({ action: 'state' }, true).then(data => {
      if (data?.state) setState(data.state)
    })
    const off = api?.onVirtualDesktopChanged?.(next => {
      setState(next)
      if (
        taskId &&
        next.activeTaskId === taskId &&
        (next.status === 'starting' || next.status === 'running' || next.status === 'handoff')
      ) {
        setOpen(true)
      }
    })
    return () => { off?.() }
  }, [api, available, command, taskId])

  const connected = Boolean(state && ['ready', 'running', 'takeover', 'handoff'].includes(state.status))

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
  const [launcherOpen, setLauncherOpen] = useState(false)
  const [launchTarget, setLaunchTarget] = useState('')
  const [hasPaintedFrame, setHasPaintedFrame] = useState(false)
  const [streamDimensions, setStreamDimensions] = useState<{ width: number; height: number } | null>(null)

  const width = streamDimensions?.width ?? frame?.width ?? state?.width ?? 1280
  const height = streamDimensions?.height ?? frame?.height ?? state?.height ?? 800
  const connected = Boolean(state && ['ready', 'running', 'takeover', 'handoff'].includes(state.status))
  const interactive = Boolean(state && (state.status === 'takeover' || state.status === 'handoff' || state.status === 'ready'))
  const streamUrl = state?.stream?.url
  const streamToken = state?.stream?.token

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

  const launchInDesktop = useCallback(async (rawTarget: string) => {
    const trimmed = rawTarget.trim()
    if (!trimmed || !interactive) return
    markInteractiveBurst()
    const res = await command({ action: 'input', event: { action: 'launch_app', target: trimmed } }, false)
    if (res) {
      setLaunchTarget('')
    }
  }, [command, interactive, markInteractiveBurst])

  const statusBadge = !state ? '未初始化'
    : state.status === 'disabled' ? '未在设置中启用'
      : state.status === 'idle' ? '待命'
        : state.status === 'starting' ? '连接中…'
          : state.status === 'auth_required' ? '等待验证本机账户'
            : state.status === 'ready' ? '已连接'
              : state.status === 'running' ? 'AI 操控中'
                : state.status === 'takeover' ? '已人工接管'
                  : state.status === 'handoff' ? '等待人工处理'
                    : '连接异常'

  const pillTone = state?.status === 'running' || state?.status === 'ready' ? 'ok'
    : state?.status === 'takeover' || state?.status === 'handoff' || state?.status === 'auth_required' ? 'warn'
      : state?.status === 'error' ? 'err' : ''

  return (
    <aside className={`ent-vd-pane${expanded ? ' expanded' : ''}`} aria-label="本地虚拟桌面">
      <header className="ent-vd-pane-head">
        <Monitor size={16} aria-hidden />
        <strong>虚拟桌面</strong>
        <span className={`ent-vd-pill ${pillTone}`}>{statusBadge}</span>
        <span className="ent-vd-pane-gap" />
        <small>{width}×{height}</small>
        <button type="button" className="ent-browser-icon" aria-label={expanded ? '恢复并排视图' : '放大虚拟桌面'} onClick={desktop.expand}>
          {expanded ? <Minimize2 size={15} aria-hidden /> : <Maximize2 size={15} aria-hidden />}
        </button>
        <button type="button" className="ent-browser-icon" aria-label="关闭虚拟桌面面板" onClick={() => { desktop.close(); onClosed?.() }}>
          <X size={15} aria-hidden />
        </button>
      </header>

      {state?.status === 'handoff' && (
        <section className="ent-vd-handoff-bar" role="status">
          <span>{state.handoffReason || '请在下方虚拟桌面中完成登录、扫码或验证操作，完成后交还 AI。'}</span>
          <div className="ent-vd-actions">
            <button type="button" className="ent-btn primary sm" disabled={busy} onClick={() => void command({ action: 'resume' })}>
              <RotateCcw size={13} aria-hidden />
              完成并交还 AI
            </button>
            <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void command({ action: 'cancelHandoff' })}>
              取消
            </button>
          </div>
        </section>
      )}

      <div className="ent-vd-pane-toolbar">
        <span>{state?.currentActivity || (connected ? '本机隔离会话运行中，不抢占主桌面光标' : '通过本机连接运行，无需远程服务器')}</span>
        <div className="ent-vd-actions">
          {!connected ? (
            <button
              type="button"
              className="ent-btn primary sm"
              disabled={busy || !state?.enabled}
              onClick={() => void command({ action: 'start', ...(taskId ? { taskId } : {}) })}
            >
              <Play size={13} aria-hidden />
              启动虚拟桌面
            </button>
          ) : (
            <>
              {interactive && (
                <>
                  <button
                    type="button"
                    className="ent-btn sm"
                    disabled={busy}
                    title="使用独立隔离配置启动虚拟桌面浏览器（不与主桌面冲突）"
                    onClick={() => void launchInDesktop('chrome')}
                  >
                    <Globe size={13} aria-hidden />
                    打开浏览器
                  </button>
                  <button
                    type="button"
                    className="ent-btn sm"
                    disabled={busy}
                    aria-expanded={launcherOpen}
                    onClick={() => setLauncherOpen(v => !v)}
                  >
                    <AppWindow size={13} aria-hidden />
                    启动应用
                  </button>
                </>
              )}
              {state?.status === 'takeover' ? (
                <button type="button" className="ent-btn primary sm" disabled={busy} onClick={() => void command({ action: 'resume' })}>
                  <RotateCcw size={13} aria-hidden />
                  交还 AI
                </button>
              ) : state?.status !== 'handoff' ? (
                <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void command({ action: 'takeover' })}>
                  <Hand size={13} aria-hidden />
                  接管操作
                </button>
              ) : null}
              <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void command({ action: 'captureFrame' })}>
                <RefreshCw size={13} aria-hidden />
                刷新
              </button>
              <button type="button" className="ent-btn danger sm" disabled={busy} onClick={() => void command({ action: 'stop' })}>
                <Square size={12} aria-hidden />
                停止
              </button>
            </>
          )}
        </div>
      </div>

      {connected && interactive && launcherOpen && (
        <div className="ent-vd-launcher-bar" role="region" aria-label="在虚拟桌面中隔离启动应用或网址">
          <div className="ent-vd-launcher-presets">
            <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void launchInDesktop('chrome')}>Chrome (隔离)</button>
            <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void launchInDesktop('edge')}>Edge (隔离)</button>
            <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void launchInDesktop('code')}>VS Code (隔离)</button>
            <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void launchInDesktop('explorer')}>文件管理器</button>
            <button type="button" className="ent-btn sm" disabled={busy} onClick={() => void launchInDesktop('notepad')}>记事本</button>
          </div>
          <div className="ent-vd-launcher-input">
            <input
              type="text"
              aria-label="在虚拟桌面中打开网址或应用"
              placeholder="输入网址（https://...）或应用名（如 edge、code、Apipost），自动隔离配置启动…"
              value={launchTarget}
              disabled={busy}
              onChange={event => setLaunchTarget(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void launchInDesktop(launchTarget)
                }
              }}
            />
            <button type="button" className="ent-btn primary sm" disabled={busy || !launchTarget.trim()} onClick={() => void launchInDesktop(launchTarget)}>
              打开
            </button>
          </div>
        </div>
      )}

      {state?.status === 'auth_required' && expanded && (
        <div className="ent-vd-pane-auth-wrap">
          <VirtualDesktopAuthCard taskId={taskId} desktop={desktop} />
        </div>
      )}

      {(error || state?.errorMessage) && (
        <p className="ent-vd-error" role="alert">{error || state?.errorMessage}</p>
      )}

      <div className="ent-vd-stage-wrap">
        <div
          ref={stageRef}
          tabIndex={0}
          role="application"
          aria-label={interactive ? '可交互虚拟桌面画面（鼠标移动、点击、拖拽和按键会实时发送到虚拟桌面）' : '虚拟桌面预览画面'}
          className={`ent-vd-stage${interactive ? ' interactive' : ''}`}
          style={{ aspectRatio: `${width} / ${height}` }}
          onPointerMove={event => {
            if (!interactive) return
            const pt = toDesktopPoint(event.clientX, event.clientY)
            if (pt) scheduleMove(pt)
          }}
          onPointerDown={event => {
            if (!interactive) return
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
            if (!interactive) return
            event.preventDefault()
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
            state?.lastCursor && state.status === 'running' ? (
              <span
                className="ent-vd-cursor"
                aria-hidden
                style={{
                  left: `${(state.lastCursor.x / width) * 100}%`,
                  top: `${(state.lastCursor.y / height) * 100}%`,
                }}
              />
            ) : null
          ) : (
            <div className="ent-vd-placeholder">
              <Monitor size={28} aria-hidden />
              <strong>
                {!state?.enabled
                  ? '尚未开启虚拟桌面操控'
                  : state.status === 'auth_required'
                    ? '请在左侧对话框中输入本机账户密码'
                    : connected
                      ? '正在获取虚拟桌面画面…'
                      : '本地虚拟桌面未启动'}
              </strong>
              <span>
                {!state?.enabled
                  ? '请先前往「设置 → 虚拟桌面操控」开启功能并检测本机环境。'
                  : state.status === 'auth_required'
                    ? '完成本机账户验证后将自动连接并继续虚拟桌面任务，无需弹出系统窗口。'
                    : '在对话中让 AI 操作本地软件，或点击上方「启动虚拟桌面」立即连接。'}
              </span>
            </div>
          )}
        </div>
      </div>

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
