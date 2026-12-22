import {
  asNonEmptyString,
  asRecord,
  extractErrorMessage,
  parseEventJson,
  parseToolInput,
  stopEventsOnAbort,
  stringifyValue,
  toToolEvent,
  type StreamToolState,
  type VikingBotProtocolAdapterOptions,
  type VikingBotProtocolStreamInput,
} from './protocol-common.js';
import { readProtocolSseFrames } from './sse-frames.js';
import type { VikingBotChatEvent } from '../types.js';

type AnthropicBlock =
  | { kind: 'text' }
  | { kind: 'thinking'; id: string }
  | { kind: 'redacted_thinking' }
  | ({ kind: 'tool'; hasInputDelta: boolean } & StreamToolState);

const TOOL_BLOCK_TYPES = new Set([
  'tool_use',
  'server_tool_use',
  'mcp_tool_use',
]);
const TOOL_RESULT_BLOCK_TYPES = new Set([
  'tool_result',
  'mcp_tool_result',
  'web_search_tool_result',
]);

function extractAnthropicResultOutput(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return stringifyValue(content);
  const texts: string[] = [];
  for (const item of content) {
    const block = asRecord(item);
    if (block?.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    } else {
      return JSON.stringify(content);
    }
  }
  return texts.length > 0 ? texts.join('\n') : JSON.stringify(content);
}

function* settleAnthropicTools(
  blocks: Map<number, AnthropicBlock>,
): Generator<VikingBotChatEvent> {
  for (const block of blocks.values()) {
    if (block.kind !== 'tool' || block.settled) continue;
    block.settled = true;
    const input = block.hasInputDelta
      ? parseToolInput(block.argsBuffer)
      : block.initialInput;
    yield toToolEvent(block, 'completed', input);
  }
}

async function* readAnthropicEventsUnchecked(
  source: VikingBotProtocolStreamInput,
  signal?: AbortSignal,
): AsyncGenerator<VikingBotChatEvent> {
  const blocks = new Map<number, AnthropicBlock>();
  let messageId = 'anthropic';
  let terminal = false;

  for await (const frame of readProtocolSseFrames(source, signal)) {
    if (!frame.data) continue;
    if (frame.data === '[DONE]') {
      if (!terminal) {
        yield* settleAnthropicTools(blocks);
        yield { type: 'complete' };
      }
      return;
    }

    const event = parseEventJson(frame.data, 'Anthropic Messages');
    const type = asNonEmptyString(event.type) ?? frame.event;
    if (type === 'ping' || type === 'message_delta') continue;

    if (type === 'message_start') {
      messageId = asNonEmptyString(asRecord(event.message)?.id) ?? messageId;
    } else if (type === 'content_block_start') {
      const index = typeof event.index === 'number' ? event.index : 0;
      const block = asRecord(event.content_block);
      const blockType = asNonEmptyString(block?.type);
      if (!block || !blockType) continue;
      if (blockType === 'text') {
        blocks.set(index, { kind: 'text' });
        const text = asNonEmptyString(block.text);
        if (text) yield { type: 'text', text, delta: true };
      } else if (blockType === 'thinking') {
        const id = `${messageId}:thinking:${index}`;
        blocks.set(index, { kind: 'thinking', id });
        const thinking = asNonEmptyString(block.thinking);
        if (thinking)
          yield { type: 'reasoning', text: thinking, delta: true, id };
      } else if (blockType === 'redacted_thinking') {
        blocks.set(index, { kind: 'redacted_thinking' });
      } else if (TOOL_BLOCK_TYPES.has(blockType)) {
        const initialInput = asRecord(block.input);
        const hasNonEmpty = Boolean(
          initialInput && Object.keys(initialInput).length,
        );
        const toolState: AnthropicBlock = {
          kind: 'tool',
          id: asNonEmptyString(block.id) ?? `anthropic-tool-${index}`,
          name: asNonEmptyString(block.name) ?? 'tool',
          server: asNonEmptyString(block.server_name),
          argsBuffer: '',
          initialInput,
          hasInputDelta: false,
          settled: false,
        };
        blocks.set(index, toolState);
        yield toToolEvent(
          toolState,
          'running',
          hasNonEmpty ? initialInput : undefined,
        );
      } else if (TOOL_RESULT_BLOCK_TYPES.has(blockType)) {
        const toolUseId = asNonEmptyString(block.tool_use_id);
        if (!toolUseId) continue;
        const isError =
          Boolean(block.is_error) ||
          asRecord(block.content)?.type === 'web_search_tool_result_error';
        yield {
          type: 'tool-result',
          id: toolUseId,
          output: extractAnthropicResultOutput(block.content),
          isError,
        };
      }
    } else if (type === 'content_block_delta') {
      const index = typeof event.index === 'number' ? event.index : 0;
      const delta = asRecord(event.delta);
      const deltaType = asNonEmptyString(delta?.type);
      if (!delta || !deltaType) continue;
      const tracked = blocks.get(index);
      if (deltaType === 'text_delta') {
        const text = asNonEmptyString(delta.text);
        if (text) yield { type: 'text', text, delta: true };
      } else if (deltaType === 'thinking_delta') {
        const thinking = asNonEmptyString(delta.thinking);
        if (thinking) {
          const id =
            tracked?.kind === 'thinking'
              ? tracked.id
              : `${messageId}:thinking:${index}`;
          yield { type: 'reasoning', text: thinking, delta: true, id };
        }
      } else if (deltaType === 'input_json_delta') {
        const partial = delta.partial_json;
        if (
          tracked?.kind === 'tool' &&
          typeof partial === 'string' &&
          partial.length > 0
        ) {
          tracked.argsBuffer += partial;
          tracked.hasInputDelta = true;
          yield toToolEvent(
            tracked,
            'running',
            parseToolInput(tracked.argsBuffer),
          );
        }
      }
    } else if (type === 'content_block_stop') {
      const index = typeof event.index === 'number' ? event.index : 0;
      const tracked = blocks.get(index);
      if (tracked?.kind === 'tool' && !tracked.settled) {
        tracked.settled = true;
        const input = tracked.hasInputDelta
          ? parseToolInput(tracked.argsBuffer)
          : tracked.initialInput;
        yield toToolEvent(tracked, 'completed', input);
      }
      blocks.delete(index);
    } else if (type === 'message_stop') {
      if (!terminal) {
        terminal = true;
        yield* settleAnthropicTools(blocks);
        yield { type: 'complete' };
      }
    } else if (type === 'error') {
      throw new Error(extractErrorMessage(event, 'Anthropic stream failed'));
    }
  }
}

export function readVikingBotAnthropicMessagesEvents(
  source: VikingBotProtocolStreamInput,
  options?: VikingBotProtocolAdapterOptions,
): AsyncGenerator<VikingBotChatEvent> {
  return stopEventsOnAbort(
    readAnthropicEventsUnchecked(source, options?.signal),
    options?.signal,
  );
}
