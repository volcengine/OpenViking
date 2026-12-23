import type { VikingBotChatEvent } from '../types.js';
import {
  asNonEmptyString,
  asRecord,
  extractErrorMessage,
  finalizeToolInput,
  parseToolInput,
  stringifyValue,
  toToolEvent,
  type StreamToolState,
} from './protocol-common.js';

export const RESPONSES_TOOL_TYPES = new Set([
  'function_call',
  'custom_tool_call',
  'mcp_call',
  'web_search_call',
  'file_search_call',
  'code_interpreter_call',
]);

export interface ResponsesToolState extends StreamToolState {
  hasResult?: boolean;
}

const rawItemArgs = (item: Record<string, unknown>) =>
  [item.arguments, item.input, item.code].find(
    (v): v is string => typeof v === 'string',
  );

const inferType = (eventType: string) =>
  (['code_interpreter', 'mcp_call', 'custom_tool'] as const)
    .map((k) => [k, `${k}_call`] as const)
    .find(([k]) => eventType.includes(k))?.[1] ?? 'function_call';

const nonEmptyArray = (value: unknown) =>
  Array.isArray(value) && value.length > 0 ? value : undefined;

export class ResponsesToolRegistry {
  readonly list: ResponsesToolState[] = [];
  private byItemId = new Map<string, ResponsesToolState>();
  private byCallId = new Map<string, ResponsesToolState>();
  private byOutputIndex = new Map<number, ResponsesToolState>();

  private bind(
    tool: ResponsesToolState,
    itemId?: string,
    callId?: string,
    outputIndex?: number,
  ) {
    if (itemId) this.byItemId.set(itemId, tool);
    if (callId) this.byCallId.set(callId, tool);
    if (outputIndex !== undefined) this.byOutputIndex.set(outputIndex, tool);
  }

  find(itemId?: string, callId?: string, outputIndex?: number) {
    return (
      (itemId && this.byItemId.get(itemId)) ||
      (callId && this.byCallId.get(callId)) ||
      (outputIndex !== undefined
        ? this.byOutputIndex.get(outputIndex)
        : undefined)
    );
  }

  findByCallId(callId: string) {
    return this.byCallId.get(callId);
  }

  private create(
    id: string,
    name: string,
    itemType: string,
  ): ResponsesToolState {
    const tool: ResponsesToolState = {
      id,
      name,
      itemType,
      argsBuffer: '',
      settled: false,
    };
    this.list.push(tool);
    return tool;
  }

  ensureFromItem(item: Record<string, unknown>, outputIndex?: number) {
    const itemId = asNonEmptyString(item.id);
    const callId = asNonEmptyString(item.call_id);
    const existing = this.find(itemId, callId, outputIndex);
    const itemType =
      asNonEmptyString(item.type) ?? existing?.itemType ?? 'tool';
    const name = asNonEmptyString(item.name) ?? existing?.name ?? itemType;
    const id =
      callId ?? itemId ?? `responses-tool-${outputIndex ?? this.list.length}`;
    const tool = existing ?? this.create(id, name, itemType);
    tool.name = name;
    tool.itemType = itemType;
    tool.server = asNonEmptyString(item.server_label) ?? existing?.server;
    tool.isCodeInterpreter = itemType === 'code_interpreter_call';
    const rawArgs = rawItemArgs(item);
    if (rawArgs !== undefined) tool.argsBuffer = rawArgs;
    const objInput = asRecord(item.input ?? item.arguments);
    if (objInput) tool.initialInput = objInput;
    this.bind(tool, itemId, callId, outputIndex);
    return tool;
  }

  ensureFromArgs(event: Record<string, unknown>, eventType: string) {
    const itemId = asNonEmptyString(event.item_id);
    const callId = asNonEmptyString(event.call_id);
    const outputIndex =
      typeof event.output_index === 'number' ? event.output_index : undefined;
    const existing = this.find(itemId, callId, outputIndex);
    if (existing) {
      this.bind(existing, itemId, callId, outputIndex);
      return existing;
    }
    const itemType = inferType(eventType);
    const id =
      callId ?? itemId ?? `responses-tool-${outputIndex ?? this.list.length}`;
    const tool = this.create(
      id,
      asNonEmptyString(event.name) ?? itemType,
      itemType,
    );
    tool.isCodeInterpreter = itemType === 'code_interpreter_call';
    this.bind(tool, itemId, callId, outputIndex);
    return tool;
  }

  resolveInput(tool: ResponsesToolState) {
    if (!tool.isCodeInterpreter) {
      return finalizeToolInput(tool.argsBuffer, tool.initialInput);
    }
    return tool.argsBuffer ? { code: tool.argsBuffer } : tool.initialInput;
  }

  parseStreamingInput(tool: ResponsesToolState) {
    return tool.isCodeInterpreter
      ? { code: tool.argsBuffer }
      : parseToolInput(tool.argsBuffer);
  }

  *settlePending(): Generator<VikingBotChatEvent> {
    for (const tool of this.list) {
      if (tool.settled) continue;
      tool.settled = true;
      yield toToolEvent(tool, 'completed', this.resolveInput(tool));
    }
  }

  private *emitOutcome(
    tool: ResponsesToolState,
    failed: boolean,
    rawOutput: unknown,
  ): Generator<VikingBotChatEvent> {
    tool.settled = true;
    yield toToolEvent(
      tool,
      failed ? 'error' : 'completed',
      this.resolveInput(tool),
    );
    const hasOut = failed ? Boolean(rawOutput) : rawOutput !== undefined;
    if (hasOut && !tool.hasResult) {
      tool.hasResult = true;
      yield {
        type: 'tool-result',
        id: tool.id,
        output: stringifyValue(rawOutput),
        isError: failed,
      };
    }
  }

  *finishToolItem(
    item: Record<string, unknown>,
    outputIndex?: number,
  ): Generator<VikingBotChatEvent> {
    const tool = this.ensureFromItem(item, outputIndex);
    const failed = item.status === 'failed' || Boolean(item.error);
    const rawOutput = failed
      ? extractErrorMessage(
          item,
          item.output !== undefined ? stringifyValue(item.output) : '',
        )
      : (item.output ??
        nonEmptyArray(item.results) ??
        nonEmptyArray(item.outputs));
    yield* this.emitOutcome(tool, failed, rawOutput);
  }

  *handleMcpEvent(
    event: Record<string, unknown>,
    failed: boolean,
  ): Generator<VikingBotChatEvent> {
    const outputIndex =
      typeof event.output_index === 'number' ? event.output_index : undefined;
    const tool = this.find(
      asNonEmptyString(event.item_id),
      undefined,
      outputIndex,
    );
    if (!tool) return;
    const rawOutput = failed
      ? extractErrorMessage(event, '')
      : (event.output ?? event.result);
    yield* this.emitOutcome(tool, failed, rawOutput);
  }
}
