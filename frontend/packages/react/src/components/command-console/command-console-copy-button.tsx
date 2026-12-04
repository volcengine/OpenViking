import { Button } from '../../shared/primitives/button/button.js';
import { CheckIcon, CopyIcon } from '../../icons/index.js';
import { CopyFeedbackPopover } from '../../shared/path-copy-button/copy-feedback-popover.js';
import { useCopyFeedback } from '../../shared/path-copy-button/use-copy-feedback.js';
import { useLocale } from '../../shared/locale-context.js';
import { copyCommandConsoleText } from './command-console-text.js';

export interface CommandConsoleCopyButtonProps {
  text: string;
  label: string;
  copiedLabel: string;
  onCopy?: (text: string) => void;
  className?: string;
}

export function CommandConsoleCopyButton({
  text,
  label,
  copiedLabel,
  onCopy,
  className,
}: CommandConsoleCopyButtonProps) {
  const locale = useLocale();
  const { status, copy } = useCopyFeedback(text);
  const copied = status === 'copied';
  const failure =
    locale === 'zh-CN' ? '复制失败，请重试' : 'Could not copy. Try again.';
  const Icon = copied ? CheckIcon : CopyIcon;
  return (
    <CopyFeedbackPopover
      label={label}
      feedback={
        copied ? copiedLabel : status === 'failed' ? failure : undefined
      }
    >
      <Button
        size="mini"
        type="text"
        iconOnly
        htmlType="button"
        className={['ov-command-console__copy', className]
          .filter(Boolean)
          .join(' ')}
        aria-label={label}
        onClick={() =>
          void copy(async () => {
            const succeeded = await copyCommandConsoleText(text);
            if (succeeded && onCopy) {
              try {
                onCopy(text);
              } catch {
                // A host notification cannot undo a successful clipboard write.
              }
            }
            return succeeded;
          })
        }
      >
        <Icon aria-hidden="true" focusable="false" />
      </Button>
    </CopyFeedbackPopover>
  );
}
