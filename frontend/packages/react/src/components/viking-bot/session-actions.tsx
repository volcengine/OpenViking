import { Button, Tooltip } from '@arco-design/web-react';
import { useTrack } from '../../shared/analytics/use-track.js';

import { useLocale } from '../../shared/locale-context.js';
import type { ReactNode } from 'react';
import { VikingBotIcon } from '../../icons/viking-bot-icons.js';

import { useViewActive } from '../../shared/view-activity.js';
import { resolveVikingBotLabels } from './labels.js';
import type { VikingBotLabels } from './model.js';
import type { VikingBotSessions } from './capabilities.js';
import { SessionHistory } from './session-history.js';
import { SessionMeta } from './session-meta.js';

export interface VikingBotSessionActionsProps {
  /** 仅新建传 onNew。有 items 时必须提供 onActiveChange。History needs a selection callback. */
  sessions?: VikingBotSessions;
  /** 追加到会话操作区的内容。Extra header actions. */
  extra?: ReactNode;
  /** 按需覆盖内置文案。Override individual labels. */
  labels?: VikingBotLabels;
  /** 打开会话对应资源。Open the session resource. */
  onOpenUri?: (uri: string) => void;
  /** 宿主写入剪贴板，异步时返回 Promise，失败时拒绝。Return the write promise and reject on failure. */
  onCopy?: (text: string) => void | Promise<void>;
}

/**
 * 仅新建时传 sessions.onNew。有历史列表时同时提供 onActiveChange。
 * Add items and onActiveChange for history navigation.
 *
 */
export function VikingBotSessionActions({
  sessions,
  extra,
  onOpenUri,
  onCopy,
  labels: overrides,
}: VikingBotSessionActionsProps) {
  const active = useViewActive();
  const track = useTrack();
  const locale = useLocale();
  const labels = resolveVikingBotLabels(overrides);
  const select = (id: string) => {
    track('viking_bot_session_select');
    sessions?.onActiveChange?.(id);
  };
  return (
    <>
      <div className="ov-viking-bot__session-actions">
        {sessions?.activeKey ? (
          <SessionMeta
            id={sessions.activeKey}
            scopeKey={sessions.scopeKey}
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
            {sessions.onNew && (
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
                    sessions.onNew?.();
                  }}
                >
                  <VikingBotIcon name="newSession" />
                </Button>
              </Tooltip>
            )}
          </>
        ) : null}
      </div>
    </>
  );
}
