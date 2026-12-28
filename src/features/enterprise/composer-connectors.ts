import { connectorNames as composerConnectorNames, type ConnectorId } from '../../shared/connectors'

export { composerConnectorNames }

export function withComposerConnector(text: string, connectorId?: ConnectorId): string {
  const prompt = text.trim()
  return prompt && connectorId ? `请使用${composerConnectorNames[connectorId]}连接器完成以下需求：\n\n${prompt}` : prompt
}

const connectorIds = Object.keys(composerConnectorNames) as ConnectorId[]

export function requiredConnectors(prompt: string): ConnectorId[] {
  const required = new Set<ConnectorId>()
  for (const clause of prompt.split(/[，。；！？,;!?\n]/)) {
    if (/不要|不用|无需|不需要|别用|禁止|如何|怎么|介绍|教程|举例/.test(clause)) continue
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