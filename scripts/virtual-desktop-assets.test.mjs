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

test('Windows afterSign signs both virtual desktop helpers via packager.sign and verifies Authenticode', async t => {
  const appOutDir = await mkdtemp(join(tmpdir(), 'csep-vd-win-sign-'))
  t.after(() => rm(appOutDir, { recursive: true, force: true }))
  const vdDir = join(appOutDir, 'resources', 'virtual-desktop')
  await mkdir(vdDir, { recursive: true })
  const hostBin = join(vdDir, WIN_VIRTUAL_DESKTOP_HOST)
  const workerBin = join(vdDir, WIN_VIRTUAL_DESKTOP_WORKER)
  await writeFile(hostBin, createMinimalPe64(3))
  await writeFile(workerBin, createMinimalPe64(2))

  const signedFiles = []
  const authCalls = []
  const context = {
    electronPlatformName: 'win32',
    arch: Arch.x64,
    appOutDir,
    packager: {
      projectDir: root,
      appInfo: { productFilename: '元机AI' },
      forceCodeSigning: true,
      platformSpecificBuildOptions: { signtoolOptions: { publisherName: 'Test Publisher' } },
      sign: async file => {
        signedFiles.push(file)
        return true
      },
    },
  }

  const verified = await verifyVirtualDesktopPack(context, {
    hostPlatform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    runner: async (file, args, opts) => {
      authCalls.push({ file, args, env: opts.env })
      return { stdout: JSON.stringify({ valid: true, publisherMatches: true, timestamped: true }), stderr: '' }
    },
  })

  assert.deepEqual(signedFiles, [hostBin, workerBin])
  assert.equal(authCalls.length, 2)
  assert.equal(authCalls[0].env.SEP_SIGNATURE_FILE, hostBin)
  assert.equal(authCalls[1].env.SEP_SIGNATURE_FILE, workerBin)
  assert.equal(authCalls[0].env.SEP_SIGNATURE_PUBLISHER, 'Test Publisher')
  assert.equal(verified.signed, true)

  // Missing timestamp or invalid signature must fail signed verification.
  await assert.rejects(
    verifyVirtualDesktopPack(context, {
      hostPlatform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      runner: async () => ({ stdout: JSON.stringify({ valid: true, publisherMatches: true, timestamped: false }), stderr: '' }),
    }),
    /requires a timestamp/,
  )
  await assert.rejects(
    verifyVirtualDesktopPack(context, {
      hostPlatform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      runner: async () => ({ stdout: JSON.stringify({ valid: false, publisherMatches: false, timestamped: false }), stderr: '' }),
    }),
    /Valid Authenticode signature/,
  )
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

  // Verify compiled InSessionWorker.JoinArguments round-trips hostile backslash+quote inputs
  // through real Win32 CommandLineToArgvW without breaking out of quotes into extra flags.
  const roundTripScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Reflection;
using System.Runtime.InteropServices;

public static class JoinArgsVerifier {
    [DllImport("shell32.dll", SetLastError = true)]
    private static extern IntPtr CommandLineToArgvW([MarshalAs(UnmanagedType.LPWStr)] string lpCmdLine, out int pNumArgs);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr hMem);

    public static string[] ParseWin32(string cmdLine) {
        int count;
        IntPtr ptr = CommandLineToArgvW(cmdLine, out count);
        if (ptr == IntPtr.Zero) throw new InvalidOperationException("CommandLineToArgvW failed");
        try {
            var res = new string[count];
            for (int i = 0; i < count; i++) {
                res[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(ptr, i * IntPtr.Size));
            }
            return res;
        } finally {
            LocalFree(ptr);
        }
    }

    public static bool Verify(string exePath) {
        var asm = Assembly.LoadFrom(exePath);
        var workerType = asm.GetType("CsepVirtualDesktop.InSessionWorker", true);
        var method = workerType.GetMethod("JoinArguments", BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public);
        if (method == null) throw new InvalidOperationException("JoinArguments not found");

        var cases = new List<string> {
            "x\\\" --no-sandbox --remote-debugging-port=9222 x",
            "C:\\Program Files\\My App\\",
            "trailing\\\\",
            "a\\\\\"b",
            "",
            "plain",
            "two words",
            "tab\there"
        };
        string joined = (string)method.Invoke(null, new object[] { cases });
        string[] parsed = ParseWin32("app.exe " + joined);
        if (parsed.Length != cases.Count + 1) {
            throw new InvalidOperationException("Arg count mismatch: expected " + (cases.Count + 1) + ", got " + parsed.Length + " (" + joined + ")");
        }
        for (int i = 0; i < cases.Count; i++) {
            if (!string.Equals(parsed[i + 1], cases[i], StringComparison.Ordinal)) {
                throw new InvalidOperationException("Arg " + i + " mismatch: expected [" + cases[i] + "] got [" + parsed[i + 1] + "]");
            }
        }
        return true;
    }
}
'@
if (-not [JoinArgsVerifier]::Verify($env:SEP_VD_HOST_BIN)) { exit 1 }
Write-Output 'JOIN_ARGS_OK'
`
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const ps = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const rt = await execFileAsync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', roundTripScript], {
    windowsHide: true,
    timeout: 30_000,
    env: { ...process.env, SEP_VD_HOST_BIN: packed.hostBinary },
  })
  assert.match(rt.stdout, /JOIN_ARGS_OK/)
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
  // Must enforce defense-in-depth launch_app shell/scheme/blockedApps checks natively.
  assert.match(swiftSrc, /dangerousShellTargets/)
  assert.match(swiftSrc, /validateLaunchRequest/)
  assert.match(swiftSrc, /hasDangerousUriScheme/)
  // Must validate keyboard focus is on the virtual display before posting global keyboard CGEvents.
  assert.match(swiftSrc, /isKeyboardFocusOnVirtualDisplay/)
  assert.match(swiftSrc, /kAXFocusedWindowAttribute/)
  // Must track only newly spawned apps matching the requested launch target (never kill unrelated main-screen apps).
  assert.match(swiftSrc, /matchesLaunchedApp/)
  assert.doesNotMatch(swiftSrc, /\?\?\s*spawnedRegularApps\.first/)
})
