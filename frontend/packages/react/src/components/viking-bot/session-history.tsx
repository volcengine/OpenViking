import { useEffect, useRef, useState } from 'react';
import { Button, Popover, Tooltip } from '@arco-design/web-react';
import { navigateListKeyboard } from '../../shared/keyboard-list-navigation.js';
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
  const [open, setOpen] = useState(false);
  const [renderedOpen, setRenderedOpen] = useState(false);
  const [action, setAction] = useState<PendingAction>();
  const trigger = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusOnOpen = useRef(false);
  // Effect necessity: Arco Trigger's internal Portal tears down its detached
  // container during React 19 StrictMode effect replay and only recreates it on
  // the next render. Mirroring `open` after commit ensures the first click works
  // reliably in StrictMode without affecting production DOM structure.
  useEffect(() => {
    setRenderedOpen(open);
  }, [open]);
  useEffect(() => {
    if (!open || !renderedOpen || !focusOnOpen.current) return;
    const first = menuRef.current?.querySelector<HTMLButtonElement>(
      'button[role="menuitem"]:not(:disabled)',
    );
    if (first) {
      focusOnOpen.current = false;
      first.focus();
    }
  }, [open, renderedOpen, sessions.items?.length]);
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
  const loading = sessions.loading || paging.loading;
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
      aria-haspopup="menu"
      aria-expanded={open}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          focusOnOpen.current = true;
          changeOpen(true);
        }
      }}
    >
      <VikingBotIcon name="history" />
    </Button>
  );
  const list = (
    <SessionHistoryList
      sessions={{
        ...sessions,
        loading: loading,
        error: sessions.error ?? paging.error,
      }}
      labels={labels}
      locale={locale}
      onCopy={onCopy}
      onSelect={(id) => {
        setOpen(false);
        trigger.current?.focus();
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
      <Tooltip trigger="hover" content={open ? null : labels.sessionHistory}>
        <span className="ov-viking-bot__popover-anchor">
          <Popover
            trigger="click"
            position="br"
            unmountOnExit
            popupVisible={open}
            onVisibleChange={changeOpen}
            className={popupClass}
            triggerProps={{
              escToClose: true,
              getTargetDOMNode: () => trigger.current!,
            }}
            content={
              open ? (
                <div
                  ref={menuRef}
                  role="menu"
                  tabIndex={-1}
                  data-ready={renderedOpen || undefined}
                  className="ov-viking-bot__managed-session-history"
                  onKeyDown={(event) => {
                    if (
                      event.target instanceof Element &&
                      event.target.closest(
                        '.ov-viking-bot__history-action-list',
                      )
                    ) {
                      return;
                    }
                    navigateListKeyboard(event, menuRef.current, {
                      selector: 'button[role="menuitem"]:not(:disabled)',
                      filter: (node) =>
                        !node.closest('.ov-viking-bot__history-action-list'),
                      onClose: () => {
                        setOpen(false);
                        trigger.current?.focus();
                      },
                    });
                  }}
                >
                  {list}
                  {paging.canLoad ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="ov-viking-bot__history-load-more"
                      disabled={loading}
                      onClick={paging.loadMore}
                    >
                      {paging.loading ? labels.loading : labels.loadMore}
                    </button>
                  ) : null}
                </div>
              ) : (
                <span />
              )
            }
          >
            <span>{historyTrigger}</span>
          </Popover>
        </span>
      </Tooltip>
      {action ? (
        <SessionHistoryDialog
          kind={action.kind}
          session={action.session}
          sessions={sessions}
          labels={labels}
          triggerRef={trigger}
          onClose={() =>
            setAction((current) => (current === action ? undefined : current))
          }
        />
      ) : null}
    </>
  );
}
