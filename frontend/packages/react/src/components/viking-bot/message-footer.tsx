import { CopyAction, copyToClipboard } from './copy-action.js';
import { messageText } from './message-groups.js';
import { CopyFeedbackPopover } from '../../shared/path-copy-button/copy-feedback-popover.js';
import { useCopyFeedback } from '../../shared/path-copy-button/use-copy-feedback.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import { getBuiltInLabels as getFeedbackLabels } from '../../shared/feedback/built-in-labels.js';
import type { VikingBotLabels, VikingBotMessage } from './model.js';

/**
 * 消息日期。传入 `debugText` 时双击复制排查信息，与控制台 VikingBot 一致。
 * 这是内部排查入口：日期是纯文本，不提示、不改变外观，也不进入 Tab 顺序；
 * 只有复制之后才显示结果反馈。
 */
function MessageTime({
  message,
  time,
  debugText,
  debugSource,
  labels,
  onCopy,
}: {
  message: VikingBotMessage;
  time: string;
  debugText: () => string;
  debugSource?: string;
  labels: VikingBotLabels;
  onCopy?: (text: string) => void | Promise<void>;
}) {
  useI18nRevision();
  const { status, copy } = useCopyFeedback(debugSource ?? message.id);
  const copied = status === 'copied';
  const feedback =
    status === 'idle'
      ? undefined
      : copied
        ? labels.debugCopied
        : (labels.debugCopyFailed ?? getFeedbackLabels().copyFailed);
  const date = (
    <time
      dateTime={message.createdAt}
      onDoubleClick={() =>
        void copy(() => copyToClipboard(debugText(), onCopy))
      }
    >
      {time}
    </time>
  );
  // 常驻包裹以保持 Popover 和 <time> 挂载稳定；无反馈时禁用浮层，不响应 hover 提示。
  return (
    <CopyFeedbackPopover
      label={labels.debugCopied ?? ''}
      feedback={feedback}
      disabled={!feedback}
    >
      {date}
    </CopyFeedbackPopover>
  );
}

export function MessageFooter({
  message,
  showTime,
  debugText,
  debugSource,
  labels,
  locale,
  onCopy,
}: {
  message: VikingBotMessage;
  showTime?: boolean;
  debugText?: () => string;
  debugSource?: string;
  labels: VikingBotLabels;
  locale?: string;
  onCopy?: (text: string) => void | Promise<void>;
}) {
  const text = messageText(message);
  const date = message.createdAt ? new Date(message.createdAt) : undefined;
  const time =
    showTime && date && !Number.isNaN(date.getTime())
      ? date.toLocaleString(locale, {
          day: '2-digit',
          hour: '2-digit',
          hour12: false,
          minute: '2-digit',
          month: '2-digit',
          year: 'numeric',
        })
      : '';
  const canCopy = Boolean(text && (message.role === 'user' || onCopy));
  if (!time && !canCopy) return null;
  return (
    <div className="ov-viking-bot__message-footer" aria-live="off">
      {time ? (
        debugText ? (
          <MessageTime
            message={message}
            time={time}
            debugText={debugText}
            debugSource={debugSource}
            labels={labels}
            onCopy={onCopy}
          />
        ) : (
          <time dateTime={message.createdAt}>{time}</time>
        )
      ) : null}
      {canCopy ? (
        <CopyAction
          className="ov-viking-bot__copy"
          text={text}
          labels={{
            ...labels,
            copy: labels.copyMessage ?? labels.copy,
            copied: labels.messageCopied ?? labels.copied,
          }}
          onCopy={onCopy}
        />
      ) : null}
    </div>
  );
}
