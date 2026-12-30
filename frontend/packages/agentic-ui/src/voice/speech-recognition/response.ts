/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { MessageType, SerializationType, CompressionType, gzipDecompress } from './request.js';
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

export const toUint8Array = async (data: Blob | ArrayBuffer) => {
  const buffer = data instanceof Blob ? await data.arrayBuffer() : data;
  return new Uint8Array(buffer);
};

const readJsonPayload = (payload: Uint8Array): unknown => {
  const text = new TextDecoder().decode(payload);
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
};

const extractResult = (payload: unknown): VolcSpeechResult | null => {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  const root = payload as Record<string, unknown>;
  const result = root.result;
  if (!result || typeof result !== 'object') {
    return null;
  }

  const record = result as Record<string, unknown>;
  const text = typeof record.text === 'string' ? record.text : '';
  return { text };
};

export const parseServerResponse = async (bytes: Uint8Array): Promise<VolcSpeechResponse> => {
  if (bytes.length < 4) {
    return {
      code: 0,
      isLastPackage: false,
      payloadSequence: 0,
      payloadMessage: null,
      result: null,
    };
  }

  const byte0 = bytes[0];
  const byte1 = bytes[1];
  const byte2 = bytes[2];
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

  const payloadMessage = serializationMethod === SerializationType.JSON ? readJsonPayload(payload) : payload;

  return {
    code,
    isLastPackage,
    payloadSequence,
    payloadMessage,
    result: extractResult(payloadMessage),
  };
};
