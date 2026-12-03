import { useLocale } from '../../shared/locale-context.js';
import {
  renderErrors as renderEn,
  trajectoryDetail as detailEn,
} from './locales/en-US.js';
import {
  renderErrors as renderZh,
  trajectoryDetail as detailZh,
} from './locales/zh-CN.js';
import type { ExperienceDashboardLabels } from './types.js';
import { mergeLabels } from '../../shared/locale.js';

const en: ExperienceDashboardLabels = {
  title: 'Agent experiences',
  allExperiences: 'All experiences',
  index: 'No.',
  name: 'Experience file',
  impact: 'Application impact',
  source: 'Source trace',
  test: 'Test',

  application: 'Experience application data',
  notice: 'AI-generated data may contain errors',
  injection: 'Context injections',
  recall: 'Retrieval recalls',
  listRecall: 'Experience recalls',
  rate: 'Injection rate',
  injectionHint:
    'Number of times the experience was retrieved and injected into the Agent task context.',
  recallHint: 'Number of times the experience was retrieved.',
  range: 'Statistics period',
  day3: 'Last 3 days',
  week: 'Last 7 days',
  month: 'Last 30 days',
  all: 'All time',

  outcomes: 'Outcome distribution',
  trajectories: 'Injection trajectories',
  emptyTimeline: 'No injection trajectories',

  latest: 'Latest experience',
  sourceCount: 'Generated from {count} trajectories',
  sourceUri: 'Source trajectory URI',
  task: 'Task',
  testMessage: 'Test message {index}',
  trajectoryDetails: 'Trajectory details',
  copy: 'Copy',
  copied: 'Copied',
  copyTrajectoryUri: 'Copy trajectory URI',
  trajectoryUriCopied: 'Trajectory URI copied',
  copyFailed: 'Copy failed',

  empty: 'No experiences',
  emptySource: 'No source records',
  emptyTests: 'No test materials',
  emptyOutcomes: 'No distribution data',
  loading: 'Loading…',
  loadingMore: 'Loading…',
  loadMore: 'Scroll down to load more',
  failed: 'Could not load data',
  retry: 'Retry',
  previous: 'Previous page',
  next: 'Next page',
  page: 'Page {page}',
  jumpPrevious: 'Jump back some pages',
  jumpNext: 'Jump forward some pages',
  updated: 'Updated',
  updatedTag: 'Updated',
  success: 'Task success',
  partial: 'Partial success',
  unfinished: 'Unfinished',
  failure: 'Failed',
  unknown: 'Unknown',
  unsupportedMetric: 'Metric not provided',
  open: 'Open',
};

const zh: ExperienceDashboardLabels = {
  title: 'Agent 经验',
  allExperiences: '全部经验',
  index: '序号',
  name: '经验文件',
  impact: '应用效果',
  source: '来源追溯',
  test: '测试',

  application: '经验应用数据',
  notice: '数据由 AI 生成，可能有误',
  injection: '注入上下文次数',
  recall: '检索召回次数',
  listRecall: '经验召回次数',
  rate: '注入率',
  injectionHint: '经验被检索并注入 Agent 任务上下文的次数。',
  recallHint: '经验被检索召回的次数。',
  range: '选择统计时间范围',
  day3: '最近 3 天',
  week: '最近 7 天',
  month: '最近 30 天',
  all: '全部时间',

  outcomes: '任务结果分布',
  trajectories: '注入轨迹记录',
  emptyTimeline: '暂无注入轨迹记录',

  latest: '最新经验',
  sourceCount: '由 {count} 条轨迹生成',
  sourceUri: '来源 Trajectory URI',
  task: '任务描述',
  testMessage: '测试 Message {index}',
  trajectoryDetails: '轨迹详情',
  copy: '复制',
  copied: '已复制',
  copyTrajectoryUri: '复制轨迹 URI',
  trajectoryUriCopied: '轨迹 URI 已复制',
  copyFailed: '复制失败',

  empty: '暂无经验',
  emptySource: '暂无来源记录',
  emptyTests: '暂无测试材料',
  emptyOutcomes: '暂无可用分布数据',
  loading: '加载中…',
  loadingMore: '加载中…',
  loadMore: '向下滚动加载更多',
  failed: '数据加载失败',
  retry: '重试',
  previous: '上一页',
  next: '下一页',
  page: '第 {page} 页',
  jumpPrevious: '向前跳转若干页',
  jumpNext: '向后跳转若干页',
  updated: '更新于',
  updatedTag: '更新',
  success: '任务成功',
  partial: '部分成功',
  unfinished: '未完成',
  failure: '失败',
  unknown: '未知',
  unsupportedMetric: '未提供此指标',
  open: '打开',
};

export const experienceLabels = (
  locale?: string,
  labels?: Partial<ExperienceDashboardLabels>,
): ExperienceDashboardLabels => {
  const merged = mergeLabels(locale === 'zh-CN' ? zh : en, labels);
  // A host that names only the generic copy action still means the trajectory
  // URI action. Order: host URI label, host generic label, SDK default.
  if (labels?.copyTrajectoryUri == null && labels?.copy != null) {
    merged.copyTrajectoryUri = labels.copy;
  }
  if (labels?.trajectoryUriCopied == null && labels?.copied != null) {
    merged.trajectoryUriCopied = labels.copied;
  }
  return merged;
};

export const trajectoryDetailLabels = (locale: string) =>
  locale === 'zh-CN' ? detailZh : detailEn;

/** Private render-failure copy; independent of request errors and public label overrides. */
export function useRenderErrors(locale?: Parameters<typeof useLocale>[0]) {
  return useLocale(locale) === 'zh-CN' ? renderZh : renderEn;
}
