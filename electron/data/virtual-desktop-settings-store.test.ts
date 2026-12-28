import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultVirtualDesktopConfig } from '../../src/shared/virtual-desktop'
import { VirtualDesktopSettingsStore, type CredentialCipher } from './virtual-desktop-settings-store'

const mockCipher: CredentialCipher = {
  isAvailable: () => true,
  encrypt: text => Buffer.from(`ENC:${text}`, 'utf8'),
  decrypt: buf => {
    const str = buf.toString('utf8')
    if (!str.startsWith('ENC:')) throw new Error('bad cipher')
    return str.slice(4)
  },
}

describe('VirtualDesktopSettingsStore', () => {
  it('persists config atomically and stores credentials encrypted only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'csep-vd-settings-'))
    try {
      const store = new VirtualDesktopSettingsStore(dir, mockCipher)
      const initial = await store.read()
      assert.equal(initial.config.enabled, false)
      assert.equal(initial.config.macosMode, 'macos-virtual-display')
      assert.equal(initial.hasSavedCredential, false)

      await store.writeConfig({ ...defaultVirtualDesktopConfig(), enabled: true, vncPort: 5901 })
      await store.writeCredential('my-local-secret')

      const diskText = await readFile(join(dir, 'virtual-desktop-settings.json'), 'utf8')
      assert.equal(diskText.includes('my-local-secret'), false)

      const loaded = await store.read()
      assert.equal(loaded.config.enabled, true)
      assert.equal(loaded.config.vncPort, 5901)
      assert.equal(loaded.hasSavedCredential, true)
      assert.equal(await store.readCredential(), 'my-local-secret')

      await store.clearCredential()
      assert.equal((await store.read()).hasSavedCredential, false)
      assert.equal(await store.readCredential(), undefined)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
