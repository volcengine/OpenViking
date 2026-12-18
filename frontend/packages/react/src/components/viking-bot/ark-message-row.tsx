import { Tooltip } from '../../shared/primitives/tooltip/index.js';
import { Button } from '@arco-design/web-react';

import { Bubble } from '@openviking/agentic-ui/bubble';
import { ErrorCard } from '@openviking/agentic-ui/error-card';
import { readErrorDiagnostics } from '../../shared/feedback/copy-error.js';

import { MessageBody } from './ark-message-body.js';
import { messageText } from './message-groups.js';
import { MessageFooter } from './message-footer.js';
import { UserMessageGroup } from './user-message-group.js';
import type { VikingBotMessage, VikingBotStreamingState } from './model.js';
import type { VikingBotMessageListProps } from './types.js';

type Labels = NonNullable<VikingBotMessageListProps['labels']>;

/** 消息底部动作区。The footer action area of a message. */
function MessageActions({
  message,
  onMessageAction,
}: {
  message: VikingBotMessage;
  onMessageAction?: (messageId: string, actionKey: string) => void;
}) {
  // 合并后的消息可能带着多条原始动作，逐条渲染并回传各自的 messageId。
  const actions =
    message.actions ??
    (message.action ? [{ messageId: message.id, action: message.action }] : []);
  if (!onMessageAction || actions.length === 0) return null;
  return (
    <div className="ov-viking-bot__message-actions">
      {actions.map(({ messageId, action }) => {
        const button = (
          <Button
            size="small"
            type="default"
            key={`${messageId}:${action.key}`}
            htmlType="button"
            className={`ov-viking-bot__message-action ov-inline-button${action.status === 'success' ? ' ov-viking-bot__message-action--success' : ''}${action.appearance === 'pill' ? ' ov-viking-bot__message-action--pill' : ''}`}
            aria-label={
              action.disabledReason
                ? [
                    typeof action.label === 'string'
                      ? action.label
                      : action.key,
                    action.disabledReason,
                  ].join(' · ')
                : undefined
            }
            icon={action.icon}
            loading={action.loading}
            aria-disabled={action.disabledReason ? true : undefined}
            disabled={
              action.status === 'pending' || action.status === 'success'
            }
            onClick={() => {
              if (!action.disabledReason && !action.loading)
                onMessageAction(messageId, action.key);
            }}
          >
            {action.label ?? action.key}
          </Button>
        );
        return action.disabledReason ? (
          <Tooltip
            key={`${messageId}:${action.key}`}
            content={action.disabledReason}
          >
            <span role="group" aria-label={action.disabledReason}>
              {button}
            </span>
          </Tooltip>
        ) : (
          button
        );
      })}
    </div>
  );
}

/** 单条消息。One message. */
export function VikingBotMessageRow({
  message,
  labels,
  onOpenUri,
  onCopy,
  onMessageAction,
  renderItem,
  showTime,
  debugText,
  debugSource,
  locale,
}: {
  message: VikingBotMessage;
  labels: Labels;
  onOpenUri?: (uri: string) => void;
  onCopy?: (text: string) => void | Promise<void>;
  onMessageAction?: (messageId: string, actionKey: string) => void;
  renderItem?: (message: VikingBotMessage) => React.ReactNode;
  showTime?: boolean;
  debugText?: () => string;
  debugSource?: string;
  locale?: string;
}) {
  if (renderItem) {
    return <div className="ov-viking-bot__message">{renderItem(message)}</div>;
  }

  if (message.role === 'system') {
    const content = messageText(message);
    const { requestId } = readErrorDiagnostics(message.clientError, content);
    return (
      <ErrorCard
        className={
          message.tone === 'error'
            ? 'ov-viking-bot__notice ov-viking-bot__notice--error'
            : 'ov-viking-bot__notice'
        }
        content={content}
        requestId={requestId}
      />
    );
  }

  const body = (
    <MessageBody message={message} labels={labels} onOpenUri={onOpenUri} />
  );
  const footer = (
    <MessageFooter
      message={message}
      debugText={debugText}
      debugSource={debugSource}
      showTime={showTime || message.role === 'user'}
      labels={labels}
      locale={locale}
      onCopy={onCopy}
    />
  );
  return (
    <article
      className={`ov-viking-bot__message ov-viking-bot__message--${message.role}${message.answerSummary ? ' ov-viking-bot__message--answers' : ''}`}
    >
      {message.role === 'user' ? (
        <UserMessageGroup
          message={message}
          labels={labels}
          onOpenUri={onOpenUri}
          footer={footer}
        />
      ) : message.streaming && message.parts.length === 0 ? (
        <Bubble loading placement="start" variant="text" />
      ) : (
        <>
          {body}
          {footer}
        </>
      )}
      <MessageActions message={message} onMessageAction={onMessageAction} />
    </article>
  );
}

/** 助手仍在生成时的单元。The in-flight assistant unit. */
export function VikingBotStreamingRow({
  streaming,
  labels,
  onOpenUri,
}: {
  streaming: VikingBotStreamingState;
  labels: Labels;
  onOpenUri?: (uri: string) => void;
}) {
  if (streaming.parts.length === 0) {
    return (
      <Bubble
        className="ov-viking-bot__message ov-viking-bot__message--assistant"
        placement="start"
        variant="text"
        loading
      />
    );
  }
  return (
    <VikingBotMessageRow
      message={{
        id: '__streaming__',
        role: 'assistant',
        parts: streaming.parts,
        streaming: true,
      }}
      labels={labels}
      onOpenUri={onOpenUri}
    />
  );
}
