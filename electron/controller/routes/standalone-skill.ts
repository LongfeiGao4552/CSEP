import { dialog } from 'electron'
import { skillCreationCommand } from '../../../src/shared/skill-creation'
import { standaloneCommand } from '../../../src/shared/standalone-skill'
import { AppError } from '../../errors/app-error'
import { INVOKE_CHANNELS } from '../channels'
import { route } from '../router'

export const standaloneSkillRoute = route(INVOKE_CHANNELS.STANDALONE_SKILL, standaloneCommand, async (ctx, command) => {
  if (command.action !== 'pick') {
    return { success: true, data: await ctx.standaloneSkills.execute(command) }
  }
  const data = await ctx.standaloneSkills.pick(async () => {
    const window = ctx.window()
    if (!window || window.isDestroyed()) throw new AppError('SERVICE_UNAVAILABLE')
    const result = await dialog.showOpenDialog(window, { title: '选择 Skill 压缩包',
      filters: [{ name: 'Skill 压缩包', extensions: ['zip', 'tar', 'gz', 'tgz'] }], properties: ['openFile'] })
    return result.canceled ? undefined : result.filePaths[0]
  })
  return { success: true, data }
}, { trustedMainFrame: true, errorShape: 'ipc' })

export const skillCreationRoute = route(INVOKE_CHANNELS.SKILL_CREATION, skillCreationCommand, async (ctx, input) => {
  if (!ctx.skillCreation) throw new AppError('SERVICE_UNAVAILABLE')
  return { success: true, data: await ctx.skillCreation.execute(input) }
}, { trustedMainFrame: true, errorShape: 'ipc' })
