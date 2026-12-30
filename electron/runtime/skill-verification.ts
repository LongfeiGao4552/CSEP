import { mkdir, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { parseModelOutputJson } from '../common/model-output-json'
import { settleWithTimeout } from '../common/with-timeout'
import { runtimeFeedback } from '../errors/runtime-feedback'
import { PiTaskWorker } from '../pi/sdk/pi-task-worker'
import type { SkillDraftFile, SkillVerification } from '../../src/shared/skill-creation'

const resultSchema = z.object({
  status: z.enum(['passed', 'failed']),
  summary: z.string().trim().min(1),
  findings: z.array(z.string().trim().min(1)),
}).strict()

const verificationRules = '你是 Skill 的隔离验证执行器。你会收到一份待验证 Skill、创建需求和 writing-skills 验证方法。\n' +
  '在不继承主创建会话上下文的情况下，使用适用的候选 Skill 完成一次真实的小任务，并检查产出是否符合创建需求。\n' +
  '只使用测试工作区内的文件读写工具；不要运行草稿脚本、访问外部服务或尝试读取工作区外的资料。\n' +
  '如果 Skill 要求调用不可用的能力或凭据，不能假装成功，应把这点记录为 finding。\n' +
  '只返回 JSON：{"status":"passed"|"failed","summary":"简短结论","findings":["具体发现"]}。\n' +
  'passed 表示本次测试任务完成且没有阻断性问题；failed 表示需要回到主创建对话修订 Skill。'

function filesText(files: readonly SkillDraftFile[]): string {
  return files.map(file => file.kind === 'directory' ? '[目录] ' + file.path : '[文件] ' + file.path + '\n' + file.content).join('\n\n')
}

export interface SkillVerificationInput {
  modelId: string
  subscriptionId: string
  gatewayUrl: string
  getRefreshToken(): string
  onAuthenticationRequired(): void
  files: SkillDraftFile[]
  userPrompt: string
  writingGuide: string
  workspaceDir: string
}

export async function verifySkill(input: SkillVerificationInput, signal: AbortSignal, attempts: number): Promise<SkillVerification> {
  signal.throwIfAborted()
  const runDir = join(input.workspaceDir, 'verification-' + randomUUID())
  await mkdir(runDir, { recursive: true, mode: 0o700 })
  const skillDir = join(runDir, 'candidate-skill')
  for (const file of input.files) {
    if (file.kind === 'directory') await mkdir(join(skillDir, ...file.path.split('/')), { recursive: true, mode: 0o700 })
    else {
      const target = join(skillDir, ...file.path.split('/'))
      await mkdir(join(target, '..'), { recursive: true, mode: 0o700 })
      await writeFile(target, file.content, { encoding: 'utf8', mode: 0o600 })
    }
  }
  let parsed: z.infer<typeof resultSchema> | undefined
  const testPrompt = '请验证下面这个 Skill 能否完成创建需求。\n\n创建需求：' + input.userPrompt + '\n\nSkill 文件：\n' + filesText(input.files) +
    '\n\n请根据创建需求自行设计一个小型、真实的测试任务，在本隔离会话中使用候选 Skill 完成它，再按 writing-skills 方法检查产出。只返回 JSON 结论，不要宣称运行了脚本或调用了外部服务。'
  const worker = new PiTaskWorker({
    context: {
      taskId: 'skill-verification-' + randomUUID(), runId: randomUUID(), workspaceDir: runDir, sessionDir: runDir,
      agentDir: join(runDir, 'agent'), subscriptionId: input.subscriptionId, modelId: input.modelId, gatewayUrl: input.gatewayUrl,
      isolatedWorkspace: { signal, assertCurrent: () => signal.throwIfAborted() },
      disableTools: false, disableSkills: false, additionalSkillPaths: [skillDir], jsonObjectResponse: true,
      systemPrompt: verificationRules + '\n\n--- writing-skills ---\n' + input.writingGuide,
    },
    getRefreshToken: input.getRefreshToken, onAuthenticationRequired: input.onAuthenticationRequired,
    onApprovalRequest: async () => false, onEvent: () => undefined,
    onResponseSettled: async response => {
      try { parsed = resultSchema.parse(parseModelOutputJson(response.text)) }
      catch { throw new Error('Skill 验证模型没有返回可解析的结果。') }
    },
  })
  const abort = () => { void settleWithTimeout(worker.abort(), 5_000, 'skill-verification-abort') }
  signal.addEventListener('abort', abort, { once: true })
  try {
    await worker.run(testPrompt)
    signal.throwIfAborted()
    if (!parsed) throw new Error('Skill 验证没有返回结果。')
    return { ...parsed, testPrompt, attempts }
  } catch (cause) {
    signal.throwIfAborted()
    const feedback = runtimeFeedback(cause)
    return { status: 'unavailable', summary: '验证暂时无法完成：' + feedback.message, findings: [], testPrompt, attempts }
  } finally {
    signal.removeEventListener('abort', abort)
    await settleWithTimeout(worker.dispose(), 5_000, 'skill-verification-dispose')
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export function verificationCorrection(result: SkillVerification): string {
  return 'Skill 自动验证未通过。请根据以下测试结论修订草稿，并仍只返回约定的 JSON changes。\n结论：' + result.summary +
    '\n发现：' + (result.findings.join('；') || '没有可用的具体发现，请重新检查测试任务和 Skill 的执行步骤。')
}
