/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export type RealtimeVoicePhase =
  | "idle"
  | "connecting"
  | "listening"
  | "user-speaking"
  | "thinking"
  | "assistant-speaking"
  | "error";

export type RealtimeVoiceRole = "user" | "assistant";

export type RealtimeVoiceMessageStatus = "streaming" | "completed";

export interface RealtimeVoiceMessage {
  id: string;
  role: RealtimeVoiceRole;
  text: string;
  status: RealtimeVoiceMessageStatus;
}

export interface RealtimeVoiceError {
  code?: string | undefined;
  message: string;
}

export interface RealtimeVoiceSnapshot {
  phase: RealtimeVoicePhase;
  sessionId?: string | undefined;
  messages: RealtimeVoiceMessage[];
  inputLevel: number;
  microphoneMuted: boolean;
  speakerMuted: boolean;
  error?: RealtimeVoiceError | undefined;
}

export interface DoubaoRealtimeVoiceOptions {
  /**
   * Authenticated OpenSpeech WebSocket URL.
   * Avoid persisting or logging URLs that contain credential query parameters.
   */
  url?: string;
  /** Resolve a fresh authenticated service URL before each connection attempt. */
  resolveUrl?: () => string | Promise<string>;
  model?: string;
  voice?: string;
  instructions?: string;
  language?: string;
  /** Optional first sentence spoken by the assistant after the session is ready. */
  greeting?: string | false;
  inputSampleRate?: number;
  outputSampleRate?: number;
  extension?: Record<string, unknown>;
  connectionTimeoutMs?: number;
  onProtocolEvent?: (event: DoubaoRealtimeServerEvent) => void;
  onDebug?: (event: RealtimeVoiceDebugEvent) => void;
  webSocketFactory?: RealtimeVoiceWebSocketFactory;
  recorderFactory?: RealtimeVoiceRecorderFactory;
  playerFactory?: RealtimeVoicePlayerFactory;
}

export interface RealtimeVoiceDebugEvent {
  type: string;
  detail?: Record<string, unknown> | undefined;
}

export interface RealtimeVoiceRecorderCallbacks {
  onChunk: (chunk: Uint8Array) => void;
  onLevel: (level: number) => void;
}

export interface RealtimeVoiceRecorder {
  start(callbacks: RealtimeVoiceRecorderCallbacks): Promise<void>;
  stop(): Promise<void>;
}

export type RealtimeVoiceRecorderFactory = () => RealtimeVoiceRecorder;

export interface RealtimeVoicePlayer {
  prepare(): Promise<void>;
  push(base64Pcm: string): void;
  stop(): void;
  setMuted(muted: boolean): void;
  hasPendingAudio(): boolean;
  destroy(): Promise<void>;
}

export type RealtimeVoicePlayerFactory = (options: {
  sampleRate: number;
  onIdle: () => void;
}) => RealtimeVoicePlayer;

export interface RealtimeVoiceWebSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type RealtimeVoiceWebSocketFactory = (
  url: string,
) => RealtimeVoiceWebSocket;

export interface DoubaoRealtimeServerEvent {
  type: string;
  event_id?: string;
  session?: {
    id?: string;
    [key: string]: unknown;
  };
  item_id?: string;
  question_id?: string;
  response_id?: string;
  content_index?: number;
  delta?: string;
  text?: string;
  transcript?: string;
  items?: unknown[];
  error?: {
    code?: string;
    message?: string;
    type?: string;
  };
  [key: string]: unknown;
}
