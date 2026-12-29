/** @jsxRuntime automatic */
import type { ReactNode } from 'react'

export function FileActionPrompt({ title, children, cancelLabel, actionLabel, busy = false, focusCancel = false, onCancel, onConfirm }: {
  title: string
  children: ReactNode
  cancelLabel: string
  actionLabel: string
  busy?: boolean
  focusCancel?: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return <section className="ent-file-action-prompt" aria-label={title} aria-busy={busy || undefined} onKeyDown={event => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    if (!busy) onCancel()
  }}>
    <header><strong role="status">{title}</strong></header>
    <div className="ent-file-action-body">{children}</div>
    <div className="ent-wk-file-actions">
      <button type="button" className="ent-btn sm ghost" disabled={busy} autoFocus={focusCancel} onClick={onCancel}>{cancelLabel}</button>
      <button type="button" className="ent-btn sm primary" disabled={busy} onClick={onConfirm}>{actionLabel}</button>
    </div>
  </section>
}
