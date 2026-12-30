import { Check, CircleAlert, Copy, LoaderCircle, type LucideIcon } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { useOperationFeedback } from './feedback/use-operation-feedback'

const IMAGE_COPY_SUCCESS_MS = 2000
const IMAGE_COPY_ERROR_MS = 2500

export type ImageCopyStatus = 'idle' | 'copying' | 'copied' | 'failed'

export interface ContentMenuItem {
  label: string
  icon?: LucideIcon
  description?: string
  badge?: string
  separator?: boolean
  disabledReason?: string
  danger?: boolean
}

export interface ContentMenuCommand extends ContentMenuItem {
  run: (signal: AbortSignal) => Promise<void>
  prepare?: () => Promise<ContentMenuCommand>
}
export class ContentMenuError extends Error {}

interface CopyMenuRequest {
  commands: readonly ContentMenuCommand[]
  trigger: HTMLElement
  x: number
  y: number
}

type CopyTriggerEvent = MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>
export type CopyMenuHandler = (event: CopyTriggerEvent, commands: ContentMenuCommand | readonly ContentMenuCommand[]) => void
type ReadImage = (url: string, signal: AbortSignal) => Promise<Blob>

export function textCopyHandlers(showMenu: CopyMenuHandler, text: string) {
  const open = (event: CopyTriggerEvent) => {
    const trigger = event.currentTarget
    const selection = trigger.ownerDocument.getSelection()
    // Read the selection before opening the menu moves focus.
    const selected = selection && !selection.isCollapsed && trigger.contains(selection.anchorNode) && trigger.contains(selection.focusNode)
      ? selection.toString() : ''
    showMenu(event, { label: '复制文本', run: () => navigator.clipboard.writeText(selected || text) })
  }
  return { onContextMenu: open, onKeyDown: open }
}

function encodePng(image: CanvasImageSource, width: number, height: number): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context || !width || !height) throw new Error('Image is unavailable')
  context.drawImage(image, 0, 0)
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG encoding failed')), 'image/png')
  })
}

function imageCommand(image: HTMLImageElement, readImage?: ReadImage): ContentMenuCommand {
  const source = image.currentSrc
  return { label: '复制图片', run: async signal => {
    if (!image.isConnected || !image.naturalWidth || image.currentSrc !== source) throw new Error('Image is unavailable')
    const png = readImage ? readImage(source, signal).then(async blob => {
      signal.throwIfAborted()
      if (blob.type === 'image/png') return blob
      const bitmap = await createImageBitmap(blob)
      try { return await encodePng(bitmap, bitmap.width, bitmap.height) }
      finally { bitmap.close() }
    }) : encodePng(image, image.naturalWidth, image.naturalHeight)
    // Start the clipboard write during the click, before the image bytes are ready.
    const payload = png.then(blob => {
      signal.throwIfAborted()
      return blob
    })
    void payload.catch(() => undefined) // The clipboard may reject before consuming the payload.
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': payload })])
  } }
}

export function imageCopyHandlers(showMenu: CopyMenuHandler, readImage?: ReadImage, commands: readonly ContentMenuCommand[] = []) {
  const open = (event: CopyTriggerEvent) => {
    const trigger = event.currentTarget
    const image = trigger instanceof HTMLImageElement ? trigger : trigger.querySelector('img')
    const available = image?.complete && image.naturalWidth
      ? [...commands, { ...imageCommand(image, readImage), separator: commands.length > 0 }] : commands
    if (available.length) showMenu(event, available)
  }
  return { onContextMenu: open, onKeyDown: open }
}

export function useContentCopy(menuLabel?: string, options?: { silentErrorLabels?: readonly string[] }) {
  const [request, setRequest] = useState<CopyMenuRequest | null>(null)
  const pending = useRef<AbortController | null>(null)
  const { capture } = useOperationFeedback()
  const onClose = useCallback(() => setRequest(null), [])
  useEffect(() => () => pending.current?.abort(), [])
  const showMenu: CopyMenuHandler = (event, commands) => {
    const keyboard = 'key' in event
    if (keyboard && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
    event.preventDefault()
    event.stopPropagation()
    if (keyboard && event.repeat) return
    const trigger = event.currentTarget
    const { left, bottom } = trigger.getBoundingClientRect()
    const items = 'label' in commands ? [commands] : commands
    setRequest({ commands: items, trigger, x: keyboard ? left : event.clientX, y: keyboard ? bottom : event.clientY })
    if (items.some(item => item.prepare)) {
      void Promise.all(items.map(async item => item.prepare ? item.prepare().catch(() => item) : item)).then(prepared => {
        setRequest(current => current?.commands === items ? { ...current, commands: prepared } : current)
      })
    }
  }
  const copy = async (command: ContentMenuCommand, copyOptions?: { silentError?: boolean }): Promise<boolean> => {
    const notice = capture()
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    const silent = copyOptions?.silentError || options?.silentErrorLabels?.includes(command.label)
    try {
      await command.run(controller.signal)
      return !controller.signal.aborted
    } catch (error) {
      if (!controller.signal.aborted && !silent) {
        notice.show(error instanceof ContentMenuError ? error.message : `${command.label}失败，请重试。`)
      }
      return false
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }
  return { showMenu, copy, menu: request ? <ContentMenu trigger={request.trigger} point={request} items={request.commands}
    label={menuLabel ?? (request.commands.length === 1 ? '复制操作' : '文件操作')} onClose={onClose} onSelect={item => { void copy(item) }} popover="manual" /> : null }
}

const SILENT_IMAGE_COPY_LABELS = ['复制图片'] as const

export function useImagePreviewCopy(url: string | null, readImage?: ReadImage, commands?: readonly ContentMenuCommand[]) {
  const { showMenu, copy, menu } = useContentCopy(undefined, { silentErrorLabels: SILENT_IMAGE_COPY_LABELS })
  const imageRef = useRef<HTMLImageElement>(null)
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null)
  const [copyState, setCopyState] = useState<ImageCopyStatus>('idle')
  const copyRunId = useRef(0)
  const resetTimer = useRef<number | null>(null)
  const clearResetTimer = useCallback(() => {
    if (resetTimer.current !== null) {
      window.clearTimeout(resetTimer.current)
      resetTimer.current = null
    }
  }, [])
  useEffect(() => {
    copyRunId.current++
    clearResetTimer()
    setCopyState('idle')
  }, [clearResetTimer, url])
  useEffect(() => () => {
    copyRunId.current++
    clearResetTimer()
  }, [clearResetTimer])

  const enabled = Boolean(url && url === loadedUrl)
  const runCopy = useCallback(async (command: ContentMenuCommand) => {
    const runId = ++copyRunId.current
    clearResetTimer()
    setCopyState('copying')
    const ok = await copy(command, { silentError: true })
    if (runId !== copyRunId.current) return
    setCopyState(ok ? 'copied' : 'failed')
    resetTimer.current = window.setTimeout(() => {
      resetTimer.current = null
      if (runId === copyRunId.current) setCopyState('idle')
    }, ok ? IMAGE_COPY_SUCCESS_MS : IMAGE_COPY_ERROR_MS)
  }, [clearResetTimer, copy])

  const triggerProps = imageCopyHandlers((event, menuCommands) => {
    const list = ('label' in menuCommands ? [menuCommands] : menuCommands).map(item =>
      item.label === '复制图片' ? {
        ...item,
        run: async (signal: AbortSignal) => {
          const runId = ++copyRunId.current
          clearResetTimer()
          setCopyState('copying')
          try {
            await item.run(signal)
            if (runId === copyRunId.current && !signal.aborted) {
              setCopyState('copied')
              resetTimer.current = window.setTimeout(() => {
                resetTimer.current = null
                if (runId === copyRunId.current) setCopyState('idle')
              }, IMAGE_COPY_SUCCESS_MS)
            }
          } catch (error) {
            if (runId === copyRunId.current && !signal.aborted) {
              setCopyState('failed')
              resetTimer.current = window.setTimeout(() => {
                resetTimer.current = null
                if (runId === copyRunId.current) setCopyState('idle')
              }, IMAGE_COPY_ERROR_MS)
            }
            throw error
          }
        },
      } : item,
    )
    showMenu(event, list)
  }, readImage, commands)

  const copyButtonProps: ButtonHTMLAttributes<HTMLButtonElement> = {
    disabled: !enabled || copyState === 'copying',
    'aria-label': '复制图片',
    'aria-busy': copyState === 'copying' || undefined,
    onClick: () => {
      if (enabled && imageRef.current) void runCopy(imageCommand(imageRef.current, readImage))
    },
  }

  return {
    menu, triggerProps, copyState,
    imageProps: { ref: imageRef, tabIndex: 0, ...triggerProps, className: 'ent-copyable-preview-image',
      onLoad: () => setLoadedUrl(url), onError: () => setLoadedUrl(null) },
    copyButtonProps,
  }
}

export function ImagePreviewCopyButton({ copyButtonProps, copyState, className }: {
  copyButtonProps: ButtonHTMLAttributes<HTMLButtonElement>
  copyState: ImageCopyStatus
  className?: string
}) {
  const activeStatus = copyState === 'copying'
    ? '正在复制…'
    : copyState === 'copied'
      ? '已复制图片'
      : copyState === 'failed'
        ? '复制失败，请重试'
        : null
  return (
    <div className="ent-image-copy-control" data-copy-state={copyState}>
      <button
        type="button"
        className={[className, 'ent-image-copy-btn'].filter(Boolean).join(' ')}
        data-copy-state={copyState}
        {...copyButtonProps}
      >
        {copyState === 'copying' ? <LoaderCircle size={17} className="ent-spin" aria-hidden />
          : copyState === 'copied' ? <Check size={18} aria-hidden />
          : copyState === 'failed' ? <CircleAlert size={17} aria-hidden />
          : <Copy size={18} aria-hidden />}
      </button>
      {activeStatus ? (
        <span
          className={`ent-image-copy-hint is-visible is-${copyState}`}
          role={copyState === 'failed' ? 'alert' : 'status'}
          aria-live="polite"
        >
          {copyState === 'copied' ? <Check size={13} aria-hidden /> : copyState === 'failed' ? <CircleAlert size={13} aria-hidden /> : null}
          {activeStatus}
        </span>
      ) : !copyButtonProps.disabled ? (
        <span className="ent-image-copy-hint is-tooltip" aria-hidden="true">复制图片</span>
      ) : null}
    </div>
  )
}

export function ContentActionMenu<T extends ContentMenuItem>({ label, triggerLabel, triggerTitle = '更多操作', triggerClassName, triggerIcon, className, children, items, onSelect, openOnContextMenu = true, busy = false }: {
  label: string; triggerLabel: string; triggerClassName?: string; triggerIcon: ReactNode; className?: string
  triggerTitle?: string; children?: ReactNode; items: readonly T[]; onSelect: (item: T) => void
  openOnContextMenu?: boolean; busy?: boolean
}) {
  const id = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [request, setRequest] = useState<{ trigger: HTMLElement; point?: { x: number; y: number } } | null>(null)
  const onClose = useCallback(() => setRequest(null), [])
  return <div className={className} onContextMenu={event => {
    const trigger = triggerRef.current
    if (!openOnContextMenu || busy || !trigger) return
    event.preventDefault()
    event.stopPropagation()
    setRequest(event.button === 2 ? { trigger, point: { x: event.clientX, y: event.clientY } } : { trigger })
  }}>
    {children}
    <button ref={triggerRef} type="button" className={triggerClassName} aria-label={triggerLabel} title={triggerTitle} aria-haspopup="menu"
      aria-expanded={request !== null} aria-controls={request ? id : undefined} aria-busy={busy || undefined} aria-disabled={busy || undefined}
      onClick={event => { if (!busy) { const trigger = event.currentTarget; setRequest(current => current ? null : { trigger }) } }}
      onKeyDown={event => { if (event.key === 'ArrowDown' && !busy) { event.preventDefault(); setRequest({ trigger: event.currentTarget }) } }}>{triggerIcon}</button>
    {request && <ContentMenu id={id} trigger={request.trigger} point={request.point} popover="manual"
      label={label} items={items} onClose={onClose} onSelect={onSelect} />}
  </div>
}

function ContentMenu<T extends ContentMenuItem>({ id, trigger, point, popover = 'auto', label, items, onClose, onSelect }: {
  id?: string; trigger: HTMLElement; point?: { x: number; y: number }; label: string; items: readonly T[]
  popover?: 'auto' | 'manual'; onClose: () => void; onSelect: (item: T) => void
}) {
  const menuRef = useRef<HTMLDivElement>(null)
  const hintId = useId()
  const hints = popover === 'manual' ? [...new Set(items.flatMap(item => item.disabledReason ? [item.disabledReason] : []))] : []

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu) return
    const handleToggle = () => { if (!menu.matches(':popover-open')) onClose() }
    menu.addEventListener('toggle', handleToggle)
    menu.showPopover()
    const anchor = trigger.getBoundingClientRect()
    const { width, height } = menu.getBoundingClientRect()
    const x = point?.x ?? anchor.right - width
    const y = point?.y ?? (anchor.bottom + height + 12 > window.innerHeight ? anchor.top - height - 4 : anchor.bottom + 4)
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - height - 8))}px`
    const firstItem = menu.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? menu
    firstItem.focus({ preventScroll: true })
    const handleScroll = () => {
      const current = trigger.getBoundingClientRect()
      if (anchor.x !== current.x || anchor.y !== current.y) onClose()
    }
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.contains(event.target) && !trigger.contains(event.target)) onClose()
    }
    if (popover === 'manual') document.addEventListener('pointerdown', dismissOutside, true)
    document.addEventListener('scroll', handleScroll, true)
    window.addEventListener('resize', onClose)
    return () => {
      menu.removeEventListener('toggle', handleToggle)
      if (popover === 'manual') document.removeEventListener('pointerdown', dismissOutside, true)
      document.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('resize', onClose)
      if (menu.matches(':popover-open')) menu.hidePopover()
    }
  }, [trigger, point, popover, onClose])

  const close = () => {
    if (menuRef.current?.matches(':popover-open')) menuRef.current.hidePopover()
    trigger.focus({ preventScroll: true })
    onClose()
  }
  return <div ref={menuRef} id={id} {...{ popover }} className="ent-content-copy-menu" role="menu"
    aria-label={label} aria-describedby={hints.length ? hintId : undefined} tabIndex={-1}
    onContextMenu={event => { event.preventDefault(); event.stopPropagation() }}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
      if (event.key === 'Tab') close()
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault(); event.stopPropagation()
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
          : index < 0 ? (event.key === 'ArrowDown' ? 0 : buttons.length - 1)
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
        buttons[next]?.focus()
      }
    }}>
    {hints.length > 0 && <p id={hintId} className="ent-content-menu-hint">{hints.join(' ')}</p>}
    {items.map((item, index) => {
      const Icon = item.icon ?? Copy
      const descriptionId = `${hintId}-${index}`
      return <div key={item.label} role="none">
        {item.separator ? <div role="separator" /> : null}
        <button type="button" role="menuitem" aria-label={item.description || item.badge ? item.label : undefined} aria-describedby={item.description ? descriptionId : undefined}
          data-danger={item.danger || undefined} disabled={Boolean(item.disabledReason)} title={item.disabledReason} onClick={() => { close(); onSelect(item) }}>
          <Icon size={16} aria-hidden />
          {item.description ? <span className="ent-content-menu-label">{item.label}<small id={descriptionId}>{item.description}</small></span> : item.label}
          {item.badge ? <span className="ent-content-menu-badge" aria-hidden>{item.badge}</span> : null}
        </button>
      </div>
    })}
  </div>
}
