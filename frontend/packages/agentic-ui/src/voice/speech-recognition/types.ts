/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export type SpeechRecognitionErrorCode =
  | "missing_config"
  | "unsupported"
  | "permission_denied"
  | "empty_result"
  | "transport"
  | "unknown";

export interface SpeechRecognitionError {
  code: SpeechRecognitionErrorCode;
  message: string;
  retryable: boolean;
  cause?: unknown;
}

export interface SpeechRecognitionTranscript {
  /** Complete current text, not a delta. */
  text: string;
  isFinal: boolean;
}

export interface SpeechRecognitionState {
  status: "idle" | "starting" | "recording" | "recorded" | "error";
  interimTranscript: string;
  finalTranscript: string;
  durationSeconds: number;
  errorMessage: string;
  visualBars: number[];
}

export interface SpeechRecognitionActions {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  cancel: () => Promise<void>;
  dismiss: () => Promise<void>;
  retry: () => Promise<void>;
}

export interface UseSpeechRecognitionOptions {
  /** Obtain a short-lived service URL from your backend. */
  serviceUrl: string;
  segmentDuration?: number;
  sampleRate?: number;
  language?: string;
  onTranscript?: (transcript: SpeechRecognitionTranscript) => void;
  onError?: (error: SpeechRecognitionError) => void;
  /** Localize built-in error messages without a UI provider. */
  formatError?: (message: string) => string;
}
