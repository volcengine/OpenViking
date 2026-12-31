/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
enum ProtocolVersion {
  V1 = 0b0001,
}

export const MessageType = {
  CLIENT_FULL_REQUEST: 0b0001,
  CLIENT_AUDIO_ONLY_REQUEST: 0b0010,
  SERVER_FULL_RESPONSE: 0b1001,
  SERVER_ERROR_RESPONSE: 0b1111,
} as const;
type MessageType = (typeof MessageType)[keyof typeof MessageType];

enum MessageTypeSpecificFlags {
  NO_SEQUENCE = 0b0000,
  POS_SEQUENCE = 0b0001,
  NEG_WITH_SEQUENCE = 0b0011,
}

export const SerializationType = {
  NONE: 0b0000,
  JSON: 0b0001,
} as const;
type SerializationType = (typeof SerializationType)[keyof typeof SerializationType];

export const CompressionType = {
  NONE: 0b0000,
  GZIP: 0b0001,
} as const;
type CompressionType = (typeof CompressionType)[keyof typeof CompressionType];

export const supportsCompressionStreams = () => {
  return typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';
};

const transformBytes = async (bytes: Uint8Array, stream: CompressionStream | DecompressionStream) => {
  const normalizedBytes = Uint8Array.from(bytes);
  const readable = (
    new Blob([normalizedBytes]).stream() as unknown as ReadableStream<BufferSource>
  ).pipeThrough(stream);
  const transformed = await new Response(readable).arrayBuffer();
  return new Uint8Array(transformed);
};

const gzipCompress = async (bytes: Uint8Array) => {
  if (!supportsCompressionStreams()) {
    throw new Error('当前浏览器不支持 CompressionStream。');
  }

  return transformBytes(bytes, new CompressionStream('gzip'));
};

export const gzipDecompress = async (bytes: Uint8Array) => {
  if (!supportsCompressionStreams()) {
    throw new Error('当前浏览器不支持 DecompressionStream。');
  }

  return transformBytes(bytes, new DecompressionStream('gzip'));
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
      uid: 'agentic-design-demo',
    },
    audio: {
      format: 'pcm',
      codec: 'raw',
      rate: sampleRate,
      bits: 16,
      channel: 1,
      ...(language ? { language } : {}),
    },
    request: {
      model_name: 'bigmodel',
      enable_itn: true,
      enable_punc: true,
      enable_ddc: true,
      show_utterances: true,
      enable_nonstream: false,
    },
  };
};

export const buildFullRequest = async (sequence: number, sampleRate: number, language?: string) => {
  const header = makeHeader(
    MessageType.CLIENT_FULL_REQUEST,
    MessageTypeSpecificFlags.POS_SEQUENCE,
    SerializationType.JSON,
    CompressionType.GZIP,
  );
  const payload = await gzipCompress(
    new TextEncoder().encode(JSON.stringify(createFullRequestPayload(sampleRate, language))),
  );
  const request = new Uint8Array(header.length + 4 + 4 + payload.length);

  request.set(header, 0);
  setInt32(request, 4, sequence);
  setUint32(request, 8, payload.length);
  request.set(payload, 12);

  return request;
};

export const buildAudioRequest = async (sequence: number, audioChunk: Uint8Array, isLast: boolean) => {
  const header = makeHeader(
    MessageType.CLIENT_AUDIO_ONLY_REQUEST,
    isLast ? MessageTypeSpecificFlags.NEG_WITH_SEQUENCE : MessageTypeSpecificFlags.POS_SEQUENCE,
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
