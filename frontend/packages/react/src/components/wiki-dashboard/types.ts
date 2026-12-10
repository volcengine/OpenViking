import type { ErrorFallback } from '../../shared/error-boundary/types.js';
import type { HTMLAttributes, ReactNode } from 'react';

export interface WikiConflict {
  id: string;
  matchText: string;
  description: string;
  reason: string;
  severity: 'high' | 'medium' | 'low';
  state: 'unfixed' | 'fixed';
  beginTime: number;
  fixTime: number | null;
  fixPlan: string;
  resolutionBasis: string;
  resolutionSource?: 'manual' | 'automatic';
  conflictType?: 'fact' | 'opinion' | 'human_conclusion';
  resolvedBy?: string;
  location:
    | { status: 'unique'; start: number; end: number; line: number }
    | { status: 'missing' | 'ambiguous' };
}

export interface WikiDirectoryData {
  files: readonly string[];
  /** 文件 URI 对应的状态，未提供时显示有冲突。States keyed by file URI; omitted entries show a conflict. */
  fileStates?: Readonly<Record<string, WikiConflict['state']>>;
  conflictFileCount?: number;
  limited?: boolean;
}
export interface WikiFileData {
  conflicts: readonly WikiConflict[];
  /** Identifies the document and enables its open-file action when no editor is configured. */
  path?: string;
}
export type WikiDashboardData = WikiDirectoryData | WikiFileData;
export interface WikiDashboardAction {
  key: string;
  icon: ReactNode;
  tooltip: string;
  disabled?: boolean;
  onClick?: () => void;
}
export interface WikiDashboardLabels {
  /** 看板区域的无障碍名称，留空时使用默认名称。Accessible region name, with a localized fallback for blank values. */
  title: string;
  pendingLabel: string;
  conflicts: string;
  allConflictFiles?: string;
  hasConflict?: string;
  conflictFiles: string;
  pending: string;
  all: string;
  conflictStatusFilter?: string;
  severity: string;
  high: string;
  medium: string;
  low: string;
  fixed: string;
  fact?: string;
  opinion?: string;
  factDescription?: string;
  opinionDescription?: string;
  human_conclusion?: string;
  resolvedBy?: string;
  repairBy?: (
    name: string,
    source?: WikiConflict['resolutionSource'],
  ) => string;
  repairDetails?: string;
  repairHistory?: string;
  repairSummary?: string;
  repairSummaryUnavailable?: string;
  reason: string;
  repairedBy?: (name: string) => string;
  file: string;
  empty: string;
  loading: string;
  failed: string;
  retry: string;
  open: string;
  editConflict?: (title: string) => string;
  solution: string;
  occurred: string;
  fixedAt: string;
  evidence: string;
  limited: string;
}
interface WikiDashboardCommonProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'onChange'
> {
  loading?: boolean;
  error?: Error | null;
  locale?: 'en-US' | 'zh-CN';
  onRetry?: () => void;
  /** 渲染异常时的替代内容，省略时继承外层或使用内置展示。Render-failure content; inherits or uses the default when omitted. */
  slots?: {
    errorFallback?: ErrorFallback;
    /** Expanded content for a pending conflict. */
    conflictDetails?: (conflict: WikiConflict) => ReactNode;
  };
  labels?: Partial<WikiDashboardLabels>;
}

export type WikiDashboardProps = WikiDashboardCommonProps &
  (
    | {
        kind: 'directory';
        data?: WikiDirectoryData;
        onOpenUri?: (uri: string) => void;
        onOpenDashboard?: (uri: string) => void;
        onRepairFile?: (uri: string) => void | Promise<void>;
        onEditConflict?: never;
        /** Omitted or empty actions hide the row's action area. */
        defineActions?: (uri: string) => readonly WikiDashboardAction[];
      }
    | {
        kind: 'file';
        data?: WikiFileData;
        onOpenUri?: () => void;
        onOpenDashboard?: never;
        onRepairFile?: never;
        /** Edits pending conflicts. Pass null to disable editing, or omit for file navigation. */
        onEditConflict?: ((conflict: WikiConflict) => void) | null;
        /** Hosts choose actions, including how they vary by conflict state. */
        defineActions?: (
          conflict: WikiConflict,
        ) => readonly WikiDashboardAction[];
      }
  );
