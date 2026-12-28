/** @jsxRuntime automatic */
import { createContext, useContext, useRef } from 'react'
import { z } from 'zod'
import { fileWriteConfirmation } from '../../features/enterprise/file-write-confirmation'
import type { ToolAuthorizationRequest } from '../../shared/types'
import { toolApprovalTimeoutMs } from '../../shared/tool-approval'
import { FileActionPrompt } from '../feedback/FileActionPrompt'

type FileApproval = Pick<ToolAuthorizationRequest, 'toolName' | 'input'>

export function isInlineFileApproval(request: FileApproval): boolean {
  return request.toolName === 'file_select_original' || fileWriteConfirmation(request) !== undefined
}

export const InlineFileApprovals = createContext<{ requests: ToolAuthorizationRequest[]; resolve(id: string, approved: boolean): void } | null>(null)
const requestInput = z.object({ path: z.string().min(1) })

function FileWriteApprovalCard({ request, confirmation, resolve }: {
  request: ToolAuthorizationRequest
  confirmation: NonNullable<ReturnType<typeof fileWriteConfirmation>>
  resolve: (id: string, approved: boolean) => void
}) {
  const decided = useRef(false)
  const decide = (approved: boolean) => {
    if (decided.current) return
    decided.current = true
    const deadline = request.expiresAt ?? request.timestamp + toolApprovalTimeoutMs(request)
    resolve(request.requestId, approved && Date.now() < deadline)
  }

  const { title, actionLabel, facts, text } = confirmation
  return <FileActionPrompt title={title} cancelLabel="拒绝" actionLabel={actionLabel} onCancel={() => decide(false)} onConfirm={() => decide(true)}>
    {facts.map(({ label, value }) => <p key={label}>{label} <bdi>{value}</bdi></p>)}
    {text ? <details>
      <summary>{text.before === null ? '查看文件内容' : '查看改动'}</summary>
      <div className="ent-wk-file-edit-comparison">
        {text.before !== null && <div><strong>修改前</strong><pre>{text.before || '空内容'}</pre></div>}
        <div><strong>{text.before === null ? '文件内容' : '修改后'}</strong><pre>{text.after || '空内容'}</pre></div>
      </div>
    </details> : <p>{confirmation.message}</p>}
  </FileActionPrompt>
}

export function InlineFileApproval({ taskId }: { taskId: string }) {
  const queue = useContext(InlineFileApprovals)
  if (!queue) return null
  return queue.requests.filter(request => request.taskId === taskId).map(request => {
    const confirmation = fileWriteConfirmation(request)
    if (confirmation) return <FileWriteApprovalCard key={request.requestId} request={request} confirmation={confirmation} resolve={queue.resolve} />
    if (request.toolName !== 'file_select_original') return null
    const input = requestInput.safeParse(request.input)
    if (!input.success) return null
    return <section className="ent-wk-file-approval" key={request.requestId} aria-label="文件操作审批">
      <strong role="status">等待审批</strong>
      <p>请选择要访问的原文件：<bdi>{input.data.path}</bdi></p>
      <div className="ent-wk-file-actions">
        <button type="button" className="ent-btn sm" onClick={() => queue.resolve(request.requestId, false)}>拒绝</button>
        <button type="button" className="ent-btn sm primary" onClick={() => queue.resolve(request.requestId, true)}>选择原文件</button>
      </div>
    </section>
  })
}
