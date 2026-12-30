import { Button } from '@arco-design/web-react';
import type { ReactNode } from 'react';

import { CopyFeedbackPopover } from '../../shared/path-copy-button/copy-feedback-popover.js';
import { writeTextToClipboard } from '../../shared/clipboard.js';
import { useCopyFeedback } from '../../shared/path-copy-button/use-copy-feedback.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import { getBuiltInLabels } from './built-in-labels.js';
import { getBuiltInLabels as getFeedbackLabels } from '../../shared/feedback/built-in-labels.js';
import { CheckIcon, CopyIcon } from '../../icons/index.js';
import type { VikingBotLabels } from './model.js';

/** 写入剪贴板；异步接口不可用时降级为隐藏输入框。 */
export async function copyToClipboard(
  text: string,
  write?: (text: string) => void | Promise<void>,
) {
  if (write) {
    // A JS adapter can explicitly report false. A synchronous void writer is valid.
    const result: unknown = await write(text);
    return result !== false;
  }
  try {
    await writeTextToClipboard(text);
    return true;
  } catch {
    return false;
  }
}

export function CopyAction({
  text,
  labels,
  className,
  onCopy,
  icon,
  failureLabel,
  source,
}: {
  text: string | (() => string);
  labels: VikingBotLabels;
  className: string;
  onCopy?: (text: string) => void | Promise<void>;
  icon?: (copied: boolean) => ReactNode;
  failureLabel?: string;
  source?: unknown;
}) {
  useI18nRevision();
  const { status, copy } = useCopyFeedback(source ?? text);
  const copied = status === 'copied';
  const failure = failureLabel ?? getFeedbackLabels().copyFailed;
  const label = labels.copy ?? getBuiltInLabels().copy;
  const Icon = copied ? CheckIcon : CopyIcon;
  return (
    <CopyFeedbackPopover
      label={label}
      feedback={
        copied ? labels.copied : status === 'failed' ? failure : undefined
      }
    >
      <Button
        size="mini"
        type="text"
        iconOnly
        htmlType="button"
        className={className}
        aria-label={label}
        data-copied={copied || undefined}
        onClick={() =>
          void copy(async () => {
            const value = typeof text === 'function' ? text() : text;
            return copyToClipboard(value, onCopy);
          })
        }
      >
        {icon ? (
          icon(copied)
        ) : (
          <Icon width={14} height={14} aria-hidden="true" focusable="false" />
        )}
      </Button>
    </CopyFeedbackPopover>
  );
}
