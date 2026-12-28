import { i18next } from '../../i18n/instance.js';
import { Button } from '@arco-design/web-react';

function AgentConnectSkeleton({ embedded }: { embedded: boolean }) {
  return (
    <div aria-hidden="true">
      {!embedded && (
        <div className="ov-agent-connect__header">
          <span className="ov-agent-connect__placeholder ov-agent-connect__placeholder--title" />
          <span className="ov-agent-connect__placeholder ov-agent-connect__placeholder--tabs" />
        </div>
      )}
      <div className="ov-agent-connect__layout">
        <ul className="ov-agent-connect__list ov-agent-connect__placeholder-list">
          {Array.from({ length: 6 }, (_, index) => (
            <li key={index} className="ov-agent-connect__placeholder" />
          ))}
        </ul>
        <div className="ov-agent-connect__detail">
          <div className="ov-agent-connect__identity">
            <span className="ov-agent-connect__placeholder ov-agent-connect__detail-icon" />
            <div className="ov-agent-connect__summary ov-agent-connect__placeholder-summary">
              <span className="ov-agent-connect__placeholder ov-agent-connect__placeholder--heading" />
              <span className="ov-agent-connect__placeholder ov-agent-connect__placeholder--line" />
            </div>
          </div>
          <div className="ov-agent-connect__placeholder ov-agent-connect__placeholder--instructions" />
        </div>
      </div>
    </div>
  );
}

export function AgentConnectLoadState({
  loading,
  onRetry,
  embedded = false,
}: {
  loading: boolean;
  onRetry: () => void;
  embedded?: boolean;
}) {
  return (
    <div className={embedded ? undefined : 'ov-agent-connect__canvas'}>
      {loading ? (
        <>
          <span role="status" className="ov-agent-connect__loading-label">
            {i18next.t(
              'loading_agent_access_guide___',
              '正在加载 Agent 接入指南…',
            )}
          </span>
          <AgentConnectSkeleton embedded={embedded} />
        </>
      ) : (
        <div className="ov-agent-connect__load-error">
          <p role="alert">
            {i18next.t(
              'agent_access_guide_failed_to_load_',
              'Agent 接入指南加载失败。',
            )}
          </p>
          <Button onClick={onRetry}>{i18next.t('retry', '重试')}</Button>
        </div>
      )}
    </div>
  );
}
