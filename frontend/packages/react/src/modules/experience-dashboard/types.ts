import type { RootAttributes } from '../../shared/root-attributes.js';
import type { ErrorFallback } from '../../shared/error-boundary/types.js';
import type { ReactNode } from 'react';
import type { DashboardStatus } from '../../shared/dashboard/dashboard-state.js';

export interface ExperienceItem {
  uri: string;
  name: string;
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
  /** 目录视图的经验列表。Directory entries. */
  experiences?: readonly ExperienceItem[];
  /** 满足当前筛选条件的总条数。Total matching entries. */
  total?: number;
  /** 当前时间范围的注入和召回指标。Injection and recall metrics. */
  effect?: {
    injectionCount: number;
    recallCount: number;
    injectionRate: number;
  };
  /** 按结果分组的数量。Counts grouped by outcome. */
  outcomes?: readonly { outcome: ExperienceOutcome; count: number }[];
  /** 效果分析的轨迹列表。Trajectories in the impact view. */
  trajectories?: readonly ExperienceTrajectory[];
  /** 轨迹总条数。Total trajectories. */
  trajectoryTotal?: number;
  /** 来源轨迹。Source trajectories. */
  sources?: readonly ExperienceTrajectory[];
  /** 按来源组织的轨迹。Grouped sources. */
  sourceGroups?: readonly ExperienceSourceGroup[];
  /** 测试页签的材料。Materials for the test tab. */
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
  | 'hasMore'
  | 'loadingMore'
  | 'onPageChange'
  | 'onLoadMore'
  | 'onOpenUri'
  | 'onOpenTrajectory'
> {
  /** 当前页之前的行数，由 page 和 pageSize 计算。Rows preceding this page. */
  readonly startIndex: number;
  data: ExperienceDashboardData;
  state?: ExperienceDashboardState;
  days: number;
  locale: 'zh-CN' | 'en-US';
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

interface ExperienceDashboardBaseProps extends RootAttributes {
  /** 目录展示列表，文件展示单项效果和来源。Directory list or file detail. */
  kind: 'directory' | 'file';
  /** 宿主提供的数据，目录列表从 experiences 开始。Host data, starting with experiences for a directory. */
  data?: ExperienceDashboardData;
  /** 当前目录或文件的完整 URI，数据另由 data 提供。Identity of the displayed resource. */
  uri: string;
  /** 受控的文件详情页签。Controlled detail tab. */
  activeKey?: ExperienceDashboardTab;
  /** 报告页签变化，受控时更新 activeKey。Write back the selected tab. */
  onActiveChange?: (tab: ExperienceDashboardTab) => void;
  /** 统计窗口天数，配合 onDaysChange。Reporting window in days. */
  days?: number;
  /** 时间范围变化时重新加载相关数据。Refresh statistics for this range. */
  onDaysChange?: (days: number) => void;
  /** 从 0 开始的页号。Zero-based page index. */
  page?: number;
  /** 请求指定页，由宿主更新数据。Load the requested page. */
  onPageChange?: (page: number) => void;
  /** 每页条数，默认 20。Items per page, default 20. */
  pageSize?: number;
  /** 后续能否追加数据。More results available. */
  hasMore?: boolean;
  /** 追加下一页的请求正在进行。 A further page is in flight. */
  loadingMore?: boolean;
  /** 各区块独立的加载和错误状态。Per-section loading and error states. */
  states?: Partial<
    Record<ExperienceDashboardSection, ExperienceDashboardState>
  >;
  /** 渲染异常时的替代内容，省略时继承外层或使用内置展示。Render-failure content; inherits or uses the default when omitted. */
  slots?: {
    errorFallback?: ErrorFallback;
    /** Replaces individual sections while keeping their data and controls available. */
    sections?: ExperienceDashboardSections;
  };
  /** 按需覆盖内置文案。Override individual labels. */
  labels?: Partial<ExperienceDashboardLabels>;
  /** 追加游标分页的轨迹，省略时不加载更多。Append trajectories by cursor, independent of numbered pages. */
  onLoadMore?: () => void;
  /** 打开文件或来源的完整 URI。Open a resource by URI. */
  onOpenUri?: (uri: string) => void;
  /** 打开轨迹详情并提供触发按钮。Open a trajectory with its trigger. */
  onOpenTrajectory?: (
    trajectory: ExperienceTrajectory,
    trigger: HTMLButtonElement,
  ) => void;
}

/** 目录列表与文件详情。目录和测试按页码翻页，轨迹按游标追加。Directories and tests use numbered pages, trajectories use a cursor. */
export type ExperienceDashboardProps = ExperienceDashboardBaseProps &
  (
    | {
        activeKey?: never;
        onActiveChange?: never;
        days?: never;
        onDaysChange?: never;
        loadingMore?: never;
        onLoadMore?: never;
        onOpenTrajectory?: never;
      }
    | ({ kind: 'file' } & (
        | { activeKey?: never }
        | { onActiveChange: (tab: ExperienceDashboardTab) => void }
      ) &
        ({ days?: never } | { onDaysChange: (days: number) => void }))
  );

export type ExperienceDashboardTab = 'impact' | 'source' | 'test';
export type ExperienceDashboardState = DashboardStatus;
