import { useSyncExternalStore } from 'react';
import { AgentConnectView } from '../../components/agent-connect/agent-connect.js';
import type { AgentConnectProps } from '../../components/agent-connect/types.js';
import { getI18nLanguage } from '../../i18n/instance.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { agentConnectCatalogResources } from './catalog-resource.js';

function ConnectedAgentConnect(props: AgentConnectProps) {
  useI18nRevision();
  const catalogLanguage = getI18nLanguage();
  const resource = agentConnectCatalogResources[catalogLanguage];
  const state = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getServerSnapshot,
  );
  return (
    <AgentConnectView
      {...props}
      lang={catalogLanguage}
      state={state}
      onRetry={resource.retry}
    />
  );
}

/**
 * 从接入目录生成指引，宿主在运行时提供密钥。自部署服务按需配置 baseUrl。
 * Loads the public setup catalog. Never embed a real key in source code.
 *
 * @example
 * ```tsx
 * import { AgentConnect } from '@openviking/react/components/agent-connect'
 * import '@openviking/react/components/agent-connect/style.css'
 *
 * function Demo() {
 *   return <AgentConnect apiKey="demo-only" />
 * }
 * ```
 */
export const AgentConnect = withMonitoring(
  ConnectedAgentConnect,
  'AgentConnect',
);
