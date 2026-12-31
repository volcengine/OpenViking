/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type {
  DoubaoRealtimeVoiceOptions,
  RealtimeVoicePhase,
} from "../../../../voice/index.js";
import type { Dispatch, RefObject, SetStateAction } from "react";

import type { RichTextValue } from "../../../rich-text-block/rich-text";
import type {
  SenderVoiceDisplayMode,
  SenderVoiceInputError,
} from "../VoiceInput/interface";
import type {
  VolcSpeechActions,
  VolcSpeechSessionState,
} from "../VoiceInput/useVolcSpeechToText";

export type SenderVoicePresentation = "off" | "immersive" | "transcript";

export interface SenderVoiceEditorInstance {
  getValue: () => RichTextValue[];
  setValue: Dispatch<SetStateAction<RichTextValue[]>>;
}

export interface SenderVoiceChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** @deprecated Prefer beforeStart and onTranscript with application-owned state. */
export interface SenderVoiceChatSession<
  Message extends SenderVoiceChatMessage,
> {
  abort: () => void;
  isRequesting: boolean;
  messages: (SenderVoiceChatEntry<Message> & {
    status: NonNullable<SenderVoiceChatEntry<Message>["status"]>;
  })[];
  setMessages: Dispatch<SetStateAction<SenderVoiceChatEntry<Message>[]>>;
}

export interface VoiceTranscriptUpdate {
  callId: string;
  messageId: string;
  role: "user" | "assistant";
  /** Full current text, not a delta. Upsert by callId + messageId. */
  text: string;
  status: "streaming" | "completed";
}

export interface SenderVoiceDictationOptions {
  apiKey?: string;
  serviceUrl?: string;
  resourceId?: string;
  language?: string;
  mode?: SenderVoiceDisplayMode;
  widthClassName?: string;
  disabled?: boolean;
  onError?: (error: SenderVoiceInputError) => void;
}

export interface SenderRealtimeVoiceOptions<
  Message extends SenderVoiceChatMessage,
> {
  /** @deprecated Prefer beforeStart and onTranscript. */
  chat?: SenderVoiceChatSession<Message>;
  /** Awaited before connecting; a rejection prevents the call. */
  beforeStart?: () => void | Promise<void>;
  /** When set, replaces legacy chat.setMessages synchronization. */
  onTranscript?: (update: VoiceTranscriptUpdate) => void;
  /** Changing this key cancels the previous call and ignores late results. */
  conversationKey?: string | number;
  sessionOptions: DoubaoRealtimeVoiceOptions;
  disabled?: boolean;
  initialPresentation?: SenderVoicePresentation;
  messageIdPrefix?: string;
  createMessage?: (
    role: SenderVoiceChatMessage["role"],
    content: string,
  ) => Message;
}

export interface UseSenderVoiceOptions<
  Message extends SenderVoiceChatMessage = SenderVoiceChatMessage,
> {
  dictation?: SenderVoiceDictationOptions;
  realtime?: SenderRealtimeVoiceOptions<Message>;
}

export interface SenderVoiceDictationController {
  disabled: boolean;
  mode: SenderVoiceDisplayMode;
  state: VolcSpeechSessionState;
  widthClassName?: string;
  actions: VolcSpeechActions;
}

export interface SenderRealtimeVoiceController {
  disabled: boolean;
  error?: { code?: string; message: string };
  inputLevel: number;
  microphoneMuted: boolean;
  phase: RealtimeVoicePhase;
  presentation: SenderVoicePresentation;
  actions: {
    close: () => Promise<void>;
    interrupt: () => void;
    /** @deprecated Seeduplex has no text-query event. Returns false; use application chat. */
    sendText: (text: string) => boolean;
    setMicrophoneMuted: (muted: boolean) => void;
    setPresentation: (presentation: SenderVoicePresentation) => void;
    start: () => Promise<void>;
  };
}

export interface SenderVoiceController {
  editorRef: RefObject<SenderVoiceEditorInstance | null>;
  dictation?: SenderVoiceDictationController;
  realtime?: SenderRealtimeVoiceController;
}

export interface SenderVoiceChatEntry<Message extends SenderVoiceChatMessage> {
  id: string | number;
  message: Message;
  status?: "local" | "loading" | "updating" | "success" | "error" | "abort";
  extraInfo?: Record<PropertyKey, unknown>;
}
