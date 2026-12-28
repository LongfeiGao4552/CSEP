import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { defaultVirtualDesktopConfig } from '../../src/shared/virtual-desktop'
import type { VirtualDesktopRuntimePort } from '../domain/virtual-desktop'
import { AppError } from '../errors/app-error'
import { VirtualDesktopService } from './virtual-desktop-service'

function fakeRuntime(): VirtualDesktopRuntimePort {
  const state = {
    supported: true,
    platform: 'win32' as const,
    backendMode: 'windows-child-session' as const,
    enabled: false,
    status: 'disabled' as const,
    width: 1280,
    height: 800,
    activeTaskId: null,
    currentActivity: null,
    handoffReason: null,
    lastCursor: null,
    frameSequence: 0,
    hasSavedCredential: false,
    errorMessage: null,
    config: defaultVirtualDesktopConfig(),
    diagnostics: null,
  }
  return {
    async getState() { return state },
    async command() { return { state } },
    async acquireAgent() { return undefined },
    async releaseTask() {},
    async stopAll() {},
  }
}

describe('VirtualDesktopService', () => {
  it('rejects unauthenticated or stale-origin callers', async () => {
    let owner: { memberId: string; enterpriseId: string } | null = null
    let rev = 1
    const service = new VirtualDesktopService(fakeRuntime(), () => owner, () => rev)

    const isAuthRequired = (err: unknown): boolean => err instanceof AppError && err.code === 'AUTH_REQUIRED'
    await assert.rejects(() => service.command({ action: 'state' }), isAuthRequired)

    owner = { memberId: 'm1', enterpriseId: 'e1' }
    await assert.rejects(() => service.command({ action: 'state' }, () => false), isAuthRequired)

    const res = await service.command({ action: 'state' }, () => true)
    assert.equal(res.state.supported, true)
    rev++
    assert.equal(res.state.width, 1280)
  })
})
