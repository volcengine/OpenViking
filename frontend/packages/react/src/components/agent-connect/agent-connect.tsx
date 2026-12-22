import { i18next } from '../../i18n/instance.js';
import { useTrack } from '../../shared/analytics/use-track.js';
import { useExposure } from '../../shared/analytics/use-exposure.js';
import { useId, useState } from 'react';

import { AgentConnectDetailView } from './agent-connect-detail.js';
import { AgentConnectIcon } from './agent-connect-icon.js';
import { decorateAgentConnectItem } from './agent-connect-design.js';
import { AgentConnectTabs } from './agent-connect-tabs.js';
import { AgentConnectLoadState } from './agent-connect-load-state.js';
import type { AgentConnectCatalogState } from './catalog.js';
import { useAgentConnectScroll } from './use-agent-connect-scroll.js';
import { useAgentConnectSelection } from './use-agent-connect-selection.js';
import { DEFAULT_BASE_URL } from './agent-connect-instructions.js';
import type {
  AgentConnectItem,
  AgentConnectProps,
  AgentConnectTabId,
} from './types.js';

interface AgentConnectViewProps extends AgentConnectProps {
  state: AgentConnectCatalogState;
  onRetry: () => void;
}

/** 展示已加载的目录；选择与复制保持实例内交互。 */
export function AgentConnectView({
  apiKey,
  state,
  onRetry,
  baseUrl: baseUrlProp,
  enterprise = false,
  agreementUrl,
  showOverseasTag = false,
  activeKey: controlledTabId,
  selectedKey: controlledSelectedId,
  onActiveChange,
  slots,
  onSelectionChange,
  onCopy,
  className,
  ...rest
}: AgentConnectViewProps) {
  const baseUrl = baseUrlProp ?? DEFAULT_BASE_URL;
  const track = useTrack();
  const exposure = useExposure('agent_connect_show');
  const id = useId();
  const listRef = useAgentConnectScroll(state.status === 'ready');
  const [localTabId, setLocalTabId] = useState<AgentConnectTabId>('mainstream');
  const activeKey = controlledTabId ?? localTabId;
  const catalog = state.status === 'ready' ? state.catalog : undefined;
  const { selected, guideId, selectItem, selectGuide } =
    useAgentConnectSelection(catalog, activeKey, controlledSelectedId);
  const rootProps = {
    ...rest,
    ref: exposure,
    className: ['ov-agent-connect', className].filter(Boolean).join(' '),
  };

  const loadState = (
    <AgentConnectLoadState
      loading={state.status === 'loading'}
      onRetry={onRetry}
      embedded={Boolean(slots?.layout)}
    />
  );
  if ((!catalog || !selected) && !slots?.layout) {
    return <div {...rootProps}>{loadState}</div>;
  }
  const title = i18next.t('connection_agent', '连接 Agent');
  const agentTabs = [
    {
      id: 'mainstream',
      label: i18next.t('access_to_mainstream_agents', '接入主流 Agent'),
    },
    {
      id: 'custom',
      label: i18next.t('developing_your_own_agent', '开发自己的 Agent'),
    },
  ] as const;
  const items = catalog?.[activeKey];
  const activeIndex = Math.max(
    0,
    agentTabs.findIndex((tab) => tab.id === activeKey),
  );
  function selectTab(tabId: AgentConnectTabId) {
    if (tabId !== activeKey) {
      track('agent_connect_tab_change');
    }
    setLocalTabId(tabId);
    onActiveChange?.(tabId);
  }

  function handleSelectItem(item: AgentConnectItem) {
    track('agent_connect_select');
    selectItem(item.id);
    onSelectionChange?.(item.id, { id: item.id, name: item.name });
  }

  const content =
    catalog && items && selected ? (
      <div
        className={`ov-agent-connect__layout${activeKey === 'custom' ? ' ov-agent-connect__layout--custom' : ''}`}
      >
        <ul ref={listRef} className="ov-agent-connect__list">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="ov-agent-connect__item"
                aria-pressed={item.id === selected.id}
                onClick={() => handleSelectItem(item)}
              >
                <AgentConnectIcon
                  asset={item.icon}
                  className="ov-agent-connect__item-icon"
                />
                <span className="ov-agent-connect__item-name">{item.name}</span>
              </button>
            </li>
          ))}
        </ul>
        <AgentConnectDetailView
          key={`${activeKey}:${selected.id}`}
          selected={decorateAgentConnectItem(selected, showOverseasTag)}
          guideId={guideId}
          onGuideChange={selectGuide}
          installerTemplates={catalog.installerTemplates}
          installerCommand={catalog.installerCommand}
          apiKey={apiKey}
          baseUrl={baseUrl}
          isEnterprise={enterprise}
          agreementUrl={agreementUrl}
          onCopy={onCopy}
        />
      </div>
    ) : (
      loadState
    );

  return (
    <div {...rootProps}>
      <div className="ov-agent-connect__canvas">
        {slots?.layout ? (
          <slots.layout
            title={title}
            tabs={agentTabs}
            activeKey={activeKey}
            onActiveChange={selectTab}
          >
            {content}
          </slots.layout>
        ) : (
          <>
            <header className="ov-agent-connect__header">
              <h2 className="ov-agent-connect__title">{title}</h2>
              <AgentConnectTabs
                id={id}
                label={title}
                tabs={agentTabs}
                activeIndex={activeIndex}
                onSelect={(index) => {
                  const tab = agentTabs[index];
                  if (tab) selectTab(tab.id);
                }}
              />
            </header>
            <div
              id={`${id}-panel`}
              role="tabpanel"
              aria-labelledby={`${id}-tab-${activeIndex}`}
            >
              {content}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
