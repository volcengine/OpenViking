import type { ReactNode } from 'react';
import type { WikiConflict } from '../../../shared/dashboard/wiki-conflict.js';

/** 宿主加载的冲突与可执行操作。Host-supplied conflicts and permitted actions. */
export type FileBrowserWikiConflicts = {
  loading?: boolean;
  error?: Error;
  onRetry?: () => void;
} & (
  | {
      kind: 'directory';
      files: readonly string[];
      conflictFileCount?: number;
      limited?: boolean;
      onOpenDashboard?: (uri: string) => void;
      onRepairFile?: (uri: string) => void | Promise<void>;
    }
  | {
      kind: 'file';
      conflicts?: readonly WikiConflict[];
      disabledReason?: string;
      onEditConflict: ((conflict: WikiConflict) => void) | null;
      renderItem: (conflict: WikiConflict) => ReactNode;
    }
);
