import type { Workflow } from '../../shared/monitoring/workflow.js';
import type {
  FileTreeEntryRow,
  FileTreeRow,
} from '../../components/file-tree/index.js';
import type { useTreeMetadata } from './fs-directories.js';

export interface FsTreeState extends ReturnType<typeof useTreeMetadata> {
  dirs: Record<string, import('../../shared/directory-tree/types.js').DirState>;
  ensurePage: (uri: string) => Promise<void>;
  monitoring: readonly Workflow<'file_browser_directory_load'>[];
  rows: readonly FileTreeRow[];
  isReady: boolean;
  isInitializing: boolean;
  error: Error | null;
  toggleExpand: (row: FileTreeEntryRow) => Promise<void>;
  open: (uri: string) => Promise<void>;
  openPath: (uri: string) => Promise<void>;
  reveal: (
    uri: string,
    preserveExpansion?: boolean,
    initial?: boolean,
  ) => Promise<boolean>;
  cancelReveal: () => void;
  /** 解析 `viking://~` 别名；未解析时 home 形式无法与具体根比较。 */
  resolveHome: (signal: AbortSignal) => Promise<string | undefined>;
  loadMore: (parentId: string) => Promise<void>;
  retry: (parentId: string) => Promise<void>;
  refresh: (directoryUri?: string) => Promise<void>;
}
