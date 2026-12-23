import { ViewActivity } from '../../shared/view-activity.js';
import { ConversationComposer } from './lazy-composer.js';
import type { ConversationViewProps, ComposerViewProps } from './types.js';
import type { VikingBotComposerRef } from './types.js';
import type { VikingBotQuickInput } from './capabilities.js';
import type { RefObject } from 'react';

interface VikingBotComposerSlotProps {
  attachments: ConversationViewProps['attachments'];
  references: ConversationViewProps['references'];
  quickInputs?: readonly VikingBotQuickInput[];
  draft: ConversationViewProps['draft'];
  onDraftChange?: ConversationViewProps['onDraftChange'];
  active: boolean;
  interaction: ConversationViewProps['interaction'];
  composer: NonNullable<ConversationViewProps['slots']>['composer'];
  disabledReason?: string;
  sending?: boolean;
  canSendWhileStreaming?: boolean;
  submitting?: boolean;
  isAvailable: boolean;
  accept?: ConversationViewProps['accept'];
  composerActions: NonNullable<
    ConversationViewProps['slots']
  >['composerActions'];
  selectQuickInput: (item: VikingBotQuickInput) => void;
  updateDraft: (draft: string) => void;
  labels: ConversationViewProps['labels'];
  onAddFiles?: ConversationViewProps['onAddFiles'];
  onRemoveAttachment?: ConversationViewProps['onRemoveAttachment'];
  onOpenUri?: ConversationViewProps['onOpenUri'];
  onSend: ComposerViewProps['onSend'];
  onCancel?: ConversationViewProps['onCancel'];
  inputRef: RefObject<VikingBotComposerRef | null>;
}

export function VikingBotComposerSlot({
  active,
  interaction,
  composer,
  draft,
  inputRef,
  disabledReason,
  sending,
  canSendWhileStreaming,
  submitting,
  isAvailable,
  attachments,
  accept,
  references,
  composerActions,
  quickInputs,
  selectQuickInput,
  updateDraft,
  onDraftChange,
  onAddFiles,
  onRemoveAttachment,
  onOpenUri,
  onSend,
  onCancel,
  labels,
}: VikingBotComposerSlotProps) {
  return (
    <div className="ov-viking-bot__composer-slot" hidden={Boolean(interaction)}>
      <ViewActivity active={!interaction}>
        {composer ??
          // 未提供草稿或发送操作时只展示消息。
          (draft !== undefined ? (
            <ConversationComposer
              ref={inputRef}
              value={draft}
              attachments={attachments}
              accept={accept}
              disabled={!isAvailable || !active || Boolean(interaction)}
              disabledReason={disabledReason}
              sending={sending}
              canSendWhileStreaming={canSendWhileStreaming}
              submitting={submitting}
              references={references}
              actions={composerActions}
              quickInputs={quickInputs}
              onQuickInputSelect={selectQuickInput}
              onChange={onDraftChange && updateDraft}
              onAddFiles={onAddFiles}
              onRemoveAttachment={onRemoveAttachment}
              onOpenUri={onOpenUri}
              onSend={onSend}
              onCancel={onCancel}
              labels={labels}
            />
          ) : null)}
      </ViewActivity>
    </div>
  );
}
