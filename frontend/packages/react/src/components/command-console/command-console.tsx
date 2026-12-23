import type { ComponentType, Ref } from 'react';
import { useTextDraft } from '../../shared/use-text-draft.js';
import { ErrorNotification } from '../../shared/feedback/error-notification.js';
import { getBuiltInLabels } from '../../shared/feedback/built-in-labels.js';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { useRenderErrors } from './command-console-labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { CommandConsoleContent } from './command-console-content.js';
import type { CommandConsoleCommandGroup } from './command-catalog.js';
import type { CommandConsoleProps, CommandConsoleRecord } from './types.js';

export type InternalCommandConsoleProps = CommandConsoleProps & {
  history?: readonly Pick<CommandConsoleRecord, 'command'>[];
  commandGroups?: readonly CommandConsoleCommandGroup[];
  inputDisabled?: boolean;
  onCopy?: (text: string) => void;
  inputRef?: Ref<HTMLTextAreaElement>;
};

function CommandConsoleView(props: InternalCommandConsoleProps) {
  const { slots, ...contentProps } = props;
  const draft = useTextDraft(props.value, props.onChange, props.onSubmit);
  return (
    <ErrorBoundary
      monitoringRegion="record"
      fallback={slots?.errorFallback}
      message={useRenderErrors().console}
    >
      <CommandConsoleContent
        {...contentProps}
        slots={slots}
        value={draft.value}
        onChange={draft.onChange}
        onSubmit={draft.onSubmit}
      />
      {draft.failure && (
        <ErrorNotification
          title={getBuiltInLabels().requestFailed}
          error={draft.failure.error}
          identity={draft.failure}
        />
      )}
    </ErrorBoundary>
  );
}

export const InternalCommandConsole: ComponentType<InternalCommandConsoleProps> =
  withMonitoring(CommandConsoleView, 'CommandConsole');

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
export const CommandConsole: ComponentType<CommandConsoleProps> =
  InternalCommandConsole;
