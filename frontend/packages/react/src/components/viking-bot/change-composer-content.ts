import type { RefObject } from 'react';
import type {
  RichTextValue,
  SenderInstance,
} from '@openviking/agentic-ui/sender';
import type { useQuickInput } from './use-quick-input.js';
import { composerCaret, toPlainText } from './composer-text.js';

export function changeComposerContent(
  content: RichTextValue[],
  writing: RefObject<boolean>,
  senderRef: RefObject<SenderInstance | null>,
  tracker: ReturnType<typeof useQuickInput>['tracker'],
  onValueChange?: (value: string) => void,
) {
  if (!onValueChange || writing.current) return;
  const next = toPlainText(content);
  tracker.edit(next, composerCaret(senderRef.current));
  onValueChange(next);
}
