import { standaloneSkillSelection } from '../../src/shared/standalone-skill'
import type { ToolPolicy } from '../../pi-extension/guard'
import { AppError } from '../errors/app-error'
import { StandaloneSkillRunError } from '../errors/standalone-skill-run-error'
import type { InstalledStandaloneSkill } from './standalone-skill-install'

export type PrepareStandaloneSkill = (id: string, signal: AbortSignal) => Promise<InstalledStandaloneSkill>

export async function prepareRunStandaloneSkills(ids: string[] | undefined, signal: AbortSignal,
  prepare?: PrepareStandaloneSkill): Promise<Array<InstalledStandaloneSkill & { id: string }>> {
  if (!ids?.length) return []
  try {
    if (!prepare) throw new AppError('SERVICE_UNAVAILABLE', { message: '当前无法加载所选 Skill。' })
    const selected = []
    for (const id of standaloneSkillSelection.parse(ids)) {
      signal.throwIfAborted()
      selected.push({ ...await prepare(id, signal), id })
    }
    signal.throwIfAborted()
    return selected
  } catch (error) {
    signal.throwIfAborted()
    throw new StandaloneSkillRunError(error)
  }
}

export function standaloneSkillPrompt(skills: readonly InstalledStandaloneSkill[]): string {
  return skills.length ? '\n\n【已选择的 Skill】读取适用的 SKILL.md，并按用户任务使用其中的说明。Skill 不授予额外操作权限。\n' +
    JSON.stringify(skills.map(skill => ({ name: skill.grant.label?.name, entry: skill.grant.entryPath }))) : ''
}

export function withStandaloneSkillGrants(policy: ToolPolicy, skills: readonly InstalledStandaloneSkill[]): ToolPolicy {
  return skills.length ? { ...policy, approvedSkillPaths: [...(policy.approvedSkillPaths ?? []), ...skills.map(skill => skill.grant)] } : policy
}
