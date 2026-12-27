import { Button, Tooltip } from '@arco-design/web-react';

import type { Locale } from '../../shared/locale.js';
import { useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { ConsoleIcon } from '../../icons/console-icons.js';

import { ConsoleHistory } from './console-history.js';
import type { ConsoleHistoryEntry, ConsoleMode } from './types.js';
import type { consoleLabels } from './labels.js';
import { useConsoleFocusRecovery } from './use-console-focus-recovery.js';

export function ConsoleToolbar({
  mode,
  modes,
  panelId,
  commandPanelRef,
  commandInputRef,
  locale,
  labels,
  history,
  isExecuting,
  onModeChange,
  onClear,
  onRecall,
  children,
  conversationActions,
}: {
  mode: ConsoleMode;
  modes: readonly ConsoleMode[];
  panelId: string;
  commandPanelRef: RefObject<HTMLDivElement | null>;
  commandInputRef: RefObject<HTMLTextAreaElement | null>;
  locale: Locale;
  labels: ReturnType<typeof consoleLabels>;
  history: readonly ConsoleHistoryEntry[];
  isExecuting: boolean;
  onModeChange: (_mode: ConsoleMode) => void;
  onClear: () => void;
  onRecall: (_command: string) => void;
  children?: ReactNode;
  conversationActions?: ReactNode;
}) {
  const [sessionVersion, setSessionVersion] = useState(0);
  const modeControlsRef = useConsoleFocusRecovery(
    commandPanelRef,
    commandInputRef,
  );
  return (
    <div className="ov-console__toolbar">
      {modes.length > 1 ? (
        <div
          ref={modeControlsRef}
          className="ov-console__modes"
          role="group"
          aria-label={labels.mode}
        >
          {modes.map((value) => (
            <Tooltip
              key={value}
              trigger={['hover', 'focus']}
              content={labels[value]}
              escToClose
            >
              <button
                className="ov-console__mode"
                type="button"

                aria-label={labels[value]}

                aria-pressed={mode === value}
                aria-controls={`${panelId}-${value}`}
                onClick={() => onModeChange(value)}
              >
                <ConsoleIcon name={value} />
                <span
                  className="ov-console__mode-label"
                  aria-hidden={mode !== value}
                >
                  <span>{labels[value]}</span>
                </span>
              </button>
            </Tooltip>
          ))}
        </div>
      ) : null}
      {children ? (
        <div className="ov-console__toolbar-slot">{children}</div>
      ) : null}
      {mode === 'command' ? (
        <div className="ov-console__actions">
          <ConsoleHistory
            key={sessionVersion}
            history={history}
            isExecuting={isExecuting}
            locale={locale}
            labels={labels}
            onRecall={onRecall}
          />
          <Tooltip
            trigger={['hover', 'focus']}
            escToClose
            content={labels.clear}
          >
            <Button
              size="small"
              type="text"
              iconOnly
              className="ov-console__action"
              htmlType="button"
              aria-label={labels.clear}
              onClick={() => {
                setSessionVersion((version) => version + 1);
                onClear();
              }}
            >
              <ConsoleIcon name="newSession" />
            </Button>
          </Tooltip>
        </div>
      ) : (
        conversationActions
      )}
    </div>
  );
}
