import { ResourceLink } from '../../shared/resource-link/resource-link.js';
import SessionFile from '../../../../icons/svg/viking-bot/session-file.svg?react';
import { CopyAction } from './copy-action.js';
import { Tooltip } from '@arco-design/web-react';
import { useViewActive } from '../../shared/view-activity.js';
import type { VikingBotLabels } from './model.js';

export function SessionMeta({
  id,
  uri,
  labels,
  onCopy,
  onOpenUri,
}: {
  id: string;
  uri?: string;
  labels: Required<VikingBotLabels>;
  onCopy?: (_text: string) => void;
  onOpenUri?: (_uri: string) => void;
}) {
  const active = useViewActive();
  const compact = id.length > 22 ? id.slice(0, 10) + '...' + id.slice(-6) : id;
  return (
    <div className="ov-viking-bot__session-meta">
      <span>{labels.session}</span>
      <code title={id}>{compact}</code>
      <div className="ov-viking-bot__session-meta-actions">
        <CopyAction
          text={id}
          labels={{
            ...labels,
            copy: labels.copySessionId,
            copied: labels.sessionIdCopied,
          }}
          className="ov-viking-bot__session-meta-action"
          onCopy={onCopy}
        />
        {uri && onOpenUri ? (
          <Tooltip
            trigger={['hover', 'focus']}
            escToClose
            content={!active ? null : labels.locateSession}
          >
            <ResourceLink
              className="ov-viking-bot__session-meta-action"
              aria-label={labels.locateSession}
              uri={uri}
              onOpenUri={onOpenUri}
            >
              <SessionFile aria-hidden="true" focusable="false" />
            </ResourceLink>
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
}
