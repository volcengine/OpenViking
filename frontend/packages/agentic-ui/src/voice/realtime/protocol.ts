/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type {
  DoubaoRealtimeServerEvent,
  DoubaoRealtimeVoiceOptions,
} from "./types.js";

export const DOUBAO_REALTIME_DEFAULTS = {
  model: "1.2.6.1",
  voice: "zh_female_vv_jupiter_bigtts",
  language: "zh",
  inputSampleRate: 16_000,
  outputSampleRate: 24_000,
  connectionTimeoutMs: 15_000,
} as const;

export function createRealtimeEventId(prefix = "event") {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) {
    return `${prefix}_${uuid}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

export function createSessionEvent(options: DoubaoRealtimeVoiceOptions) {
  const model = options.model ?? DOUBAO_REALTIME_DEFAULTS.model;
  const inputSampleRate =
    options.inputSampleRate ?? DOUBAO_REALTIME_DEFAULTS.inputSampleRate;
  const outputSampleRate =
    options.outputSampleRate ?? DOUBAO_REALTIME_DEFAULTS.outputSampleRate;

  return {
    event_id: createRealtimeEventId("session"),
    type: "session.create",
    session: {
      id: createRealtimeEventId("dialog"),
      model,
      instructions:
        options.instructions ??
        "You are a concise, warm voice assistant. Reply naturally in the user's language.",
      output_modalities: ["text", "audio"],
      audio: {
        input: {
          format: {
            rate: inputSampleRate,
            type: "pcm",
          },
          transcription: {
            language: options.language ?? DOUBAO_REALTIME_DEFAULTS.language,
          },
        },
        output: {
          format: {
            rate: outputSampleRate,
            type: "pcm",
          },
          speed: 0,
          loudness: 0,
          voice: options.voice ?? DOUBAO_REALTIME_DEFAULTS.voice,
        },
      },
    },
    extension: options.extension ?? {
      asr: {},
      tts: {},
      dialog: {},
      s2s: {},
      extra: {},
    },
  };
}

export function createGreetingEvents(text: string) {
  const eventId = createRealtimeEventId("speech");
  return [
    {
      event_id: eventId,
      type: "speech_text_buffer.append",
      text,
    },
    {
      event_id: eventId,
      type: "speech_text_buffer.commit",
    },
  ];
}

export function parseRealtimeServerEvent(
  value: unknown,
): DoubaoRealtimeServerEvent {
  if (typeof value !== "string") {
    throw new Error("Realtime event payload must be a JSON string.");
  }

  const event = JSON.parse(value) as unknown;
  if (
    !event ||
    typeof event !== "object" ||
    !("type" in event) ||
    typeof event.type !== "string"
  ) {
    throw new Error("Realtime event is missing a string type field.");
  }
  return event as DoubaoRealtimeServerEvent;
}

export function uint8ArrayToBase64(bytes: Uint8Array) {
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(
      ...bytes.subarray(offset, offset + chunkSize),
    );
  }
  return btoa(binary);
}

/** Decodes Doubao's little-endian Float32 PCM output payload. */
export function base64ToFloat32Array(value: string) {
  const binary = atob(value);
  const alignedLength = binary.length - (binary.length % 4);
  const bytes = new Uint8Array(alignedLength);
  for (let index = 0; index < alignedLength; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  const view = new DataView(bytes.buffer);
  const output = new Float32Array(alignedLength / 4);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = view.getFloat32(index * 4, true);
  }
  return output;
}
