import { hasCustomMcpConfigText, HIDDEN_MCP_CONFIG, parseCustomMcpConfig, SUBMITTED_MCP_CONFIG, type ConversationMcpCreatedServer, type ConversationMcpCreation } from '../../src/shared/custom-mcp'
import type { TaskOwnerScope } from '../data/scope-path'
import { appError } from '../errors/app-error'

const DRAFT_LIFETIME_MS = 30 * 60_000
const MAX_PENDING_DRAFTS = 32
const fencedBlock = /^[ \t]*\x60{3,}[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)(?:^[ \t]*\x60{3,}[ \t]*(?=\r?$)|(?![\s\S]))/gim
const rawConfig = /\{\s*"mcpServers"\s*:/gu

function objectEnd(text: string, start: number): number {
  let depth = 0
  let quoted = false
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '\\') i++
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = true
    else if (char === '{') depth++
    else if (char === '}' && --depth === 0) return i + 1
  }
  return text.length
}

function explicitlyCreates(text: string): boolean {
  const firstRequest = text.split(/[，,。！？!?\r\n]/u, 1)[0]
  if (/不要|不用|无需|不需要|禁止|别(?:帮|创建|添加|保存|注册|导入|启用)|示例|举例|教程|怎么(?:做|添加|创建|配置)|如何(?:添加|创建|配置)|(?:只|仅)(?:需|需要|想|是|做|用来|帮我)?(?:检查|验证|分析|解释|展示)|\b(?:don't|do not|never|only check|only validate|example)\b/iu.test(firstRequest)) return false
  if (/(?:不要|不用|无需|不需要|禁止|别|先不|暂不|不必)\s*(?:帮我\s*)?(?:创建|新建|添加|保存|注册|导入|安装|启用)|\b(?:don't|do not|never)\s+(?:add|create|save|register|import|install|enable)\b/iu.test(text)) return false
  if (/(?:只|仅)(?:需|需要|想|做|帮我)?\s*(?:检查|验证|分析|解释|展示)\s*(?:这(?:份|个|段)?|MCP\s*)*配置|(?:这(?:份配置)?|配置)(?:只是|仅是|仅用于|仅作为)\s*(?:配置)?(?:示例|演示|参考)|\bonly (?:check|validate|review) (?:this|the) (?:mcp )?(?:config|configuration|json)\b/iu.test(text)) return false
  return /^(?:(?:请(?:你)?|麻烦(?:你)?|可以|帮我|为我|直接)\s*)*(?:创建|新建|添加|注册|导入|安装|[把将](?:下面|以下|这[个份段])[^。！？\n]{0,50}(?:创建|新建|添加|注册|导入|安装)|(?:please\s+)?(?:add|create|register|import|install)\b)/iu.test(text) &&
    /(?:mcp\b|连接器|它|这(?:个|份|段|项)|下面|以下|\b(?:this|following|it)\b)/iu.test(text)
}

export function prepareConversationMcp(text: string): { prompt: string; config?: string } {
  const ranges = [...text.matchAll(fencedBlock)].filter(match => hasCustomMcpConfigText(match[1])).map(match =>
    ({ start: match.index, end: match.index + match[0].length, json: match[1].trim() }))
  for (const match of text.matchAll(rawConfig)) {
    if (ranges.some(range => match.index >= range.start && match.index < range.end)) continue
    const end = objectEnd(text, match.index)
    ranges.push({ start: match.index, end, json: text.slice(match.index, end) })
  }
  if (!ranges.length) return { prompt: text }
  ranges.sort((a, b) => a.start - b.start)
  if (ranges.length !== 1) {
    return { prompt: HIDDEN_MCP_CONFIG + ' 一条消息只支持提交一份 MCP JSON。请将服务放到同一个 mcpServers 对象中。' }
  }
  const [{ start, end, json }] = ranges
  const prefix = text.slice(0, start).trim()
  const suffix = text.slice(end).trim()
  const instruction = [prefix, suffix].filter(Boolean).join('\n')
  const parsed = parseCustomMcpConfig(json)
  if (!parsed.success) return { prompt: HIDDEN_MCP_CONFIG + ' ' + parsed.message }
  const servers = Object.entries(parsed.data.mcpServers)
  const creation = !instruction || explicitlyCreates(instruction)
  const sensitiveValues = servers.flatMap(([, config]) => {
    const url = new URL(config.url)
    const headers = Object.values(config.headers ?? {})
    return [config.url, ...url.searchParams.values(), ...headers, ...headers.map(value => value.replace(/^(?:Bearer|Basic)\s+/iu, ''))]
  }).filter(value => value.length >= 6).sort((a, b) => b.length - a.length)
  const visible = (value: string) => sensitiveValues.reduce((result, secret) => result.replaceAll(secret, '[已隐藏]'), value)
  const details = servers.map(([name, config]) => ({ name: visible(name), origin: new URL(config.url).origin, disabled: config.disabled === true }))
  const summary = JSON.stringify(details).replaceAll('<', '\\u003c')
  const description = creation && servers.some(([, config]) => config.disabled)
    ? '要在会话中创建并启用服务，请移除 disabled: true 后重新发送配置。'
    : '配置格式已校验。仅显示服务名称、地址来源和启用设置。'
  const authorized = creation && !servers.some(([, config]) => config.disabled)
  return {
    prompt: [visible(instruction), (authorized ? SUBMITTED_MCP_CONFIG : HIDDEN_MCP_CONFIG) + ' ' + summary, description].filter(Boolean).join('\n\n'),
    ...(authorized ? { config: json } : {}),
  }
}

export type ConversationMcpSource = { initialDraftId: string } | { taskId: string; messageId: string }
type Create = (owner: TaskOwnerScope, json: string, assertActive: () => void, signal?: AbortSignal) => Promise<readonly ConversationMcpCreatedServer[]>

export class ConversationMcpDrafts {
  private readonly pending = new Map<string, {
    prompt: string; config: string; revision: number; expiry: ReturnType<typeof setTimeout>
  }>()

  constructor(private readonly authRevision: () => number, private readonly create: Create) {}

  prepare(owner: TaskOwnerScope, text: string) {
    const revision = this.authRevision()
    const { prompt, config } = prepareConversationMcp(text)
    return {
      prompt,
      stage: (source: ConversationMcpSource) => {
        if (!config || this.authRevision() !== revision) return
        const key = this.key(owner, source)
        this.discard(owner, source)
        if (this.pending.size >= MAX_PENDING_DRAFTS) throw appError('INVALID_STATE', { message: '待处理的 MCP 配置过多，请稍后重新发送。' })
        const expiry = setTimeout(() => this.discard(owner, source), DRAFT_LIFETIME_MS)
        expiry.unref()
        this.pending.set(key, { prompt, config, revision, expiry })
      },
    }
  }

  take(owner: TaskOwnerScope, source: ConversationMcpSource, prompt: string, assertActive: () => void): ConversationMcpCreation | undefined {
    const draft = this.pending.get(this.key(owner, source))
    if (!draft || draft.prompt !== prompt || draft.revision !== this.authRevision()) return undefined
    this.discard(owner, source)
    const { revision } = draft
    let config: string | undefined = draft.config
    let flight: Promise<readonly ConversationMcpCreatedServer[]> | undefined
    return {
      create: signal => {
        const assertCurrent = () => {
          signal?.throwIfAborted()
          if (revision !== this.authRevision()) throw appError('AUTH_REQUIRED')
          assertActive()
        }
        assertCurrent()
        if (flight) return flight
        if (config === undefined) throw appError('INVALID_STATE')
        const json = config
        config = undefined
        return flight = this.create(owner, json, assertCurrent, signal)
      },
    }
  }

  discard(owner: TaskOwnerScope, source: ConversationMcpSource): void {
    const key = this.key(owner, source)
    clearTimeout(this.pending.get(key)?.expiry)
    this.pending.delete(key)
  }

  clear(): void {
    for (const draft of this.pending.values()) clearTimeout(draft.expiry)
    this.pending.clear()
  }

  private key(owner: TaskOwnerScope, source: ConversationMcpSource): string {
    return JSON.stringify([owner.enterpriseId, owner.memberId, 'initialDraftId' in source
      ? ['initial', source.initialDraftId] : ['message', source.taskId, source.messageId]])
  }
}
