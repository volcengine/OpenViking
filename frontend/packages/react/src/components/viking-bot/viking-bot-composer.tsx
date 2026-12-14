import { UnavailableReason } from './unavailable-reason.js';
import { composerEditorProps } from './composer-editor-props.js';
import { changeComposerContent } from './change-composer-content.js';
import { useComposerFileLimit } from './use-composer-file-limit.js';
import { submitComposerDraft } from './submit-composer-draft.js';
import { useComposerShellHeight } from './use-composer-shell-height.js';
import { Sender } from '@openviking/agentic-ui/sender';
import type { SenderInstance } from '@openviking/agentic-ui/sender';
import { forwardRef, useCallback, useRef } from 'react';

import { resolveVikingBotLabels } from './labels.js';
import { VikingBotSubmitActions } from './composer-controls.js';
import { composerEvents } from './composer-events.js';
import { ComposerHeader } from './composer-header.js';
import {
  attachmentSendTip,
  attachmentsAreReady,
} from './composer-attachments.js';
import { ComposerReferenceContext } from './composer-references.js';
import { ComposerFooter } from './composer-footer.js';
import { QuickInputs } from './quick-inputs.js';
import { useQuickInput } from './use-quick-input.js';
import {
  toRichText,
  useComposerHandle,
  useSyncComposerValue,
  writeComposerText,
} from './composer-text.js';
import type { VikingBotComposerProps, VikingBotComposerRef } from './types.js';

/**
 * 输入区。发送与停止都由宿主决定，组件只上报意图。
 * The composer. The host owns sending and stopping; the component reports intent.
 */
export const VikingBotComposerView = forwardRef<
  VikingBotComposerRef,
  VikingBotComposerProps & { value: string }
>(function VikingBotComposerView(
  {
    value,
    className,
    attachments = [],
    disabled,
    disabledReason,
    sending,
    canSendWhileStreaming = false,
    submitting,
    variant = 'default',
    accept,
    maxAttachments = 10,
    actions,
    quickInputs,
    onQuickInputSelect,
    slots,
    references,
    onChange: onValueChange,
    onAddFiles,
    onRemoveAttachment,
    onOpenUri,
    onSend,
    onCancel,
    labels: overrides,
  },
  ref,
) {
  const labels = resolveVikingBotLabels(overrides);
  const senderRef = useRef<SenderInstance>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const writing = useRef(false);

  useComposerShellHeight(shellRef);
  const locked = Boolean(
    disabled ||
    !onValueChange ||
    submitting ||
    (sending && !canSendWhileStreaming),
  );
  const canSubmit =
    Boolean(value.trim() || attachments.length || references?.value.length) &&
    attachmentsAreReady(attachments);
  const remaining = Math.max(0, maxAttachments - attachments.length);

  const setText = useCallback(
    (text: string) => {
      writeComposerText(senderRef.current, text, writing);
      onValueChange?.(text);
    },
    [onValueChange],
  );
  const shortcuts = useQuickInput(value, setText, onQuickInputSelect);

  useSyncComposerValue(senderRef, value, writing);

  const reportFiles = useComposerFileLimit(locked, onAddFiles, remaining);
  useComposerHandle(ref, senderRef, value, setText, reportFiles, remaining);

  const submit = () =>
    submitComposerDraft({
      onSend,
      locked,
      canSubmit,
      value,
      senderRef,
      attachments,
      references,
    });

  return (
    <div
      className={[
        'ov-viking-bot__composer',
        `ov-viking-bot__composer--${variant}`,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      {...composerEvents(
        Boolean(onAddFiles),
        !locked && remaining > 0,
        reportFiles,
        senderRef,
      )}
    >
      <UnavailableReason
        reason={disabled ? disabledReason : undefined}
        className="ov-viking-bot__composer-hint"
      />
      <QuickInputs
        items={quickInputs}
        renderQuickInputTooltip={slots?.quickInputTooltip}
        disabled={locked}
        onSelect={(item) => {
          shortcuts.select(item);
          senderRef.current?.getEditor()?.commands.focus('end');
        }}
      />
      <ComposerReferenceContext.Provider
        value={{ config: references, disabled: locked, labels }}
      >
        <div ref={shellRef} className="ov-viking-bot__sender-shell">
          <Sender
            ref={senderRef}
            className="ov-viking-bot__sender"
            defaultContent={toRichText(value)}
            sending={sending && !canSendWhileStreaming}
            sendDisabled={
              (!sending || canSendWhileStreaming) &&
              (locked || !canSubmit || !onSend)
            }
            sendTip={attachmentSendTip(attachments, labels)}
            onContentChange={(content) =>
              changeComposerContent(
                content,
                writing,
                senderRef,
                shortcuts.tracker,
                onValueChange,
              )
            }
            onSend={submit}
            onStop={onCancel}
            renderHeader={() => (
              <ComposerHeader
                references={references}
                labels={labels}
                onOpenUri={onOpenUri}
                attachments={attachments}
                onRemoveAttachment={onRemoveAttachment}
                disabled={locked}
                referenceRemovalDisabled={disabled}
              />
            )}
            renderSubmit={(props) => (
              <VikingBotSubmitActions
                props={props}
                streaming={sending}
                canSteer={canSendWhileStreaming}
                onCancel={onCancel}
                labels={labels}
              />
            )}
            richTextAreaProps={composerEditorProps(
              references,
              locked,
              labels.placeholder,
              disabled,
            )}
            renderFooter={({ components }) => (
              <ComposerFooter
                references={references}
                senderRef={senderRef}
                labels={labels}
                disabled={locked}
                filesDisabled={Boolean(locked || remaining === 0)}
                attachmentLimit={remaining === 0 ? maxAttachments : undefined}
                accept={accept}
                onFiles={onAddFiles ? reportFiles : undefined}
                actions={actions}
                submit={components.sendBtnComponent}
              />
            )}
          />
        </div>
      </ComposerReferenceContext.Provider>
    </div>
  );
});
