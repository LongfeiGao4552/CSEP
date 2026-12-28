import { z } from 'zod'
import { ORIGINAL_DOCUMENT_REPLACE_TOOL } from '../../shared/python-tool'
import { fileApprovalPath, textFileApproval } from '../../shared/tool-approval'
import type { ToolAuthorizationRequest } from '../../shared/types'

const fileSize = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const saveFile = z.object({ path: fileApprovalPath, before: z.null().optional(), newFileBytes: fileSize.optional() }).strict()
const binaryFile = z.object({ path: fileApprovalPath, before: z.null(), newFileBytes: fileSize }).strict()
const replaceFile = z.object({ path: fileApprovalPath, backup: fileApprovalPath, purpose: z.string().max(240), beforeBytes: fileSize, afterBytes: fileSize }).strict()
const formatFileSize = new Intl.NumberFormat('zh-CN', { style: 'unit', unit: 'byte' })

interface FileWriteConfirmation {
  title: string
  actionLabel: string
  message: string
  facts: { label: string; value: string }[]
  text?: { before: string | null; after: string }
}

export function fileWriteConfirmation(request: Pick<ToolAuthorizationRequest, 'toolName' | 'input'>): FileWriteConfirmation | undefined {
  const { toolName, input } = request
  if (toolName === 'file_save_as') {
    const { data } = saveFile.safeParse(input)
    if (!data) return
    const facts = [{ label: '目标文件', value: data.path }]
    if (data.newFileBytes !== undefined) facts.push({ label: '文件大小', value: formatFileSize.format(data.newFileBytes) })
    return { title: '允许保存到指定位置？', actionLabel: '保存到此处', message: '仅允许本次保存。', facts }
  }
  if (toolName === ORIGINAL_DOCUMENT_REPLACE_TOOL) {
    const { data } = replaceFile.safeParse(input)
    if (!data) return
    return { title: '允许替换本地原件？', actionLabel: '备份并替换', message: '仅批准本次替换。', facts: [
      { label: '原件', value: data.path },
      { label: '改动', value: data.purpose },
      { label: '文件大小', value: `${formatFileSize.format(data.beforeBytes)} → ${formatFileSize.format(data.afterBytes)}` },
      { label: '备份位置', value: data.backup },
    ] }
  }
  if (toolName !== 'file_edit_once') return
  const binary = binaryFile.safeParse(input)
  if (binary.success) return { title: '允许新建文件？', actionLabel: '仅允许本次', message: '仅允许本次写入。', facts: [
    { label: '目标文件', value: binary.data.path },
    { label: '文件大小', value: formatFileSize.format(binary.data.newFileBytes) },
  ] }
  const { data } = textFileApproval.safeParse(input)
  if (!data) return
  return { title: data.before === null ? '允许新建文件？' : '允许修改文件？', actionLabel: '仅允许本次',
    message: '仅允许本次写入，不改变本轮访问权限。', facts: [{ label: '目标文件', value: data.path }],
    text: { before: data.before, after: data.after } }
}
