import { OV_PATHS } from '../../client/paths.js';
import { overviewLinks } from '../../shared/markdown/overview-links.js';
import {
  resolveAbsoluteResource,
  resolveRelativeResource,
} from '../../shared/markdown/resource-path.js';
import type { CommandExecution } from './command-files.js';

/** overview 接受目录和文件；文件的 L1 实际属于父目录。结果不能依赖当前树选中项。 */
export async function commandOverviewLinks(
  name: string,
  uri: string,
  text: string,
  execution: CommandExecution,
) {
  const read = name === 'read' && uri.endsWith('/.overview.md');
  if (!read && name !== 'overview') return;
  const links = overviewLinks(text);
  if (!links.length) return;
  let isFile: boolean | undefined = read ? true : undefined;
  if (!read && links.some((link) => !link.absolute)) {
    try {
      const stat = await execution.request<{
        isDir?: boolean;
        is_dir?: boolean;
      }>({
        method: 'GET',
        path: OV_PATHS.fsStat,
        query: { uri },
      });
      const directory = stat?.isDir ?? stat?.is_dir;
      if (typeof directory === 'boolean') isFile = !directory;
    } catch {
      // 无法确定相对路径的基准时，绝对链接仍可独立跳转。
    }
    execution.signal?.throwIfAborted();
  }
  return links.flatMap(({ start, end, path, suffix, absolute }) => {
    if (absolute)
      return [{ start, end, uri: resolveAbsoluteResource(path), suffix }];
    if (isFile === undefined) return [];
    return [
      { start, end, uri: resolveRelativeResource(uri, path, isFile), suffix },
    ];
  });
}
