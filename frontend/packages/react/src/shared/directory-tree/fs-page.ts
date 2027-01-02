import { beginWorkflow, type Workflow } from '../monitoring/workflow.js';
import { bindingOf } from '../monitoring/client.js';
import { OV_PATHS } from '../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import type { FsEntry } from './types.js';
import {
  isFileOnlyNamespaceUri,
  normalizeResourceUri,
} from '../resource-uri.js';
import type { UserRootMode } from './user-root-context.js';

/** 一次取多少个子节点。One page of children. */
export const PAGE_SIZE = 200;

/**
 * 读一页子节点。单独成文件是因为它是纯请求逻辑：没有状态、没有取消管理，调用方
 * 传入 signal 即可；留在 Hook 里只会让那个文件超出行数上限。
 *
 * Reads one page of children. It lives in its own file because it is pure request
 * logic with no state and no cancellation of its own — the caller supplies the
 * signal — and keeping it in the Hook would only push that file past the line limit.
 */
export async function loadPage(
  client: OvClient,
  uri: string,
  offset: number,
  signal: AbortSignal,
  requestOptions?: OvRequestOptions,
  retryError?: unknown,
  userRootMode: UserRootMode = 'all',
): Promise<{
  entries: FsEntry[];
  hasMore: boolean;
  monitoring?: Workflow<'file_browser_directory_load'>;
}> {
  signal.throwIfAborted();
  const userId = requestOptions?.userId;
  if (
    userRootMode === 'current' &&
    normalizeResourceUri(uri) === 'viking://user' &&
    typeof userId === 'string' &&
    userId.trim()
  ) {
    return {
      entries:
        offset === 0
          ? [{ uri: `viking://user/${userId.trim()}`, isDir: true }]
          : [],
      hasMore: false,
    };
  }
  const monitoring = beginWorkflow(
    client,
    'file_browser_directory_load',
    signal,
    { retryError, trigger: retryError ? 'retry' : undefined },
  );
  if (retryError && !bindingOf(client)?.controller.cause(retryError))
    monitoring?.span.gap('started-before-enabled');
  try {
    const envelope = await (
      monitoring?.client(client) ?? client
    ).requestEnvelope<FsEntry[]>({
      method: 'GET',
      path: OV_PATHS.fsLs,
      query: {
        uri,
        output: 'agent',
        // `include_tags` 让服务端读向量库里的检索标签。FILE_ONLY 命名空间
        // （system、buckets、upload、temp、queue）不写向量库，对它传这个参数会被判
        // 为非法，整个列表请求失败而不是返回空标签。跳过它也不损失能力：这些命名
        // 空间里没有索引，条目不可能带看板判定用的 `compile_target` /
        // `has_conflict` 标签。
        //
        // `include_tags` makes the server read retrieval tags from the vector store.
        // FILE_ONLY namespaces (system, buckets, upload, temp, queue) never write
        // there, so the parameter is rejected as invalid and the whole listing fails
        // instead of returning no tags. Skipping it loses nothing: with no index in
        // these namespaces, their entries cannot carry the `compile_target` /
        // `has_conflict` tags the dashboards look for.
        include_tags: isFileOnlyNamespaceUri(uri) ? undefined : true,
        node_limit: PAGE_SIZE,
        offset,
        // 不传 `show_all_hidden`：默认列表已排除 `.abstract.md` / `.overview.md`
        // 这类内部摘要文件，它们属于目录的两级摘要，由内容区的页签展示，不该作为
        // 普通文件行出现。靠接口的默认过滤，而不是在这里按文件名硬编码排除。
        //
        // `show_all_hidden` is deliberately omitted: the default listing already
        // excludes internal summary files such as `.abstract.md` and `.overview.md`.
        // Those are a directory's two summary levels, shown by the content-area tabs,
        // and must not appear as ordinary file rows. Relying on the API's default
        // filter beats hard-coding file names here.
      },
      options: { ...requestOptions, signal },
    });
    const entries = envelope.result ?? [];
    if (
      !Array.isArray(entries) ||
      entries.some((entry) => !entry || typeof entry.uri !== 'string')
    )
      throw new Error('Invalid directory response');
    return {
      entries,
      hasMore: envelope.hasMore,
      monitoring,
    };
  } catch (error) {
    monitoring?.fail(error, 'protocol', signal);
    throw error;
  }
}
