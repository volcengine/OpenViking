import { i18next } from '../../i18n/instance.js';
import { useState } from 'react';

import { AgentConnectIcon } from './agent-connect-icon.js';
import type {
  AgentConnectCatalogItem,
  AgentConnectInstructionTemplates,
} from './catalog.js';
import { getAgentConnectInstructions } from './agent-connect-instructions.js';
import { AgentConnectInstructionsView } from './agent-connect-instructions-view.js';

interface DetailViewProps {
  selected: AgentConnectCatalogItem;
  guideId?: string;
  onGuideChange: (_guideId: string) => void;
  installerTemplates: AgentConnectInstructionTemplates;
  installerCommand: string;
  apiKey: string;
  baseUrl: string;
  isEnterprise: boolean;
  agreementUrl?: string;
  onCopy?: (_text: string) => void;
}

/** 指南和凭据变化时重建复制区；切换语言保留曝光周期，凭据不进入 DOM 或 React key。 */
export function AgentConnectDetailView({
  selected,
  guideId,
  onGuideChange,
  installerTemplates,
  installerCommand,
  apiKey,
  baseUrl,
  isEnterprise,
  agreementUrl,
  onCopy,
}: DetailViewProps) {
  const instructions = getAgentConnectInstructions(selected, {
    installerTemplates,
    installerCommand,
    apiKey,
    baseUrl,
    guideId,
    isEnterprise,
  });
  const [credentials, setCredentials] = useState({
    apiKey,
    baseUrl,
    revision: 0,
  });
  // 有界的渲染期调整：输入变更仅重建复制区，保留当前指南选择。
  if (credentials.apiKey !== apiKey || credentials.baseUrl !== baseUrl) {
    setCredentials({ apiKey, baseUrl, revision: credentials.revision + 1 });
  }
  const integration = i18next.t('access', '接入');
  const title = selected.name.endsWith(integration)
    ? selected.name
    : i18next.t('agent_connect_setup_title', '{name} 接入', {
        name: selected.name,
      });

  return (
    <section className="ov-agent-connect__detail" aria-label={title}>
      <div className="ov-agent-connect__identity">
        <span
          className="ov-agent-connect__detail-icon ov-agent-connect__detail-icon--frame"
          aria-hidden="true"
          data-full-icon={selected.detailIcon ? true : undefined}
        >
          <AgentConnectIcon
            asset={selected.detailIcon ?? selected.icon}
            className="ov-agent-connect__detail-glyph"
          />
        </span>
        <div className="ov-agent-connect__summary">
          <h3 className="ov-agent-connect__detail-title">{title}</h3>
          <p className="ov-agent-connect__description">
            {selected.description}
          </p>
          {selected.tags.length > 0 ? (
            <div className="ov-agent-connect__tags">
              {selected.tags.map((tag) => (
                <span key={tag} className="ov-agent-connect__tag">
                  {tag}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      </div>
      {selected.guides.length > 0 ? (
        <div
          className={`ov-agent-connect__guides${selected.id === 'cli' ? ' ov-agent-connect__guides--cli' : ''}`}
          role="group"
          aria-label={title}
        >
          {selected.guides.map((guide) => (
            <button
              key={guide.id}
              className="ov-agent-connect__guide"
              type="button"
              aria-pressed={guide.id === guideId}
              onClick={() => onGuideChange(guide.id)}
            >
              {guide.label}
            </button>
          ))}
        </div>
      ) : null}
      <AgentConnectInstructionsView
        key={`${selected.id}:${guideId ?? ''}:${isEnterprise}:${credentials.revision}`}
        instructions={instructions}
        apiKey={apiKey}
        agreementUrl={agreementUrl}
        onCopy={onCopy}
      />
    </section>
  );
}
