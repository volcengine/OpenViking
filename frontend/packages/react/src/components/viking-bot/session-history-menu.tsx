import { Dropdown, Menu } from '@arco-design/web-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import PencilIcon from '../../../../icons/svg/file-preview/edit.svg?react';
import DeleteIcon from '../../../../icons/svg/file-preview/delete.svg?react';
import MoreIcon from '../../../../icons/svg/file-preview/more.svg?react';

import { CheckIcon, CopyIcon } from '../../icons/index.js';
import { navigateListKeyboard } from '../../shared/keyboard-list-navigation.js';
import { CopyFeedbackPopover } from '../../shared/path-copy-button/copy-feedback-popover.js';
import { useCopyFeedback } from '../../shared/path-copy-button/use-copy-feedback.js';
import { copyToClipboard } from './copy-action.js';
import type { VikingBotSession, VikingBotSessions } from './capabilities.js';
import type { VikingBotLabels } from './model.js';
import type { SessionHistoryAction } from './session-history-rows.js';
import type { Locale } from '../../shared/locale.js';

export function SessionHistoryMenu({
  session,
  sessions,
  labels,
  locale,
  onCopy,
  onAction,
}: {
  session: VikingBotSession;
  sessions: VikingBotSessions;
  labels: Required<VikingBotLabels>;
  locale: Locale;
  onCopy?: (text: string) => void | Promise<void>;
  onAction: (action: SessionHistoryAction) => void;
}) {
  const [open, setOpen] = useState(false);
  const [renderedOpen, setRenderedOpen] = useState(false);
  const keepOpenRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusFirstRef = useRef(false);
  useEffect(() => {
    setRenderedOpen(open);
  }, [open]);
  useEffect(() => {
    if (!open || !focusFirstRef.current) return;
    const first = menuRef.current?.querySelector<HTMLButtonElement>(
      'button[role="menuitem"]:not(:disabled)',
    );
    if (first) {
      focusFirstRef.current = false;
      first.focus();
    }
  }, [open, renderedOpen]);
  const owner = sessions.scopeKey ?? onCopy;
  const source = useMemo(
    () => ({ id: session.id, owner }),
    [session.id, owner],
  );
  const { copy, status } = useCopyFeedback(source);
  const copied = status === 'copied';
  const Icon = copied ? CheckIcon : CopyIcon;
  const canRename = sessions.onRename && session.canRename !== false;
  const copyFeedback = copied
    ? labels.sessionIdCopied
    : status === 'failed'
      ? locale === 'zh-CN'
        ? '复制失败，请重试'
        : 'Could not copy. Try again.'
      : undefined;
  const rowCls = 'ov-viking-bot__history-action-row';
  const itemCls = 'ov-viking-bot__history-action-item';
  const closeMenu = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };
  const droplist = open ? (
    <div ref={menuRef} data-ready={renderedOpen || undefined}>
      <Menu
        role="menu"
        className="ov-viking-bot__history-action-list"
        onKeyDown={(event) =>
          navigateListKeyboard(event, menuRef.current, {
            selector: 'button[role="menuitem"]:not(:disabled)',
            stopArrowPropagation: true,
            onClose: closeMenu,
          })
        }
      >
        <Menu.Item key="copy" role="none" className={rowCls}>
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              keepOpenRef.current = true;
              void copy(() => copyToClipboard(session.id, onCopy));
            }}
          >
            <CopyFeedbackPopover
              label={labels.copySessionId}
              feedback={copyFeedback}
              disabled={status === 'idle'}
            >
              <span className="ov-viking-bot__history-copy-icon">
                <Icon width={14} height={14} aria-hidden="true" />
              </span>
            </CopyFeedbackPopover>
            {labels.copySessionId}
          </button>
        </Menu.Item>
        {canRename ? (
          <Menu.Item key="rename" role="none" className={rowCls}>
            <button
              type="button"
              role="menuitem"
              className={itemCls}
              onClick={() => {
                setOpen(false);
                onAction({ kind: 'rename', session });
              }}
            >
              <PencilIcon width={14} height={14} aria-hidden="true" />
              {labels.renameSessionAction}
            </button>
          </Menu.Item>
        ) : null}
        {sessions.onRemove ? (
          <Menu.Item
            key="remove"
            role="none"
            className={`${rowCls} ov-viking-bot__history-delete`}
          >
            <button
              type="button"
              role="menuitem"
              className={`${itemCls} ov-viking-bot__history-delete`}
              onClick={() => {
                setOpen(false);
                onAction({ kind: 'remove', session });
              }}
            >
              <DeleteIcon width={14} height={14} aria-hidden="true" />
              {labels.removeSessionAction}
            </button>
          </Menu.Item>
        ) : null}
      </Menu>
    </div>
  ) : (
    <div />
  );
  return (
    <Dropdown
      trigger="click"
      position="br"
      unmountOnExit
      popupVisible={open}
      onVisibleChange={(next) => {
        if (!next && keepOpenRef.current) {
          keepOpenRef.current = false;
          return;
        }
        setOpen(next);
      }}
      getPopupContainer={(node) =>
        node.closest<HTMLElement>('.ov-viking-bot__history-popover') ??
        node.parentElement ??
        document.body
      }
      droplist={droplist}
      triggerProps={{
        escToClose: true,
        className: 'ov-viking-bot__history-action-menu',
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        role="menuitem"
        className="ov-viking-bot__history-action"
        aria-label={`${labels.sessionActions} · ${session.title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && open) {
            event.preventDefault();
            event.stopPropagation();
            const first = menuRef.current?.querySelector<HTMLButtonElement>(
              'button[role="menuitem"]:not(:disabled)',
            );
            if (first) first.focus();
            else focusFirstRef.current = true;
          }
        }}
      >
        <MoreIcon aria-hidden="true" />
      </button>
    </Dropdown>
  );
}
