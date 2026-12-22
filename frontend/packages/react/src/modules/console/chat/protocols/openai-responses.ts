import {
  asNonEmptyString,
  asRecord,
  extractErrorMessage,
  parseEventJson,
  stopEventsOnAbort,
  stringifyValue,
  toToolEvent,
  type VikingBotProtocolAdapterOptions,
  type VikingBotProtocolStreamInput,
} from './protocol-common.js';
import {
  REASONING_DELTAS,
  REASONING_DONES,
  ResponsesContentTracker,
} from './openai-responses-content.js';
import {
  RESPONSES_TOOL_TYPES,
  ResponsesToolRegistry,
} from './openai-responses-items.js';
import { readProtocolSseFrames } from './sse-frames.js';
import type { VikingBotChatEvent } from '../types.js';

const RESPONSES_ARGS_DELTA = new Set([
  'response.function_call_arguments.delta',
  'response.mcp_call_arguments.delta',
  'response.custom_tool_call_input.delta',
  'response.code_interpreter_call_code.delta',
]);

const RESPONSES_ARGS_DONE = new Set([
  'response.function_call_arguments.done',
  'response.mcp_call_arguments.done',
  'response.custom_tool_call_input.done',
  'response.code_interpreter_call_code.done',
]);

async function* readResponsesEventsUnchecked(
  source: VikingBotProtocolStreamInput,
  signal?: AbortSignal,
): AsyncGenerator<VikingBotChatEvent> {
  const content = new ResponsesContentTracker();
  const tools = new ResponsesToolRegistry();
  let terminal = false;

  for await (const frame of readProtocolSseFrames(source, signal)) {
    if (!frame.data) continue;
    if (frame.data === '[DONE]') {
      if (!terminal) {
        yield* tools.settlePending();
        yield { type: 'complete' };
      }
      return;
    }

    const event = parseEventJson(frame.data, 'OpenAI Responses');
    const type = asNonEmptyString(event.type) ?? frame.event;

    if (
      type === 'response.output_text.delta' ||
      type === 'response.refusal.delta'
    ) {
      yield* content.onTextDelta(event, type.includes('refusal'));
    } else if (
      type === 'response.output_text.done' ||
      type === 'response.refusal.done'
    ) {
      yield* content.onTextDone(event, type.includes('refusal'));
    } else if (type && REASONING_DELTAS.has(type)) {
      yield* content.onReasoningDelta(event, type);
    } else if (type && REASONING_DONES.has(type)) {
      yield* content.onReasoningDone(event, type);
    } else if (type === 'response.output_item.added') {
      const item = asRecord(event.item);
      const itemType = asNonEmptyString(item?.type);
      const outputIndex =
        typeof event.output_index === 'number' ? event.output_index : undefined;
      if (!item || !itemType) continue;
      if (itemType === 'reasoning') {
        yield* content.emitReasoningItem(item, outputIndex);
      } else if (RESPONSES_TOOL_TYPES.has(itemType)) {
        const tool = tools.ensureFromItem(item, outputIndex);
        yield toToolEvent(tool, 'running', tools.resolveInput(tool));
      }
    } else if (type && RESPONSES_ARGS_DELTA.has(type)) {
      const tool = tools.ensureFromArgs(event, type);
      const delta = typeof event.delta === 'string' ? event.delta : '';
      tool.argsBuffer += delta;
      yield toToolEvent(tool, 'running', tools.parseStreamingInput(tool));
    } else if (type && RESPONSES_ARGS_DONE.has(type)) {
      const tool = tools.ensureFromArgs(event, type);
      const raw =
        typeof event.arguments === 'string'
          ? event.arguments
          : typeof event.input === 'string'
            ? event.input
            : typeof event.code === 'string'
              ? event.code
              : undefined;
      if (raw !== undefined) tool.argsBuffer = raw;
      const nextName = asNonEmptyString(event.name);
      if (nextName && tool.name === tool.itemType) tool.name = nextName;
      yield toToolEvent(tool, 'running', tools.resolveInput(tool));
    } else if (
      type === 'response.mcp_call.completed' ||
      type === 'response.mcp_call.failed'
    ) {
      yield* tools.handleMcpEvent(event, type === 'response.mcp_call.failed');
    } else if (type === 'response.output_item.done') {
      const item = asRecord(event.item);
      const itemType = asNonEmptyString(item?.type);
      const outputIndex =
        typeof event.output_index === 'number' ? event.output_index : undefined;
      if (!item || !itemType) continue;
      if (
        itemType === 'function_call_output' ||
        itemType === 'mcp_call_output'
      ) {
        const callId =
          asNonEmptyString(item.call_id) ?? asNonEmptyString(item.id);
        if (!callId) continue;
        const linked = tools.findByCallId(callId);
        if (linked) {
          linked.settled = true;
          linked.hasResult = true;
        }
        const isError = Boolean(item.error) || item.status === 'failed';
        const fallbackOut = stringifyValue(item.output ?? item.content ?? '');
        const output = isError
          ? extractErrorMessage(item, fallbackOut)
          : fallbackOut;
        yield {
          type: 'tool-result',
          id: linked?.id ?? callId,
          output,
          isError,
        };
      } else if (RESPONSES_TOOL_TYPES.has(itemType)) {
        yield* tools.finishToolItem(item, outputIndex);
      } else if (itemType === 'reasoning') {
        yield* content.emitReasoningItem(item, outputIndex);
      } else if (itemType === 'message') {
        yield* content.emitMessageDone(item, outputIndex);
      }
    } else if (type === 'response.completed') {
      if (!terminal) {
        terminal = true;
        yield* tools.settlePending();
        yield { type: 'complete' };
      }
    } else if (type === 'response.incomplete') {
      if (!terminal) {
        terminal = true;
        const resp = asRecord(event.response);
        const details = asRecord(
          resp?.incomplete_details ?? event.incomplete_details,
        );
        if (details?.reason === 'cancelled') {
          yield { type: 'interrupted' };
        } else {
          yield* tools.settlePending();
          yield { type: 'complete' };
        }
      }
    } else if (type === 'response.failed' || type === 'error') {
      throw new Error(
        extractErrorMessage(event, 'OpenAI Responses stream failed'),
      );
    }
  }
}

export function readVikingBotOpenAIResponsesEvents(
  source: VikingBotProtocolStreamInput,
  options?: VikingBotProtocolAdapterOptions,
): AsyncGenerator<VikingBotChatEvent> {
  return stopEventsOnAbort(
    readResponsesEventsUnchecked(source, options?.signal),
    options?.signal,
  );
}
