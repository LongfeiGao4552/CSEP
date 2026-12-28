import { connectorNames, type ConnectorId } from '../../shared/connectors';
import type { ConnectorDefinition } from './connector-catalog';

export function resolveConnectorPromptDefinition(
  id: ConnectorId,
  catalog: readonly ConnectorDefinition[],
): ConnectorDefinition {
  const definition = catalog.find(connector => connector.id === id);
  if (definition) return definition;

  const name = connectorNames[id];
  return {
    id,
    name,
    category: '连接器',
    description: '连接' + name + '后可用于当前任务。',
    authorizationAvailable: true,
    capabilities: [],
  };
}
