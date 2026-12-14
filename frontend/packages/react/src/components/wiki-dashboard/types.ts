import type { RootAttributes } from '../../shared/root-attributes.js';
import type { ErrorFallback } from '../../shared/error-boundary/types.js';
import type { ReactNode } from 'react';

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
  /** 冲突文件标识列表，选中时原样回传。File identifiers passed to navigation. */
  files: readonly string[];
  /** 文件 URI 对应的状态，未提供时显示有冲突。States keyed by file URI; omitted entries show a conflict. */
  fileStates?: Readonly<Record<string, WikiConflict['state']>>;
  /** 冲突文件总数，可与已加载列表长度不同。Total conflicting files. */
  conflictFileCount?: number;
  /** 列表是否只包含部分结果。Whether the result is truncated. */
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
  humanConclusion?: string;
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
export interface WikiDashboardConflictDetailsSlotProps {
  conflict: WikiConflict;
}
interface WikiDashboardCommonProps extends RootAttributes {
  /** 数据正在加载。Loading the current view. */
  loading?: boolean;
  /** 当前视图的加载错误。Load error for this view. */
  error?: Error | null;
  /** 渲染异常时的替代内容，省略时继承外层或使用内置展示。Render-failure content; inherits or uses the default when omitted. */
  slots?: {
    errorFallback?: ErrorFallback;
    /** Expanded content for a pending conflict. */
    conflictDetails?: import('react').ComponentType<WikiDashboardConflictDetailsSlotProps>;
  };
  /** 按需覆盖内置文案。Override individual labels. */
  labels?: Partial<WikiDashboardLabels>;
  /** 重新获取当前看板数据。Reload this view. */
  onRetry?: () => void;
}

export type WikiDashboardProps = WikiDashboardCommonProps &
  (
    | {
        /** 目录展示冲突文件列表，文件展示冲突详情。Select directory or file data. */
        kind: 'directory';
        /** 与 kind 对应的数据，由宿主加载。Host-loaded data for the selected view. */
        data?: WikiDirectoryData;
        /** Omitted or empty actions hide the row's action area. */
        getActions?: (uri: string) => readonly WikiDashboardAction[];
        onOpenFile?: never;
        /** 目录中选中文件后打开对应看板。Open the dashboard for the chosen file. */
        onOpenDashboard?: (uri: string) => void;
        /** 对指定文件发起修复。Only provide when the host allows repair. */
        onRepairFile?: (uri: string) => void | Promise<void>;
        onEditConflict?: never;
      }
    | {
        /** 目录展示冲突文件列表，文件展示冲突详情。Select directory or file data. */
        kind: 'file';
        /** 与 kind 对应的数据，由宿主加载。Host-loaded data for the selected view. */
        data?: WikiFileData;
        /** Hosts choose actions, including how they vary by conflict state. */
        getActions?: (conflict: WikiConflict) => readonly WikiDashboardAction[];
        /** 从详情打开当前原文件。Open the current file from the detail view. */
        onOpenFile?: () => void;
        onOpenDashboard?: never;
        onRepairFile?: never;
        /** Edits pending conflicts. Pass null to disable editing, or omit for file navigation. */
        onEditConflict?: ((conflict: WikiConflict) => void) | null;
      }
  );
