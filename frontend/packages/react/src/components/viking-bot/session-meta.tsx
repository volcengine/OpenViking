import { useMemo } from 'react';
import { ResourceLink } from '../../shared/resource-link/resource-link.js';
import SessionFile from '../../../../icons/svg/viking-bot/session-file.svg?react';
import { CopyAction } from './copy-action.js';
import { Tooltip } from '@arco-design/web-react';
import { useViewActive } from '../../shared/view-activity.js';
import type { VikingBotLabels } from './model.js';

export function SessionMeta({
  id,
  scopeKey,
  uri,
  labels,
  onCopy,
  onOpenUri,
}: {
  id: string;
  scopeKey?: string | object;
  uri?: string;
  labels: Required<VikingBotLabels>;
  onCopy?: (_text: string) => void | Promise<void>;
  onOpenUri?: (_uri: string) => void;
}) {
  const active = useViewActive();
  const owner = scopeKey ?? onCopy;
  const source = useMemo(() => ({ owner, id }), [owner, id]);
  const compact = id.length > 22 ? id.slice(0, 10) + '...' + id.slice(-6) : id;
  return (
    <div className="ov-viking-bot__session-meta">
      <span>{labels.session}</span>
      {compact === id ? (
        <code>{compact}</code>
      ) : (
        <Tooltip trigger={['hover', 'focus']} content={active ? id : null}>
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Focus reveals the full truncated ID to keyboard users. */}
          <code aria-label={id} tabIndex={0}>
            {compact}
          </code>
        </Tooltip>
      )}
      <div className="ov-viking-bot__session-meta-actions">
        <CopyAction
          text={id}
          source={source}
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
