import { ShieldCheck } from 'lucide-react'

export function MessagePrivacyStatus() {
  return <span className="ent-message-privacy"><ShieldCheck size={13} aria-hidden />已脱敏</span>
}

export function ConversationPrivacyToast({ noticeKey }: { noticeKey: string | null }) {
  return <div className="client-privacy-toast-slot" role="status" aria-live="polite" aria-atomic="true">
    {noticeKey ? <div key={noticeKey} className="client-privacy-toast">
      <span className="client-privacy-toast-icon" aria-hidden="true"><ShieldCheck size={17} /></span>
      <div className="client-privacy-toast-copy">
        <strong>已脱敏</strong>
        <span>仅对发给模型的副本脱敏，原件不变。</span>
      </div>
    </div> : null}
  </div>
}
