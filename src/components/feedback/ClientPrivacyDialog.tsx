import { ShieldCheck } from 'lucide-react'
import type { ClientPrivacyNotice } from '../../shared/ipc'
import './feedback.css'

// Keep the live region mounted so updates are announced without moving keyboard focus.
export function ClientPrivacyToast({ notice }: { notice: ClientPrivacyNotice | null }) {
  return <div className="client-privacy-toast-slot" role="status" aria-live="polite" aria-atomic="true">
    {notice && <div className="client-privacy-toast">
      <span className="client-privacy-toast-icon"><ShieldCheck size={17} aria-hidden="true" /></span>
      <div className="client-privacy-toast-copy">
        <strong>{notice.source === 'attachment' ? '附件内容已脱敏' : '本机隐私保护已生效'}</strong>
        <span>{notice.source === 'attachment'
          ? `已处理附件中的 ${notice.count} 项敏感内容（${notice.categories.join('、')}）；原件未改动，本机授权工具仍可读取。`
          : `已在发给模型的内容中替换 ${notice.count} 项（${notice.categories.join('、')}）；会话原文不变，本机授权工具仍可使用对应数据。`}</span>
      </div>
    </div>}
  </div>
}
