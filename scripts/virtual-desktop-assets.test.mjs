import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { Arch } from 'builder-util'
import {
  afterVirtualDesktopPack,
  MAC_DEPLOYMENT_TARGET,
  MAC_VIRTUAL_DESKTOP_HELPER,
  verifyBundledVirtualDesktop,
  verifyPeExecutable,
  verifyVirtualDesktopPack,
  WIN_VIRTUAL_DESKTOP_HOST,
  WIN_VIRTUAL_DESKTOP_WORKER,
} from './virtual-desktop-assets.mjs'

const execFileAsync = promisify(execFile)
const root = process.cwd()

function createMinimalPe64(subsystem, { machine = 0x8664, magic = 0x20b } = {}) {
  const buf = Buffer.alloc(0x200)
  buf[0] = 0x4d // 'M'
  buf[1] = 0x5a // 'Z'
  const peOffset = 0x80
  buf.writeUInt32LE(peOffset, 0x3c)
  buf.write('PE\0\0', peOffset, 'ascii')
  buf.writeUInt16LE(machine, peOffset + 4)
  buf.writeUInt16LE(magic, peOffset + 24)
  buf.writeUInt16LE(subsystem, peOffset + 24 + 68)
  return buf
}

test('packaging hooks, macOS Info.plist, and sign policy include virtual desktop helpers', async () => {
  const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
  assert.ok(pkg.build.mac.extendInfo?.NSScreenCaptureUsageDescription)
  for (const pattern of pkg.build.mac.signIgnore ?? []) {
    assert.equal(
      new RegExp(pattern).test('/Contents/Resources/virtual-desktop/csep-virtual-desktop-mac'),
      false,
      `signIgnore pattern ${pattern} must not exclude the macOS virtual desktop helper`,
    )
  }
  const afterPackHook = await readFile(resolve(root, pkg.build.afterPack), 'utf8')
  const afterSignHook = await readFile(resolve(root, pkg.build.afterSign), 'utf8')
  assert.match(afterPackHook, /virtual-desktop-assets\.mjs/)
  assert.match(afterPackHook, /afterVirtualDesktopPack\(context/)
  assert.match(afterSignHook, /virtual-desktop-assets\.mjs/)
  assert.match(afterSignHook, /verifyVirtualDesktopPack\(context\)/)
})

test('macOS afterPack compiles and embeds target-architecture virtual desktop helper for arm64 and x64', async t => {
  for (const [archEnum, expectedArch] of [[Arch.arm64, 'arm64'], [Arch.x64, 'x86_64']]) {
    const appOutDir = await mkdtemp(join(tmpdir(), `csep-vd-mac-${expectedArch}-`))
    t.after(() => rm(appOutDir, { recursive: true, force: true }))
    const calls = []
    const runner = async (file, args) => {
      calls.push([file, args])
      const outIdx = args.indexOf('-o')
      assert.ok(outIdx > 0)
      await writeFile(args[outIdx + 1], Buffer.from('fake-macho-binary'))
      return { stdout: '', stderr: '' }
    }
    const context = {
      electronPlatformName: 'darwin',
      arch: archEnum,
      appOutDir,
      packager: { projectDir: root, appInfo: { productFilename: '元机AI' } },
    }
    const packed = await afterVirtualDesktopPack(context, { platform: 'darwin', runner })
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], '/usr/bin/xcrun')
    assert.ok(calls[0][1].includes('swiftc'))
    assert.equal(MAC_DEPLOYMENT_TARGET, '11.0')
    assert.ok(calls[0][1].includes(`${expectedArch}-apple-macosx11.0`))
    assert.ok(calls[0][1].includes('5'))
    // ScreenCaptureKit must disable Swift autolinking and be weak-linked so macOS 11-12.2 loads cleanly.
    const autolinkIdx = calls[0][1].indexOf('-disable-autolink-framework')
    assert.ok(autolinkIdx > 0 && calls[0][1][autolinkIdx + 2] === 'ScreenCaptureKit')
    const weakIdx = calls[0][1].indexOf('-weak_framework')
    assert.ok(weakIdx > 0 && calls[0][1][weakIdx + 2] === 'ScreenCaptureKit')
    for (let i = 0; i < calls[0][1].length - 1; i++) {
      assert.notEqual(
        `${calls[0][1][i]} ${calls[0][1][i + 1]}`,
        '-framework ScreenCaptureKit',
        'ScreenCaptureKit must not be strongly linked',
      )
    }

    const expectedPath = join(appOutDir, '元机AI.app', 'Contents', 'Resources', 'virtual-desktop', MAC_VIRTUAL_DESKTOP_HELPER)
    assert.equal(packed.binary, expectedPath)
    assert.equal((await stat(expectedPath)).isFile(), true)

    const validOtool = [
      `${expectedPath}:`,
      'Load command 18',
      '          cmd LC_LOAD_DYLIB',
      '      cmdsize 88',
      '         name /System/Library/Frameworks/CoreGraphics.framework/Versions/A/CoreGraphics (offset 24)',
      'Load command 19',
      '          cmd LC_LOAD_WEAK_DYLIB',
      '      cmdsize 104',
      '         name /System/Library/Frameworks/ScreenCaptureKit.framework/Versions/A/ScreenCaptureKit (offset 24)',
    ].join('\n')
    const verifyCalls = []
    const verified = await verifyVirtualDesktopPack(context, {
      hostPlatform: process.platform,
      checkCodesign: true,
      runner: async (file, args) => {
        verifyCalls.push([file, args])
        if (file === '/usr/bin/lipo') return { stdout: `${expectedArch}\n`, stderr: '' }
        if (file === '/usr/bin/otool') {
          assert.equal(args[0], '-l')
          return { stdout: validOtool, stderr: '' }
        }
        return { stdout: '', stderr: '' }
      },
    })
    assert.equal(verified.arch, expectedArch)
    assert.deepEqual(verifyCalls.map(c => c[0]), ['/usr/bin/lipo', '/usr/bin/otool', '/usr/bin/codesign'])

    await assert.rejects(
      verifyVirtualDesktopPack(context, {
        hostPlatform: process.platform,
        checkCodesign: true,
        runner: async file => {
          if (file === '/usr/bin/lipo') return { stdout: expectedArch === 'arm64' ? 'x86_64\n' : 'arm64\n', stderr: '' }
          return { stdout: '', stderr: '' }
        },
      }),
      /architecture mismatch/,
    )

    const strongConcurrencyOtool = [
      'Load command 20',
      '          cmd LC_LOAD_DYLIB',
      '         name @rpath/libswift_Concurrency.dylib (offset 24)',
    ].join('\n')
    await assert.rejects(
      verifyVirtualDesktopPack(context, {
        hostPlatform: process.platform,
        checkCodesign: true,
        runner: async file => {
          if (file === '/usr/bin/lipo') return { stdout: `${expectedArch}\n`, stderr: '' }
          if (file === '/usr/bin/otool') return { stdout: strongConcurrencyOtool, stderr: '' }
          return { stdout: '', stderr: '' }
        },
      }),
      /libswift_Concurrency\.dylib/,
    )

    const strongSckOtool = [
      'Load command 21',
      '          cmd LC_LOAD_DYLIB',
      '         name /System/Library/Frameworks/ScreenCaptureKit.framework/Versions/A/ScreenCaptureKit (offset 24)',
    ].join('\n')
    await assert.rejects(
      verifyVirtualDesktopPack(context, {
        hostPlatform: process.platform,
        checkCodesign: true,
        runner: async file => {
          if (file === '/usr/bin/lipo') return { stdout: `${expectedArch}\n`, stderr: '' }
          if (file === '/usr/bin/otool') return { stdout: strongSckOtool, stderr: '' }
          return { stdout: '', stderr: '' }
        },
      }),
      /weak-link ScreenCaptureKit/,
    )
  }
})

test('macOS packaging rejects wrong host OS, unsupported architecture, and missing binary', async t => {
  const appOutDir = await mkdtemp(join(tmpdir(), 'csep-vd-mac-err-'))
  t.after(() => rm(appOutDir, { recursive: true, force: true }))
  const context = {
    electronPlatformName: 'darwin',
    arch: Arch.arm64,
    appOutDir,
    packager: { projectDir: root, appInfo: { productFilename: '元机AI' } },
  }
  await assert.rejects(afterVirtualDesktopPack(context, { platform: 'win32' }), /must be compiled on macOS/)
  await assert.rejects(afterVirtualDesktopPack({ ...context, arch: Arch.ia32 }, { platform: 'darwin' }), /Unsupported macOS/)
  await assert.rejects(verifyVirtualDesktopPack(context, { checkCodesign: false }), { code: 'ENOENT' })

  if (process.platform !== 'win32') {
    const dir = join(appOutDir, '元机AI.app', 'Contents', 'Resources', 'virtual-desktop')
    await mkdir(dir, { recursive: true })
    const bin = join(dir, MAC_VIRTUAL_DESKTOP_HELPER)
    await writeFile(bin, 'non-executable')
    await chmod(bin, 0o644)
    await assert.rejects(verifyVirtualDesktopPack(context, { checkCodesign: false }), /not executable/)
  }
})

test('Windows afterPack stages both x64 helpers and validates PE subsystems', async t => {
  const appOutDir = await mkdtemp(join(tmpdir(), 'csep-vd-win-mock-'))
  t.after(() => rm(appOutDir, { recursive: true, force: true }))
  const calls = []
  const runner = async (file, args, opts) => {
    calls.push({ file, args, opts })
    const outIdx = args.indexOf('-OutputDirectory')
    assert.ok(outIdx > 0)
    const dir = args[outIdx + 1]
    await writeFile(join(dir, WIN_VIRTUAL_DESKTOP_HOST), createMinimalPe64(3))
    await writeFile(join(dir, WIN_VIRTUAL_DESKTOP_WORKER), createMinimalPe64(2))
    return { stdout: '', stderr: '' }
  }
  const context = {
    electronPlatformName: 'win32',
    arch: Arch.x64,
    appOutDir,
    packager: { projectDir: root, appInfo: { productFilename: '元机AI' } },
  }
  const result = await afterVirtualDesktopPack(context, {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules' },
    runner,
  })
  assert.equal(calls.length, 1)
  assert.match(calls[0].file, /powershell\.exe$/i)
  assert.equal(calls[0].opts.env.PSModulePath, undefined)
  assert.equal(result.hostBinary, join(appOutDir, 'resources', 'virtual-desktop', WIN_VIRTUAL_DESKTOP_HOST))
  assert.equal(result.workerBinary, join(appOutDir, 'resources', 'virtual-desktop', WIN_VIRTUAL_DESKTOP_WORKER))

  const verified = await verifyVirtualDesktopPack(context)
  assert.equal(verified.platform, 'win32')
  assert.equal(verified.arch, 'x64')

  // Swapped subsystem must fail verification (e.g. CUI worker would flash a console window inside child session).
  await writeFile(result.workerBinary, createMinimalPe64(3))
  await assert.rejects(verifyVirtualDesktopPack(context), /subsystem mismatch/)
  await writeFile(result.workerBinary, createMinimalPe64(2, { machine: 0x014c }))
  await assert.rejects(verifyPeExecutable(result.workerBinary, 2), /must target x64/)
})

test('Linux and non-x64 Windows targets are no-ops', async () => {
  const linux = { electronPlatformName: 'linux', arch: Arch.x64, appOutDir: tmpdir(), packager: { projectDir: root, appInfo: { productFilename: '元机AI' } } }
  assert.equal(await afterVirtualDesktopPack(linux), null)
  assert.equal(await verifyVirtualDesktopPack(linux), null)
  const winArm = { ...linux, electronPlatformName: 'win32', arch: Arch.arm64 }
  assert.equal(await afterVirtualDesktopPack(winArm, { platform: 'win32' }), null)
  assert.equal(await verifyVirtualDesktopPack(winArm), null)
})

test('macOS helper shutdown avoids confirmation dialogs and keeps isolated cleanup silent', async () => {
  const swift = await readFile(resolve(root, 'native/macos-virtual-desktop/VirtualDesktopHelper.swift'), 'utf8')
  const cleanupStart = swift.indexOf('private func cleanupVirtualDisplayApps')
  const cleanupEnd = swift.indexOf('private func performAction', cleanupStart)
  assert.ok(cleanupStart > 0 && cleanupEnd > cleanupStart)
  const cleanupBody = swift.slice(cleanupStart, cleanupEnd)
  const cleanupCode = cleanupBody.replace(/\/\/.*$/gm, '')
  const swiftCode = swift.replace(/\/\/.*$/gm, '')

  // Must not trigger AppleEvent quit or AX close-button clicks that open save/beforeunload dialogs.
  assert.doesNotMatch(cleanupCode, /\.terminate\(\)/)
  assert.doesNotMatch(swiftCode, /kAXCloseButtonAttribute/)
  assert.doesNotMatch(swiftCode, /kAXPressAction/)
  // Must protect host client (parent Electron app) and never scan arbitrary main-screen apps.
  assert.match(swiftCode, /protectedHostPids/)
  assert.match(swiftCode, /getppid\(\)/)
  assert.match(swiftCode, /--host-pid/)
  assert.match(swiftCode, /cn\.longdao\.longsilicon/)
  assert.doesNotMatch(cleanupCode, /CGWindowListCopyWindowInfo/)
  assert.match(cleanupCode, /CGMainDisplayID\(\)/)
  assert.match(cleanupCode, /!bounds\.intersects\(mainBounds\)/)
  assert.match(swiftCode, /!mainBounds\.contains\(center\)/)
  // Must force-terminate session-spawned instances and minimize only touched shared app windows on the virtual display.
  assert.match(cleanupCode, /\.forceTerminate\(\)/)
  assert.match(cleanupCode, /minimizeAppWindowsOnDisplay/)
  assert.match(swiftCode, /kAXMinimizedAttribute/)
  assert.match(swiftCode, /clearChromiumCrashFlag/)
  // Ensure top-level helper declarations remain private/macOS 11+ compatible.
  assert.doesNotMatch(swiftCode, /\bawait\b/)
  assert.doesNotMatch(swiftCode, /\bTask\s*\{/)
})

test('Windows live compilation builds and verifies real host and worker PE64 executables', { skip: process.platform !== 'win32' }, async t => {
  const appOutDir = await mkdtemp(join(tmpdir(), 'csep-vd-win-live-'))
  t.after(() => rm(appOutDir, { recursive: true, force: true }))
  const context = {
    electronPlatformName: 'win32',
    arch: Arch.x64,
    appOutDir,
    packager: { projectDir: root, appInfo: { productFilename: '元机AI' } },
  }
  const packed = await afterVirtualDesktopPack(context)
  const verified = await verifyBundledVirtualDesktop(join(appOutDir, 'resources'), { platform: 'win32', arch: 'x64' })
  assert.equal(verified.hostBinary, packed.hostBinary)
  assert.equal(verified.workerBinary, packed.workerBinary)
  assert.ok(verified.hostSize > 10_000)
  assert.ok(verified.workerSize > 10_000)

  const { stdout } = await execFileAsync(packed.hostBinary, ['--probe'], { windowsHide: true, timeout: 15_000 })
  const probe = JSON.parse(stdout.trim())
  assert.equal(probe.helperCompiled, true)
})

test('macOS VirtualDesktopHelper enforces un-mirrored extended display isolation and forbids main-display fallback', async () => {
  const swiftSrc = await readFile(resolve(root, 'native/macos-virtual-desktop/VirtualDesktopHelper.swift'), 'utf8')
  // Must never silently fall back to the physical primary display when ScreenCaptureKit misses the virtual display.
  assert.doesNotMatch(swiftSrc, /\?\?\s*content\.displays\.first/)
  // Must explicitly break display mirroring and place the virtual display at a disjoint extended origin.
  assert.match(swiftSrc, /CGConfigureDisplayMirrorOfDisplay\s*\(\s*config,\s*displayId,\s*kCGNullDirectDisplay\s*\)/)
  assert.match(swiftSrc, /CGConfigureDisplayOrigin\s*\(\s*config,\s*displayId,/)
  assert.match(swiftSrc, /CGCompleteDisplayConfiguration\s*\(\s*config,\s*\.forSession\s*\)/)
  assert.match(swiftSrc, /CGDisplayIsInMirrorSet/)
  assert.match(swiftSrc, /!vBounds\.intersects\(mainBounds\)/)
  // Must keep top-level bridge binding private (Swift 5 access control against private VirtualDisplayBridge).
  assert.match(swiftSrc, /^private let bridge = VirtualDisplayBridge\(\)/m)
  // Must protect host app PIDs and main display during shutdown cleanup.
  assert.match(swiftSrc, /protectedHostPids\(\)/)
  assert.match(swiftSrc, /bounds\.contains\(center\)\s*&&\s*!mainBounds\.contains\(center\)/)
})
