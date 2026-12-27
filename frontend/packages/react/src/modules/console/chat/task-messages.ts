import type {
  VikingBotMessage,
  VikingBotMessagePart,
  VikingBotStreamingState,
} from '../../../components/viking-bot/model.js';
import type {
  TaskReference,
  TrackedTask,
} from '../../../shared/task-tracking/types.js';
import { readTaskReferences } from '../../../shared/task-tracking/read-references.js';
import { readVikingBotMemoryWriteResult } from './memory-write-result.js';

export function botPartTasks(
  part: VikingBotMessagePart,
): readonly TaskReference[] {
  if (part.type !== 'tool' && part.type !== 'tool_result') {
    return [];
  }
  if (part.type === 'tool' ? part.status === 'error' : part.isError) {
    return [];
  }
  if (part.tasks) {
    return part.tasks;
  }
  const memory = readVikingBotMemoryWriteResult({
    name: part.name,
    path: part.type === 'tool' ? part.endpoint?.path : undefined,
    output: part.output,
  });
  if (memory.failed) {
    return [];
  }
  if (memory.completedTaskId) {
    return [
      { id: memory.completedTaskId, kind: 'memory', status: 'completed' },
    ];
  }
  if (memory.written) {
    return [];
  }
  const references = readTaskReferences(part.name, part.output);
  if (!memory.taskId) {
    return references;
  }
  return [
    references.find((task) => task.id === memory.taskId) ?? {
      id: memory.taskId,
      kind: 'memory',
    },
  ];
}

export function submittedBotTasks(
  messages: readonly VikingBotMessage[],
  streaming?: VikingBotStreamingState,
): TaskReference[] {
  return [
    ...messages.flatMap((message) => message.parts),
    ...(streaming?.parts ?? []),
  ].flatMap(botPartTasks);
}

export function projectBotTasks(
  messages: readonly VikingBotMessage[],
  streaming: VikingBotStreamingState | undefined,
  tasks: readonly TrackedTask[],
  sourceKey: string,
) {
  const byKey = new Map(tasks.map((task) => [task.key, task]));
  const parts = (
    source: readonly VikingBotMessagePart[],
  ): readonly VikingBotMessagePart[] =>
    source.map((part) => {
      const references = botPartTasks(part);
      if (!references.length) {
        return part;
      }
      return {
        ...part,
        tasks: references.map(
          (task) => byKey.get(`${sourceKey}:${task.id}`) ?? task,
        ),
      };
    });
  return {
    messages: messages.map((message) => ({
      ...message,
      parts: parts(message.parts),
    })),
    streaming: streaming
      ? { ...streaming, parts: parts(streaming.parts) }
      : undefined,
  };
}
