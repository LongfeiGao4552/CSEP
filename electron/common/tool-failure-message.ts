import { stripVTControlCharacters } from 'node:util'
import type { ScriptExportIssue } from '../../src/shared/arrangement-tool-progress'

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** A completed script can leave requested outputs missing or only partially delivered. */
export function scriptExportIssue(execution: unknown, exported: unknown): ScriptExportIssue | undefined {
  const result = record(execution)
  if (result?.status !== 'finished' || result.exitCode !== 0) return
  const delivery = record(exported)
  if (delivery?.status === 'partial') return 'partial'
  if (delivery?.status === 'failed') return record(delivery.error)?.code === 'NO_OUTPUT' ? 'no-output' : 'failed'
}

const pythonErrors: Readonly<Record<string, string>> = {
  FileNotFoundError: '脚本找不到需要的文件。',
  PermissionError: '脚本没有访问所需资源的权限。',
  ModuleNotFoundError: 'Python 环境缺少脚本所需的模块。',
  ImportError: 'Python 无法导入脚本所需的模块或对象。',
  SyntaxError: 'Python 脚本存在语法错误。',
  IndentationError: 'Python 脚本缩进有误。',
  TabError: 'Python 脚本混用了制表符和空格缩进。',
  NameError: 'Python 脚本引用了未定义的名称。',
  UnboundLocalError: 'Python 脚本在赋值前使用了局部变量。',
  AttributeError: 'Python 脚本访问了对象不存在的属性。',
  KeyError: 'Python 脚本访问了数据中不存在的键。',
  IndexError: 'Python 脚本访问的索引超出了范围。',
  TypeError: 'Python 脚本收到的值类型不符合操作要求。',
  ValueError: 'Python 脚本收到的值不符合操作要求。',
  ZeroDivisionError: 'Python 脚本尝试除以零。',
  TimeoutError: 'Python 脚本中的操作超时。',
  AssertionError: 'Python 脚本的断言未通过。',
}

const powerShellErrors: Readonly<Record<string, string>> = {
  CommandNotFoundException: 'PowerShell 找不到脚本调用的命令。',
  ItemNotFoundException: 'PowerShell 找不到要操作的项目。',
  PathNotFoundException: 'PowerShell 找不到要操作的路径。',
  FileNotFoundException: 'PowerShell 找不到需要的文件。',
  DirectoryNotFoundException: 'PowerShell 找不到需要的目录。',
  UnauthorizedAccessException: 'PowerShell 没有访问所需资源的权限。',
  ParameterBindingException: 'PowerShell 命令的参数无法绑定。',
  ParameterBindingValidationException: 'PowerShell 命令的参数未通过校验。',
  ParseException: 'PowerShell 脚本存在语法错误。',
  ParserError: 'PowerShell 脚本存在语法错误。',
}

const powerShellDiagnostics: ReadonlyArray<readonly [RegExp, string]> = [
  [/^The term .+ is not recognized as (?:a name of )?a cmdlet\b/i, powerShellErrors.CommandNotFoundException],
  [/^(?:[\w.-]+:\s+)?Cannot find (?:path|drive)\b/i, powerShellErrors.ItemNotFoundException],
  [/^(?:[\w.-]+:\s+)?(?:Cannot bind (?:argument|parameter)|A parameter cannot be found)\b/i, powerShellErrors.ParameterBindingException],
  [/^ParserError:/i, powerShellErrors.ParserError],
]

export function scriptFailureMessage(execution: { status?: unknown; exitCode?: unknown; stderr?: unknown; wasiFailure?: unknown } | undefined): string | undefined {
  if (!execution) return
  if (execution.status === 'timed-out') return '脚本执行超时。'
  if (execution.status === 'cancelled') return '脚本执行已取消。'
  if (execution.wasiFailure === 'EXECUTION_BUDGET_EXCEEDED') return 'Python 脚本超出了执行预算。'
  if (execution.wasiFailure === 'ZIP_COMPRESSION_UNAVAILABLE') return 'Python 环境缺少处理压缩文件所需的组件。'
  if (execution.wasiFailure === 'MODULE_UNAVAILABLE') return 'Python 环境缺少脚本所需的模块。'
  const { exitCode, stderr } = execution
  if (exitCode !== null && (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode) || exitCode === 0)) return
  if (typeof stderr === 'string') {
    // Tracebacks and PowerShell error records can include paths, source lines and arbitrary values.
    // Project recognized exception types to host-authored descriptions.
    const lines = stripVTControlCharacters(stderr.slice(-16_384)).split(/\r?\n/).slice(-80)
    for (const line of lines.reverse()) {
      const python = /^(?:[a-zA-Z_]\w*\.)*([a-zA-Z_]\w*)(?::|$)/.exec(line.trimEnd())?.[1]
      if (python && Object.hasOwn(pythonErrors, python)) return pythonErrors[python]
      const powerShell = /^\s*(?:\+\s*)?CategoryInfo\s*:.*\b([a-zA-Z_]\w*(?:Exception|Error))\s*$/.exec(line)?.[1] ??
        /^\s*(?:\+\s*)?FullyQualifiedErrorId\s*:\s*([a-zA-Z_]\w*)(?:,|\s*$)/.exec(line)?.[1] ??
        /\b([a-zA-Z_]\w*(?:Exception|Error))\b/.exec(line)?.[1]
      if (powerShell && Object.hasOwn(powerShellErrors, powerShell)) return powerShellErrors[powerShell]
    }
    for (const line of lines) {
      const concise = line.trim().replace(/^\|\s*/, '')
      const diagnostic = powerShellDiagnostics.find(([pattern]) => pattern.test(concise))
      if (diagnostic) return diagnostic[1]
    }
  }
  return exitCode === null ? '脚本进程已中断。' : `脚本退出，退出码为 ${exitCode}。`
}
