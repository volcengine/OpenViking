import type { Locale } from '../../shared/locale.js';
import type { ReactNode, RefObject } from 'react';
import type { SenderInstance } from '@openviking/agentic-ui/sender';
import type { VikingBotLabels } from './model.js';
import type { VikingBotReferences } from './capabilities.js';
import { ComposerFileButton } from './composer-attachments.js';
import { ReferenceButton } from './composer-references.js';

export function ComposerFooter({
  locale,
  references,
  senderRef,
  labels,
  disabled,
  filesDisabled,
  attachmentLimit,
  accept,
  onFiles,
  actions,
  submit,
}: {
  senderRef: RefObject<SenderInstance | null>;
  locale: Locale;
  labels: Required<VikingBotLabels>;
  references?: VikingBotReferences;
  disabled?: boolean;
  filesDisabled?: boolean;
  attachmentLimit?: number;
  accept?: string;
  onFiles?: (files: readonly File[]) => void;
  actions?: ReactNode;
  submit: ReactNode;
}) {
  return (
    <div className="ov-viking-bot__composer-actions">
      <div className="ov-viking-bot__composer-tools">
        {onFiles ? (
          <ComposerFileButton
            label={labels.attach}
            tip={
              attachmentLimit === undefined
                ? undefined
                : labels.attachmentLimit(attachmentLimit)
            }
            accept={accept}
            disabled={filesDisabled}
            onFiles={onFiles}
          />
        ) : null}
        {references ? (
          <ReferenceButton
            locale={locale}
            config={references}
            labels={labels}
            senderRef={senderRef}
            disabled={disabled}
          />
        ) : null}
        {actions}
      </div>
      {submit}
    </div>
  );
}
