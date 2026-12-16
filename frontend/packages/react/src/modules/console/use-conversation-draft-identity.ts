import { conversationOptions } from './host-conversation.js';
import { useMemo } from 'react';
import { useBotService } from './chat/use-service.js';
import type { ConsoleProps } from './types.js';

/** Follow the chat service's request identity while terminal state stays local. */
export function useConversationDraftIdentity({
  chatOptions: suppliedOptions,
  conversation,
  requestOptions,
  scopeKey,
}: Pick<
  ConsoleProps,
  'conversation' | 'chatOptions' | 'requestOptions' | 'scopeKey'
>) {
  const chatOptions = conversationOptions({
    conversation,
    chatOptions: suppliedOptions,
  });
  const { service: native } = useBotService({
    requestOptions: chatOptions?.requestOptions ?? requestOptions,
    scopeKey: chatOptions?.scopeKey ?? scopeKey,
  });
  const activation = chatOptions?.activation;
  const service = chatOptions?.service;
  const persistenceDisabled = chatOptions?.persistenceDisabled;
  // A managed chat can receive its first remote ID while the reply is still running.
  // Only host-owned transcripts use their external session as the editor owner.
  const hosted =
    conversation?.messages !== undefined || conversation?.onSend !== undefined;
  const listKey = hosted ? conversation?.listKey : undefined;
  const activeKey = hosted ? conversation?.sessions?.activeKey : undefined;
  const scope = hosted ? conversation?.sessions?.scopeKey : undefined;
  return useMemo(
    () => ({
      native,
      activation,
      service,
      persistenceDisabled,
      hosted,
      activeKey,
      scope,
      listKey,
    }),
    [
      native,
      activation,
      service,
      persistenceDisabled,
      hosted,
      activeKey,
      scope,
      listKey,
    ],
  );
}
