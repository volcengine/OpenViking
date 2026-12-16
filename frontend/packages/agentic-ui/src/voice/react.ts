/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

export { useDoubaoRealtimeVoice } from "./realtime/react.js";
export type { UseDoubaoRealtimeVoiceResult } from "./realtime/react.js";
export { useSpeechRecognition } from "./speech-recognition/react.js";
export type { UseSpeechRecognitionResult } from "./speech-recognition/react.js";
export type {
  SpeechRecognitionActions,
  SpeechRecognitionState,
  SpeechRecognitionTranscript,
  UseSpeechRecognitionOptions,
} from "./speech-recognition/types.js";
