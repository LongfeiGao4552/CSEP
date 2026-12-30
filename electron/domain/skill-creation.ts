import type { ReferenceMaterials } from '../../src/shared/attachment-contracts'
import type { SkillDraftFile, SkillDraftReply, SkillDraftState, SkillVerification } from '../../src/shared/skill-creation'

export interface SkillCreationTurn {
  operationId: string
  modelId: string
  subscriptionId: string
  prompt: string
  focusFile?: string
  references?: ReferenceMaterials
  files: SkillDraftFile[]
  state: SkillDraftState
  sessionDir: string
  onRateLimit(retryAt?: number): void
}
export interface SkillCreationRuntimePort {
  generate(input: SkillCreationTurn, signal: AbortSignal): Promise<{ reply: SkillDraftReply; sessionFile: string; verification?: SkillVerification }>
  validate(files: SkillDraftFile[], localFilesDir: string): void
  pack(files: SkillDraftFile[], localFilesDir: string): Buffer
}
