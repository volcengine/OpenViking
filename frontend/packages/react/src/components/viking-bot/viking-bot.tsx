import { useLocalDraft } from './use-local-draft.js';
import { ErrorNotification } from '../../shared/feedback/error-notification.js';
import { getBuiltInLabels } from '../../shared/feedback/built-in-labels.js';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { useRenderErrors } from './labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { VikingBotContent } from './viking-bot-content.js';
import type { VikingBotProps, ConversationViewProps } from './types.js';

function VikingBotView({
  draftOwner,
  ...props
}: ConversationViewProps & { draftOwner?: object }) {
  const { slots } = props;
  const { content, failure, revision } = useLocalDraft(props, draftOwner);
  return (
    <ErrorBoundary
      fallback={slots?.errorFallback}
      message={useRenderErrors().bot}
      resetKeys={[props.listKey]}
    >
      <VikingBotContent {...content} revision={revision} />
      {failure && (
        <ErrorNotification
          title={getBuiltInLabels().requestFailed}
          error={failure.error}
          identity={failure}
        />
      )}
    </ErrorBoundary>
  );
}

export const ConversationBot = withMonitoring(VikingBotView, 'VikingBot');

/**
 * 只传 messages 可阅读。加 onSend 后本地管理草稿，消息和请求由宿主更新。切换会话时更新 React key。
 * Read messages or add onSend for a local draft. For a controlled editor, render VikingBotComposer in slots.composer.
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
export function VikingBot({
  ref,
  messages,
  streaming,
  sessions,
  labels,
  slots,
  onOpenUri,
  onCopy,
  onMessageAction,
  onSend,
  interaction,
  ...attributes
}: VikingBotProps) {
  const root = Object.fromEntries(
    Object.entries(attributes).filter(
      ([key]) =>
        key.startsWith('aria-') ||
        key.startsWith('data-') ||
        [
          'className',
          'style',
          'id',
          'role',
          'lang',
          'tabIndex',
          'dir',
          'hidden',
          'onFocus',
          'onBlur',
          'onKeyDown',
          'onKeyDownCapture',
        ].includes(key),
    ),
  );

  return (
    <ConversationBot
      {...root}
      messages={messages}
      sessions={sessions}
      streaming={streaming}
      labels={labels}
      slots={slots}
      onOpenUri={onOpenUri}
      onCopy={onCopy}
      onMessageAction={onMessageAction}
      onSend={onSend}
      interaction={
        interaction && { ...interaction, ...interaction.request.step }
      }
      composerRef={ref}
      sending={Boolean(streaming)}
      onCancel={streaming?.onCancel}
    />
  );
}
