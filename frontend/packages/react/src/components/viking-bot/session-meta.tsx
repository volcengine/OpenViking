import { Tooltip } from '@arco-design/web-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ResourceLink } from '../../shared/resource-link/resource-link.js';
import SessionFile from '../../../../icons/svg/viking-bot/session-file.svg?react';
import { CopyAction } from './copy-action.js';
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
  const [locateTipOpen, setLocateTipOpen] = useState(false);
  const [locateTipDismissed, setLocateTipDismissed] = useState(false);
  const [locateTipReady, setLocateTipReady] = useState(false);
  const locateLinkRef = useRef<HTMLAnchorElement>(null);
  const locateTipVisible = !locateTipDismissed && locateTipOpen;
  useEffect(() => {
    setLocateTipReady(locateTipVisible);
  }, [locateTipVisible]);
  const owner = scopeKey ?? onCopy;
  const source = useMemo(() => ({ owner, id }), [owner, id]);
  const compact = id.length > 22 ? id.slice(0, 10) + '...' + id.slice(-6) : id;
  return (
    <div className="ov-viking-bot__session-meta">
      <span>{labels.session}</span>
      {compact === id ? (
        <code>{compact}</code>
      ) : (
        <Tooltip
          trigger={['hover', 'focus']}
          triggerProps={{ mouseEnterDelay: 0 }}
          escToClose
          content={id}
        >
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
            triggerProps={{
              mouseEnterDelay: 0,
              clickToClose: false,
              getTargetDOMNode: () => locateLinkRef.current!,
            }}
            escToClose
            popupVisible={locateTipVisible}
            onVisibleChange={(next) => {
              if (next) setLocateTipDismissed(false);
              setLocateTipOpen(next);
            }}
            content={
              locateTipDismissed ? null : (
                <span data-ready={locateTipReady || undefined}>
                  {labels.locateSession}
                </span>
              )
            }
          >
            <ResourceLink
              ref={locateLinkRef}
              className="ov-viking-bot__session-meta-action"
              aria-label={labels.locateSession}
              uri={uri}
              onOpenUri={onOpenUri}
              onFocus={() => {
                setLocateTipDismissed(false);
                setLocateTipOpen(true);
              }}
              onBlur={() => setLocateTipOpen(false)}
              onMouseEnter={() => setLocateTipDismissed(false)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && locateTipOpen) {
                  setLocateTipDismissed(true);
                  setLocateTipOpen(false);
                }
              }}
            >
              <SessionFile aria-hidden="true" focusable="false" />
            </ResourceLink>
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
}
