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

/**
 * 传 records 和 onSubmit 即可输入命令。宿主执行并更新记录。异步提交返回 Promise，失败保留本地文本。
 * Omit value to manage text locally. A supplied value is read-only without onChange.
 *
 * @example
 * ```tsx
 * import { CommandConsole } from '@openviking/react/components/command-console'
 * import '@openviking/react/components/command-console/style.css'
 *
 * function Demo() {
 *   return <CommandConsole records={[]} onSubmit={command => console.log(command)} />
 * }
 * ```
 */
export const CommandConsole = withMonitoring(
  CommandConsoleView,
  'CommandConsole',
);
