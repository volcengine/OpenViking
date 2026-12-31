import type {
  FilePreviewDirectoryTab,
  FilePreviewFileTab,
} from '../../components/file-preview/index.js';
import type { FileBrowserOpenResourceOptions } from './resource-navigation-types.js';

import {
  resolveAbsoluteResource,
  resolveRelativeResource,
  splitTarget,
} from '../../shared/markdown/resource-path.js';

/**
 * Resolve Markdown resource links against their file or directory without letting URL
 * parsing rewrite either side. Two escape rules meet here: the base holds stored names
 * (`Finance#Q4`), while the target holds what the link author wrote. The arithmetic is done
 * on segments and the base is kept literal, so a link and the path copied from the tree
 * always name the same resource.
 *
 * 在基准资源上解析链接，且不让 URL 解析改写任何一侧。这里有两套转义规则：基准是存储名
 * （`Finance#Q4`），目标是链接作者写的原文。按段做算术、基准保持字面量，链接与从目录树
 * 复制出的路径因此始终指向同一资源。
 */
export async function openPreviewLink(
  tab: FilePreviewDirectoryTab | FilePreviewFileTab,
  target: string,
  openResource: (
    uri: string,
    options?: FileBrowserOpenResourceOptions,
  ) => Promise<boolean>,
): Promise<void> {
  if (!target.trim()) return;
  const { path: targetPath, anchor, encodedPath } = splitTarget(target);
  const options = anchor ? { anchor } : undefined;
  const current = tab.kind === 'file' ? tab.source.path : undefined;

  // A query-only target (`?view=full`, with or without a fragment) names the current
  // resource: there is no path to resolve, so it must not fall back to the directory. A
  // directory summary works the same way — the fragment targets the summary on screen.
  //
  // 只有查询串的目标（`?view=full`，带不带片段都一样）指当前资源：没有路径可解析，
  // 因此不能退回目录。目录摘要同理——片段指向屏幕上那一级摘要。
  if (!targetPath) {
    const resource = current ?? tab.key;
    await openResource(resource, options);
    return;
  }

  if (/^viking:\/\//i.test(targetPath)) {
    await openResource(
      resolveAbsoluteResource(targetPath, encodedPath),
      options,
    );
    return;
  }

  await openResource(
    resolveRelativeResource(
      current ?? tab.key,
      targetPath,
      tab.kind === 'file',
    ),
    options,
  );
}
