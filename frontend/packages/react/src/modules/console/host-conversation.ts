import type { ConsoleProps, ConsoleChatOptions } from './types.js';
import type { ConversationViewProps } from '../../components/viking-bot/types.js';

/** A custom input may observe prompt edits without owning text. An ordinary
 * transcript must not receive a synthetic draft or an editor. */
export function hostConversation(
  view: ConsoleProps['conversation'],
  text: string,
  setText: (value: string) => void,
): Partial<ConversationViewProps> {
  const interaction = view?.interaction;
  const onChange = view?.onDraftChange;
  const ownsText =
    view?.slots?.composer != null && view.draft === undefined && onChange;
  return {
    ...conversationAppearance(view),
    messages: view?.messages,
    listKey: view?.listKey,
    streaming: view?.streaming,
    onSend: view?.onSend,
    onCancel: view?.onCancel,
    references: view?.references,
    ...(ownsText
      ? {
          draft: text,
          onDraftChange: (value: string) => {
            setText(value);
            onChange(value);
          },
        }
      : {}),
    interaction: interaction && {
      ...interaction,
      ...interaction.request.step,
    },
    sending: Boolean(view?.streaming),
  };
}

// A wide object or JavaScript caller must not replace service-owned upload
// handlers, turn state or references with stale properties.
export function conversationAppearance(view: ConsoleProps['conversation']) {
  if (!view) return {};
  const {
    debugContext,
    unavailable,
    unavailableMessage,
    labels,
    slots,
    composerRef,
    onCopy,
    onMessageAction,
    sessions,
    quickInputs,
    onQuickInputSelect,
    draft,
    onDraftChange,
  } = view;
  return {
    debugContext,
    unavailable,
    unavailableMessage,
    labels,
    slots,
    composerRef,
    onCopy,
    onMessageAction,
    sessions,
    quickInputs,
    onQuickInputSelect,
    draft,
    onDraftChange,
  };
}

/** An empty transcript is an explicit host choice. Keep request identity and
 * activation, but never bind a managed sender or reference to host messages. */
export function conversationOptions({
  conversation,
  chatOptions,
}: Pick<ConsoleProps, 'conversation' | 'chatOptions'>):
  ConsoleChatOptions | undefined {
  if (
    !chatOptions ||
    (conversation?.messages === undefined && conversation?.onSend === undefined)
  )
    return chatOptions;
  const {
    scopeKey,
    requestOptions,
    activation,
    activationStartDisabled,
    onBeforeActivationStart,
  } = chatOptions;
  return {
    scopeKey,
    requestOptions,
    activation,
    activationStartDisabled,
    onBeforeActivationStart,
  };
}
