import {
  useEffect,
  useCallback,
  useRef,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { withSessionDebugContext } from '../../components/viking-bot/message-debug.js';
import type { VikingBotMessage } from '../../components/viking-bot/model.js';
import type {
  UseVikingBotChatOptions,
  UseVikingBotSessionsOptions,
  VikingBotChatResult,
} from './chat/types.js';
import { useMemoryCommit } from './chat/use-memory-commit.js';
import { useVikingBotSessions } from './chat/use-viking-bot-sessions.js';
import {
  conversationSessions,
  useSessionActionScope,
  useSessionSelection,
} from './conversation-sessions.js';
import { useDraftRequestOwner } from './use-conversation-draft.js';
import type { ConsoleChatOptions, ConsoleProps } from './types.js';

/**
 * The conversation's session lifecycle: the session list, which session is active,
 * the draft that belongs to it and the memory commit that follows it. Split from
 * `useConversation` so the two stay readable; the caller owns the draft text and
 * the reference selection these steps reset.
 */
export function useConversationSessions({
  chat,
  options,
  conversation,
  chatOptions,
  enabled,
  messages,
  clearUploads,
  clearReferences,
  setDraft,
}: {
  chat: VikingBotChatResult;
  /** The conversation's own options: the chat hook and the session list each read a part. */
  options: UseVikingBotChatOptions & UseVikingBotSessionsOptions;
  conversation: ConsoleProps['conversation'];
  chatOptions?: ConsoleChatOptions;
  enabled: boolean;
  messages: readonly VikingBotMessage[];
  clearUploads: () => void;
  clearReferences: () => void;
  setDraft: Dispatch<SetStateAction<string>>;
}) {
  const hostSessions = conversation?.sessions;
  const { service } = options;
  const canRead =
    !service || Boolean(service.loadMessages || service.watchMessages);
  const historyEnabled =
    canRead && Boolean(hostSessions || !service || service.listSessions);
  const sessions = useVikingBotSessions({
    ...options,
    enabled: enabled && !hostSessions && historyEnabled,
  });
  const sessionScope = useSessionActionScope(sessions.refresh, hostSessions);
  const submission = useRef(0);
  const resetInput = useCallback(() => {
    submission.current++;
    clearUploads();
    clearReferences();
    setDraft('');
  }, [clearUploads, clearReferences, setDraft]);
  const owner = useDraftRequestOwner(chat.send);
  const { activeId, select, switching } = useSessionSelection({
    chat,
    host: hostSessions,
    canRead,
    enabled,
    resetInput,
  });
  const memoryCommit = useMemoryCommit({
    hasHostActions: Boolean(conversation?.onMessageAction),
    chat,
    messages,
    enabled: enabled && chatOptions?.memoryCommit !== false,
    switching,

    options,
  });
  const debugContext = withSessionDebugContext(
    conversation?.debugContext,
    enabled ? chat.sessionId : hostSessions?.activeKey,
  );
  return {
    submission,
    owner,
    switching,
    memoryCommit,
    debugContext,
    /** The list's own refresh, used when a follow-up turn ends. */
    refreshSessions: sessions.refresh,
    /** The session controls, assembled for the caller's props. */
    sessionProps: conversationSessions({
      historyEnabled,
      host: hostSessions,
      sessions,
      scopeKey: sessionScope,
      activeId,
      select,
      reset: chat.reset,
      resetInput,
    }),
    /** What a disabled conversation reports: the host's sessions, scoped. */
    hostOnlyProps: hostSessions && {
      ...hostSessions,
      scopeKey: sessionScope,
    },
  };
}

export function useSessionStateNotification(
  onSessionStateChange: ConsoleChatOptions['onSessionStateChange'],
  sessionId: string | undefined,
  enabled: boolean,
  busy: boolean,
) {
  // The host can sync an external composer handoff store, including when a reply
  // creates a session or ends asynchronously. Report after commit, without a
  // retained subscription or any pending work to clean up.
  useEffect(() => {
    onSessionStateChange?.({
      id: enabled ? sessionId : undefined,
      ready: enabled,
      busy: enabled && busy,
    });
  }, [busy, enabled, onSessionStateChange, sessionId]);
}
