import { i18next } from '../../i18n/instance.js';
import { useTrack } from '../../shared/analytics/use-track.js';
import { useExposure } from '../../shared/analytics/use-exposure.js';
import { useId, useState } from 'react';

import { AgentConnectDetailView } from './agent-connect-detail.js';
import { AgentConnectIcon } from './agent-connect-icon.js';
import {
  decorateAgentConnectItem,
  getNextAgentConnectTab,
} from './agent-connect-design.js';
import { AgentConnectLoadState } from './agent-connect-load-state.js';
import type { AgentConnectCatalogState } from './catalog.js';
import { useAgentConnectScroll } from './use-agent-connect-scroll.js';
import { useAgentConnectSelection } from './use-agent-connect-selection.js';
import {
  DEFAULT_BASE_URL,
  PRELAUNCH_BASE_URL,
} from './agent-connect-instructions.js';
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
  isPrelaunch = false,
  isEnterprise = false,
  agreementUrl,
  showOverseasTag,
  activeTabId: controlledTabId,
  selectedId: controlledSelectedId,
  onTabChange,
  onSelect,
  onCopy,
  className,
  ...rest
}: AgentConnectViewProps) {
  const baseUrl = isPrelaunch
    ? PRELAUNCH_BASE_URL
    : (baseUrlProp ?? DEFAULT_BASE_URL);
  const track = useTrack();
  const exposure = useExposure('agent_connect_show');
  const id = useId();
  const listRef = useAgentConnectScroll(state.status === 'ready');
  const [localTabId, setLocalTabId] = useState<AgentConnectTabId>('mainstream');
  const activeTabId = controlledTabId ?? localTabId;
  const catalog = state.status === 'ready' ? state.catalog : undefined;
  const { selected, guideId, selectItem, selectGuide } =
    useAgentConnectSelection(catalog, activeTabId, controlledSelectedId);
  const rootProps = {
    ...rest,
    ref: exposure,
    className: ['ov-agent-connect', className].filter(Boolean).join(' '),
  };

  if (!catalog || !selected) {
    return (
      <div {...rootProps}>
        <AgentConnectLoadState
          loading={state.status === 'loading'}
          onRetry={onRetry}
        />
      </div>
    );
  }
  const title = i18next.t('connection_agent', '连接 Agent');
  const tabs = [
    {
      id: 'mainstream',
      label: i18next.t('access_to_mainstream_agents', '接入主流 Agent'),
    },
    {
      id: 'custom',
      label: i18next.t('developing_your_own_agent', '开发自己的 Agent'),
    },
  ] as const;
  const items = catalog[activeTabId];
  const tabIndex = tabs.findIndex((tab) => tab.id === activeTabId);
  const activeIndex = Math.max(0, tabIndex);
  function selectTab(tabId: AgentConnectTabId) {
    if (tabId !== activeTabId) {
      track('agent_connect_tab_change');
    }
    setLocalTabId(tabId);
    onTabChange?.(tabId);
  }

  function handleSelectItem(item: AgentConnectItem) {
    track('agent_connect_select');
    selectItem(item.id);
    onSelect?.({ id: item.id, name: item.name });
  }

  return (
    <div {...rootProps}>
      <div className="ov-agent-connect__canvas">
        <header className="ov-agent-connect__header">
          <h2 className="ov-agent-connect__title">{title}</h2>
          <div
            className="ov-agent-connect__tabs"
            role="tablist"
            aria-label={title}
          >
            {tabs.map((tab, index) => (
              <button
                key={tab.id}
                id={`${id}-tab-${index}`}
                className="ov-agent-connect__tab"
                type="button"
                role="tab"
                aria-selected={index === activeIndex}
                aria-controls={`${id}-panel`}
                tabIndex={index === activeIndex ? 0 : -1}
                onClick={() => selectTab(tab.id)}
                onKeyDown={(event) => {
                  const next = getNextAgentConnectTab(
                    event.key,
                    index,
                    tabs.length,
                  );
                  if (next === undefined) {
                    return;
                  }
                  const nextTab = tabs[next];
                  if (!nextTab) {
                    return;
                  }
                  event.preventDefault();
                  const buttons =
                    event.currentTarget.parentElement?.querySelectorAll(
                      'button',
                    );
                  buttons?.[next]?.focus();
                  selectTab(nextTab.id);
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </header>
        <div
          id={`${id}-panel`}
          className={`ov-agent-connect__layout${activeTabId === 'custom' ? ' ov-agent-connect__layout--custom' : ''}`}
          role="tabpanel"
          aria-labelledby={`${id}-tab-${activeIndex}`}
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
                  <span className="ov-agent-connect__item-name">
                    {item.name}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <AgentConnectDetailView
            key={`${activeTabId}:${selected.id}`}
            selected={decorateAgentConnectItem(selected, showOverseasTag)}
            guideId={guideId}
            onGuideChange={selectGuide}
            installerTemplates={catalog.installerTemplates}
            installerCommand={catalog.installerCommand}
            apiKey={apiKey}
            baseUrl={baseUrl}
            isEnterprise={isEnterprise}
            agreementUrl={agreementUrl}
            onCopy={onCopy}
          />
        </div>
      </div>
    </div>
  );
}
