import type { SenderProps } from '@openviking/agentic-ui/sender';
import { composerMention } from './composer-references.js';
import type { ComposerViewProps } from './types.js';

export function composerEditorProps(
  references: ComposerViewProps['references'],
  locked: boolean,
  placeholder: string,
  disabled: boolean | undefined,
): SenderProps['richTextAreaProps'] {
  return {
    mentionConfig: composerMention(references, locked),
    placeholder,
    disabled,
    minRows: 1,
    maxRows: 6,
    lineHeight: 22,
    style: { minHeight: 44 },
  };
}
