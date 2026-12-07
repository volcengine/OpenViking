import type {
  ForwardRefExoticComponent,
  PropsWithoutRef,
  RefAttributes,
} from 'react';
import type { FileBrowserProps } from './types.js';

export interface FileBrowserOpenResourceOptions {
  /** Reveal the row, expanding and refreshing directory targets. Default: true. */
  reveal?: boolean;
  /** Select the resource dashboard once discovered, falling back to the preview. */
  view?: 'dashboard';
  /**
   * 跨文档链接的片段：打开目标后在正文里定位该锚点。与 URI 分开传递，因为目录名
   * 本身可以含 `#`。
   *
   * Fragment of a cross-document link: locate this anchor in the target body. It travels
   * separately from the URI because a directory name may itself contain `#`.
   */
  anchor?: string;
}

export interface FileBrowserHandle {
  /** Ask before leaving the current preview with an unsaved edit. */
  confirmLeave?: () => boolean | Promise<boolean>;
  /** Reload the tree and preview, or only the given directory listing. */
  refresh?: (directoryUri?: string) => Promise<void>;
  /** Open the OVPack import dialog at a URI and return the confirmed local file. */
  choosePackFile?: (
    uri: string,
    signal?: AbortSignal,
  ) => Promise<File | undefined>;
  /**
   * Open a preview and optionally reveal its tree row. Returns false when the row
   * is missing, inaccessible, outside the root, navigation was superseded, or the user keeps editing.
   * Listings needed to locate the row and required alias lookups reject on failure.
   * In controlled mode the host must accept onUriChange.
   * Links to .abstract.md or .overview.md open their parent at L0 or L1.
   * Directory targets expand and refresh their loaded children.
   * The root refreshes its children and scrolls to the top
   * without creating a tree row. Child refresh failures retain selection and
   * cached children, and appear in the tree's existing error row.
   */
  openResource: (
    uri: string,
    options?: FileBrowserOpenResourceOptions,
  ) => Promise<boolean>;
}

/** React 18 and 19 ref contract; internal loaders remain private. */
export type FileBrowserComponent = ForwardRefExoticComponent<
  PropsWithoutRef<FileBrowserProps> & RefAttributes<FileBrowserHandle>
>;
