import { InvalidTaskResponse } from './response.js';
import { nativeService } from '../monitoring/service.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import { OV_PATH_BUILDERS } from '../../client/paths.js';
import type { TaskService, TaskStatus } from './types.js';

export function createNativeTaskService(
  client: OvClient,
  options: OvRequestOptions,
): TaskService {
  return nativeService(
    {
      async getTask(id, signal) {
        const task = await client.request<{
          task_id: string;
          task_type?: string;
          status: TaskStatus;
          stage?: string;
          result?: unknown;
          error?: string;
        }>({
          method: 'GET',
          path: OV_PATH_BUILDERS.task(id),
          options: {
            ...options,
            signal: options.signal
              ? AbortSignal.any([options.signal, signal])
              : signal,
          },
        });
        if (!task) throw new InvalidTaskResponse();
        return {
          id: task.task_id,
          ...(task.task_type === 'compile' && { kind: 'compile' as const }),
          status: task.status,
          stage: task.stage ?? undefined,
          result: task.result,
          error: task.error ?? undefined,
        };
      },
    },
    client,
    (scoped) => createNativeTaskService(scoped, options),
  );
}
