import type { ReactNode, RefObject } from 'react';
import type { Locale } from '../../shared/locale.js';
import { CommandConsole } from '../../components/command-console/index.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import {
  consoleCommandGroups,
  consoleQuickCommands,
} from './command-catalog.js';
import type { consoleLabels, useRenderErrors } from './labels.js';
import type { useConsole } from './use-console.js';
import type { ConsoleProps } from './types.js';

export function ConsoleCommandPanel({
  id,
  commandPanel,
  commandInput,
  state,
  renderErrors,
  scopeKey,
  help,
  commandRecords,
  locale,
  quickCommands,
  openCommandUri,
  labels,
}: {
  id: string;
  commandPanel: RefObject<HTMLDivElement | null>;
  commandInput: RefObject<HTMLTextAreaElement | null>;
  state: ReturnType<typeof useConsole>;
  renderErrors: ReturnType<typeof useRenderErrors>;
  scopeKey?: ConsoleProps['scopeKey'];
  help?: ReactNode;
  commandRecords: ReturnType<typeof useConsole>['records'];
  locale: Locale;
  quickCommands?: ConsoleProps['quickCommands'];
  openCommandUri?: ConsoleProps['onOpenUri'];
  labels: ReturnType<typeof consoleLabels>;
}) {
  return (
    <div
      id={`${id}-command`}
      ref={commandPanel}
      className="ov-console__panel"
      tabIndex={-1}
      hidden={state.mode !== 'command'}
    >
      <ErrorBoundary
        monitoringRegion="commands"
        message={renderErrors.command}
        resetKeys={[scopeKey]}
      >
        {help}
        <CommandConsole
          inputRef={commandInput}
          records={commandRecords}
          history={state.history}
          value={state.command}
          commands={state.commands}
          commandGroups={consoleCommandGroups(locale)}
          locale={locale}
          busy={state.isExecuting}
          quickCommands={quickCommands ?? consoleQuickCommands(locale)}
          onValueChange={state.setCommand}
          onSubmit={(next) => void state.execute(next)}
          onOpenUri={openCommandUri}
          labels={labels.commandConsole}
        />
      </ErrorBoundary>
    </div>
  );
}
