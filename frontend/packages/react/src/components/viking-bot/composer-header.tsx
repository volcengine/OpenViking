import { ComposerAttachments } from './composer-attachments.js';
import { ReferenceTags } from './composer-reference-tags.js';
import type { VikingBotComposerProps } from './types.js';
import type { VikingBotLabels } from './model.js';

export function ComposerHeader({
  attachments = [],
  references,
  onRemoveAttachment,
  onOpenUri,
  labels,
  disabled,
  referenceRemovalDisabled,
}: Pick<
  VikingBotComposerProps,
  'attachments' | 'references' | 'onRemoveAttachment' | 'onOpenUri' | 'disabled'
> & {
  labels: Required<VikingBotLabels>;
  referenceRemovalDisabled?: boolean;
}) {
  return (
    <>
      <ReferenceTags
        config={references}
        labels={labels}
        onOpenUri={onOpenUri}
        disabled={referenceRemovalDisabled}
      />
      <ComposerAttachments
        items={attachments}
        onRemove={onRemoveAttachment}
        labels={labels}
        disabled={disabled}
      />
    </>
  );
}
