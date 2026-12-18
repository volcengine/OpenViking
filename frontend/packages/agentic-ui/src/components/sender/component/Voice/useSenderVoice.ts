/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import type {
  DoubaoRealtimeVoiceOptions,
  RealtimeVoiceMessage,
} from "../../../../voice/index.js";
import { useConfig } from "../../../config-provider";

import { useDoubaoRealtimeVoice } from "../../../../voice/react.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { buildVolcAsrWsUrl, DEFAULT_VOLC_ASR_RESOURCE_ID } from "../VoiceInput";
import { useVolcSpeechToText } from "../VoiceInput/useVolcSpeechToText";
import { syncLegacyTranscripts } from "./legacyChat";
import type {
  SenderVoiceChatMessage,
  SenderVoiceController,
  SenderVoicePresentation,
  UseSenderVoiceOptions,
} from "./interface";

const EMPTY_REALTIME_OPTIONS: DoubaoRealtimeVoiceOptions = {};

function defaultCreateMessage<Message extends SenderVoiceChatMessage>(
  role: SenderVoiceChatMessage["role"],
  content: string,
) {
  return { role, content } as Message;
}

/**
 * Combines Sender dictation and duplex realtime voice behind one controller.
 * The controller can be passed directly to `<Sender voice={controller} />`.
 */
export function useSenderVoice<
  Message extends SenderVoiceChatMessage = SenderVoiceChatMessage,
>(options: UseSenderVoiceOptions<Message>): SenderVoiceController {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");
  const { dictation, realtime } = options;
  const editorRef = useRef<SenderVoiceController["editorRef"]["current"]>(null);
  const realtimeSequenceRef = useRef(0);
  const attemptRef = useRef(0);
  const startingRef = useRef(false);
  const callRef = useRef<{
    id: string;
    key: string | number | undefined;
  } | null>(null);
  const realtimeRef = useRef(realtime);
  realtimeRef.current = realtime;
  const deliveredRef = useRef(new Map<string, string>());
  const previousKeyRef = useRef(realtime?.conversationKey);
  const [startError, setStartError] = useState<{ message: string }>();
  const [presentation, setPresentation] = useState<SenderVoicePresentation>(
    realtime?.initialPresentation ?? "off",
  );

  const dictationServiceUrl = useMemo(() => {
    if (dictation?.serviceUrl?.trim()) {
      return dictation.serviceUrl.trim();
    }
    return buildVolcAsrWsUrl(
      dictation?.apiKey ?? "",
      dictation?.resourceId ?? DEFAULT_VOLC_ASR_RESOURCE_ID,
    );
  }, [dictation?.apiKey, dictation?.resourceId, dictation?.serviceUrl]);

  const dictationSession = useVolcSpeechToText(editorRef, {
    serviceUrl: dictationServiceUrl,
    language: dictation?.language ?? "zh-CN",
    onError: dictation?.onError,
  });

  const realtimeSession = useDoubaoRealtimeVoice(
    realtime?.sessionOptions ?? EMPTY_REALTIME_OPTIONS,
  );

  const createMessage =
    realtime?.createMessage ?? defaultCreateMessage<Message>;
  const createMessageRef = useRef(createMessage);
  createMessageRef.current = createMessage;
  const messageIdPrefix = realtime?.messageIdPrefix ?? "voice";
  const chat = realtime?.chat;
  const chatAbort = chat?.abort;
  const chatIsRequesting = chat?.isRequesting ?? false;
  const chatSetMessages = realtime?.onTranscript
    ? undefined
    : chat?.setMessages;
  const lastSyncedBatchRef = useRef<{
    messages: RealtimeVoiceMessage[];
    prefix: string;
    sequence: number;
    setMessages: NonNullable<typeof chatSetMessages>;
  } | null>(null);

  useEffect(() => {
    const call = callRef.current;
    const current = realtimeRef.current;
    if (
      !call ||
      call.key !== current?.conversationKey ||
      !current?.onTranscript
    )
      return;
    for (const message of realtimeSession.messages) {
      const signature = JSON.stringify([
        message.role,
        message.text,
        message.status,
      ]);
      if (deliveredRef.current.get(message.id) === signature) continue;
      deliveredRef.current.set(message.id, signature);
      current.onTranscript({
        callId: call.id,
        messageId: message.id,
        role: message.role,
        text: message.text,
        status: message.status,
      });
    }
  }, [realtimeSession.messages]);

  useEffect(() => {
    const sequence = realtimeSequenceRef.current;
    if (
      !chatSetMessages ||
      !callRef.current ||
      callRef.current.key !== realtimeRef.current?.conversationKey ||
      sequence === 0 ||
      realtimeSession.messages.length === 0
    ) {
      return;
    }

    const lastSyncedBatch = lastSyncedBatchRef.current;
    if (
      lastSyncedBatch !== null &&
      lastSyncedBatch.messages === realtimeSession.messages &&
      lastSyncedBatch.prefix === messageIdPrefix &&
      lastSyncedBatch.sequence === sequence &&
      lastSyncedBatch.setMessages === chatSetMessages
    ) {
      return;
    }
    lastSyncedBatchRef.current = {
      messages: realtimeSession.messages,
      prefix: messageIdPrefix,
      sequence,
      setMessages: chatSetMessages,
    };

    chatSetMessages((entries) =>
      syncLegacyTranscripts(
        entries,
        realtimeSession.messages,
        sequence,
        messageIdPrefix,
        createMessageRef.current,
      ),
    );
  }, [chatSetMessages, messageIdPrefix, realtimeSession.messages]);

  const closeRealtime = useCallback(async () => {
    const attempt = ++attemptRef.current;
    startingRef.current = false;
    callRef.current = null;
    await realtimeSession.disconnect();
    if (attempt === attemptRef.current) setPresentation("off");
  }, [realtimeSession.disconnect]);

  useEffect(() => {
    if (previousKeyRef.current !== realtime?.conversationKey) {
      previousKeyRef.current = realtime?.conversationKey;
      setPresentation("off");
      setStartError(undefined);
    }
    return () => {
      attemptRef.current += 1;
      startingRef.current = false;
      callRef.current = null;
      void realtimeSession.disconnect();
    };
  }, [realtime?.conversationKey, realtimeSession.disconnect]);

  const startDictation = useCallback(async () => {
    if (!dictation || dictation.disabled) {
      return;
    }
    if (presentation !== "off" || startingRef.current) {
      await closeRealtime();
    }
    await dictationSession.actions.start();
  }, [closeRealtime, dictation, dictationSession.actions, presentation]);

  const startRealtime = useCallback(async () => {
    if (
      !realtime ||
      realtime.disabled ||
      startingRef.current ||
      (callRef.current &&
        realtimeSession.phase !== "error" &&
        realtimeSession.phase !== "idle")
    ) {
      return;
    }
    startingRef.current = true;
    setStartError(undefined);
    const attempt = ++attemptRef.current;
    try {
      if (
        dictationSession.state.status === "starting" ||
        dictationSession.state.status === "recording"
      ) {
        await dictationSession.actions.cancel();
      }
      if (chatIsRequesting) {
        chatAbort?.();
      }
      if (attempt !== attemptRef.current) return;
      const preparation = realtime.beforeStart?.();
      if (preparation) await preparation;
      if (attempt !== attemptRef.current) return;
      realtimeSequenceRef.current += 1;
      callRef.current = {
        id: globalThis.crypto.randomUUID(),
        key: realtime.conversationKey,
      };
      deliveredRef.current.clear();
      realtimeSession.clearMessages();
      setPresentation("immersive");
      try {
        await realtimeSession.connect();
      } catch {
        // The realtime session publishes a structured error snapshot. Keep the
        // immersive surface mounted so it can render that error without turning
        // the rejected connect promise into an unhandled browser exception.
        if (attempt === attemptRef.current) callRef.current = null;
      }
    } catch (error) {
      if (attempt === attemptRef.current) {
        setStartError({
          message: error instanceof Error ? error.message : String(error),
        });
        setPresentation("immersive");
      }
    } finally {
      if (attempt === attemptRef.current) startingRef.current = false;
    }
  }, [
    chatAbort,
    chatIsRequesting,
    dictationSession.actions,
    dictationSession.state.status,
    realtime,
    realtimeSession.clearMessages,
    realtimeSession.connect,
    realtimeSession.phase,
  ]);

  const dictationController = dictation
    ? {
        disabled: dictation.disabled ?? false,
        mode: dictation.mode ?? ("visual" as const),
        state: dictationSession.state,
        widthClassName:
          dictation.widthClassName ?? `${prefixCls}-use-sender-voice-1`,
        actions: {
          ...dictationSession.actions,
          start: startDictation,
        },
      }
    : undefined;

  const realtimeController = realtime
    ? {
        disabled: realtime.disabled ?? false,
        error: startError ?? realtimeSession.error,
        inputLevel: realtimeSession.inputLevel,
        microphoneMuted: realtimeSession.microphoneMuted,
        phase: startError ? ("error" as const) : realtimeSession.phase,
        presentation,
        actions: {
          close: closeRealtime,
          interrupt: realtimeSession.interrupt,
          sendText: realtimeSession.sendText,
          setMicrophoneMuted: realtimeSession.setMicrophoneMuted,
          setPresentation,
          start: startRealtime,
        },
      }
    : undefined;

  return {
    editorRef,
    dictation: dictationController,
    realtime: realtimeController,
  };
}
