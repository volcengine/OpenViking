import type { SenderInstance } from '@openviking/agentic-ui/sender';
import type { RefObject } from 'react';
import type { VikingBotComposerProps } from './types.js';
import { toPlainText, toRichText } from './composer-text.js';

export function submitComposerDraft({
  onSend,
  locked,
  canSubmit,
  value,
  senderRef,
  attachments,
  references,
}: Pick<VikingBotComposerProps, 'onSend' | 'references'> & {
  value: string;
  locked: boolean;
  canSubmit: boolean;
  senderRef: RefObject<SenderInstance | null>;
  attachments: NonNullable<VikingBotComposerProps['attachments']>;
}) {
  if (!onSend || locked || !canSubmit) return;
  const text = toPlainText(
    senderRef.current?.getValue() ?? toRichText(value),
  ).trim();
  void onSend({
    text,
    attachments,
    ...(references ? { references: references.value } : {}),
  });
}
