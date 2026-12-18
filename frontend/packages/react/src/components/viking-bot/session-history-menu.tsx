import {
  Dropdown,
  DropdownItem,
} from '../../shared/primitives/dropdown/index.js';
import { useMemo } from 'react';
import PencilIcon from '../../../../icons/svg/file-preview/edit.svg?react';
import DeleteIcon from '../../../../icons/svg/file-preview/delete.svg?react';
import MoreIcon from '../../../../icons/svg/file-preview/more.svg?react';

import { CheckIcon, CopyIcon } from '../../icons/index.js';
import { CopyFeedbackPopover } from '../../shared/path-copy-button/copy-feedback-popover.js';
import { useCopyFeedback } from '../../shared/path-copy-button/use-copy-feedback.js';
import { copyToClipboard } from '../../shared/copy-to-clipboard.js';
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
  const source = useMemo(
    () => ({ id: session.id, scope: sessions.scopeKey, onCopy }),
    [session.id, sessions.scopeKey, onCopy],
  );
  const { copy, status } = useCopyFeedback(source);
  const copied = status === 'copied';
  const Icon = copied ? CheckIcon : CopyIcon;
  const canRename = sessions.onRename && session.canRename !== false;
  return (
    <Dropdown
      className="ov-viking-bot__history-action-menu"
      trigger={
        <DropdownItem
          closeOnClick={false}
          className="ov-viking-bot__history-action"
          aria-label={`${labels.sessionActions} · ${session.title}`}
        >
          <MoreIcon aria-hidden="true" />
        </DropdownItem>
      }
    >
      <DropdownItem
        closeOnClick={false}
        onClick={() =>
          void copy(async () => {
            if (!onCopy) return copyToClipboard(session.id);
            await onCopy(session.id);
            return true;
          })
        }
      >
        <CopyFeedbackPopover
          label={labels.copySessionId}
          feedback={
            copied
              ? labels.sessionIdCopied
              : status === 'failed'
                ? locale === 'zh-CN'
                  ? '复制失败，请重试'
                  : 'Could not copy. Try again.'
                : undefined
          }
          disabled={status === 'idle'}
        >
          <span className="ov-viking-bot__history-copy-icon">
            <Icon width={14} height={14} aria-hidden="true" />
          </span>
        </CopyFeedbackPopover>
        {labels.copySessionId}
      </DropdownItem>
      {canRename ? (
        <DropdownItem onClick={() => onAction({ kind: 'rename', session })}>
          <PencilIcon width={14} height={14} aria-hidden="true" />
          {labels.renameSessionAction}
        </DropdownItem>
      ) : null}
      {sessions.onRemove ? (
        <DropdownItem
          className="ov-viking-bot__history-delete"
          onClick={() => onAction({ kind: 'remove', session })}
        >
          <DeleteIcon width={14} height={14} aria-hidden="true" />
          {labels.removeSessionAction}
        </DropdownItem>
      ) : null}
    </Dropdown>
  );
}
