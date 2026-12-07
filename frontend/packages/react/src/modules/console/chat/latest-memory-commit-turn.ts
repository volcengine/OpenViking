import type {
  VikingBotMessage,
  VikingBotStreamingState,
} from '../../../components/viking-bot/model.js';
import {
  isTaskTerminal,
  type TaskReference,
} from '../../../shared/task-tracking/types.js';
import { readVikingBotMemoryWriteResult } from './memory-write-result.js';
import { botPartTasks } from './task-messages.js';

export function latestCommitTurn(
  messages: readonly VikingBotMessage[],
  streaming?: VikingBotStreamingState,
  resolveTask?: (id: string) => TaskReference | undefined,
) {
  const insertAt = streaming?.insertIndex ?? messages.length;
  const timeline: readonly VikingBotMessage[] = streaming
    ? [
        ...messages.slice(0, insertAt),
        { id: '', role: 'assistant', parts: streaming.parts, streaming: true },
        ...messages.slice(insertAt),
      ]
    : messages;
  let latest: string | undefined;
  let interrupted = false;
  let memoryWritten = false;
  let memoryTask: TaskReference | undefined;
  for (let index = timeline.length - 1; index >= 0; index--) {
    const message = timeline[index]!;
    if (message.role === 'user') {
      break;
    }
    if (!latest && message.role === 'assistant' && message.interrupted) {
      interrupted = true;
    }
    for (const part of message.parts) {
      if (part.type !== 'tool' && part.type !== 'tool_result') {
        continue;
      }
      if (part.type === 'tool' ? part.status === 'error' : part.isError) {
        continue;
      }
      const evidence = readVikingBotMemoryWriteResult({
        name: part.name,
        path: part.type === 'tool' ? part.endpoint?.path : undefined,
        output: part.output,
      });
      const tasks = evidence.failed
        ? []
        : botPartTasks(part).map((task) => resolveTask?.(task.id) ?? task);
      memoryWritten ||=
        (part.type === 'tool' && Boolean(part.memoryWritten)) ||
        evidence.written ||
        tasks.some(
          (task) => task.kind === 'memory' && task.status === 'completed',
        );
      memoryTask ??= tasks.find(
        (task) => task.kind === 'memory' && !isTaskTerminal(task.status),
      );
    }
    if (
      latest === undefined &&
      !interrupted &&
      message.role === 'assistant' &&
      !message.streaming &&
      !message.clientError &&
      message.parts.some(
        (part) =>
          (part.type === 'text' && part.text.trim()) ||
          part.type === 'tool' ||
          part.type === 'tool_result',
      )
    ) {
      latest = message.id;
    }
  }
  return { id: latest, memoryWritten, memoryTask };
}
