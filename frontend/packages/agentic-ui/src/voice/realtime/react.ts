/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { DoubaoRealtimeVoiceSession } from "./session.js";
import type {
  DoubaoRealtimeVoiceOptions,
  RealtimeVoiceSnapshot,
} from "./types.js";

export interface UseDoubaoRealtimeVoiceResult extends RealtimeVoiceSnapshot {
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  interrupt: () => void;
  /** @deprecated Returns false. Submit typed questions through application chat. */
  sendText: (text: string) => boolean;
  setMicrophoneMuted: (muted: boolean) => void;
  setSpeakerMuted: (muted: boolean) => void;
  clearMessages: () => void;
}

/** React binding for a single realtime voice call. */
export function useDoubaoRealtimeVoice(
  options: DoubaoRealtimeVoiceOptions,
): UseDoubaoRealtimeVoiceResult {
  const [session] = useState(() => new DoubaoRealtimeVoiceSession(options));
  const snapshot = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );

  useEffect(() => {
    session.updateOptions(options);
  }, [options, session]);

  useEffect(
    () => () => {
      // useSyncExternalStore owns the subscription lifecycle. Calling
      // dispose() here clears every listener asynchronously; in React Strict
      // Mode, the simulated cleanup can therefore erase the listener created
      // by the immediately following remount and freeze the UI snapshot.
      void session.disconnect();
    },
    [session],
  );

  const connect = useCallback(() => session.connect(), [session]);
  const disconnect = useCallback(() => session.disconnect(), [session]);
  const interrupt = useCallback(() => session.interrupt(), [session]);
  const sendText = useCallback(
    (text: string) => session.sendText(text),
    [session],
  );
  const setMicrophoneMuted = useCallback(
    (muted: boolean) => session.setMicrophoneMuted(muted),
    [session],
  );
  const setSpeakerMuted = useCallback(
    (muted: boolean) => session.setSpeakerMuted(muted),
    [session],
  );
  const clearMessages = useCallback(() => session.clearMessages(), [session]);

  return {
    ...snapshot,
    connect,
    disconnect,
    interrupt,
    sendText,
    setMicrophoneMuted,
    setSpeakerMuted,
    clearMessages,
  };
}
