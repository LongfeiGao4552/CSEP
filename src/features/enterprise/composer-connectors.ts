import { connectorNames as composerConnectorNames, type ConnectorId } from '../../shared/connectors'
import { customMcpSearchName, type CustomMcpSummary } from '../../shared/custom-mcp'

export { composerConnectorNames }

export function withComposerConnector(text: string, connectorId?: ConnectorId): string {
  const prompt = text.trim()
  return prompt && connectorId ? `请使用${composerConnectorNames[connectorId]}连接器完成以下需求：\n\n${prompt}` : prompt
}

const connectorIds = Object.keys(composerConnectorNames) as ConnectorId[]

const connectorClauses = (prompt: string) => prompt.split(/[，。；！？,;!?\n]/)
  .filter(clause => !/不要|不用|无需|不需要|别用|禁止|如何|怎么|介绍|教程|举例|\b(?:don't|do not|without|how to)\b/i.test(clause))

const customMcpAction = /(?:请使?用|使用|用|通过|借助|调用|\b(?:use|using|via)\b)/iu
export const customMcpConnectorIntent = (prompt: string): boolean => connectorClauses(prompt).some(clause => customMcpAction.test(clause))

export function requiredCustomMcps(prompt: string, connectors: readonly CustomMcpSummary[]): string[] {
  if (!connectors.length) return []
  const reserved = [...connectorIds, ...Object.values(composerConnectorNames)].map(customMcpSearchName)
  const names = connectors.map(connector => customMcpSearchName(connector.name))
  const alternatives = [...new Set([...names, ...reserved])].sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const use = new RegExp(customMcpAction.source + String.raw`\s*(?:自定义\s*)?(?:mcp\s*)?[「『"'“]?\s*` +
    '(' + alternatives.join('|') + ')(?![a-z0-9_])', 'gi')
  const matched = new Set(connectorClauses(prompt).flatMap(clause =>
    [...customMcpSearchName(clause).matchAll(use)].map(match => match[1])))
  return connectors.flatMap(({ name, enabled }, index) => {
    const key = names[index]
    return !enabled && matched.has(key) && !reserved.includes(key) && names.indexOf(key) === names.lastIndexOf(key) ? [name] : []
  })
}

export function requiredConnectors(prompt: string): ConnectorId[] {
  const required = new Set<ConnectorId>()
  for (const clause of connectorClauses(prompt)) {
    const text = clause.toLowerCase().replace(/\s/g, '')
    for (const id of connectorIds) {
      const name = composerConnectorNames[id].toLowerCase().replace(/\s/g, '')
      if (text.includes(name + '连接器') || new RegExp('(?:使用|用|通过|借助|调用|在|从|往|向|到)' + name + '(?:来|帮|给|中|上|里|发|收|查|读|写|搜|导|创|建|获|拉|推|提|更|删|同|安|预|下|列|完成|执行)').test(text)) {
        required.add(id)
      }
    }
  }
  return [...required]
}