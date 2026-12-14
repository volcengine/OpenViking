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

/**
 * 只传 messages 可阅读。加 onSend 后本地管理草稿，消息和请求由宿主更新。切换会话时更新 listKey。
 * Read messages or add onSend for a local draft. Pass draft and onDraftChange for controlled editing.
 *
 * @example
 * ```tsx
 * import { useState } from 'react'
 * import { VikingBot, type VikingBotMessage } from '@openviking/react/components/viking-bot'
 * import '@openviking/react/components/viking-bot/style.css'
 *
 * function Demo() {
 *   const [messages, setMessages] = useState<VikingBotMessage[]>([])
 *   return <VikingBot messages={messages} onSend={({ text }) => {
 *     setMessages(list => [...list, {
 *       id: String(list.length), role: 'user', parts: [{ type: 'text', text }]
 *     }])
 *   }} />
 * }
 * ```
 */
export const VikingBot = withMonitoring(VikingBotView, 'VikingBot');
