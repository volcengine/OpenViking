import { useEffect, useMemo, useRef, type RefObject } from 'react';
import type { VikingBotSessions } from '../../components/viking-bot/capabilities.js';
import type {
  VikingBotChatResult,
  VikingBotSessionsResult,
} from './chat/types.js';

export function useSessionActionScope(
  refresh: VikingBotSessionsResult['refresh'],
  host: VikingBotSessions | undefined,
) {
  const scopeKey = host?.scopeKey;
  const rename = scopeKey === undefined ? host?.onRename : undefined;
  const remove = scopeKey === undefined ? host?.onRemove : undefined;
  return useMemo(
    () => ({ refresh, scopeKey, rename, remove }),
    [refresh, scopeKey, rename, remove],
  );
}

export function useSessionSelection({
  chat,
  host,
  canRead,
  enabled,
  resetInput,
}: {
  chat: Pick<VikingBotChatResult, 'sessionId' | 'reset' | 'selectSession'>;
  host?: VikingBotSessions;
  canRead: boolean;
  enabled: boolean;
  resetInput: () => void;
}) {
  const { sessionId, reset, selectSession } = chat;
  const activeId = useRef(sessionId);
  activeId.current = sessionId;
  const selection = useMemo(
    () => ({
      prop: undefined as string | undefined,
      notified: undefined as string | undefined,
      pending: false,
      select: selectSession,
    }),
    [selectSession],
  );
  // A write-only adapter can report a newly created ID but cannot navigate history.
  const selectedId = canRead ? host?.activeKey : undefined;
  // Follow the host's URL-selected remote session, including Back/Forward.
  // A key would also tear down the stream when the URL echoes a newly created ID.
  // The controller cancels old requests on selection changes and unmount.
  useEffect(() => {
    if (!enabled || selection.prop === selectedId) {
      return;
    }
    selection.prop = selectedId;
    selection.pending = sessionId !== selectedId;
    if (!selection.pending) {
      return;
    }
    resetInput();
    if (selectedId) {
      selection.select(selectedId);
    } else {
      reset();
    }
  }, [enabled, selection, selectedId, sessionId, reset, resetInput]);
  const onSelect = host?.onActiveChange;
  // Report asynchronously created remote IDs to the host router while streaming,
  // before send() settles. No event handler receives that intermediate ID.
  // This starts no resources; notified suppresses duplicate router callbacks.
  useEffect(() => {
    if (!enabled || (selection.pending && sessionId !== selection.prop)) {
      return;
    }
    selection.pending = false;
    if (selection.notified === sessionId) {
      return;
    }
    selection.notified = sessionId;
    if (sessionId && sessionId !== selectedId) {
      onSelect?.(sessionId);
    }
  }, [enabled, selection, selectedId, sessionId, onSelect]);
  const switching = Boolean(
    selectedId && selection.prop !== selectedId && sessionId !== selectedId,
  );
  return {
    activeId,
    switching,
    select: (id: string) => {
      selection.notified = id;
      selection.select(id);
    },
  };
}

export function conversationSessions({
  host,
  historyEnabled,
  sessions,
  scopeKey,
  activeId,
  select,
  reset,
  resetInput,
}: {
  host: VikingBotSessions | undefined;
  sessions: VikingBotSessionsResult;
  historyEnabled: boolean;
  scopeKey: VikingBotSessions['scopeKey'];
  activeId: RefObject<string | undefined>;
  select: (id: string) => void;
  reset: VikingBotChatResult['reset'];
  resetInput: () => void;
}): VikingBotSessions {
  const remove = sessions.remove;
  const resetConversation = (options?: Parameters<typeof reset>[0]) => {
    activeId.current = undefined;
    resetInput();
    reset(options);
    host?.onNew?.();
  };
  return {
    ...host,
    scopeKey,
    ...(historyEnabled && (!host || host.items)
      ? { items: host?.items ?? sessions.sessions }
      : { items: undefined }),
    activeKey: activeId.current,
    loading: host?.loading ?? sessions.isLoading,
    error: host?.error ?? sessions.error?.message,
    onOpenHistory: () => {
      host?.onOpenHistory?.();
      void sessions.refresh();
    },
    onActiveChange: (id) => {
      activeId.current = id;
      resetInput();
      select(id);
      host?.onActiveChange?.(id);
    },
    onNew: !host || host.onNew ? () => resetConversation() : undefined,
    onRename: host ? host.onRename : sessions.rename,
    onRemove: host
      ? host.onRemove
      : remove &&
        (async (id) => {
          if (!(await remove(id))) {
            return false;
          }
          if (activeId.current === id) {
            resetConversation({ skipAutoCommit: true });
          }
          return true;
        }),
  };
}
