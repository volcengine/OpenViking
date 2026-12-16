import {
  hostConversation,
  conversationOptions,
  conversationAppearance,
} from './host-conversation.js';
import { useLocalDraftValidation } from './use-local-draft-validation.js';
import { renderConversationFeedback } from './conversation-feedback.js';
import { renderConversationHistory } from './conversation-history.js';
import { useLocale } from '../../shared/locale-context.js';
import type { ReactNode, SetStateAction } from 'react';
import { useVikingBotChat } from './chat/use-viking-bot-chat.js';
import { useHitl } from './hitl/use-hitl.js';
import { useAttachmentUpload } from './chat/use-attachment-upload.js';
import { useCompileQuickInputProps } from './compile-quick-inputs.js';
import { useConversationReferences } from './use-conversation-references.js';
import { useReplaceReference } from './references/use-reference-selection.js';
import {
  useConversationSessions,
  useSessionStateNotification,
} from './use-conversation-sessions.js';
import type { ConversationViewProps } from '../../components/viking-bot/types.js';
import type { ConsoleProps } from './types.js';

/** Console owns chat requests and sessions. */
export function useConversation(
  props: ConsoleProps,
  setDraft: (_value: SetStateAction<string>) => void,
  managedDraft = '',
): Partial<ConversationViewProps> & {
  feedback?: ReactNode;
  leaveConversation?: () => void;
} {
  const {
    conversation: provided,
    scopeKey,
    requestOptions,
    modes,
    onOpenUri,
  } = props;
  const conversation = provided;
  const chatOptions = conversationOptions(props);
  const referenceSelection = chatOptions?.referenceSelection;
  const locale = useLocale();
  const validation = useLocalDraftValidation(!chatOptions?.service);
  const enabled =
    (modes === undefined || modes.includes('conversation')) &&
    conversation?.messages === undefined &&
    conversation?.onSend === undefined;
  const options = {
    ...chatOptions,
    enabled,
    scopeKey: chatOptions?.scopeKey ?? scopeKey,
    requestOptions: chatOptions?.requestOptions ?? requestOptions,
  };
  const chat = useVikingBotChat(options);
  const { references, clearReferences, prepareReferenceClear } =
    useConversationReferences({
      enabled,
      requestOptions: options.requestOptions,
      scopeKey: options.scopeKey,
      selection: referenceSelection,
    });
  const hitl = useHitl(chat, enabled, locale, chatOptions?.hitl, {
    requestOptions: {
      ...options.requestOptions,
      signal: chat.signal ?? options.requestOptions?.signal,
    },
    scopeKey: options.scopeKey,
    onOpenUri,
    customChat: Boolean(chatOptions?.service),
  });
  const uploads = useAttachmentUpload(
    enabled ? chatOptions?.service?.attachmentUpload : undefined,
    chat.send,
    chat.signal,
  );
  const {
    submission,
    owner,
    switching,
    memoryCommit,
    debugContext,
    sessionProps,
    hostOnlyProps,
    refreshSessions,
  } = useConversationSessions({
    chat,
    options,
    conversation: provided,
    chatOptions,
    enabled,

    messages: hitl.messages,
    clearUploads: uploads.clear,
    clearReferences,
    setDraft,
  });
  const isSending =
    switching || chat.status === 'streaming' || chat.status === 'loading';
  const busy = isSending || chat.isSubmitting;
  useSessionStateNotification(
    chatOptions?.onSessionStateChange,
    chat.sessionId,
    enabled,
    busy,
  );
  const available = !conversation?.unavailable;
  useReplaceReference(referenceSelection, !!references && available && !busy);
  const quickInputProps = useCompileQuickInputProps({
    conversation,
    enabled,
    managedDraft,
    busy,
    setDraft,
    onUsed: chatOptions?.onQuickInputUsed,
  });
  if (!enabled) {
    return {
      ...hostConversation(provided, managedDraft, setDraft),
      debugContext,
      sessions: hostOnlyProps,
    };
  }
  return {
    ...conversationAppearance(conversation),
    draft: conversation?.draft ?? managedDraft,
    onDraftChange:
      conversation?.draft === undefined
        ? (value) => {
            setDraft(value);
            conversation?.onDraftChange?.(value);
          }
        : conversation.onDraftChange,
    debugContext,
    ...uploads.props,
    ...quickInputProps,
    leaveConversation: chat.leaveConversation,
    references,
    messages: memoryCommit.messages,
    onMessageAction: (id, key) => {
      if (!memoryCommit.onMessageAction(id, key)) {
        conversation?.onMessageAction?.(id, key);
      }
    },
    slots: {
      ...conversation?.slots,
      messageList:
        conversation?.slots?.messageList === undefined
          ? renderConversationHistory(chat, switching)
          : conversation.slots.messageList,
    },
    interaction: hitl.interaction,
    streaming: chat.streaming,
    listKey: `${options.scopeKey ?? ''}:${chat.sessionId ?? 'new'}`,
    sending: isSending,
    canSendWhileStreaming:
      chat.canSteer && chat.status === 'streaming' && Boolean(chat.sessionId),
    submitting: chat.isSubmitting,
    onSend: (draft) => {
      if (!validation.validate(draft)) return;
      const token = ++submission.current;
      const followingUp = chat.status === 'streaming';
      const clearSubmitted = prepareReferenceClear(draft.references ?? []);
      if (!followingUp) {
        if (uploads.props) uploads.removeSent(draft.attachments);
        clearSubmitted();
      }
      setDraft((current) =>
        current.trim() === draft.text.trim() ? '' : current,
      );
      void owner.send(draft).then((success) => {
        if (!owner.active) return;
        if (!success) {
          if (followingUp && token === submission.current) {
            setDraft((current) => (current === '' ? draft.text : current));
          }
          return;
        }
        if (followingUp && uploads.props) uploads.removeSent(draft.attachments);
        if (followingUp) clearSubmitted();
        if (!followingUp) void refreshSessions();
      });
    },
    onCancel:
      chat.canInterrupt && chat.status === 'streaming'
        ? () => {
            void chat.abort();
          }
        : undefined,
    sessions: sessionProps,
    feedback: (
      <>
        {renderConversationFeedback(chat, validation.feedback, {
          scopeKey: options.scopeKey,
        })}
        {memoryCommit.feedback}
      </>
    ),
  };
}
