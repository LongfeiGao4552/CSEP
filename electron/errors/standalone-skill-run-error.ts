import { AppError } from './app-error'
import { safeApiDiagnostic } from '../common/platform/api-diagnostic'
import { standaloneDiagnosticDetails } from '../../src/shared/standalone-skill'

export class StandaloneSkillRunError extends Error {
  readonly diagnostic
  constructor(error: unknown) {
    const diagnostic = error instanceof AppError ? safeApiDiagnostic(error.diagnostic) : undefined
    const reason = diagnostic?.message ?? (error instanceof AppError ? error.userMessage : '无法核验此对话所选的 Skill。')
    super([reason, standaloneDiagnosticDetails(diagnostic)].filter(Boolean).join('\n').slice(0, 8192), { cause: error })
    this.diagnostic = diagnostic
  }
}
