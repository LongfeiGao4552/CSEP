import { z } from 'zod'

export const VIRTUAL_DESKTOP_DEFAULT_WIDTH = 1280
export const VIRTUAL_DESKTOP_DEFAULT_HEIGHT = 800
export const VIRTUAL_DESKTOP_MIN_WIDTH = 1024
export const VIRTUAL_DESKTOP_MAX_WIDTH = 1920
export const VIRTUAL_DESKTOP_MIN_HEIGHT = 640
export const VIRTUAL_DESKTOP_MAX_HEIGHT = 1200

export const VIRTUAL_DESKTOP_SCREENSHOT_TOOL = 'virtual_desktop_screenshot'
export const VIRTUAL_DESKTOP_ACTION_TOOL = 'virtual_desktop_action'
export const VIRTUAL_DESKTOP_ACTION_SEQUENCE_TOOL = 'virtual_desktop_action_sequence'
export const VIRTUAL_DESKTOP_HANDOFF_TOOL = 'virtual_desktop_handoff'
export const VIRTUAL_DESKTOP_MAX_SEQUENCE_STEPS = 12

export const VIRTUAL_DESKTOP_TOOLS = [
  VIRTUAL_DESKTOP_SCREENSHOT_TOOL,
  VIRTUAL_DESKTOP_ACTION_TOOL,
  VIRTUAL_DESKTOP_ACTION_SEQUENCE_TOOL,
  VIRTUAL_DESKTOP_HANDOFF_TOOL,
] as const

export type VirtualDesktopToolName = typeof VIRTUAL_DESKTOP_TOOLS[number]

export function isVirtualDesktopTool(name: string): name is VirtualDesktopToolName {
  return (VIRTUAL_DESKTOP_TOOLS as readonly string[]).includes(name)
}

export const DEFAULT_BLOCKED_APPS = [
  '1password',
  'bitwarden',
  'keepass',
  'keychain access',
  '钥匙串访问',
  'credential manager',
  'regedit',
  'diskpart',
] as const

export const virtualDesktopPlatformSchema = z.enum(['win32', 'darwin', 'unsupported'])
export type VirtualDesktopPlatform = z.infer<typeof virtualDesktopPlatformSchema>

export const virtualDesktopBackendModeSchema = z.enum([
  'windows-child-session',
  'macos-vnc',
  'macos-virtual-display',
  'unsupported',
])
export type VirtualDesktopBackendMode = z.infer<typeof virtualDesktopBackendModeSchema>

export const virtualDesktopMacModeSchema = z.enum(['macos-vnc', 'macos-virtual-display'])
export type VirtualDesktopMacMode = z.infer<typeof virtualDesktopMacModeSchema>

export const virtualDesktopStatusSchema = z.enum([
  'disabled',
  'idle',
  'starting',
  'auth_required',
  'ready',
  'running',
  'takeover',
  'handoff',
  'error',
])
export type VirtualDesktopStatus = z.infer<typeof virtualDesktopStatusSchema>

export const virtualDesktopConfigSchema = z.object({
  enabled: z.boolean(),
  width: z.number().int().min(VIRTUAL_DESKTOP_MIN_WIDTH).max(VIRTUAL_DESKTOP_MAX_WIDTH),
  height: z.number().int().min(VIRTUAL_DESKTOP_MIN_HEIGHT).max(VIRTUAL_DESKTOP_MAX_HEIGHT),
  macosMode: virtualDesktopMacModeSchema,
  vncPort: z.number().int().min(1024).max(65535),
  vncUsername: z.string().trim().max(128),
  useSshTunnel: z.boolean(),
  blockedApps: z.array(z.string().trim().min(1).max(128)).max(64),
}).strict()

export type VirtualDesktopConfig = z.infer<typeof virtualDesktopConfigSchema>

export function defaultVirtualDesktopConfig(): VirtualDesktopConfig {
  return {
    enabled: false,
    width: VIRTUAL_DESKTOP_DEFAULT_WIDTH,
    height: VIRTUAL_DESKTOP_DEFAULT_HEIGHT,
    macosMode: 'macos-virtual-display',
    vncPort: 5900,
    vncUsername: '',
    useSshTunnel: false,
    blockedApps: [...DEFAULT_BLOCKED_APPS],
  }
}

export const virtualDesktopDiagnosticsSchema = z.object({
  ready: z.boolean(),
  summary: z.string().max(400),
  transport: z.string().max(64).optional(),
  childSessionsEnabled: z.boolean().optional(),
  activeChildSessionId: z.number().int().nullable().optional(),
  rdpControlAvailable: z.boolean().optional(),
  helperCompiled: z.boolean().optional(),
  accountName: z.string().max(160).optional(),
  isMicrosoftAccount: z.boolean().optional(),
  screenRecordingGranted: z.boolean().optional(),
  accessibilityGranted: z.boolean().optional(),
  screenSharingReachable: z.boolean().optional(),
}).strict()

export type VirtualDesktopDiagnostics = z.infer<typeof virtualDesktopDiagnosticsSchema>

export const virtualDesktopCursorSchema = z.object({
  x: z.number().int().min(0).max(VIRTUAL_DESKTOP_MAX_WIDTH),
  y: z.number().int().min(0).max(VIRTUAL_DESKTOP_MAX_HEIGHT),
}).strict()

export const virtualDesktopAuthPromptSchema = z.object({
  accountName: z.string().max(160),
  isMicrosoftAccount: z.boolean().optional(),
  reason: z.string().max(400),
  lastError: z.string().max(400).nullable().optional(),
}).strict()

export type VirtualDesktopAuthPrompt = z.infer<typeof virtualDesktopAuthPromptSchema>

export const virtualDesktopStreamSchema = z.object({
  url: z.string().regex(/^ws:\/\/127\.0\.0\.1:\d+\/stream$/u),
  token: z.string().min(16).max(128),
}).strict()

export type VirtualDesktopStreamEndpoint = z.infer<typeof virtualDesktopStreamSchema>

export const virtualDesktopStateSchema = z.object({
  supported: z.boolean(),
  platform: virtualDesktopPlatformSchema,
  backendMode: virtualDesktopBackendModeSchema,
  enabled: z.boolean(),
  status: virtualDesktopStatusSchema,
  width: z.number().int().min(VIRTUAL_DESKTOP_MIN_WIDTH).max(VIRTUAL_DESKTOP_MAX_WIDTH),
  height: z.number().int().min(VIRTUAL_DESKTOP_MIN_HEIGHT).max(VIRTUAL_DESKTOP_MAX_HEIGHT),
  activeTaskId: z.string().max(128).nullable(),
  currentActivity: z.string().max(240).nullable(),
  handoffReason: z.string().max(400).nullable(),
  lastCursor: virtualDesktopCursorSchema.nullable(),
  frameSequence: z.number().int().min(0),
  hasSavedCredential: z.boolean(),
  errorMessage: z.string().max(400).nullable(),
  config: virtualDesktopConfigSchema,
  diagnostics: virtualDesktopDiagnosticsSchema.nullable(),
  authPrompt: virtualDesktopAuthPromptSchema.nullable().optional(),
  awaitingSystemElevation: z.boolean().optional(),
  stream: virtualDesktopStreamSchema.nullable().optional(),
}).strict()

export type VirtualDesktopState = z.infer<typeof virtualDesktopStateSchema>

export const virtualDesktopFrameSchema = z.object({
  sequence: z.number().int().min(0),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  mimeType: z.enum(['image/jpeg', 'image/png']),
  data: z.string().max(12_000_000),
  capturedAt: z.number().int().min(0),
  hash: z.string().max(64).optional(),
}).strict()

export type VirtualDesktopFrame = z.infer<typeof virtualDesktopFrameSchema>

const coordX = z.number().int().min(0).max(VIRTUAL_DESKTOP_MAX_WIDTH)
const coordY = z.number().int().min(0).max(VIRTUAL_DESKTOP_MAX_HEIGHT)
const keyName = z.string().trim().min(1).max(32)

export const virtualDesktopScreenshotDetailSchema = z.enum(['standard', 'high'])
export type VirtualDesktopScreenshotDetail = z.infer<typeof virtualDesktopScreenshotDetailSchema>

export const virtualDesktopCropRectSchema = z.object({
  x: coordX,
  y: coordY,
  width: z.number().int().min(32).max(VIRTUAL_DESKTOP_MAX_WIDTH),
  height: z.number().int().min(32).max(VIRTUAL_DESKTOP_MAX_HEIGHT),
}).strict()
export type VirtualDesktopCropRect = z.infer<typeof virtualDesktopCropRectSchema>

export const virtualDesktopScreenshotOptionsSchema = z.object({
  detail: virtualDesktopScreenshotDetailSchema.optional(),
  crop: virtualDesktopCropRectSchema.optional(),
  includeElements: z.boolean().optional(),
}).strict()
export type VirtualDesktopScreenshotOptions = z.infer<typeof virtualDesktopScreenshotOptionsSchema>

export const virtualDesktopUiElementSchema = z.object({
  id: z.string().min(1).max(24),
  role: z.string().min(1).max(32),
  name: z.string().max(120),
  x: coordX,
  y: coordY,
  width: z.number().int().min(1).max(VIRTUAL_DESKTOP_MAX_WIDTH),
  height: z.number().int().min(1).max(VIRTUAL_DESKTOP_MAX_HEIGHT),
  value: z.string().max(120).optional(),
  enabled: z.boolean().optional(),
}).strict()
export type VirtualDesktopUiElement = z.infer<typeof virtualDesktopUiElementSchema>

export const virtualDesktopUiSnapshotSchema = z.object({
  windowTitle: z.string().max(160).optional(),
  processName: z.string().max(80).optional(),
  elements: z.array(virtualDesktopUiElementSchema).max(60),
  truncated: z.boolean().optional(),
}).strict()
export type VirtualDesktopUiSnapshot = z.infer<typeof virtualDesktopUiSnapshotSchema>

export const virtualDesktopActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('click'), x: coordX, y: coordY, button: z.enum(['left', 'right', 'middle']).optional() }).strict(),
  z.object({ action: z.literal('double_click'), x: coordX, y: coordY }).strict(),
  z.object({ action: z.literal('right_click'), x: coordX, y: coordY }).strict(),
  z.object({ action: z.literal('move'), x: coordX, y: coordY }).strict(),
  z.object({ action: z.literal('mouse_down'), x: coordX, y: coordY, button: z.enum(['left', 'right', 'middle']).optional() }).strict(),
  z.object({ action: z.literal('mouse_up'), x: coordX, y: coordY, button: z.enum(['left', 'right', 'middle']).optional() }).strict(),
  z.object({ action: z.literal('drag'), fromX: coordX, fromY: coordY, toX: coordX, toY: coordY }).strict(),
  z.object({ action: z.literal('scroll'), x: coordX, y: coordY, deltaX: z.number().int().min(-2400).max(2400).optional(), deltaY: z.number().int().min(-2400).max(2400) }).strict(),
  z.object({ action: z.literal('type_text'), text: z.string().min(1).max(2000) }).strict(),
  z.object({ action: z.literal('press_key'), key: keyName }).strict(),
  z.object({ action: z.literal('hotkey'), keys: z.array(keyName).min(1).max(4) }).strict(),
  z.object({ action: z.literal('launch_app'), target: z.string().trim().min(1).max(260), args: z.array(z.string().max(512)).max(16).optional() }).strict(),
  z.object({ action: z.literal('wait'), ms: z.number().int().min(100).max(10_000) }).strict(),
  z.object({
    action: z.literal('click_element'),
    elementId: z.string().trim().min(1).max(24).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    role: z.string().trim().min(1).max(32).optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    doubleClick: z.boolean().optional(),
  }).strict(),
  z.object({
    action: z.literal('fill_element'),
    elementId: z.string().trim().min(1).max(24).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    role: z.string().trim().min(1).max(32).optional(),
    text: z.string().min(1).max(2000),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
  }).strict(),
])

export type VirtualDesktopAction = z.infer<typeof virtualDesktopActionSchema>

export const virtualDesktopActionSequenceSchema = z.object({
  steps: z.array(virtualDesktopActionSchema).min(1).max(VIRTUAL_DESKTOP_MAX_SEQUENCE_STEPS),
  detail: virtualDesktopScreenshotDetailSchema.optional(),
  includeElements: z.boolean().optional(),
}).strict()
export type VirtualDesktopActionSequence = z.infer<typeof virtualDesktopActionSequenceSchema>

export const virtualDesktopConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  width: z.number().int().min(VIRTUAL_DESKTOP_MIN_WIDTH).max(VIRTUAL_DESKTOP_MAX_WIDTH).optional(),
  height: z.number().int().min(VIRTUAL_DESKTOP_MIN_HEIGHT).max(VIRTUAL_DESKTOP_MAX_HEIGHT).optional(),
  macosMode: virtualDesktopMacModeSchema.optional(),
  vncPort: z.number().int().min(1024).max(65535).optional(),
  vncUsername: z.string().trim().max(128).optional(),
  useSshTunnel: z.boolean().optional(),
  blockedApps: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
}).strict()

export type VirtualDesktopConfigPatch = z.infer<typeof virtualDesktopConfigPatchSchema>

export const virtualDesktopCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('state') }).strict(),
  z.object({ action: z.literal('probe') }).strict(),
  z.object({
    action: z.literal('configure'),
    config: virtualDesktopConfigPatchSchema,
    credential: z.string().max(256).optional(),
    clearCredential: z.boolean().optional(),
  }).strict(),
  z.object({ action: z.literal('start'), taskId: z.string().min(1).max(128).optional() }).strict(),
  z.object({ action: z.literal('stop') }).strict(),
  z.object({ action: z.literal('takeover') }).strict(),
  z.object({ action: z.literal('resume') }).strict(),
  z.object({ action: z.literal('cancelHandoff') }).strict(),
  z.object({
    action: z.literal('submitCredential'),
    username: z.string().trim().max(160).optional(),
    password: z.string().min(1).max(256),
    taskId: z.string().min(1).max(128).optional(),
  }).strict(),
  z.object({ action: z.literal('cancelAuth') }).strict(),
  z.object({ action: z.literal('captureFrame'), preview: z.boolean().optional(), knownHash: z.string().max(64).optional() }).strict(),
  z.object({ action: z.literal('input'), event: virtualDesktopActionSchema }).strict(),
  z.object({ action: z.literal('enableWindowsChildSessions') }).strict(),
  z.object({
    action: z.literal('openSystemSettings'),
    target: z.enum(['screen-recording', 'accessibility', 'screen-sharing']),
  }).strict(),
])

export type VirtualDesktopCommand = z.infer<typeof virtualDesktopCommandSchema>

export interface VirtualDesktopCommandResponse {
  state: VirtualDesktopState
  frame?: VirtualDesktopFrame | null
  unchanged?: boolean
}

const DANGEROUS_LAUNCH_EXTENSIONS = /\.(?:hta|vbs|vbe|js|jse|wsf|wsh|scr|pif|cpl|msc|reg|msi|bat|cmd|ps1|psm1|psd1|sh|bash|zsh|command|csh|ksh|scpt|applescript)$/iu
const DANGEROUS_SHELL_TARGETS = new Set([
  'cmd',
  'command',
  'powershell',
  'pwsh',
  'windowsterminal',
  'wt',
  'conhost',
  'openconsole',
  'wscript',
  'cscript',
  'mshta',
  'rundll32',
  'regsvr32',
  'certutil',
  'bitsadmin',
  'msiexec',
  'schtasks',
  'reg',
  'net',
  'net1',
  'sc',
  'wmic',
  'bash',
  'sh',
  'zsh',
  'dash',
  'fish',
  'csh',
  'tcsh',
  'ksh',
  'terminal',
  'iterm',
  'iterm2',
  'osascript',
  'script editor',
  '脚本编辑器',
  '终端',
  '命令提示符',
])
const DANGEROUS_LAUNCH_ARG_PREFIXES = [
  '--user-data-dir',
  '--profile-directory',
  '--no-sandbox',
  '--disable-web-security',
  '--remote-debugging-port',
  '--remote-debugging-pipe',
  '--gpu-launcher',
  '--renderer-cmd-prefix',
  '--utility-cmd-prefix',
  '--ppapi-plugin-launcher',
  '--load-extension',
  '--disable-extensions-except',
  '--proxy-server',
  '--proxy-pac-url',
] as const

export function normalizeAppIdentifier(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\.(?:exe|app|lnk|bat|cmd|com)$/u, '')
}

function isDangerousShellTarget(target: string): boolean {
  const normalized = normalizeAppIdentifier(target)
  const baseName = normalized.split(/[\\/]/u).pop() ?? normalized
  return DANGEROUS_SHELL_TARGETS.has(normalized) || DANGEROUS_SHELL_TARGETS.has(baseName)
}

function findUnsafeArgValueReason(rawValue: string): string | undefined {
  const cleaned = rawValue.trim().replace(/^["']+|["']+$/gu, '')
  if (!cleaned) return undefined
  if (cleaned.startsWith('\\\\') || cleaned.startsWith('//')) {
    return '启动参数禁止包含网络共享路径，已阻止启动。'
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(cleaned)
  const isWindowsDrive = /^[a-zA-Z]:[\\/]/u.test(cleaned)
  if (hasScheme && !isWindowsDrive) {
    if (!/^https?:\/\//iu.test(cleaned)) {
      return '启动参数仅允许 http/https 网址，已阻止高风险协议。'
    }
  } else if (DANGEROUS_LAUNCH_EXTENSIONS.test(cleaned)) {
    return '启动参数包含高风险脚本或系统控制类文件，已阻止启动。'
  }
  return undefined
}

export function isBlockedAppTarget(target: string, blockedApps: readonly string[]): string | undefined {
  const normalized = normalizeAppIdentifier(target)
  const baseName = normalized.split(/[\\/]/u).pop() ?? normalized
  for (const entry of blockedApps) {
    const blocked = normalizeAppIdentifier(entry)
    if (!blocked) continue
    if (normalized === blocked || baseName === blocked || baseName.includes(blocked)) {
      return entry
    }
  }
  return undefined
}

export function findBlockedLaunchArg(args: readonly string[] | undefined, blockedApps: readonly string[]): string | undefined {
  if (!args || args.length === 0) return undefined
  for (const rawArg of args) {
    const tokens = rawArg.split(/[\s;&|]+/u).filter(Boolean)
    for (const token of tokens) {
      const cleaned = token.replace(/^["']+|["']+$/gu, '')
      const matched = isBlockedAppTarget(cleaned, blockedApps)
      if (matched) return matched
    }
  }
  return undefined
}

export function findUnsafeLaunchReason(target: string, args?: readonly string[]): string | undefined {
  const trimmed = target.trim().replace(/^"+|"+$/gu, '')
  if (!trimmed) return '应用目标不能为空。'
  if (/[\0\r\n]/u.test(trimmed)) return '应用目标包含非法控制字符，已阻止启动。'
  if (trimmed.startsWith('-')) return '应用目标不能以连字符开头，已阻止启动。'
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return '为保障安全，禁止在虚拟桌面中启动网络共享路径。'
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed)
  const isWindowsDrive = /^[a-zA-Z]:[\\/]/u.test(trimmed)
  if (hasScheme && !isWindowsDrive) {
    if (!/^https?:\/\//iu.test(trimmed)) {
      return '仅允许打开 http/https 网址或本机已安装应用，已阻止高风险协议。'
    }
  } else {
    if (DANGEROUS_LAUNCH_EXTENSIONS.test(trimmed)) {
      return '为保障安全，禁止直接执行脚本或系统控制类文件。'
    }
    if (isDangerousShellTarget(trimmed)) {
      return '为保障安全，禁止在虚拟桌面中直接启动命令行、脚本解释器或系统管理工具。'
    }
  }
  if (args) {
    for (const arg of args) {
      if (/[\0\r\n]/u.test(arg)) return '启动参数包含非法控制字符，已阻止启动。'
      const trimmedArg = arg.trim()
      const lowerArg = trimmedArg.toLowerCase()
      const cleanedLowerArg = trimmedArg.replace(/^["']+|["']+$/gu, '').toLowerCase()
      for (const prefix of DANGEROUS_LAUNCH_ARG_PREFIXES) {
        if (
          lowerArg === prefix ||
          lowerArg.startsWith(`${prefix}=`) ||
          cleanedLowerArg === prefix ||
          cleanedLowerArg.startsWith(`${prefix}=`)
        ) {
          return '启动参数包含受限制的浏览器或调试选项，已阻止启动。'
        }
      }
      const valueReason = findUnsafeArgValueReason(trimmedArg)
      if (valueReason) return valueReason
      if (trimmedArg.startsWith('-')) {
        const eqIdx = trimmedArg.indexOf('=')
        if (eqIdx > 0) {
          const rhsReason = findUnsafeArgValueReason(trimmedArg.slice(eqIdx + 1))
          if (rhsReason) return rhsReason
        }
      }
    }
  }
  return undefined
}

export function describeVirtualDesktopAction(action: VirtualDesktopAction): string {
  switch (action.action) {
    case 'click':
      return action.button === 'right' ? '正在右键点击' : '正在点击页面'
    case 'double_click':
      return '正在双击操作'
    case 'right_click':
      return '正在右键点击'
    case 'move':
      return '正在移动鼠标'
    case 'mouse_down':
      return '正在按住鼠标'
    case 'mouse_up':
      return '正在释放鼠标'
    case 'drag':
      return '正在拖拽内容'
    case 'scroll':
      return action.deltaY >= 0 ? '正在向下滚动页面' : '正在向上滚动页面'
    case 'type_text':
      return '正在输入文字'
    case 'press_key':
      return '正在执行键盘操作'
    case 'hotkey':
      return '正在执行快捷键'
    case 'launch_app':
      return '正在打开应用'
    case 'wait':
      return '正在等待页面响应'
    case 'click_element':
      return action.doubleClick ? '正在双击控件' : action.button === 'right' ? '正在右键点击控件' : '正在点击控件'
    case 'fill_element':
      return '正在填写输入框'
  }
}
