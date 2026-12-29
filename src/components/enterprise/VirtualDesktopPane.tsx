import { Eye, EyeOff, HelpCircle, Info, LoaderCircle, Lock, Maximize2, Minimize2, Monitor, RefreshCw, RotateCcw, Send, Square, X } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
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
    let cancelled = false
    const isTaskActiveStatus = (s: VirtualDesktopState['status']) =>
      s === 'starting' || s === 'running' || s === 'handoff' || s === 'takeover'
    void command({ action: 'state' }, true).then(data => {
      if (cancelled) return
      const current = data?.state
      if (!current) return
      setState(current)
      if (taskId && current.activeTaskId === taskId && isTaskActiveStatus(current.status)) {
        setOpen(true)
      } else {
        setOpen(false)
        setExpanded(false)
      }
    })
    const off = api?.onVirtualDesktopChanged?.(next => {
      if (cancelled) return
      setState(next)
      if (taskId && next.activeTaskId === taskId && isTaskActiveStatus(next.status)) {
        setOpen(true)
      } else if (
        next.status === 'idle' ||
        next.status === 'disabled' ||
        (taskId && next.activeTaskId && next.activeTaskId !== taskId)
      ) {
        lastFrameHashRef.current = undefined
        setFrame(null)
        setStreamActive(false)
        setOpen(false)
        setExpanded(false)
      }
    })
    return () => {
      cancelled = true
      off?.()
    }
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

  const isSessionOwner = Boolean(!state?.activeTaskId || !taskId || state.activeTaskId === taskId)
  const hasActiveSession = Boolean(
    taskId &&
    state &&
    state.activeTaskId === taskId &&
    ['starting', 'running', 'takeover', 'handoff', 'ready'].includes(state.status),
  )

  return {
    available,
    state,
    frame,
    open,
    expanded,
    busy,
    error,
    hasActiveSession,
    streamActive,
    waiting: Boolean(isSessionOwner && (state?.status === 'handoff' || state?.status === 'auth_required')),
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
  onStopTask?: () => Promise<boolean>
  onClosed?: () => void
}

/** 对话框内联本机账户验证卡片：简洁单行密码输入，本机加密保存后继续虚拟桌面任务。 */
export function VirtualDesktopAuthCard({ taskId, desktop }: { taskId?: string; desktop: ReturnType<typeof useVirtualDesktop> }) {
  const { state, busy, command } = desktop
  const isOwner = Boolean(!state?.activeTaskId || !taskId || state.activeTaskId === taskId)
  const authPrompt = isOwner && state?.status === 'auth_required' ? state.authPrompt : null
  const [account, setAccount] = useState('')
  const [editingAccount, setEditingAccount] = useState(false)
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const passwordInputRef = useRef<HTMLInputElement | null>(null)

  const isAuthRequired = isOwner && state?.status === 'auth_required' && Boolean(authPrompt)
  const promptAccountName = authPrompt?.accountName ?? ''
  const savedUsername = state?.config.vncUsername ?? ''

  useEffect(() => {
    if (!isAuthRequired) {
      setPassword('')
      setLocalError(null)
      setEditingAccount(false)
      return
    }
    const initialAccount = promptAccountName || savedUsername
    setAccount(initialAccount)
    setEditingAccount(false)
    setLocalError(null)
    requestAnimationFrame(() => passwordInputRef.current?.focus())
  }, [isAuthRequired, promptAccountName, savedUsername])

  if (!state || state.status !== 'auth_required' || !authPrompt) return null

  const isMac = state.platform === 'darwin'
  const isMsAccount = authPrompt.isMicrosoftAccount === true
  const disabled = busy || submitting
  const errorText = localError || authPrompt.lastError || null
  const displayAccount = account.replace(/^MicrosoftAccount\\/iu, '')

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
        setLocalError('验证失败，请重试。')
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
    <section className="ent-vd-auth-card" role="region" aria-label="验证电脑登录密码">
      <div className="ent-vd-auth-head">
        <div className="ent-vd-auth-title">
          <Lock size={14} aria-hidden />
          <strong>{isMac ? '验证屏幕共享密码' : '验证电脑登录密码'}</strong>
          {displayAccount && !editingAccount && (
            <span className="ent-vd-auth-account" title={account}>{displayAccount}</span>
          )}
          {!isMac && (
            <button
              type="button"
              className="ent-vd-auth-link"
              disabled={disabled}
              onClick={() => setEditingAccount(v => !v)}
            >
              {editingAccount ? '收起' : displayAccount ? '切换账号' : '填写账号'}
            </button>
          )}
        </div>
        <button
          type="button"
          className="ent-vd-auth-close"
          aria-label="取消验证"
          title="取消"
          disabled={disabled}
          onClick={() => void command({ action: 'cancelAuth' })}
        >
          <X size={14} aria-hidden />
        </button>
      </div>

      <p className="ent-vd-auth-desc">
        {isMac
          ? '请输入系统「屏幕共享」密码，仅加密保存在本机。'
          : isMsAccount
            ? '请填写微软账号密码（非开机 PIN 码），仅加密保存在本机。'
            : '请填写当前电脑的登录密码，仅加密保存在本机。'}
      </p>

      {editingAccount && (
        <input
          type="text"
          className="ent-vd-auth-input"
          aria-label="Windows 账户"
          value={account}
          disabled={disabled}
          placeholder="例如 MicrosoftAccount\you@example.com 或本机用户名"
          onChange={event => setAccount(event.target.value)}
        />
      )}

      <div className="ent-vd-auth-row">
        <div className="ent-vd-password-wrap">
          <input
            ref={passwordInputRef}
            type={showPassword ? 'text' : 'password'}
            className="ent-vd-auth-input"
            aria-label={isMac ? '屏幕共享密码' : isMsAccount ? '微软账号密码' : '电脑登录密码'}
            value={password}
            disabled={disabled}
            autoComplete="current-password"
            placeholder={isMac ? '请输入屏幕共享密码' : isMsAccount ? '请输入微软账号密码（非 PIN 码）' : '请输入电脑登录密码'}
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
        <button
          type="button"
          className="ent-vd-auth-submit"
          disabled={disabled || !password}
          onClick={() => void submit()}
        >
          {submitting ? '验证中…' : '确认继续'}
        </button>
      </div>

      {errorText && <p className="ent-vd-auth-error" role="alert">{errorText}</p>}
    </section>
  )
}

const virtualDesktopWidthPreference = 'sep.virtualDesktop.split'
const defaultVirtualDesktopShare = 0.5

function useVirtualDesktopSplit(expanded: boolean) {
  const divider = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointerId: number; startX: number; width: number } | null>(null)
  const [available, setAvailable] = useState(0)
  const [share, setShare] = useState(() => {
    try {
      const saved = Number(window.localStorage.getItem(virtualDesktopWidthPreference))
      if (saved > 0 && saved < 1) return saved
    } catch { /* Local storage is optional. */ }
    return defaultVirtualDesktopShare
  })
  const currentShare = useRef(share)
  const [dragging, setDragging] = useState(false)

  useLayoutEffect(() => {
    if (expanded) {
      drag.current = null
      setDragging(false)
      return
    }
    const handle = divider.current
    const container = handle?.parentElement
    if (!handle || !container) return
    const measure = () => {
      const isFlex = window.getComputedStyle(container).display.includes('flex')
      setAvailable(isFlex ? Math.max(0, container.clientWidth - handle.offsetWidth) : 0)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [expanded])

  const min = Math.min(280, Math.round(available * 0.42))
  const max = Math.max(min, available - Math.min(260, Math.round(available * 0.36)))
  const clamp = (width: number) => Math.max(min, Math.min(max, Math.round(width)))
  const width = available > 0 ? clamp(available * share) : undefined
  const remember = () => {
    try {
      window.localStorage.setItem(virtualDesktopWidthPreference, String(currentShare.current))
    } catch { /* Local storage is optional. */ }
  }
  const change = (next: number, save = false) => {
    currentShare.current = next
    setShare(next)
    if (save) remember()
  }
  const resize = (pixels: number, save = false) => {
    if (available > 0) change(clamp(pixels) / available, save)
  }
  const finish = (pointerId: number) => {
    if (drag.current?.pointerId !== pointerId) return
    drag.current = null
    setDragging(false)
    remember()
  }

  return {
    divider,
    drag,
    width,
    min,
    max,
    resize,
    finish,
    dragging,
    setDragging,
    reset: () => change(defaultVirtualDesktopShare, true),
  }
}

export function VirtualDesktopPanel({ taskId, desktop, onStopTask, onClosed }: PanelProps) {
  const { state, frame, expanded, busy, error, command, markInteractiveBurst, streamActive, setStreamActive } = desktop
  const split = useVirtualDesktopSplit(expanded)
  const panelId = useId()
  const [stopping, setStopping] = useState(false)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const streamActiveRef = useRef(streamActive)
  streamActiveRef.current = streamActive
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
  const [showGuide, setShowGuide] = useState(false)
  const [takeoverHintVisible, setTakeoverHintVisible] = useState(false)
  const takeoverHintTimerRef = useRef<number | null>(null)

  const width = state?.width ?? 1280
  const height = state?.height ?? 800
  const connected = Boolean(state && ['ready', 'running', 'takeover', 'handoff'].includes(state.status))
  const interactive = Boolean(state && (state.status === 'takeover' || state.status === 'handoff'))
  const streamUrl = state?.stream?.url
  const streamToken = state?.stream?.token
  const envReady = state?.diagnostics?.ready === true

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
    let stallTimer = 0
    let decoding = false
    let latestPending: { width: number; height: number; blob: Blob } | null = null

    const armStallWatchdog = () => {
      window.clearTimeout(stallTimer)
      stallTimer = window.setTimeout(() => {
        if (!disposed) {
          streamActiveRef.current = false
          setStreamActive(false)
        }
      }, 3500)
    }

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
        // Only suppress IPC fallback polling while live binary frames are actively flowing.
        streamActiveRef.current = true
        setStreamActive(true)
        armStallWatchdog()
        const blob = new Blob([event.data.slice(8)], { type: 'image/jpeg' })
        paintBlob({ width: fw, height: fh, blob })
      }
      ws.onerror = () => {
        try { ws.close() } catch { /* ignore */ }
      }
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null
        window.clearTimeout(stallTimer)
        streamActiveRef.current = false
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
      window.clearTimeout(stallTimer)
      streamActiveRef.current = false
      setStreamActive(false)
      const ws = wsRef.current
      wsRef.current = null
      if (ws) {
        try { ws.close() } catch { /* ignore */ }
      }
    }
  }, [connected, setStreamActive, streamToken, streamUrl])

  // Fallback double-buffered Image decode -> canvas draw when frames arrive over IPC.
  // Never let a stale IPC frame overwrite an actively streaming WebSocket canvas.
  useEffect(() => {
    if (!frame?.data || streamActiveRef.current) return
    let cancelled = false
    const img = new Image()
    img.onload = () => {
      if (cancelled || streamActiveRef.current) return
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

  const handlePauseOperation = async () => {
    if (stopping) return
    setStopping(true)
    try {
      if (onStopTask) {
        const stopped = await onStopTask()
        if (!stopped) return
      }
      await command({ action: 'stop' })
    } finally {
      setStopping(false)
    }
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
    <>
      {!expanded && (
        <div
          ref={split.divider}
          className="ent-vd-divider"
          role="separator"
          tabIndex={0}
          aria-label="调整虚拟桌面宽度"
          aria-orientation="vertical"
          aria-controls={panelId}
          aria-valuemin={split.min}
          aria-valuemax={split.max}
          aria-valuenow={split.width}
          aria-valuetext={split.width === undefined ? undefined : `${split.width} 像素`}
          data-dragging={split.dragging || undefined}
          title="拖动调整虚拟桌面宽度，双击恢复默认"
          onPointerDown={event => {
            if (event.button !== 0 || split.width === undefined || split.drag.current) return
            event.preventDefault()
            event.currentTarget.focus({ preventScroll: true })
            event.currentTarget.setPointerCapture(event.pointerId)
            split.drag.current = { pointerId: event.pointerId, startX: event.clientX, width: split.width }
            split.setDragging(true)
          }}
          onPointerMove={event => {
            const start = split.drag.current
            if (start?.pointerId === event.pointerId) split.resize(start.width + start.startX - event.clientX)
          }}
          onPointerUp={event => split.finish(event.pointerId)}
          onPointerCancel={event => split.finish(event.pointerId)}
          onLostPointerCapture={event => split.finish(event.pointerId)}
          onDoubleClick={split.reset}
          onKeyDown={event => {
            if (split.width === undefined) return
            const step = event.shiftKey ? 80 : 20
            const positions: Record<string, number> = {
              ArrowLeft: split.width + step,
              ArrowRight: split.width - step,
              Home: split.min,
              End: split.max,
            }
            const next = positions[event.key]
            if (next === undefined) return
            event.preventDefault()
            split.resize(next, true)
          }}
        />
      )}
      <aside
        id={panelId}
        className={`ent-vd-pane${expanded ? ' expanded' : ''}`}
        style={expanded || split.width === undefined ? undefined : { width: split.width }}
        aria-label="本地虚拟桌面"
      >
      <header className="ent-vd-pane-chrome">
        <div className="ent-vd-pane-tab">
          <Monitor size={14} aria-hidden />
          <span>虚拟桌面</span>
        </div>
        <span className="ent-vd-pane-gap" />
        <div className="ent-vd-chrome-actions">
          {connected && (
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
          {!connected ? null : state?.status === 'takeover' ? (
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
          {(connected || state?.status === 'starting') && (
            <button
              type="button"
              className="ent-vd-takeover-btn danger"
              aria-label="暂停操作"
              title="暂停当前任务并关闭虚拟桌面"
              disabled={busy || stopping}
              onClick={() => void handlePauseOperation()}
            >
              <Square size={12} aria-hidden />
              {stopping ? '暂停中…' : '暂停操作'}
            </button>
          )}
        </div>
      </div>

      {state?.status === 'handoff' && (
        <section className="ent-vd-handoff-bar" role="status">
          <span>{state.handoffReason || '请在下方虚拟桌面中完成登录、扫码或验证操作，完成后点击「完成并交还 AI」。'}</span>
        </section>
      )}

      {state?.platform === 'darwin' && state.backendMode === 'macos-virtual-display' && state.status === 'running' && (
        <section className="ent-vd-mac-notice" role="status">
          <Info size={13} aria-hidden />
          <span>AI 操作中会临时占用键鼠，请暂勿操作；可随时接管或暂停</span>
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
            <li><strong>登录态与隔离提示</strong>：虚拟桌面内已登录的微信、浏览器与应用会在任务结束后保留登录态，下次对话或定时任务可直接复用无需反复扫码；Chrome / Edge / 夸克会自动以独立配置启动，不与主桌面冲突。</li>
            {state?.platform === 'darwin' && state.backendMode !== 'macos-vnc' && (
              <li><strong>Mac 键鼠提示</strong>：AI 执行期间会临时占用鼠标与键盘，请暂勿同时操作；可随时点击「接管操作」或「暂停操作」。</li>
            )}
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
          <section className="ent-vd-onboarding" aria-label="虚拟桌面连接状态">
            {state?.status === 'starting' && (
              <div className="ent-vd-onboarding-status" role="status">
                <LoaderCircle size={15} className="ent-spin" aria-hidden />
                <span>{state.currentActivity || '正在建立本地虚拟桌面连接…'}</span>
              </div>
            )}

            {state?.status === 'auth_required' && (
              <div className="ent-vd-onboarding-status warn" role="status">
                <Lock size={15} aria-hidden />
                <span>请在左侧底部的验证卡片中输入一次本机账户密码（加密保存后后续免输）。</span>
              </div>
            )}

            {state && state.status !== 'starting' && state.status !== 'auth_required' && (
              <div className="ent-vd-onboarding-status" role="status">
                <Monitor size={15} aria-hidden />
                <span>{state.diagnostics && !envReady ? state.diagnostics.summary : '虚拟桌面连接准备中，可随时在「设置 → 电脑操控」管理相关权限。'}</span>
              </div>
            )}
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
          <div className="ent-vd-input-actions">
            <button type="button" className="ent-btn sm" disabled={!textInput} onClick={sendTypedText}>
              <Send size={13} aria-hidden />
              发送
            </button>
            <button type="button" className="ent-btn sm" onClick={() => sendInput({ action: 'press_key', key: 'Enter' })}>回车</button>
            <button type="button" className="ent-btn sm" onClick={() => sendInput({ action: 'press_key', key: 'Backspace' })}>退格</button>
            <button type="button" className="ent-btn sm" onClick={() => sendInput({ action: 'press_key', key: 'Escape' })}>Esc</button>
          </div>
        </div>
      )}
      </aside>
    </>
  )
}
