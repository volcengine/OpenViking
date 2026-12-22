import type { OvStreamEvent } from '../../../../client/types.js';
import type { VikingBotToolPart } from '../../../../components/viking-bot/model.js';
import type { VikingBotChatEvent } from '../types.js';

export type VikingBotProtocolStreamInput =
  Response | ReadableStream<Uint8Array> | AsyncIterable<OvStreamEvent>;

export interface VikingBotProtocolAdapterOptions {
  /** 中止信号，取消时停止读取并释放底层流。Abort signal to stop reading and cancel the stream. */
  signal?: AbortSignal;
}

export const asRecord = (
  value: unknown,
): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

export const stringifyValue = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : value === undefined || value === null
      ? ''
      : JSON.stringify(value);

export function parseEventJson(
  data: string,
  protocol: string,
): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(data);
    const record = asRecord(parsed);
    if (!record) {
      throw new Error(`Invalid ${protocol} stream event`);
    }
    return record;
  } catch (error) {
    throw new Error(`Invalid ${protocol} stream event`, { cause: error });
  }
}

export function parseToolInput(
  raw: string,
): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return asRecord(parsed) ?? { raw };
  } catch {
    return { raw };
  }
}

export function finalizeToolInput(
  raw: string,
  initial?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return raw ? parseToolInput(raw) : initial;
}

export function extractErrorMessage(
  payload: unknown,
  fallback = 'Stream failed',
): string {
  const record = asRecord(payload);
  if (!record) return asNonEmptyString(payload) ?? fallback;
  const response = asRecord(record.response);
  const error = asRecord(response?.error ?? record.error);
  const message =
    asNonEmptyString(error?.message) ??
    asNonEmptyString(record.message) ??
    asNonEmptyString(record.error);
  const type = asNonEmptyString(error?.type);
  const code = asNonEmptyString(error?.code) ?? asNonEmptyString(record.code);
  if (message) {
    return type && !message.includes(type) ? `${type}: ${message}` : message;
  }
  return type ?? code ?? fallback;
}

export interface StreamToolState {
  id: string;
  itemId?: string;
  name: string;
  itemType?: string;
  server?: string;
  argsBuffer: string;
  initialInput?: Record<string, unknown>;
  isCodeInterpreter?: boolean;
  settled: boolean;
}

export function toToolEvent(
  tool: StreamToolState,
  status: VikingBotToolPart['status'],
  input?: Record<string, unknown>,
): Extract<VikingBotChatEvent, { type: 'tool' }> {
  return {
    type: 'tool',
    part: {
      type: 'tool',
      id: tool.id,
      name: tool.name || 'tool',
      ...(tool.server && { server: tool.server }),
      status,
      ...(input && { input }),
    },
  };
}

export async function* stopEventsOnAbort(
  events: AsyncGenerator<VikingBotChatEvent>,
  signal?: AbortSignal,
): AsyncGenerator<VikingBotChatEvent> {
  let finished = false;
  try {
    for (;;) {
      if (signal?.aborted) return;
      const next = await events.next();
      if (next.done) {
        finished = true;
        return;
      }
      if (signal?.aborted) return;
      yield next.value;
    }
  } finally {
    if (!finished) {
      await events.return?.(undefined).catch(() => {});
    }
  }
}
