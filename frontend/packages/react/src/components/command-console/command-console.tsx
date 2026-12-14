import { useTextDraft } from '../../shared/use-text-draft.js';
import { ErrorNotification } from '../../shared/feedback/error-notification.js';
import { getBuiltInLabels } from '../../shared/feedback/built-in-labels.js';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { useRenderErrors } from './command-console-labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { CommandConsoleContent } from './command-console-content.js';
import type { CommandConsoleProps } from './types.js';

function CommandConsoleView(props: CommandConsoleProps) {
  const { slots, ...contentProps } = props;
  const draft = useTextDraft(props.value, props.onChange, props.onSubmit);
  return (
    <ErrorBoundary
      monitoringRegion="record"
      fallback={slots?.errorFallback}
      message={useRenderErrors().console}
      locale={props.locale}
    >
      <CommandConsoleContent
        {...contentProps}
        value={draft.value}
        onChange={draft.onChange}
        onSubmit={draft.onSubmit}
      />
      {draft.failure && (
        <ErrorNotification
          title={getBuiltInLabels().requestFailed}
          error={draft.failure.error}
          identity={draft.failure}
          locale={props.locale}
        />
      )}
    </ErrorBoundary>
  );
}

export const CommandConsole = withMonitoring(
  CommandConsoleView,
  'CommandConsole',
);
