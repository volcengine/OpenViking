import { useMemo, useState } from 'react';
import type { ComponentProps, RefObject } from 'react';
import { getI18nRevision } from '../../i18n/instance.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { LazyContent } from '../../shared/lazy-content.js';
import type { Locale } from '../../shared/locale.js';
import { useMonitoringBinding } from '../../shared/monitoring/context.js';
import { readData, tagData } from '../../shared/monitoring/data.js';
import {
  consoleCommandGroups,
  consoleQuickCommands,
} from './command-catalog.js';
import { ConsoleSkeleton } from './console-skeleton.js';
import type { consoleLabels } from './labels.js';
import { formatConsoleTaskResult } from './task-records.js';
import type { ConsoleProps } from './types.js';
import type { useConsole } from './use-console.js';

const loadCommandConsole = () =>
  import('../../components/command-console/command-console.js').then(
    ({ CommandConsole }) => ({ default: CommandConsole }),
  );

export function ConsoleCommandPanel({
  id,
  panelRef,
  inputRef,
  visible,
  state,
  locale,
  labels,
  scopeKey,
  quickCommands,
  commandOptions,
  onOpenUri,
  help,
  errorMessage,
}: Pick<
  ConsoleProps,
  'scopeKey' | 'quickCommands' | 'commandOptions' | 'onOpenUri'
> & {
  id: string;
  panelRef: RefObject<HTMLDivElement | null>;
  inputRef: (_node: HTMLTextAreaElement | null) => void;
  visible: boolean;
  state: ReturnType<typeof useConsole>;
  locale: Locale;
  labels: ReturnType<typeof consoleLabels>;
  help?: NonNullable<ConsoleProps['slots']>['commandHelp'];
  errorMessage: ComponentProps<typeof ErrorBoundary>['message'];
}) {
  const active = state.mode === 'command';
  const [visited, setVisited] = useState(active);
  if (active && !visited) setVisited(true);
  const copyRevision = getI18nRevision();
  const commandRecords = useMemo(() => {
    void copyRevision;
    return state.records.map((record) =>
      formatConsoleTaskResult(record, locale),
    );
  }, [state.records, locale, copyRevision]);
  const monitoring = useMonitoringBinding();
  tagData(monitoring, commandRecords, readData(monitoring, [state.records]));

  if (!visible) return null;
  return (
    <div
      id={id}
      ref={panelRef}
      className="ov-console__panel"
      tabIndex={-1}
      hidden={!active}
    >
      {visited ? (
        <ErrorBoundary
          monitoringRegion="commands"
          message={errorMessage}
          resetKeys={[scopeKey]}
        >
          {help}
          <LazyContent
            load={loadCommandConsole}
            fallback={<ConsoleSkeleton aria-label={labels.command} />}
            contentProps={{
              inputRef,
              records: commandRecords,
              history: state.history,
              value: state.command,
              commands: state.commands,
              commandGroups: consoleCommandGroups(locale, commandOptions),
              locale,
              busy: state.isExecuting,
              quickCommands: quickCommands ?? consoleQuickCommands(locale),
              onValueChange: state.setCommand,
              onSubmit: (next) => void state.execute(next),
              onOpenUri,
              labels: labels.commandConsole,
            }}
          />
        </ErrorBoundary>
      ) : null}
    </div>
  );
}
