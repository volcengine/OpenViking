import type { RootAttributes } from '../../shared/root-attributes.js';
import type {
  ExperienceItem,
  ExperienceViewData,
  ExperienceSourceGroup,
  ExperienceTrajectory,
  ExperienceViewLabels,
  ExperienceViewProps,
} from './types.js';
/** 外部目录结果。页号从 0 开始，pageSize 是请求页长。Zero-based page with the requested size. */
export type ExperienceDirectoryData = { items: readonly ExperienceItem[] } & (
  | { page?: never; pageSize?: never; total?: never; hasMore?: never }
  | { page: number; pageSize: number; total?: number; hasMore?: boolean }
);

/** 静态详情。来源按提交分组或平铺展示。Static file report, with flat or grouped sources. */
export type ExperienceDashboardData = Omit<
  ExperienceViewData,
  'experiences' | 'total' | 'sources' | 'sourceGroups'
> &
  (
    | { sources?: readonly ExperienceTrajectory[]; sourceGroups?: never }
    | { sources?: never; sourceGroups?: readonly ExperienceSourceGroup[] }
  );
export type ExperienceDashboardLabels = Partial<
  Pick<ExperienceViewLabels, 'allExperiences' | 'empty'>
>;
type Source = import('./experience-data-source.js').ExperienceDataSource;
type FileLoaders = Omit<Source, 'list'>;
type FileSource = {
  [K in keyof FileLoaders]-?: Required<Pick<FileLoaders, K>> & FileLoaders;
}[keyof FileLoaders];
export type ExperienceDays = 0 | 3 | 7 | 30;
type Common = RootAttributes & {
  /** 标识当前资源，不能单独触发取数。Resource identity. */
  uri: string;
  /** 区域展示与渲染失败兜底。Section and error rendering. */
  slots?: ExperienceViewProps['slots'];
  /** 将完整 URI 交给宿主导航。Navigate using the full URI. */
  onOpenUri?: (uri: string) => void;
};
type ExternalDirectory = {
  kind: 'directory';
  /** 初次加载传 null，空结果传 {items:[]}。Use null while awaiting data. */
  data: ExperienceDirectoryData | null;
  states?: Pick<NonNullable<ExperienceViewProps['states']>, 'list'>;
  /** 仅用于搜索结果标题和空态。Search heading and empty message. */
  labels?: ExperienceDashboardLabels;
  /** 从 0 开始。Zero-based page requested by the reader. */
  onPageChange?: (page: number) => void;
};
type ExternalFile = {
  kind: 'file';
  /** 仅展示数据，不发请求。Render a snapshot without requests. */
  data: ExperienceDashboardData;
  states?: Omit<NonNullable<ExperienceViewProps['states']>, 'list'>;
};
type ConnectedDirectory = {
  kind: 'directory';
  /** 使用最近的 Provider 或提供目录加载器。Use the nearest Provider or a list loader. */
  source: 'openviking' | Required<Pick<Source, 'list'>>;
};
type ConnectedFile = {
  kind: 'file';
  /** 原生服务或引用稳定的加载器。Native service or stable loader functions. */
  source: 'openviking' | FileSource;
  /** 初始统计天数。默认 7，0 表示全部时间。Initial range in days, 0 for all time. */
  defaultDays?: ExperienceDays;
};
type Modes =
  ExternalDirectory | ExternalFile | ConnectedDirectory | ConnectedFile;
type Keys<T> = T extends unknown ? keyof T : never;
type Exclusive<T> = T extends unknown
  ? T & Partial<Record<Exclude<Keys<Modes>, keyof T>, never>>
  : never;
/** 传 data 展示已有数据，或传 source 按需加载。Choose either a snapshot or a service. */
export type ExperienceDashboardProps = Common & Exclusive<Modes>;
