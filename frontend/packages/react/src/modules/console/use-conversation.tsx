import { useLocalDraftValidation } from './use-local-draft-validation.js';
import { renderConversationFeedback } from './conversation-feedback.js';
import { renderConversationHistory } from './conversation-history.js';
import { useLocale } from '../../shared/locale-context.js';
import type { ReactNode, SetStateAction } from 'react';
import { useEffect } from 'react';
import { useVikingBotChat } from './chat/use-viking-bot-chat.js';
import { useHitl } from './hitl/use-hitl.js';
import { useAttachmentUpload } from './chat/use-attachment-upload.js';
import { useCompileQuickInputProps } from './compile-quick-inputs.js';
import { useConversationReferences } from './use-conversation-references.js';
import { useReplaceReference } from './references/use-reference-selection.js';
import { useConversationSessions } from './use-conversation-sessions.js';
import type { VikingBotProps } from '../../components/viking-bot/types.js';
import type { ConsoleProps } from './types.js';

/** Console owns chat requests and sessions. */
export function useConversation(
  props: ConsoleProps,
  setDraft: (_value: SetStateAction<string>) => void,
  managedDraft = '',
): Partial<VikingBotProps> & {
  feedback?: ReactNode;
  leaveConversation?: () => void;
} {
  const {
    conversation,
    chatOptions,
    scopeKey,
    requestOptions,
    locale,
    modes,
    onOpenUri,
  } = props;
  const referenceSelection = chatOptions?.referenceSelection;
  const conversationLocale = useLocale(conversation?.locale ?? locale);
  const feedbackLocale = useLocale(chatOptions?.locale ?? locale);
  const validation = useLocalDraftValidation(
    !chatOptions?.service,
    feedbackLocale,
  );
  const enabled =
    (modes === undefined || modes.includes('conversation')) &&
    conversation?.messages === undefined &&
    conversation?.onSend === undefined;
  const options = {
    ...chatOptions,
    locale: chatOptions?.locale ?? locale,
    enabled,
    scopeKey: chatOptions?.scopeKey ?? scopeKey,
    requestOptions: chatOptions?.requestOptions ?? requestOptions,
  };
  const chat = useVikingBotChat(options);
  const { references, clearReferences, prepareReferenceClear } =
    useConversationReferences({
      enabled: enabled && !conversation?.references,
      requestOptions: options.requestOptions,
      scopeKey: options.scopeKey,
      selection: referenceSelection,
    });
  const hitl = useHitl(
    chat,
    enabled && conversation?.interaction === undefined,
    useLocale(options.locale),
    chatOptions?.hitl,
    {
      requestOptions: {
        ...options.requestOptions,
        signal: chat.signal ?? options.requestOptions?.signal,
      },
      scopeKey: options.scopeKey,
      onOpenUri: conversation?.onOpenUri ?? onOpenUri,
      customChat: Boolean(chatOptions?.service),
    },
  );
  const uploads = useAttachmentUpload(
    enabled &&
      !conversation?.onFilesAdded &&
      conversation?.attachments === undefined
      ? chatOptions?.service?.attachmentUpload
      : undefined,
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
    conversation,
    chatOptions,
    enabled,
    locale: conversationLocale,
    messages: hitl.messages,
    clearUploads: uploads.clear,
    clearReferences,
    setDraft,
  });
  const isSending =
    switching || chat.status === 'streaming' || chat.status === 'loading';
  const busy = isSending || chat.isSubmitting;
  const onSessionStateChange = chatOptions?.onSessionStateChange;
  const sessionId = chat.sessionId;
  // The host can sync an external composer handoff store, including when a reply
  // creates a session or ends asynchronously. Report after commit, without a
  // retained subscription or any pending work to clean up.
  useEffect(() => {
    onSessionStateChange?.({
      id: enabled ? sessionId : undefined,
      isReady: enabled,
      isBusy: enabled && busy,
    });
  }, [busy, enabled, onSessionStateChange, sessionId]);
  const available = conversation?.isAvailable !== false;
  useReplaceReference(referenceSelection, !!references && available && !busy);
  const quickInputProps = useCompileQuickInputProps({
    conversation,
    enabled,
    managedDraft,
    busy,
    setDraft,
    onSelect: chatOptions?.onQuickInputSelect,
  });
  if (!enabled) {
    return { ...conversation, debugContext, sessions: hostOnlyProps };
  }
  return {
    ...conversation,
    debugContext,
    ...uploads.props,
    ...quickInputProps,
    leaveConversation: chat.leaveConversation,
    references: conversation?.references ?? references,
    messages: memoryCommit.messages,
    onMessageAction: (id, key) => {
      if (!memoryCommit.onMessageAction(id, key)) {
        conversation?.onMessageAction?.(id, key);
      }
    },
    messageList:
      conversation?.messageList === undefined
        ? renderConversationHistory(chat, switching)
        : conversation.messageList,
    interaction: conversation?.interaction ?? hitl.interaction,
    streaming: chat.streaming,
    listKey: `${scopeKey ?? ''}:${chat.sessionId ?? 'new'}`,
    isSending,
    canSendWhileStreaming:
      chat.canSteer && chat.status === 'streaming' && Boolean(chat.sessionId),
    isSubmitting: chat.isSubmitting,
    onSend: (draft) => {
      if (!validation.validate(draft)) {
        return;
      }
      const token = ++submission.current;
      const followingUp = chat.status === 'streaming';
      const clearSubmitted = prepareReferenceClear(draft.references ?? []);
      if (!followingUp) {
        if (uploads.props) {
          uploads.removeSent(draft.attachments);
        }
        clearSubmitted();
      }
      setDraft((current) =>
        current.trim() === draft.text.trim() ? '' : current,
      );
      void owner.send(draft).then((success) => {
        if (!owner.active) {
          return;
        }
        if (!success) {
          if (followingUp && token === submission.current) {
            setDraft((current) => (current === '' ? draft.text : current));
          }
          return;
        }
        if (followingUp && uploads.props) {
          uploads.removeSent(draft.attachments);
        }
        if (followingUp) {
          clearSubmitted();
        }
        if (!followingUp) {
          void refreshSessions();
        }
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
          locale: feedbackLocale,
          scopeKey,
        })}
        {memoryCommit.feedback}
      </>
    ),
  };
}
