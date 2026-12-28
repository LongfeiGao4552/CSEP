import { execFile } from 'node:child_process'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export const MAC_VIRTUAL_DESKTOP_HELPER = 'csep-virtual-desktop-mac'
export const WIN_VIRTUAL_DESKTOP_HOST = 'Computer-Use.exe'
export const WIN_VIRTUAL_DESKTOP_WORKER = 'Computer-Use-worker.exe'
export const MAC_DEPLOYMENT_TARGET = '11.0'
const MAC_FRAMEWORKS = [
  'AppKit',
  'ApplicationServices',
  'CoreGraphics',
  'CoreImage',
  'CoreMedia',
  'CoreVideo',
  'ImageIO',
  'UniformTypeIdentifiers',
]
const MAC_WEAK_FRAMEWORKS = [
  'ScreenCaptureKit',
]

// Paths and publisher names are passed solely through environment variables, never interpolated into PowerShell source.
const WINDOWS_AUTHENTICODE_CHECK = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $signature = Get-AuthenticodeSignature -LiteralPath $env:SEP_SIGNATURE_FILE
  $certificate = $signature.SignerCertificate
  $publisherMatches = $true
  if (-not [string]::IsNullOrWhiteSpace($env:SEP_SIGNATURE_PUBLISHER)) {
    $publisherMatches = $false
    if ($null -ne $certificate) {
      $subject = $certificate.SubjectName.Decode([System.Security.Cryptography.X509Certificates.X500DistinguishedNameFlags]::UseNewLines)
      $commonNames = @($subject -split "\r?\n" | Where-Object { $_ -cmatch '^CN=' })
      $publisherMatches = ($commonNames.Count -eq 1) -and ($certificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -ceq $env:SEP_SIGNATURE_PUBLISHER)
    }
  }
  [ordered]@{
    valid = ($signature.Status -eq [System.Management.Automation.SignatureStatus]::Valid)
    publisherMatches = [bool]$publisherMatches
    timestamped = ($null -ne $signature.TimeStamperCertificate)
  } | ConvertTo-Json -Compress
} catch { exit 1 }
`

export async function verifyWindowsAuthenticode(
  filePath,
  { publisher = '', requireTimestamp = false, env = process.env, runner = exec } = {},
) {
  const systemRoot = env.SystemRoot || 'C:\\Windows'
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const childEnv = {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== 'psmodulepath')),
    SEP_SIGNATURE_FILE: filePath,
    SEP_SIGNATURE_PUBLISHER: publisher ?? '',
  }
  const result = await runner(
    powershell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_AUTHENTICODE_CHECK],
    { env: childEnv, timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true },
  )
  let parsed
  try {
    parsed = JSON.parse(String(result.stdout ?? '').replace(/^\uFEFF/u, '').trim())
  } catch {
    throw new Error(`Windows Authenticode inspection response is invalid for ${filePath}`)
  }
  if (parsed?.valid !== true) {
    throw new Error(`Windows virtual desktop executable must have a Valid Authenticode signature: ${filePath}`)
  }
  if (publisher && parsed.publisherMatches !== true) {
    throw new Error(`Windows virtual desktop executable signer CN does not match expected publisher: ${filePath}`)
  }
  if (requireTimestamp && parsed.timestamped !== true) {
    throw new Error(`Windows virtual desktop executable Authenticode signature requires a timestamp: ${filePath}`)
  }
  return parsed
}

export function resolveMacTargetArch(arch) {
  if (arch === 1 || arch === 'x64' || arch === 'x86_64') return 'x86_64'
  if (arch === 3 || arch === 'arm64') return 'arm64'
  throw new Error(`Unsupported macOS virtual desktop architecture: ${arch}`)
}

function packagedResourcesDir(context) {
  if (context.electronPlatformName === 'darwin') {
    return join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
  }
  if (context.electronPlatformName === 'win32') {
    return join(context.appOutDir, 'resources')
  }
  return null
}

export function parseOtoolLoadCommands(output) {
  const commands = []
  for (const block of String(output ?? '').split(/^Load command \d+\s*$/m)) {
    const cmd = /^\s*cmd\s+(\S+)/m.exec(block)?.[1]
    const name = /^\s*name\s+(.+?)(?:\s+\(offset\s+\d+\))?\s*$/m.exec(block)?.[1]
    if (cmd && name) commands.push({ cmd, name })
  }
  return commands
}

export async function verifyPeExecutable(filePath, expectedSubsystem) {
  const info = await lstat(filePath)
  if (!info.isFile() || info.isSymbolicLink() || info.size < 0x100) {
    throw new Error(`Invalid Windows virtual desktop executable: ${filePath}`)
  }
  const bytes = await readFile(filePath)
  if (bytes.length < 0x100 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
    throw new Error(`Windows virtual desktop executable missing MZ header: ${filePath}`)
  }
  const peOffset = bytes.readUInt32LE(0x3c)
  if (peOffset + 94 > bytes.length || bytes.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') {
    throw new Error(`Windows virtual desktop executable missing PE header: ${filePath}`)
  }
  const machine = bytes.readUInt16LE(peOffset + 4)
  if (machine !== 0x8664) {
    throw new Error(`Windows virtual desktop executable must target x64 (got 0x${machine.toString(16)}): ${filePath}`)
  }
  const optionalMagic = bytes.readUInt16LE(peOffset + 24)
  if (optionalMagic !== 0x20b) {
    throw new Error(`Windows virtual desktop executable must be PE32+ (got 0x${optionalMagic.toString(16)}): ${filePath}`)
  }
  const subsystem = bytes.readUInt16LE(peOffset + 24 + 68)
  if (expectedSubsystem !== undefined && subsystem !== expectedSubsystem) {
    throw new Error(`Windows virtual desktop executable subsystem mismatch (expected ${expectedSubsystem}, got ${subsystem}): ${filePath}`)
  }
  return { size: bytes.length, machine, subsystem }
}

export async function afterVirtualDesktopPack(
  context,
  { env = process.env, platform = process.platform, runner = exec } = {},
) {
  if (context.electronPlatformName === 'darwin') {
    if (platform !== 'darwin') {
      throw new Error('macOS virtual desktop helper must be compiled on macOS')
    }
    const arch = resolveMacTargetArch(context.arch)
    const sourceFile = resolve(context.packager.projectDir, 'native/macos-virtual-desktop/VirtualDesktopHelper.swift')
    if (!(await stat(sourceFile)).isFile()) {
      throw new Error(`Missing macOS virtual desktop Swift source: ${sourceFile}`)
    }
    const temporary = await mkdtemp(join(tmpdir(), 'csep-vd-mac-'))
    const compiled = join(temporary, MAC_VIRTUAL_DESKTOP_HELPER)
    try {
      await runner('/usr/bin/xcrun', [
        'swiftc',
        '-O',
        '-target', `${arch}-apple-macosx${MAC_DEPLOYMENT_TARGET}`,
        '-swift-version', '5',
        ...MAC_FRAMEWORKS.flatMap(name => ['-framework', name]),
        ...MAC_WEAK_FRAMEWORKS.flatMap(name => [
          '-Xfrontend', '-disable-autolink-framework', '-Xfrontend', name,
          '-Xlinker', '-weak_framework', '-Xlinker', name,
        ]),
        sourceFile,
        '-o', compiled,
      ], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
      const info = await stat(compiled)
      if (!info.isFile() || info.size <= 0) {
        throw new Error('Swift compiler did not produce a valid macOS virtual desktop helper')
      }
      const destination = join(packagedResourcesDir(context), 'virtual-desktop')
      await mkdir(destination, { recursive: true })
      const output = join(destination, MAC_VIRTUAL_DESKTOP_HELPER)
      await copyFile(compiled, output)
      await chmod(output, 0o755)
      console.log(`Embedded macOS virtual desktop helper (${arch})`)
      return { platform: 'darwin', arch, binary: output, size: info.size }
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }

  if (context.electronPlatformName === 'win32') {
    if (context.arch !== 1) return null
    if (platform !== 'win32') {
      throw new Error('Windows virtual desktop helpers must be compiled on Windows')
    }
    const script = resolve(context.packager.projectDir, 'scripts/build-windows-virtual-desktop.ps1')
    if (!(await stat(script)).isFile()) {
      throw new Error(`Missing Windows virtual desktop build script: ${script}`)
    }
    const systemRoot = env.SystemRoot || 'C:\\Windows'
    const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
    const temporary = await mkdtemp(join(tmpdir(), 'csep-vd-win-'))
    try {
      await runner(powershell, [
        '-NoLogo', '-NoProfile', '-NonInteractive',
        '-File', script,
        '-OutputDirectory', temporary,
      ], { env: childEnv, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
      const compiledHost = join(temporary, WIN_VIRTUAL_DESKTOP_HOST)
      const compiledWorker = join(temporary, WIN_VIRTUAL_DESKTOP_WORKER)
      await verifyPeExecutable(compiledHost, 3)
      await verifyPeExecutable(compiledWorker, 2)
      const destination = join(packagedResourcesDir(context), 'virtual-desktop')
      await mkdir(destination, { recursive: true })
      const hostOutput = join(destination, WIN_VIRTUAL_DESKTOP_HOST)
      const workerOutput = join(destination, WIN_VIRTUAL_DESKTOP_WORKER)
      await copyFile(compiledHost, hostOutput)
      await copyFile(compiledWorker, workerOutput)
      await verifyPeExecutable(hostOutput, 3)
      await verifyPeExecutable(workerOutput, 2)
      console.log('Embedded Windows virtual desktop helpers (x64)')
      return { platform: 'win32', arch: 'x64', hostBinary: hostOutput, workerBinary: workerOutput }
    } finally {
      await rm(temporary, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
    }
  }

  return null
}

export async function verifyBundledVirtualDesktop(
  resourcesRoot,
  {
    platform = process.platform,
    arch = process.arch,
    hostPlatform = process.platform,
    checkCodesign = platform === 'darwin' && hostPlatform === 'darwin',
    checkWindowsSignature = false,
    windowsPublisher = '',
    requireWindowsTimestamp = false,
    env = process.env,
    runner = exec,
  } = {},
) {
  if (!isAbsolute(resourcesRoot)) {
    throw new Error('Specify an absolute packaged resources directory')
  }
  const directory = join(resourcesRoot, 'virtual-desktop')

  if (platform === 'darwin') {
    const targetArch = resolveMacTargetArch(arch)
    const binary = join(directory, MAC_VIRTUAL_DESKTOP_HELPER)
    const info = await lstat(binary)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) {
      throw new Error(`Invalid packaged macOS virtual desktop helper: ${binary}`)
    }
    if (hostPlatform !== 'win32' && !(info.mode & 0o111)) {
      throw new Error(`Packaged macOS virtual desktop helper is not executable: ${binary}`)
    }
    if (checkCodesign) {
      const archResult = await runner('/usr/bin/lipo', ['-archs', binary], { timeout: 30_000, windowsHide: true })
      const actualArch = (archResult.stdout ?? '').trim()
      if (actualArch !== targetArch) {
        throw new Error(`macOS virtual desktop helper architecture mismatch (expected ${targetArch}, got ${actualArch || 'unknown'})`)
      }
      const otoolResult = await runner('/usr/bin/otool', ['-l', binary], {
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      })
      const loadCommands = parseOtoolLoadCommands(otoolResult.stdout)
      if (loadCommands.some(entry => entry.cmd === 'LC_LOAD_DYLIB' && /libswift_Concurrency\.dylib/i.test(entry.name))) {
        throw new Error('macOS virtual desktop helper must not strongly link libswift_Concurrency.dylib (breaks macOS 11 compatibility)')
      }
      if (loadCommands.some(entry => entry.cmd === 'LC_LOAD_DYLIB' && /ScreenCaptureKit\.framework/i.test(entry.name))) {
        throw new Error('macOS virtual desktop helper must weak-link ScreenCaptureKit.framework for macOS 11 compatibility')
      }
      await runner('/usr/bin/codesign', ['--verify', '--strict', binary], { timeout: 30_000, windowsHide: true })
    }
    return { platform: 'darwin', arch: targetArch, binary, size: info.size }
  }

  if (platform === 'win32') {
    if (arch !== 1 && arch !== 'x64') return null
    const hostBinary = join(directory, WIN_VIRTUAL_DESKTOP_HOST)
    const workerBinary = join(directory, WIN_VIRTUAL_DESKTOP_WORKER)
    const hostInfo = await verifyPeExecutable(hostBinary, 3)
    const workerInfo = await verifyPeExecutable(workerBinary, 2)
    if (checkWindowsSignature) {
      await verifyWindowsAuthenticode(hostBinary, {
        publisher: windowsPublisher,
        requireTimestamp: requireWindowsTimestamp,
        env,
        runner,
      })
      await verifyWindowsAuthenticode(workerBinary, {
        publisher: windowsPublisher,
        requireTimestamp: requireWindowsTimestamp,
        env,
        runner,
      })
    }
    return {
      platform: 'win32',
      arch: 'x64',
      hostBinary,
      workerBinary,
      hostSize: hostInfo.size,
      workerSize: workerInfo.size,
      signed: checkWindowsSignature,
    }
  }

  return null
}

export async function verifyVirtualDesktopPack(
  context,
  { hostPlatform = process.platform, checkCodesign, checkWindowsSignature, env = process.env, runner = exec } = {},
) {
  const resources = packagedResourcesDir(context)
  if (!resources) return null

  let signedWindowsHelpers = false
  if (context.electronPlatformName === 'win32' && (context.arch === 1 || context.arch === 'x64')) {
    const directory = join(resources, 'virtual-desktop')
    const hostBinary = join(directory, WIN_VIRTUAL_DESKTOP_HOST)
    const workerBinary = join(directory, WIN_VIRTUAL_DESKTOP_WORKER)
    await verifyPeExecutable(hostBinary, 3)
    await verifyPeExecutable(workerBinary, 2)
    if (typeof context.packager?.sign === 'function') {
      const hostSigned = await context.packager.sign(hostBinary)
      const workerSigned = await context.packager.sign(workerBinary)
      signedWindowsHelpers = Boolean(hostSigned || workerSigned)
      if (context.packager.forceCodeSigning === true && (!hostSigned || !workerSigned)) {
        throw new Error('Windows virtual desktop helpers must be Authenticode-signed in signed release builds')
      }
    }
  }

  const forceSigned = context.packager?.forceCodeSigning === true
  const rawPublisher = context.packager?.platformSpecificBuildOptions?.signtoolOptions?.publisherName ?? env.SEP_WINDOWS_PUBLISHER ?? ''
  const windowsPublisher = Array.isArray(rawPublisher) ? (rawPublisher[0] ?? '') : String(rawPublisher || '')
  const shouldCheckWinSig =
    checkWindowsSignature ?? (context.electronPlatformName === 'win32' && hostPlatform === 'win32' && (forceSigned || signedWindowsHelpers))

  return verifyBundledVirtualDesktop(resources, {
    platform: context.electronPlatformName,
    arch: context.arch,
    hostPlatform,
    checkCodesign: checkCodesign ?? (context.electronPlatformName === 'darwin' && hostPlatform === 'darwin'),
    checkWindowsSignature: shouldCheckWinSig,
    windowsPublisher,
    requireWindowsTimestamp: forceSigned,
    env,
    runner,
  })
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [action, resourcesRoot, platform = process.platform, arch = process.arch, ...extra] = process.argv.slice(2)
    if (action !== '--verify' || !resourcesRoot || extra.length) {
      throw new Error('Usage: node scripts/virtual-desktop-assets.mjs --verify <absolute-resources-directory> [platform] [arch]')
    }
    console.log(JSON.stringify(await verifyBundledVirtualDesktop(resourcesRoot, { platform, arch })))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
