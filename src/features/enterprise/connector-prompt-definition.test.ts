import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectorNames, type ConnectorId } from '../../shared/connectors';
import type { ConnectorDefinition } from './connector-catalog';
import { resolveConnectorPromptDefinition } from './connector-prompt-definition';

test('connector prompts reuse the full definition when it is listed in the connector page catalog', () => {
  const definition: ConnectorDefinition = {
    id: 'dingtalk',
    name: connectorNames.dingtalk,
    category: '协同办公',
    description: '文档、沟通与协同办公',
    authorizationAvailable: true,
    capabilities: [{ name: '消息', description: '读取与发送消息。' }],
  };

  assert.equal(resolveConnectorPromptDefinition('dingtalk', [definition]), definition);
});

test('registered connector IDs without a page catalog entry get a usable generic prompt card definition', () => {
  const id: ConnectorId = 'github';

  assert.deepEqual(resolveConnectorPromptDefinition(id, []), {
    id,
    name: connectorNames[id],
    category: '连接器',
    description: '连接' + connectorNames[id] + '后可用于当前任务。',
    authorizationAvailable: true,
    capabilities: [],
  });
});
