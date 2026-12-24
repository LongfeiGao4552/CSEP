import type {
  VirtualDesktopCommand,
  VirtualDesktopCommandResponse,
  VirtualDesktopState,
} from '../../src/shared/virtual-desktop'
import { redactText } from '../common/redact'
import type { VirtualDesktopAgent, VirtualDesktopRuntimePort } from '../domain/virtual-desktop'
import { appError } from '../errors/app-error'

export interface VirtualDesktopOwner {
  memberId: string
  enterpriseId: string
}

function sameOwner(a: VirtualDesktopOwner, b: VirtualDesktopOwner | null): boolean {
  return !!b && a.memberId === b.memberId && a.enterpriseId === b.enterpriseId
}

function sanitizeState(state: VirtualDesktopState): VirtualDesktopState {
  return {
    ...state,
    currentActivity: state.currentActivity ? redactText(state.currentActivity, 240) : null,
    handoffReason: state.handoffReason ? redactText(state.handoffReason, 360) : null,
    errorMessage: state.errorMessage ? redactText(state.errorMessage, 360) : null,
    authPrompt: state.authPrompt
      ? {
          ...state.authPrompt,
          reason: redactText(state.authPrompt.reason, 360),
          lastError: state.authPrompt.lastError ? redactText(state.authPrompt.lastError, 360) : null,
        }
      : null,
  }
}

export class VirtualDesktopService {
  constructor(
    private readonly runtime: VirtualDesktopRuntimePort,
    private readonly currentOwner: () => VirtualDesktopOwner | null,
    private readonly currentGeneration: () => number,
  ) {}

  async command(
    input: VirtualDesktopCommand,
    originCurrent: () => boolean = () => true,
  ): Promise<VirtualDesktopCommandResponse> {
    const owner = this.currentOwner()
    const generation = this.currentGeneration()
    const isCurrent = () =>
      !!owner && originCurrent() && this.currentGeneration() === generation && sameOwner(owner, this.currentOwner())

    if (!isCurrent()) throw appError('AUTH_REQUIRED')
    const response = await this.runtime.command(input)
    if (!isCurrent()) throw appError('AUTH_REQUIRED')
    return {
      ...response,
      state: sanitizeState(response.state),
    }
  }

  async acquireAgent(taskId: string, signal: AbortSignal): Promise<VirtualDesktopAgent | undefined> {
    if (!this.currentOwner()) return undefined
    return this.runtime.acquireAgent(taskId, signal)
  }

  async releaseTask(taskId: string): Promise<void> {
    await this.runtime.releaseTask(taskId)
  }

  async stopAll(reason?: Error): Promise<void> {
    await this.runtime.stopAll(reason)
  }
}
