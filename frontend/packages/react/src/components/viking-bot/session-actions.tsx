import { Button, Tooltip } from '@arco-design/web-react';
import { useTrack } from '../../shared/analytics/use-track.js';

import { LocaleProvider, useLocale } from '../../shared/locale-context.js';
import type { Locale } from '../../shared/locale.js';
import type { ReactNode } from 'react';
import { VikingBotIcon } from '../../icons/viking-bot-icons.js';

import { useViewActive } from '../../shared/view-activity.js';
import { resolveVikingBotLabels } from './labels.js';
import type { VikingBotLabels } from './model.js';
import type { VikingBotSessions } from './capabilities.js';
import { SessionHistory } from './session-history.js';
import { SessionMeta } from './session-meta.js';

/** Session controls can be used alone by a host's shared header. */
export function VikingBotSessionActions({
  sessions,
  extra,
  onOpenUri,
  onCopy,
  labels: overrides,
  locale: localeProp,
}: {
  sessions?: VikingBotSessions;
  locale?: Locale;
  extra?: ReactNode;
  labels?: VikingBotLabels;
  onOpenUri?: (uri: string) => void;
  onCopy?: (text: string) => void;
}) {
  const active = useViewActive();
  const track = useTrack();
  const locale = useLocale(localeProp);
  const labels = resolveVikingBotLabels(overrides);
  const select = (id: string) => {
    track('viking_bot_session_select');
    sessions?.onActiveChange?.(id);
  };
  return (
    <LocaleProvider locale={locale}>
      <div className="ov-viking-bot__session-actions">
        {sessions?.activeKey ? (
          <SessionMeta
            id={sessions.activeKey}
            uri={sessions.currentUri}
            labels={labels}
            onOpenUri={onOpenUri}
            onCopy={onCopy}
          />
        ) : null}
        {extra}
        {sessions ? (
          <>
            {sessions.items && (
              <SessionHistory
                sessions={sessions}
                labels={labels}
                locale={locale}
                onCopy={onCopy}
                onSelect={select}
              />
            )}
            <Tooltip
              trigger={['hover', 'focus']}
              escToClose
              content={!active ? null : labels.newSession}
            >
              <Button
                size="small"
                type="text"
                iconOnly
                htmlType="button"
                className="ov-viking-bot__header-action"
                aria-label={labels.newSession}
                onClick={() => {
                  track('viking_bot_session_create_click');
                  sessions.onNew();
                }}
              >
                <VikingBotIcon name="newSession" />
              </Button>
            </Tooltip>
          </>
        ) : null}
      </div>
    </LocaleProvider>
  );
}
