import { NotificationScope } from '../../../shared/feedback/notification-scope.js';
import { useRenderErrors } from '../labels.js';
import { ErrorBoundary } from '../../../shared/error-boundary/error-boundary.js';
import { VikingBotInteractionView } from './viking-bot-interaction.js';

import type {
  InteractionViewProps,
  VikingBotInteractionProps,
} from './types.js';

export function ConversationInteraction(props: InteractionViewProps) {
  const { slots, ...contentProps } = props;
  return (
    <ErrorBoundary
      fallback={slots?.errorFallback}
      message={useRenderErrors().interaction}
      resetKeys={[props.requestKey, props.request.kind, props.index]}
    >
      <NotificationScope>
        <VikingBotInteractionView {...contentProps} />
      </NotificationScope>
    </ErrorBoundary>
  );
}

/**
 * 按 request.kind 展示问题。提供 onSubmit 才能提交，异步拒绝时保留当前答案。
 * Narrow the answer by kind. Submission requires onSubmit.
 *
 * @example
 * ```tsx
 * import { VikingBotInteraction } from '@openviking/react/components/viking-bot/interaction'
 * import '@openviking/react/components/viking-bot/interaction/style.css'
 *
 * function Demo() {
 *   return <VikingBotInteraction request={{ kind: 'text', question: 'Name' }} onSubmit={answer => console.log(answer)} />
 * }
 * ```
 */
export function VikingBotInteraction(props: VikingBotInteractionProps) {
  const step = props.request.step;
  return (
    <ConversationInteraction
      {...props}
      index={step?.index}
      total={step?.total}
      onPrevious={step?.onPrevious}
    />
  );
}
