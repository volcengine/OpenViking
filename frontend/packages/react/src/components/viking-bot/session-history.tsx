import { Button, Popover, Tooltip } from '@arco-design/web-react';
import { useRef, useState } from 'react';

import { useViewActive } from '../../shared/view-activity.js';
import type { Locale } from '../../shared/locale.js';
import { VikingBotIcon } from '../../icons/viking-bot-icons.js';
import type { VikingBotSessions } from './capabilities.js';
import type { VikingBotLabels } from './model.js';
import { SessionHistoryDialog } from './session-history-dialog.js';

import { SessionHistoryList } from './session-history-list.js';
import type { SessionHistoryAction } from './session-history-rows.js';
import { useSessionHistoryPaging } from './use-session-history-paging.js';

const popupClass = 'ov-viking-bot__popover ov-viking-bot__history-popover';

type PendingAction = SessionHistoryAction & {
  scopeKey: VikingBotSessions['scopeKey'];
  callback: VikingBotSessions['onRename'] | VikingBotSessions['onRemove'];
};

export function SessionHistory({
  sessions,
  labels,
  locale,
  onCopy,
  onSelect,
}: {
  sessions: VikingBotSessions;
  labels: Required<VikingBotLabels>;
  locale: Locale;
  onCopy?: (text: string) => void | Promise<void>;
  onSelect: (id: string) => void;
}) {
  const active = useViewActive();
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState<PendingAction>();
  const trigger = useRef<HTMLButtonElement>(null);
  const { scopeKey, onRename, onRemove } = sessions;
  const actionCallback = (kind: SessionHistoryAction['kind']) =>
    kind === 'rename' ? onRename : onRemove;
  // Discard the pending action before rendering its dialog for a new owner.
  if (action) {
    const callback = actionCallback(action.kind);
    if (
      action.scopeKey !== scopeKey ||
      !callback ||
      (scopeKey === undefined && action.callback !== callback)
    ) {
      setAction(undefined);
    }
  }
  const paging = useSessionHistoryPaging(open, sessions);
  const loading = sessions.isLoading || paging.loading;
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next) sessions.onOpenHistory?.();
  };
  const historyTrigger = (
    <Button
      ref={trigger}
      size="small"
      type="text"
      iconOnly
      className="ov-viking-bot__header-action"
      aria-label={labels.sessionHistory}
    >
      <VikingBotIcon name="history" />
    </Button>
  );
  const list = (
    <SessionHistoryList
      sessions={{
        ...sessions,
        isLoading: loading,
        error: sessions.error ?? paging.error,
      }}
      labels={labels}
      locale={locale}
      onCopy={onCopy}
      onSelect={(id) => {
        setOpen(false);
        onSelect(id);
      }}
      onAction={(next) => {
        setOpen(false);
        setAction({ ...next, scopeKey, callback: actionCallback(next.kind) });
      }}
    />
  );
  return (
    <>
      <Tooltip content={!active || open ? null : labels.sessionHistory}>
        <span className="ov-viking-bot__popover-anchor">
          <Popover
            position="br"
            trigger="click"
            escToClose
            triggerProps={{ showArrow: false }}
            popupVisible={active && open}
            onVisibleChange={changeOpen}
            className={popupClass}
            content={
              <div className="ov-viking-bot__managed-session-history">
                {list}
                {paging.canLoad ? (
                  <Button
                    className="ov-viking-bot__history-load-more"
                    type="text"
                    disabled={loading}
                    onClick={paging.loadMore}
                  >
                    {paging.loading ? labels.loading : labels.loadMore}
                  </Button>
                ) : null}
              </div>
            }
          >
            {historyTrigger}
          </Popover>
        </span>
      </Tooltip>
      {action ? (
        <SessionHistoryDialog
          kind={action.kind}
          session={action.session}
          sessions={sessions}
          labels={labels}
          locale={locale}
          triggerRef={trigger}
          onClose={() =>
            setAction((current) => (current === action ? undefined : current))
          }
        />
      ) : null}
    </>
  );
}
