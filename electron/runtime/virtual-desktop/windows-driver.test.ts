import * as assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { WindowsVirtualDesktopDriver, type WindowsExecRunner } from './windows-driver'

async function createFakePackagedEnv(suffix: string): Promise<{ root: string; resourcesPath: string; hostBin: string; workerBin: string }> {
  const root = await mkdtemp(join(tmpdir(), `csep-win-drv-${suffix}-`))
  const resourcesPath = join(root, 'resources')
  const vdDir = join(resourcesPath, 'virtual-desktop')
  await mkdir(vdDir, { recursive: true })
  const hostBin = join(vdDir, 'Computer-Use.exe')
  const workerBin = join(vdDir, 'Computer-Use-worker.exe')
  await writeFile(hostBin, 'fake-host')
  await writeFile(workerBin, 'fake-worker')
  return { root, resourcesPath, hostBin, workerBin }
}

describe('WindowsVirtualDesktopDriver UAC elevation hardening', () => {
  it('blocks UAC elevation in packaged builds when host is signed but helper signature is invalid or mismatched', async t => {
    const env = await createFakePackagedEnv('sig-mismatch')
    t.after(() => rm(env.root, { recursive: true, force: true }))

    const calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = []
    const execRunner: WindowsExecRunner = async (file, args, options) => {
      calls.push({ file, args, env: options.env })
      if (args.at(-1)?.includes('Get-AuthenticodeSignature')) {
        return {
          stdout: JSON.stringify({
            hostValid: true,
            hostThumbprint: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            helperValid: false,
            helperThumbprint: '',
          }),
          stderr: '',
        }
      }
      throw new Error('UAC elevation must not be invoked when signature verification fails')
    }

    const driver = new WindowsVirtualDesktopDriver({
      appPath: env.root,
      resourcesPath: env.resourcesPath,
      userDataDir: env.root,
      isPackaged: true,
      hostExecPath: join(env.root, 'YuanjiAI.exe'),
      execRunner,
    })

    await assert.rejects(
      () => driver.enableWindowsChildSessions(),
      /数字签名校验未通过/u,
    )
    assert.equal(calls.length, 1)
    assert.equal(calls[0].env?.CSEP_VD_BIN, env.hostBin)
    assert.equal(calls[0].env?.PSModulePath, undefined)
    assert.doesNotMatch(calls[0].args.join(' '), /RunAs/u)

    // Also reject a validly signed helper with a different signer thumbprint.
    const calls2: Array<{ args: readonly string[] }> = []
    const driver2 = new WindowsVirtualDesktopDriver({
      appPath: env.root,
      resourcesPath: env.resourcesPath,
      userDataDir: env.root,
      isPackaged: true,
      hostExecPath: join(env.root, 'YuanjiAI.exe'),
      execRunner: async (_file, args) => {
        calls2.push({ args })
        if (args.at(-1)?.includes('Get-AuthenticodeSignature')) {
          return {
            stdout: JSON.stringify({
              hostValid: true,
              hostThumbprint: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              helperValid: true,
              helperThumbprint: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
            }),
            stderr: '',
          }
        }
        throw new Error('UAC elevation must not run on thumbprint mismatch')
      },
    })

    await assert.rejects(
      () => driver2.enableWindowsChildSessions(),
      /数字签名校验未通过/u,
    )
    assert.equal(calls2.length, 1)
  })

  it('elevates via env-var CSEP_VD_BIN without PowerShell source interpolation when signatures match', async t => {
    const root = await mkdtemp(join(tmpdir(), "csep-vd-quote'‘’$(calc)-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const resourcesPath = join(root, 'resources')
    const vdDir = join(resourcesPath, 'virtual-desktop')
    await mkdir(vdDir, { recursive: true })
    const hostBin = join(vdDir, 'Computer-Use.exe')
    const workerBin = join(vdDir, 'Computer-Use-worker.exe')
    await writeFile(hostBin, 'fake-host')
    await writeFile(workerBin, 'fake-worker')

    const calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = []
    const execRunner: WindowsExecRunner = async (file, args, options) => {
      calls.push({ file, args, env: options.env })
      if (args.at(-1)?.includes('Get-AuthenticodeSignature')) {
        return {
          stdout: JSON.stringify({
            hostValid: true,
            hostThumbprint: 'abcdef0123456789abcdef0123456789abcdef01',
            helperValid: true,
            helperThumbprint: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01',
          }),
          stderr: '',
        }
      }
      if (args.at(-1)?.includes('Start-Process')) {
        return { stdout: '', stderr: '' }
      }
      return { stdout: JSON.stringify({ ready: true, childSessionsEnabled: true, rdpControlAvailable: true }), stderr: '' }
    }

    const driver = new WindowsVirtualDesktopDriver({
      appPath: root,
      resourcesPath,
      userDataDir: root,
      isPackaged: true,
      hostExecPath: join(root, 'YuanjiAI.exe'),
      execRunner,
    })

    await driver.enableWindowsChildSessions()
    assert.ok(calls.length >= 2)
    assert.match(calls[0].args.at(-1) ?? '', /Get-AuthenticodeSignature -LiteralPath \$env:CSEP_VD_BIN/)
    assert.match(calls[1].args.at(-1) ?? '', /Start-Process -FilePath \$env:CSEP_VD_BIN/)
    assert.equal(calls[1].env?.CSEP_VD_BIN, hostBin)
    // Special characters in path must never appear inside PowerShell -Command source.
    assert.ok(!(calls[1].args.at(-1) ?? '').includes(hostBin))
    assert.ok(!(calls[1].args.at(-1) ?? '').includes('$(calc)'))
  })
})
