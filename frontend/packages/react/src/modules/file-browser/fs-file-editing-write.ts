import { OV_PATHS } from '../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';

export type WikiSaveStatus = 'saving' | 'success';
export type WikiSaveStatusHandler = (
  status?: WikiSaveStatus,
  indexingTaskId?: string,
) => void;

export async function writeEditedFileContent({
  client,
  uri,
  content,
  wiki,
  options,
}: {
  client: OvClient;
  uri: string;
  content: string;
  wiki: boolean;
  options: OvRequestOptions;
}): Promise<string | undefined> {
  const result = await client.request<{
    task_id?: string;
    semantic_status?: string;
    vector_status?: string;
  }>({
    method: 'POST',
    path: OV_PATHS.contentWrite,
    body: {
      uri,
      content,
      mode: 'replace',
      // The native write contract preserves and updates Wiki conflict history.
      ...(wiki ? { resolve_conflicts: true, use_snapshot: true } : {}),
    },
    options,
  });
  options.signal?.throwIfAborted();
  if (
    wiki &&
    (result?.semantic_status === 'queued' ||
      result?.vector_status === 'queued') &&
    typeof result.task_id === 'string'
  ) {
    return result.task_id;
  }
  return undefined;
}
