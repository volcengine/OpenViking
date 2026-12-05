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

export const AgentConnect = withMonitoring(
  ConnectedAgentConnect,
  'AgentConnect',
);
