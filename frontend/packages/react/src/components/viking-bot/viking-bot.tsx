import { useLocalDraft } from './use-local-draft.js';
import { ErrorNotification } from '../../shared/feedback/error-notification.js';
import { getBuiltInLabels } from '../../shared/feedback/built-in-labels.js';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { useRenderErrors } from './labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { VikingBotContent } from './viking-bot-content.js';
import type { VikingBotProps } from './types.js';

function VikingBotView(props: VikingBotProps) {
  const { slots } = props;
  const { content, failure } = useLocalDraft(props);
  return (
    <ErrorBoundary
      fallback={slots?.errorFallback}
      message={useRenderErrors().bot}
      locale={props.locale}
      resetKeys={[props.listKey]}
    >
      <VikingBotContent {...content} />
      {failure && (
        <ErrorNotification
          title={getBuiltInLabels().requestFailed}
          error={failure.error}
          identity={failure}
          locale={props.locale}
        />
      )}
    </ErrorBoundary>
  );
}

export const VikingBot = withMonitoring(VikingBotView, 'VikingBot');
