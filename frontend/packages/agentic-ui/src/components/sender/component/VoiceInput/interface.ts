/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type {
  SpeechRecognitionError,
  SpeechRecognitionErrorCode,
} from "../../../../voice/index.js";
import type { RefObject } from "react";
import type { SenderInstance } from "../../interface";

export type SenderVoiceDisplayMode = "visual" | "text";

export type SenderVoiceInputErrorCode = SpeechRecognitionErrorCode;
export type SenderVoiceInputError = SpeechRecognitionError;

export type SenderVoiceInputSlotProps = {
  senderRef: RefObject<SenderInstance | null>;
  mode: SenderVoiceDisplayMode;
  apiKey?: string;
  serviceUrl?: string;
  resourceId?: string;
  language?: string;
  widthClassName?: string;
  onError?: (error: SenderVoiceInputError) => void;
};
