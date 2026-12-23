import { createChatId } from './chat-id.js';
import { markFault } from '../../../shared/monitoring/fault.js';
import { readTaskReferences } from '../../../shared/task-tracking/read-references.js';
import type { OvStreamEvent } from '../../../client/types.js';
import { OvClientError } from '../../../client/errors.js';
import { readVikingBotMemoryWriteResult } from './memory-write-result.js';
import type { VikingBotChatEvent } from './types.js';

const textOf = (data: unknown): string => {
  if (typeof data === 'string') {
    return data;
  }
  if (data === null || data === undefined) {
    return '';
  }
  if (typeof data === 'object') {
    const value = data as Record<string, unknown>;
    for (const key of ['content', 'message']) {
      if (typeof value[key] === 'string') {
        return value[key];
      }
    }
  }
  return JSON.stringify(data);
};

/** SSE framing stays in Client; this only interprets the native Bot protocol. */
export async function* nativeChatEvents(
  source: AsyncIterable<OvStreamEvent>,
): AsyncGenerator<VikingBotChatEvent> {
  type PendingCall = { id: string; name: string };
  // A service ID is scoped to one iteration. Keep distinct UI IDs across turns.
  const pending = new Map<string, PendingCall>();
  const completed = new Set<string>();
  let untagged: PendingCall | undefined;
  let untaggedCount = 0;
  let sequence = 0;
  const turn = createChatId();
  let iteration = 0;
  let reasoningHadDelta = false;
  for await (const frame of source) {
    if (!frame.data || frame.data === '[DONE]') {
      continue;
    }
    let event: { event?: string; data?: unknown; tool_call_id?: unknown };
    try {
      const parsed: unknown = JSON.parse(frame.data);
      if (!parsed || typeof parsed !== 'object') {
        throw new Error();
      }
      event = parsed;
    } catch {
      throw new OvClientError({
        code: 'BOT_INVALID_EVENT',
        message: 'Invalid VikingBot stream event',
      });
    }
    const { data, tool_call_id: rawId } = event;
    const callId =
      typeof rawId === 'string' && rawId.trim() ? rawId : undefined;
    if (
      event.event === 'response' &&
      data &&
      typeof data === 'object' &&
      'error' in data
    ) {
      throw markFault(new Error(textOf(data.error)), 'business');
    }
    const text = textOf(data);
    if (event.event === 'error') {
      throw markFault(new Error(text), 'business');
    }
    if (event.event === 'reasoning_delta' || event.event === 'reasoning') {
      if (event.event === 'reasoning' && reasoningHadDelta) {
        continue;
      }
      if (event.event === 'reasoning_delta') {
        reasoningHadDelta = true;
      }
      yield {
        type: 'reasoning',
        text,
        delta: event.event === 'reasoning_delta',
      };
    } else if (event.event === 'content_delta') {
      reasoningHadDelta = false;
      yield { type: 'text', text, delta: true };
    } else if (event.event === 'iteration') {
      reasoningHadDelta = false;
      const next = Number(text.match(/\d+/)?.[0] ?? iteration);
      if (next !== iteration) {
        // Providers may reuse tool_call_0 in their next model response.
        pending.clear();
        completed.clear();
        untagged = undefined;
        untaggedCount = 0;
        iteration = next;
      }
      yield { type: 'iteration', iteration };
    } else if (event.event === 'tool_call') {
      reasoningHadDelta = false;
      if (callId && (completed.has(callId) || pending.has(callId))) continue;
      const opening = text.indexOf('(');
      const name = opening > 0 ? text.slice(0, opening) : text;
      const raw = opening > 0 ? text.slice(opening + 1, -1) : '';
      const id = `native-tool-${turn}-${sequence++}`;
      let input: Record<string, unknown> | undefined;
      try {
        input = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      } catch {
        input = { raw };
      }
      if (callId) pending.set(callId, { id, name });
      else {
        // Concurrent calls without IDs cannot be paired reliably, even by name.
        untaggedCount += 1;
        untagged = untaggedCount === 1 ? { id, name } : undefined;
      }
      yield {
        type: 'tool',
        part: { type: 'tool', id, name, input, status: 'running' },
      };
    } else if (event.event === 'tool_result') {
      // Never let an untagged, duplicate or unknown result consume a keyed call.
      const call = callId ? pending.get(callId) : untagged;
      if (!callId && untaggedCount) {
        untaggedCount -= 1;
        untagged = undefined;
      }
      if (call && callId) {
        pending.delete(callId);
        completed.add(callId);
      }
      if (call) {
        const isError =
          /^error\b/i.test(text) ||
          Boolean(
            data && typeof data === 'object' && 'error' in data && data.error,
          );
        const memory = readVikingBotMemoryWriteResult({
          name: call.name,
          output: data,
          isError,
        });
        yield {
          type: 'tool-result',
          id: call.id,
          output:
            (memory.written || memory.taskId || memory.failed) &&
            typeof data === 'object'
              ? JSON.stringify(data)
              : text,
          tasks: memory.taskId
            ? [{ id: memory.taskId, kind: 'memory' }]
            : memory.completedTaskId
              ? [
                  {
                    id: memory.completedTaskId,
                    kind: 'memory',
                    status: 'completed',
                  },
                ]
              : memory.failed || memory.written
                ? []
                : readTaskReferences(call.name, data),
          isError: isError || Boolean(memory.failed),
          ...(memory.written && { memoryWritten: true }),
        };
      }
    } else if (event.event === 'interrupt') {
      yield { type: 'interrupted' };
      return;
    } else if (event.event === 'response') {
      yield { type: 'complete', text };
      return;
    }
  }
}
