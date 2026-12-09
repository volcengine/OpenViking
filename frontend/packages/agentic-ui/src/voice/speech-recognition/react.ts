/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import {
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type {
  SpeechRecognitionActions,
  SpeechRecognitionError,
  SpeechRecognitionState,
  UseSpeechRecognitionOptions,
} from "./types.js";

const DEFAULT_SAMPLE_RATE = 16000;
const DEFAULT_SEGMENT_DURATION = 200;
const DEFAULT_VISUAL_BAR_COUNT = 20;
const DEFAULT_VISUAL_UPDATE_INTERVAL = 90;
const DEFAULT_CONNECTION_TIMEOUT_MS = 8000;
const DEFAULT_ERROR_MESSAGE = "语音识别连接已断开，请稍后重试。";
const DEFAULT_CONNECTION_TIMEOUT_MESSAGE =
  "语音识别服务连接超时，请检查网络代理或请求头扩展后重试。";
const DEFAULT_EMPTY_RESULT_MESSAGE = "未识别到有效语音内容，请重试。";

enum ProtocolVersion {
  V1 = 0b0001,
}

enum MessageType {
  CLIENT_FULL_REQUEST = 0b0001,
  CLIENT_AUDIO_ONLY_REQUEST = 0b0010,
  SERVER_FULL_RESPONSE = 0b1001,
  SERVER_ERROR_RESPONSE = 0b1111,
}

enum MessageTypeSpecificFlags {
  NO_SEQUENCE = 0b0000,
  POS_SEQUENCE = 0b0001,
  NEG_WITH_SEQUENCE = 0b0011,
}

enum SerializationType {
  NONE = 0b0000,
  JSON = 0b0001,
}

enum CompressionType {
  NONE = 0b0000,
  GZIP = 0b0001,
}

type VolcSpeechResult = {
  text: string;
};

type VolcSpeechResponse = {
  code: number;
  isLastPackage: boolean;
  payloadSequence: number;
  payloadMessage: unknown;
  result: VolcSpeechResult | null;
};

// React 18 compatible replacement for useEffectEvent: stable identity with
// access to the latest callback body.
const useStableEffectEvent = <Args extends unknown[], Return>(
  handler: (...args: Args) => Return,
): ((...args: Args) => Return) => {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  return useCallback((...args: Args) => handlerRef.current(...args), []);
};

const createVoiceInputError = (
  code: SpeechRecognitionError["code"],
  message: string,
  options?: {
    cause?: unknown;
    retryable?: boolean;
  },
): SpeechRecognitionError => {
  return {
    code,
    message,
    retryable: options?.retryable ?? true,
    cause: options?.cause,
  };
};

const resolveVoiceInputError = (
  error: unknown,
  fallbackMessage = DEFAULT_ERROR_MESSAGE,
): SpeechRecognitionError => {
  const message =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : fallbackMessage;

  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return createVoiceInputError("permission_denied", "麦克风权限被拒绝。", {
      cause: error,
    });
  }

  if (
    message.includes("缺少语音识别服务地址") ||
    message.includes("请先配置语音识别服务地址或 apiKey")
  ) {
    return createVoiceInputError("missing_config", message, {
      cause: error,
      retryable: false,
    });
  }

  if (
    message.includes("安全上下文") ||
    message.includes("麦克风采集") ||
    message.includes("Web Audio API") ||
    message.includes("Gzip 压缩流")
  ) {
    return createVoiceInputError("unsupported", message, {
      cause: error,
      retryable: false,
    });
  }

  if (message === DEFAULT_EMPTY_RESULT_MESSAGE) {
    return createVoiceInputError("empty_result", message, {
      cause: error,
    });
  }

  if (
    message === DEFAULT_ERROR_MESSAGE ||
    message === DEFAULT_CONNECTION_TIMEOUT_MESSAGE ||
    message.includes("WebSocket") ||
    message.includes("连接")
  ) {
    return createVoiceInputError("transport", message, {
      cause: error,
    });
  }

  return createVoiceInputError("unknown", message, {
    cause: error,
  });
};

const createIdleBars = () => {
  return Array.from({ length: DEFAULT_VISUAL_BAR_COUNT }, () => 0);
};

const INITIAL_STATE: SpeechRecognitionState = {
  status: "idle",
  interimTranscript: "",
  finalTranscript: "",
  durationSeconds: 0,
  errorMessage: "",
  visualBars: createIdleBars(),
};

const clamp = (value: number, min: number, max: number) => {
  return Math.min(Math.max(value, min), max);
};

const normalizeVisualLevel = (
  averageLevel: number,
  peakLevel: number,
  floorLevel: number,
  dynamicPeakLevel: number,
  previousLevel: number,
) => {
  // 语音输入在不同麦克风和说话人之间振幅差异很大，这里使用动态噪声底和动态峰值做自适应，
  // 避免整段语音被压成一排等高柱子。
  const mixedLevel = averageLevel * 0.42 + peakLevel * 0.58;
  const normalizedRange = Math.max(42, dynamicPeakLevel - floorLevel);
  const normalizedLevel = clamp(
    (mixedLevel - floorLevel) / (normalizedRange * 1.18),
    0,
    1,
  );
  const transientBoost = clamp(
    Math.abs(normalizedLevel - previousLevel) * 0.42,
    0,
    0.1,
  );

  if (mixedLevel < floorLevel + 1.5) {
    return 0;
  }

  return Number(
    clamp(normalizedLevel ** 1.45 + transientBoost, 0, 1).toFixed(4),
  );
};

const supportsCompressionStreams = () => {
  return (
    typeof CompressionStream !== "undefined" &&
    typeof DecompressionStream !== "undefined"
  );
};

const transformBytes = async (
  bytes: Uint8Array,
  stream: CompressionStream | DecompressionStream,
) => {
  const normalizedBytes = Uint8Array.from(bytes);
  const readable = (new Blob([normalizedBytes]).stream() as unknown as ReadableStream<BufferSource>).pipeThrough(stream);
  const transformed = await new Response(readable).arrayBuffer();
  return new Uint8Array(transformed);
};

const gzipCompress = async (bytes: Uint8Array) => {
  if (!supportsCompressionStreams()) {
    throw new Error("当前浏览器不支持 CompressionStream。");
  }

  return transformBytes(bytes, new CompressionStream("gzip"));
};

const gzipDecompress = async (bytes: Uint8Array) => {
  if (!supportsCompressionStreams()) {
    throw new Error("当前浏览器不支持 DecompressionStream。");
  }

  return transformBytes(bytes, new DecompressionStream("gzip"));
};

const makeHeader = (
  messageType: MessageType,
  flags: MessageTypeSpecificFlags,
  serializationType: SerializationType,
  compressionType: CompressionType,
) => {
  return Uint8Array.from([
    (ProtocolVersion.V1 << 4) | 1,
    (messageType << 4) | flags,
    (serializationType << 4) | compressionType,
    0x00,
  ]);
};

const setInt32 = (target: Uint8Array, offset: number, value: number) => {
  new DataView(target.buffer).setInt32(offset, value, false);
};

const setUint32 = (target: Uint8Array, offset: number, value: number) => {
  new DataView(target.buffer).setUint32(offset, value, false);
};

const createFullRequestPayload = (sampleRate: number, language?: string) => {
  return {
    user: {
      uid: "agentic-design-demo",
    },
    audio: {
      format: "pcm",
      codec: "raw",
      rate: sampleRate,
      bits: 16,
      channel: 1,
      ...(language ? { language } : {}),
    },
    request: {
      model_name: "bigmodel",
      enable_itn: true,
      enable_punc: true,
      enable_ddc: true,
      show_utterances: true,
      enable_nonstream: false,
    },
  };
};

const buildFullRequest = async (
  sequence: number,
  sampleRate: number,
  language?: string,
) => {
  const header = makeHeader(
    MessageType.CLIENT_FULL_REQUEST,
    MessageTypeSpecificFlags.POS_SEQUENCE,
    SerializationType.JSON,
    CompressionType.GZIP,
  );
  const payload = await gzipCompress(
    new TextEncoder().encode(
      JSON.stringify(createFullRequestPayload(sampleRate, language)),
    ),
  );
  const request = new Uint8Array(header.length + 4 + 4 + payload.length);

  request.set(header, 0);
  setInt32(request, 4, sequence);
  setUint32(request, 8, payload.length);
  request.set(payload, 12);

  return request;
};

const buildAudioRequest = async (
  sequence: number,
  audioChunk: Uint8Array,
  isLast: boolean,
) => {
  const header = makeHeader(
    MessageType.CLIENT_AUDIO_ONLY_REQUEST,
    isLast
      ? MessageTypeSpecificFlags.NEG_WITH_SEQUENCE
      : MessageTypeSpecificFlags.POS_SEQUENCE,
    SerializationType.NONE,
    CompressionType.GZIP,
  );
  const payload = await gzipCompress(audioChunk);
  const request = new Uint8Array(header.length + 4 + 4 + payload.length);

  request.set(header, 0);
  setInt32(request, 4, isLast ? -sequence : sequence);
  setUint32(request, 8, payload.length);
  request.set(payload, 12);

  return request;
};

const toUint8Array = async (data: Blob | ArrayBuffer) => {
  const buffer = data instanceof Blob ? await data.arrayBuffer() : data;
  return new Uint8Array(buffer);
};

const readJsonPayload = (payload: Uint8Array) => {
  const text = new TextDecoder().decode(payload);
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
};

const extractResult = (payload: unknown): VolcSpeechResult | null => {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const root = payload as Record<string, unknown>;
  const result = root.result;
  if (!result || typeof result !== "object") {
    return null;
  }

  const record = result as Record<string, unknown>;
  const text = typeof record.text === "string" ? record.text : "";
  return { text };
};

const parseServerResponse = async (
  bytes: Uint8Array,
): Promise<VolcSpeechResponse> => {
  if (bytes.length < 4) {
    return {
      code: 0,
      isLastPackage: false,
      payloadSequence: 0,
      payloadMessage: null,
      result: null,
    };
  }

  const byte0 = bytes[0]!;
  const byte1 = bytes[1]!;
  const byte2 = bytes[2]!;
  const headerSize = (byte0 & 0x0f) * 4;
  const messageType = byte1 >> 4;
  const messageTypeSpecificFlags = byte1 & 0x0f;
  const serializationMethod = byte2 >> 4;
  const compressionMethod = byte2 & 0x0f;

  let offset = headerSize;
  let payloadSequence = 0;
  let code = 0;

  if (messageTypeSpecificFlags & 0x01) {
    payloadSequence = new DataView(bytes.buffer).getInt32(offset, false);
    offset += 4;
  }

  const isLastPackage = !!(messageTypeSpecificFlags & 0x02);

  if (messageType === MessageType.SERVER_FULL_RESPONSE) {
    offset += 4;
  } else if (messageType === MessageType.SERVER_ERROR_RESPONSE) {
    code = new DataView(bytes.buffer).getInt32(offset, false);
    offset += 8;
  }

  if (offset >= bytes.length) {
    return {
      code,
      isLastPackage,
      payloadSequence,
      payloadMessage: null,
      result: null,
    };
  }

  let payload = bytes.slice(offset);
  if (compressionMethod === CompressionType.GZIP) {
    payload = await gzipDecompress(payload);
  }

  const payloadMessage =
    serializationMethod === SerializationType.JSON
      ? readJsonPayload(payload)
      : payload;

  return {
    code,
    isLastPackage,
    payloadSequence,
    payloadMessage,
    result: extractResult(payloadMessage),
  };
};

const extractErrorMessage = (payload: unknown) => {
  if (!payload || typeof payload !== "object") {
    return DEFAULT_ERROR_MESSAGE;
  }

  const record = payload as Record<string, unknown>;
  const candidates = [record.message, record.msg, record.error];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate;
    }
  }

  return DEFAULT_ERROR_MESSAGE;
};

const resampleToPcm16 = (
  input: Float32Array,
  inputRate: number,
  outputRate: number,
) => {
  const ratio = inputRate / outputRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Uint8Array(outputLength * 2);
  const view = new DataView(output.buffer);

  for (let index = 0; index < outputLength; index += 1) {
    const position = index * ratio;
    const leftIndex = Math.floor(position);
    const rightIndex = Math.min(leftIndex + 1, input.length - 1);
    const interpolation = position - leftIndex;
    const sample =
      input[leftIndex]! * (1 - interpolation) +
      input[rightIndex]! * interpolation;
    const clampedSample = clamp(sample, -1, 1);
    const pcmValue =
      clampedSample < 0
        ? Math.round(clampedSample * 0x8000)
        : Math.round(clampedSample * 0x7fff);
    view.setInt16(index * 2, pcmValue, true);
  }

  return output;
};

export interface UseSpeechRecognitionResult {
  state: SpeechRecognitionState;
  actions: SpeechRecognitionActions;
}

/** Browser speech recognition with application-owned transcript state. */
export const useSpeechRecognition = (
  options: UseSpeechRecognitionOptions,
): UseSpeechRecognitionResult => {
  const {
    serviceUrl,
    segmentDuration = DEFAULT_SEGMENT_DURATION,
    sampleRate = DEFAULT_SAMPLE_RATE,
    language,
    onError,
    onTranscript,
    formatError,
  } = options;
  const translate = (message: string) => formatError?.(message) ?? message;
  const [state, setState] = useState(INITIAL_STATE);

  const stateRef = useRef(state);
  const serviceUrlRef = useRef(serviceUrl);
  const websocketRef = useRef<WebSocket | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const durationTimerRef = useRef<number | null>(null);
  const finishTimeoutRef = useRef<number | null>(null);
  const connectionTimeoutRef = useRef<number | null>(null);
  const sequenceRef = useRef(1);
  const sendQueueRef = useRef(Promise.resolve());
  const stopRequestedRef = useRef(false);
  const socketReadyRef = useRef(false);
  const isDisposedRef = useRef(false);
  const sessionRevisionRef = useRef(0);
  const ignoreSocketCloseRef = useRef(false);
  const audioBufferRef = useRef<number[]>([]);
  const sentAudioChunkCountRef = useRef(0);
  const latestTranscriptRef = useRef("");
  const visualTimelineRef = useRef(createIdleBars());
  const visualCursorRef = useRef(0);
  const lastVisualUpdateRef = useRef(0);
  const visualFloorLevelRef = useRef(0);
  const visualPeakLevelRef = useRef(84);
  const previousVisualLevelRef = useRef(0);
  const visualMotionPhaseRef = useRef(0);

  const syncState = (
    updater:
      | SpeechRecognitionState
      | ((prevState: SpeechRecognitionState) => SpeechRecognitionState),
  ) => {
    setState((prevState) => {
      const nextState =
        typeof updater === "function" ? updater(prevState) : updater;
      stateRef.current = nextState;
      return nextState;
    });
  };

  useEffect(() => {
    serviceUrlRef.current = serviceUrl;
  }, [serviceUrl]);

  const isCurrentSession = (revision: number) =>
    revision === sessionRevisionRef.current && !isDisposedRef.current;

  const emitError = useStableEffectEvent((error: SpeechRecognitionError) => {
    onError?.({ ...error, message: translate(error.message) });
  });

  const emitTranscript = useStableEffectEvent(
    (text: string, isFinal: boolean) => onTranscript?.({ text, isFinal }),
  );

  const stopWaveform = useStableEffectEvent(() => {
    if (rafRef.current != null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  });

  const stopDuration = useStableEffectEvent(() => {
    if (durationTimerRef.current != null) {
      window.clearInterval(durationTimerRef.current);
      durationTimerRef.current = null;
    }
  });

  const clearFinishTimeout = useStableEffectEvent(() => {
    if (finishTimeoutRef.current != null) {
      window.clearTimeout(finishTimeoutRef.current);
      finishTimeoutRef.current = null;
    }
  });

  const clearConnectionTimeout = useStableEffectEvent(() => {
    if (connectionTimeoutRef.current != null) {
      window.clearTimeout(connectionTimeoutRef.current);
      connectionTimeoutRef.current = null;
    }
  });

  const resetRuntimeState = useStableEffectEvent(() => {
    stopWaveform();
    stopDuration();
    clearFinishTimeout();
    clearConnectionTimeout();
    sequenceRef.current = 1;
    sendQueueRef.current = Promise.resolve();
    stopRequestedRef.current = false;
    socketReadyRef.current = false;
    ignoreSocketCloseRef.current = false;
    audioBufferRef.current = [];
    sentAudioChunkCountRef.current = 0;
    latestTranscriptRef.current = "";
    visualTimelineRef.current = createIdleBars();
    visualCursorRef.current = DEFAULT_VISUAL_BAR_COUNT - 1;
    lastVisualUpdateRef.current = 0;
    visualFloorLevelRef.current = 0;
    visualPeakLevelRef.current = 84;
    previousVisualLevelRef.current = 0;
    visualMotionPhaseRef.current = 0;
  });

  const teardownAudio = useStableEffectEvent(async () => {
    const audioContext = audioContextRef.current;
    processorRef.current?.disconnect();
    sourceRef.current?.disconnect();
    analyserRef.current?.disconnect();
    gainRef.current?.disconnect();
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    processorRef.current = null;
    sourceRef.current = null;
    analyserRef.current = null;
    gainRef.current = null;
    mediaStreamRef.current = null;
    audioContextRef.current = null;
    await audioContext?.close().catch(() => undefined);
  });

  const teardownWebSocket = useStableEffectEvent(() => {
    const socket = websocketRef.current;
    websocketRef.current = null;
    socketReadyRef.current = false;
    if (!socket) {
      return;
    }

    if (socket.readyState < WebSocket.CLOSING) {
      ignoreSocketCloseRef.current = true;
      socket.close();
    }
  });

  const teardownAll = useStableEffectEvent(async () => {
    stopWaveform();
    stopDuration();
    clearFinishTimeout();
    teardownWebSocket();
    resetRuntimeState();
    await teardownAudio();
  });

  const updateWaveform = useStableEffectEvent(() => {
    const analyser = analyserRef.current;
    if (!analyser || isDisposedRef.current) {
      return;
    }

    const frequencies = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(frequencies);
    const bucketSize = Math.max(
      1,
      Math.floor(frequencies.length / DEFAULT_VISUAL_BAR_COUNT),
    );
    const nextBarHeight = Array.from(
      { length: DEFAULT_VISUAL_BAR_COUNT },
      (_, index) => {
        const start = index * bucketSize;
        const end = Math.min(start + bucketSize, frequencies.length);
        let total = 0;
        for (let cursor = start; cursor < end; cursor += 1) {
          total += frequencies[cursor] ?? 0;
        }
        const average = total / Math.max(1, end - start);
        return average;
      },
    );
    const now = performance.now();
    const averageLevel =
      nextBarHeight.reduce((sum, value) => sum + value, 0) /
      Math.max(1, nextBarHeight.length);
    const peakLevel = nextBarHeight.reduce((max, value) => {
      return Math.max(max, value);
    }, 0);

    if (now - lastVisualUpdateRef.current >= DEFAULT_VISUAL_UPDATE_INTERVAL) {
      lastVisualUpdateRef.current = now;
      const timeline = [...visualTimelineRef.current];
      const mixedLevel = averageLevel * 0.38 + peakLevel * 0.62;
      const nextFloorLevel =
        visualFloorLevelRef.current * 0.92 + mixedLevel * 0.08;
      const nextPeakLevel = Math.max(
        mixedLevel * 1.12,
        visualPeakLevelRef.current * 0.94,
      );
      visualFloorLevelRef.current = Math.min(nextFloorLevel, mixedLevel);
      visualPeakLevelRef.current = Math.max(nextPeakLevel, 56);
      const normalizedLevel = normalizeVisualLevel(
        averageLevel,
        peakLevel,
        visualFloorLevelRef.current,
        visualPeakLevelRef.current,
        previousVisualLevelRef.current,
      );
      // 录音态即使处于静音片段，也保留轻微的呼吸感和滚动感，避免视觉上“卡死”。
      const ambientLevel =
        0.02 + ((Math.sin(visualMotionPhaseRef.current) + 1) / 2) * 0.025;
      visualMotionPhaseRef.current += 0.72;
      const level = Math.max(normalizedLevel, ambientLevel);
      previousVisualLevelRef.current = level;

      if (visualCursorRef.current >= 0) {
        timeline[visualCursorRef.current] = level;
        visualCursorRef.current -= 1;
      } else {
        timeline.shift();
        timeline.push(level);
      }

      visualTimelineRef.current = timeline;

      startTransition(() => {
        syncState((prevState) => ({
          ...prevState,
          visualBars: timeline,
        }));
      });
    }

    rafRef.current = requestAnimationFrame(() => {
      updateWaveform();
    });
  });

  const startRecordingIndicators = useStableEffectEvent(() => {
    if (durationTimerRef.current == null) {
      durationTimerRef.current = window.setInterval(() => {
        syncState((prevState) => ({
          ...prevState,
          durationSeconds: prevState.durationSeconds + 1,
        }));
      }, 1000);
    }

    if (rafRef.current == null) {
      updateWaveform();
    }
  });

  const enqueueSend = useStableEffectEvent(
    (factory: () => Promise<Uint8Array>) => {
      const revision = sessionRevisionRef.current;
      const socket = websocketRef.current;
      sendQueueRef.current = sendQueueRef.current.then(async () => {
        if (!isCurrentSession(revision) || socket !== websocketRef.current)
          return;
        if (!socket || socket.readyState !== WebSocket.OPEN) {
          throw new Error("WebSocket 尚未建立连接。");
        }
        const payload = await factory();
        if (!isCurrentSession(revision) || socket !== websocketRef.current)
          return;
        socket.send(payload as unknown as ArrayBuffer);
      });

      return sendQueueRef.current;
    },
  );

  const flushBufferedAudio = useStableEffectEvent(async (isLast: boolean) => {
    const buffered = audioBufferRef.current;
    if (!buffered.length && !isLast) {
      return;
    }

    const payload = Uint8Array.from(buffered);
    audioBufferRef.current = [];
    const sequence = sequenceRef.current;
    sequenceRef.current += 1;
    if (payload.length > 0 || isLast) {
      sentAudioChunkCountRef.current += 1;
    }

    await enqueueSend(() => buildAudioRequest(sequence, payload, isLast));
  });

  const applySpeech = useStableEffectEvent((transcript: string) => {
    latestTranscriptRef.current = transcript;
    startTransition(() => {
      syncState((prevState) => ({
        ...prevState,
        interimTranscript: transcript,
        finalTranscript: "",
      }));
    });
    emitTranscript(transcript, false);
  });

  const finalizeRecorded = useStableEffectEvent(async (transcript: string) => {
    const revision = sessionRevisionRef.current;
    const finalTranscript = transcript.trim();
    await teardownAll();
    if (!isCurrentSession(revision)) return;

    if (!finalTranscript) {
      emitError(
        createVoiceInputError("empty_result", DEFAULT_EMPTY_RESULT_MESSAGE),
      );
      syncState((prevState) => ({
        ...prevState,
        status: "error",
        errorMessage: translate(DEFAULT_EMPTY_RESULT_MESSAGE),
        visualBars: createIdleBars(),
      }));
      return;
    }

    emitTranscript(finalTranscript, true);
    syncState((prevState) => ({
      ...prevState,
      // 结束录音后直接回到 idle，输入框中保留最终文本。
      status: "idle",
      interimTranscript: finalTranscript,
      finalTranscript,
      errorMessage: "",
      visualBars: createIdleBars(),
    }));
  });

  const finalizeError = useStableEffectEvent(
    async (input: string | SpeechRecognitionError) => {
      const revision = sessionRevisionRef.current;
      const error =
        typeof input === "string" ? resolveVoiceInputError(input) : input;

      await teardownAll();
      if (!isCurrentSession(revision)) return;
      emitError(error);
      syncState((prevState) => ({
        ...prevState,
        status: "error",
        errorMessage: translate(error.message),
        visualBars: createIdleBars(),
      }));
    },
  );

  const ensureBrowserSupport = useStableEffectEvent(() => {
    const currentServiceUrl = serviceUrlRef.current.trim();
    if (!currentServiceUrl) {
      throw new Error("请先配置语音识别服务地址或 apiKey。");
    }

    if (!window.isSecureContext) {
      throw new Error("语音识别需要在安全上下文中运行（HTTPS 或 localhost）。");
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("当前浏览器不支持麦克风采集。");
    }

    if (typeof AudioContext === "undefined") {
      throw new Error("当前浏览器不支持 Web Audio API。");
    }

    if (!supportsCompressionStreams()) {
      throw new Error("当前浏览器不支持 Gzip 压缩流。");
    }
  });

  const handleSocketMessage = useStableEffectEvent(
    async (event: MessageEvent, revision: number, socket: WebSocket) => {
      const response = await parseServerResponse(
        await toUint8Array(event.data),
      );
      if (!isCurrentSession(revision) || socket !== websocketRef.current)
        return;

      if (stateRef.current.status === "starting") {
        clearConnectionTimeout();
        socketReadyRef.current = true;
        startTransition(() => {
          syncState((prevState) => ({
            ...prevState,
            status: "recording",
            errorMessage: "",
          }));
        });
        startRecordingIndicators();
      }

      if (response.code !== 0) {
        await finalizeError(
          createVoiceInputError(
            "transport",
            extractErrorMessage(response.payloadMessage),
          ),
        );
        return;
      }

      const transcript = response.result?.text?.trim() ?? "";
      if (transcript) {
        applySpeech(transcript);
      }

      // 转写回调可能同步取消或替换当前会话。
      if (!isCurrentSession(revision) || socket !== websocketRef.current)
        return;

      if (response.isLastPackage) {
        await finalizeRecorded(transcript || latestTranscriptRef.current);
      }
    },
  );

  const createAudioGraph = useStableEffectEvent(async (revision: number) => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    if (!isCurrentSession(revision)) {
      stream.getTracks().forEach((track) => track.stop());
      return false;
    }
    mediaStreamRef.current = stream;
    const audioContext = new AudioContext();
    audioContextRef.current = audioContext;
    const analyser = audioContext.createAnalyser();
    const processor = audioContext.createScriptProcessor(4096, 1, 1);
    const source = audioContext.createMediaStreamSource(stream);
    const gain = audioContext.createGain();

    analyser.fftSize = 256;
    gain.gain.value = 0;
    source.connect(analyser);
    analyser.connect(processor);
    processor.connect(gain);
    gain.connect(audioContext.destination);

    processor.onaudioprocess = (audioEvent) => {
      if (
        !isCurrentSession(revision) ||
        !socketReadyRef.current ||
        stopRequestedRef.current
      ) {
        return;
      }

      const channelData = audioEvent.inputBuffer.getChannelData(0);
      const pcm16 = resampleToPcm16(
        channelData,
        audioContext.sampleRate,
        sampleRate,
      );
      audioBufferRef.current.push(...Array.from(pcm16));

      const bytesPerSegment = Math.floor(
        (sampleRate * 2 * segmentDuration) / 1000,
      );
      while (audioBufferRef.current.length >= bytesPerSegment) {
        const chunk = audioBufferRef.current.splice(0, bytesPerSegment);
        const sequence = sequenceRef.current;
        sequenceRef.current += 1;
        sentAudioChunkCountRef.current += 1;
        void enqueueSend(() =>
          buildAudioRequest(sequence, Uint8Array.from(chunk), false),
        ).catch((error: unknown) => {
          if (isCurrentSession(revision))
            void finalizeError(resolveVoiceInputError(error));
        });
      }
    };

    analyserRef.current = analyser;
    processorRef.current = processor;
    sourceRef.current = source;
    gainRef.current = gain;
    return true;
  });

  const start = useStableEffectEvent(async () => {
    if (isDisposedRef.current) return;
    const revision = ++sessionRevisionRef.current;
    try {
      const currentServiceUrl = serviceUrlRef.current.trim();
      ensureBrowserSupport();
      await teardownAll();
      if (!isCurrentSession(revision)) return;

      syncState({
        status: "starting",
        interimTranscript: "",
        finalTranscript: "",
        durationSeconds: 0,
        errorMessage: "",
        visualBars: createIdleBars(),
      });

      if (!(await createAudioGraph(revision))) return;
      if (!isCurrentSession(revision)) return;

      const socket = new WebSocket(currentServiceUrl);
      socket.binaryType = "arraybuffer";
      websocketRef.current = socket;
      connectionTimeoutRef.current = window.setTimeout(() => {
        if (
          websocketRef.current === socket &&
          stateRef.current.status === "starting"
        ) {
          void finalizeError(DEFAULT_CONNECTION_TIMEOUT_MESSAGE);
        }
      }, DEFAULT_CONNECTION_TIMEOUT_MS);

      socket.onopen = () => {
        if (!isCurrentSession(revision) || socket !== websocketRef.current)
          return;
        const sequence = sequenceRef.current;
        sequenceRef.current += 1;
        void enqueueSend(() =>
          buildFullRequest(sequence, sampleRate, language),
        ).catch((error: unknown) => {
          if (isCurrentSession(revision))
            void finalizeError(resolveVoiceInputError(error));
        });
      };

      socket.onmessage = (event) => {
        void handleSocketMessage(event, revision, socket).catch(
          (error: unknown) => {
            if (isCurrentSession(revision) && socket === websocketRef.current) {
              void finalizeError(resolveVoiceInputError(error));
            }
          },
        );
      };

      socket.onerror = () => {
        if (
          isCurrentSession(revision) &&
          socket === websocketRef.current &&
          !ignoreSocketCloseRef.current
        ) {
          void finalizeError(DEFAULT_ERROR_MESSAGE);
        }
      };

      socket.onclose = () => {
        if (
          !isCurrentSession(revision) ||
          socket !== websocketRef.current ||
          ignoreSocketCloseRef.current
        ) {
          return;
        }

        if (stopRequestedRef.current) {
          const transcript =
            latestTranscriptRef.current ||
            stateRef.current.finalTranscript ||
            stateRef.current.interimTranscript;
          void finalizeRecorded(transcript);
          return;
        }

        const isTransient =
          stateRef.current.status === "starting" ||
          stateRef.current.status === "recording";
        if (isTransient) {
          void finalizeError(DEFAULT_ERROR_MESSAGE);
        }
      };
    } catch (error) {
      if (isCurrentSession(revision))
        await finalizeError(resolveVoiceInputError(error));
    }
  });

  const stop = useStableEffectEvent(async () => {
    const revision = sessionRevisionRef.current;
    if (
      stateRef.current.status !== "recording" &&
      stateRef.current.status !== "starting"
    ) {
      return;
    }

    if (!websocketRef.current) {
      await cancel();
      return;
    }

    stopRequestedRef.current = true;
    stopWaveform();
    stopDuration();

    try {
      if (!socketReadyRef.current) {
        clearFinishTimeout();
        finishTimeoutRef.current = window.setTimeout(() => {
          if (isCurrentSession(revision))
            void finalizeRecorded(latestTranscriptRef.current);
        }, 2000);
        return;
      }

      if (
        !audioBufferRef.current.length &&
        sentAudioChunkCountRef.current === 0 &&
        !latestTranscriptRef.current
      ) {
        await finalizeError(
          createVoiceInputError("empty_result", DEFAULT_EMPTY_RESULT_MESSAGE),
        );
        return;
      }

      await flushBufferedAudio(true);
      if (!isCurrentSession(revision)) return;
      clearFinishTimeout();
      finishTimeoutRef.current = window.setTimeout(() => {
        if (isCurrentSession(revision))
          void finalizeRecorded(latestTranscriptRef.current);
      }, 4000);
    } catch (error) {
      if (isCurrentSession(revision))
        await finalizeError(resolveVoiceInputError(error));
    }
  });

  const cancel = useStableEffectEvent(async () => {
    const revision = ++sessionRevisionRef.current;
    await teardownAll();
    if (!isCurrentSession(revision)) return;
    syncState({
      ...INITIAL_STATE,
      visualBars: createIdleBars(),
    });
  });

  const dismiss = useStableEffectEvent(async () => {
    if (
      stateRef.current.status === "starting" ||
      stateRef.current.status === "recording"
    ) {
      await cancel();
      return;
    }

    const revision = ++sessionRevisionRef.current;
    await teardownAll();
    if (!isCurrentSession(revision)) return;
    syncState({
      ...INITIAL_STATE,
      visualBars: createIdleBars(),
    });
  });

  const retry = useStableEffectEvent(async () => {
    const revision = sessionRevisionRef.current + 1;
    await dismiss();
    if (isCurrentSession(revision)) await start();
  });

  useEffect(() => {
    isDisposedRef.current = false;
    return () => {
      isDisposedRef.current = true;
      sessionRevisionRef.current += 1;
      void teardownAll();
    };
  }, [teardownAll]);

  return {
    state,
    actions: {
      start,
      stop,
      cancel,
      dismiss,
      retry,
    } satisfies SpeechRecognitionActions,
  };
};
