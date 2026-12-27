import {
  asNonEmptyString,
  asRecord,
  extractErrorMessage,
  finalizeToolInput,
  parseEventJson,
  parseToolInput,
  stopEventsOnAbort,
  toToolEvent,
  type StreamToolState,
  type VikingBotProtocolAdapterOptions,
  type VikingBotProtocolStreamInput,
} from './protocol-common.js';
import { readProtocolSseFrames } from './sse-frames.js';
import type { VikingBotChatEvent } from '../types.js';

function extractDeltaText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  let text = '';
  for (const item of value) {
    const record = asRecord(item);
    if (typeof record?.text === 'string') text += record.text;
  }
  return text;
}

function* settlePendingTools(
  tools: Map<string, StreamToolState>,
): Generator<VikingBotChatEvent> {
  for (const tool of tools.values()) {
    if (tool.settled) continue;
    tool.settled = true;
    yield toToolEvent(tool, 'completed', finalizeToolInput(tool.argsBuffer));
  }
}

async function* readChatCompletionsEventsUnchecked(
  source: VikingBotProtocolStreamInput,
  signal?: AbortSignal,
): AsyncGenerator<VikingBotChatEvent> {
  const tools = new Map<string, StreamToolState>();
  let sawFinishReason = false;
  let reasoningSeq = 0;
  let inReasoning = false;

  const endReasoningSegment = () => {
    if (!inReasoning) return;
    inReasoning = false;
    reasoningSeq += 1;
  };

  for await (const frame of readProtocolSseFrames(source, signal)) {
    if (!frame.data) continue;
    if (frame.data === '[DONE]') {
      yield* settlePendingTools(tools);
      yield { type: 'complete' };
      return;
    }

    const chunk = parseEventJson(frame.data, 'OpenAI Chat Completions');
    if (chunk.error) {
      throw new Error(
        extractErrorMessage(chunk, 'OpenAI Chat Completions stream failed'),
      );
    }

    const choice = Array.isArray(chunk.choices)
      ? asRecord(chunk.choices[0])
      : undefined;
    if (!choice) continue;

    const delta = asRecord(choice.delta);
    if (delta) {
      const reasoning =
        asNonEmptyString(delta.reasoning_content) ??
        asNonEmptyString(delta.reasoning) ??
        asNonEmptyString(delta.thinking);
      if (reasoning) {
        inReasoning = true;
        yield {
          type: 'reasoning',
          text: reasoning,
          delta: true,
          id: `chat-reasoning-${reasoningSeq}`,
        };
      }

      for (const field of [delta.content, delta.refusal]) {
        const text = extractDeltaText(field);
        if (text) {
          endReasoningSegment();
          yield { type: 'text', text, delta: true };
        }
      }

      const rawCalls: unknown[] = Array.isArray(delta.tool_calls)
        ? delta.tool_calls
        : delta.function_call
          ? [{ index: 0, function: delta.function_call }]
          : [];
      for (const rawCall of rawCalls) {
        const call = asRecord(rawCall);
        if (!call) continue;
        const incomingId = asNonEmptyString(call.id);
        const key =
          typeof call.index === 'number'
            ? `index:${call.index}`
            : incomingId
              ? `id:${incomingId}`
              : 'index:0';
        const fn = asRecord(call.function);
        const incomingName = asNonEmptyString(fn?.name);
        const incomingArgs =
          typeof fn?.arguments === 'string' ? fn.arguments : '';

        let tool = tools.get(key);
        if (tool && incomingId && tool.id !== incomingId) {
          if (!tool.settled) {
            tool.settled = true;
            yield toToolEvent(
              tool,
              'completed',
              finalizeToolInput(tool.argsBuffer),
            );
          }
          tool = undefined;
        }

        if (!tool) {
          tool = {
            id: incomingId ?? `chat-tool-${key}`,
            name: incomingName ?? '',
            argsBuffer: '',
            settled: false,
          };
          tools.set(key, tool);
        } else if (!tool.name && incomingName) {
          tool.name = incomingName;
        }

        tool.argsBuffer += incomingArgs;
        endReasoningSegment();
        yield toToolEvent(tool, 'running', parseToolInput(tool.argsBuffer));
      }
    }

    const finishReason = asNonEmptyString(choice.finish_reason);
    if (finishReason === 'error') {
      throw new Error(
        extractErrorMessage(
          choice,
          'OpenAI Chat Completions stream failed (finish_reason: error)',
        ),
      );
    }
    if (finishReason) {
      yield* settlePendingTools(tools);
      sawFinishReason = true;
    }
  }

  if (signal?.aborted) return;
  if (sawFinishReason) {
    yield* settlePendingTools(tools);
    yield { type: 'complete' };
  }
}

export function readVikingBotOpenAIChatCompletionsEvents(
  source: VikingBotProtocolStreamInput,
  options?: VikingBotProtocolAdapterOptions,
): AsyncGenerator<VikingBotChatEvent> {
  return stopEventsOnAbort(
    readChatCompletionsEventsUnchecked(source, options?.signal),
    options?.signal,
  );
}
