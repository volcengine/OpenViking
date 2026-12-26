import type { FilePreviewDirectoryTab } from '../../components/file-preview/index.js';
import { directoryIcon } from './fs-icon.js';
import { nameFromUri } from '../../shared/directory-tree/rows.js';
import { decodePathLabel } from '../../shared/path-label.js';

/**
 * 没有生成摘要的目录：保留路径与页签，但不给 L0/L1 两级。FILE_ONLY 命名空间
 * 就是这一类——服务端不会为它们生成摘要，请求摘要只会拿到 400。
 *
 * Directories without generated summaries keep their path and tab but have no
 * L0/L1 levels. FILE_ONLY namespaces are exactly that: the server never generates
 * summaries for them, so requesting one only yields a 400.
 */
export function toPlainDirectoryTab(
  uri: string,
  openParent?: (uri: string) => Promise<void>,
): FilePreviewDirectoryTab {
  const name = nameFromUri(uri);
  return {
    kind: 'directory',
    key: uri,
    title: decodePathLabel(name),
    icon: directoryIcon(),
    levels: [
      {
        key: 'plain',
        label: '',
        source: { path: uri, fileName: name, content: '' },
      },
    ],
    operations: { openParent },
  };
}
