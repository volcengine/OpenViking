import { Button, Tooltip } from '@arco-design/web-react';

import { IllustratedEmpty } from '../../shared/empty-state/illustrated-empty.js';

import type { Locale } from '../../shared/locale.js';
import { useId, useRef, useState } from 'react';
import { Popover } from '../../shared/primitives/popover/popover.js';
import type { ConsoleHistoryEntry } from './types.js';
import { ConsoleIcon } from '../../icons/console-icons.js';

import type { consoleLabels } from './labels.js';

function historyTime(entry: ConsoleHistoryEntry, locale: Locale) {
  const date = new Date(entry.createdAtMs);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export function ConsoleHistory({
  history,
  isExecuting,
  locale,
  labels,
  onRecall,
}: {
  history: readonly ConsoleHistoryEntry[];
  isExecuting: boolean;
  locale: Locale;
  labels: ReturnType<typeof consoleLabels>;
  onRecall: (command: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const anchor = useRef<HTMLDivElement>(null);
  return (
    <div className="ov-console__history" ref={anchor}>
      <Popover
        trigger="click"
        placement="bottom"
        alignment="end"
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchor}
        role="presentation"
        className="ov-console__history-popover"
        content={
          <div
            id={id}
            role="dialog"
            aria-label={labels.history}
            className="ov-console__history-content"
          >
            {history.length ? (
              <ul>
                {[...history].reverse().map((entry) => (
                  <li key={entry.id}>
                    <button
                      type="button"
                      disabled={isExecuting}
                      onClick={() => {
                        setOpen(false);
                        onRecall(entry.command);
                      }}
                    >
                      <span className="ov-console__history-command">
                        {entry.command}
                      </span>
                      <span className="ov-console__history-time">
                        {historyTime(entry, locale)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <IllustratedEmpty
                size="compact"
                illustration="tray"
                title={labels.emptyHistory}
                className="ov-console__history-empty"
              />
            )}
          </div>
        }
      >
        <span>
          <Tooltip
            trigger={['hover', 'focus']}
            escToClose
            content={open ? null : labels.history}
          >
            <Button
              size="small"
              type="text"
              iconOnly
              className="ov-console__action"
              aria-label={labels.history}
              aria-haspopup="dialog"
              aria-controls={open ? id : undefined}
              aria-expanded={open}
              data-open={open || undefined}
            >
              <ConsoleIcon name="history" />
            </Button>
          </Tooltip>
        </span>
      </Popover>
    </div>
  );
}
