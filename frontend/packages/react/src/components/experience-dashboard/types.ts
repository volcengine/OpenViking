import type { ErrorFallback } from '../../shared/error-boundary/types.js';
import type { HTMLAttributes, ReactNode } from 'react';
import type { DashboardStatus } from '../../shared/dashboard/dashboard-state.js';

export interface ExperienceItem {
  uri: string;
  name: string;
  description?: string;
  modTime?: string;
  /**
   * 是否在用户上次查看之后有更新，为真时名称右侧显示「更新」标记。
   * 判定由宿主完成，组件只负责展示。
   *
   * Whether the experience changed since the user last looked at it; a true value
   * shows the "Updated" tag beside the name. The host decides, the component only
   * renders it.
   */
  isUpdated?: boolean;
  injectionCount?: number;
  recallCount?: number;
  trajectoryCount?: number;
}

export interface ExperienceTrajectory {
  uri: string;
  name: string;
  description?: string;
  created_at?: string;
  updated_at?: string;
  /** 轨迹结果，提供后在标题右侧显示彩色状态点。Outcome shown beside the title. */
  outcome?: ExperienceOutcome;
}

export type ExperienceOutcome =
  'success' | 'partial' | 'unfinished' | 'failure' | 'unknown';

export interface ExperienceSourceGroup {
  id: string;
  updatedAt: string;
  trajectories: readonly ExperienceTrajectory[];
}

export interface ExperienceTrajectoryMessages {
  archiveUri?: string;
  items: readonly {
    role: string;
    content: string;
    createdAt?: string;
    tools?: readonly {
      id: string;
      name: string;
      status: string;
      input?: unknown;
      output?: string;
    }[];
  }[];
}

export interface ExperienceDashboardData {
  experiences?: readonly ExperienceItem[];
  total?: number;
  effect?: {
    injectionCount: number;
    recallCount: number;
    injectionRate: number;
  };
  outcomes?: readonly { outcome: ExperienceOutcome; count: number }[];
  trajectories?: readonly ExperienceTrajectory[];
  trajectoryTotal?: number;
  sources?: readonly ExperienceTrajectory[];
  sourceGroups?: readonly ExperienceSourceGroup[];
  testMaterials?: readonly {
    id: string;
    title: string;
    content: string;
    taskQuery?: string;
    uri?: string;
  }[];
}

export interface ExperienceDashboardLabels {
  title: string;
  allExperiences: string;
  index: string;
  name: string;
  impact: string;
  source: string;
  test: string;

  application: string;
  notice: string;
  injection: string;
  recall: string;
  listRecall: string;
  rate: string;
  injectionHint: string;
  recallHint: string;
  range: string;
  day3: string;
  week: string;
  month: string;
  all: string;

  outcomes: string;
  trajectories: string;
  emptyTimeline: string;

  latest: string;
  sourceCount: string;
  sourceUri: string;
  task: string;
  testMessage: string;
  trajectoryDetails: string;
  copy: string;
  copied: string;
  copyTrajectoryUri?: string;
  trajectoryUriCopied?: string;
  copyFailed: string;

  empty: string;
  emptySource: string;
  emptyTests: string;
  emptyOutcomes: string;
  loading: string;
  loadingMore: string;
  loadMore: string;
  failed: string;
  retry: string;
  previous: string;
  next: string;
  page: string;
  jumpPrevious: string;
  jumpNext: string;
  updated: string;
  updatedTag: string;
  success: string;
  partial: string;
  unfinished: string;
  failure: string;
  unknown: string;
  unsupportedMetric: string;
  open: string;
}

export type ExperienceDashboardSection =
  'list' | 'effect' | 'outcomes' | 'trajectories' | 'sources' | 'tests';

export interface ExperienceDashboardSectionContext extends Pick<
  ExperienceDashboardProps,
  | 'uri'
  | 'page'
  | 'pageSize'
  | 'startIndex'
  | 'hasMore'
  | 'loadingMore'
  | 'onPageChange'
  | 'onLoadMore'
  | 'onOpenUri'
  | 'onOpenTrajectory'
> {
  data: ExperienceDashboardData;
  state?: ExperienceDashboardState;
  days: number;
  locale: NonNullable<ExperienceDashboardProps['locale']>;
}

export interface ExperienceDashboardSectionSlotProps {
  context: ExperienceDashboardSectionContext;
  children: ReactNode;
}
export type ExperienceDashboardSections = Partial<
  Record<
    ExperienceDashboardSection,
    import('react').ComponentType<ExperienceDashboardSectionSlotProps>
  >
>;

export interface ExperienceDashboardProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'onChange'
> {
  kind: 'directory' | 'file';
  data?: ExperienceDashboardData;
  uri: string;
  activeKey?: ExperienceDashboardTab;
  onActiveChange?: (tab: ExperienceDashboardTab) => void;
  days?: number;
  onDaysChange?: (days: number) => void;
  page?: number;
  onPageChange?: (page: number) => void;
  pageSize?: number;
  hasMore?: boolean;
  /** 追加下一页的请求正在进行。 A further page is in flight. */
  loadingMore?: boolean;
  startIndex?: number;
  states?: Partial<
    Record<ExperienceDashboardSection, ExperienceDashboardState>
  >;
  locale?: 'en-US' | 'zh-CN';
  /** 渲染异常时的替代内容，省略时继承外层或使用内置展示。Render-failure content; inherits or uses the default when omitted. */
  slots?: {
    errorFallback?: ErrorFallback;
    /** Replaces individual sections while keeping their data and controls available. */
    sections?: ExperienceDashboardSections;
  };
  labels?: Partial<ExperienceDashboardLabels>;
  /**
   * 追加下一页的轨迹，优先于 `onPageChange`；两者都省略时加载更多按钮禁用。
   * Appends the next page; wins over `onPageChange`, and both omitted disables it.
   */
  onLoadMore?: () => void;
  onOpenUri?: (uri: string) => void;
  onOpenTrajectory?: (
    trajectory: ExperienceTrajectory,
    trigger: HTMLButtonElement,
  ) => void;
}

export type ExperienceDashboardTab = 'impact' | 'source' | 'test';
export type ExperienceDashboardState = DashboardStatus;
