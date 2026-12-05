import { DropdownItem } from '../../shared/primitives/dropdown/index.js';
import { SessionHistoryMenu } from './session-history-menu.js';
import { SelectOption } from '../../shared/primitives/select/index.js';
import type { Locale } from '../../shared/locale.js';
import type { VikingBotSession, VikingBotSessions } from './capabilities.js';
import type { VikingBotLabels } from './model.js';

export type SessionHistoryAction = {
  kind: 'rename' | 'remove';
  session: VikingBotSession;
};

export function renderSessionHistoryRows({
  sessions,
  labels,
  locale,
  managed,
  onCopy,
  onSelect,
  onAction,
}: {
  sessions: VikingBotSessions;
  labels: Required<VikingBotLabels>;
  locale: Locale;
  managed: boolean;
  onCopy?: (text: string) => void | Promise<void>;
  onSelect: (id: string) => void;
  onAction: (action: SessionHistoryAction) => void;
}) {
  const dateFormat = new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  const numericDateFormat = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const formatTime = (date: Date) => {
    if (locale !== 'zh-CN') return dateFormat.format(date);
    const parts = Object.fromEntries(
      numericDateFormat
        .formatToParts(date)
        .map(({ type, value }) => [type, value]),
    );
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  };
  return (
    <ul role="none">
      {sessions.items.map((session) => {
        const date = new Date(session.updatedAt ?? '');
        const current = sessions.currentId === session.id || undefined;
        const content = (
          <>
            <span title={session.title}>{session.title}</span>
            {Number.isFinite(date.getTime()) ? (
              <time dateTime={session.updatedAt}>{formatTime(date)}</time>
            ) : null}
          </>
        );
        return (
          <li key={session.id} role="none">
            {managed ? (
              <>
                <DropdownItem
                  className="ov-viking-bot__history-option"
                  aria-current={current}
                  onClick={() => onSelect(session.id)}
                >
                  {content}
                </DropdownItem>
                <SessionHistoryMenu
                  session={session}
                  sessions={sessions}
                  labels={labels}
                  locale={locale}
                  onCopy={onCopy}
                  onAction={onAction}
                />
              </>
            ) : (
              <SelectOption
                className="ov-viking-bot__history-option"
                value={session.id}
                label={session.title}
                onClick={() => {
                  if (current) onSelect(session.id);
                }}
                aria-current={current}
              >
                {content}
              </SelectOption>
            )}
          </li>
        );
      })}
    </ul>
  );
}
