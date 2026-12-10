import { getRenderErrors, getTrajectoryDetail } from './built-in-labels.js';
import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

import { useI18nRevision } from '../../shared/locale-context.js';
import type { ExperienceDashboardLabels } from './types.js';
import { mergeLabels } from '../../shared/locale.js';

const getDefaultLabels = localizedCopy(() => ({
  title: i18next.t('experience_dashboard_title', 'Agent 经验'),
  allExperiences: i18next.t('experience_dashboard_all_experiences', '全部经验'),
  index: i18next.t('experience_dashboard_index', '序号'),
  name: i18next.t('experience_dashboard_name', '经验文件'),
  impact: i18next.t('experience_dashboard_impact', '应用效果'),
  source: i18next.t('experience_dashboard_source', '来源追溯'),
  test: i18next.t('experience_dashboard_test', '测试'),
  application: i18next.t('experience_dashboard_application', '经验应用数据'),
  notice: i18next.t('experience_dashboard_notice', '数据由 AI 生成，可能有误'),
  injection: i18next.t('experience_dashboard_injection', '注入上下文次数'),
  recall: i18next.t('experience_dashboard_recall', '检索召回次数'),
  listRecall: i18next.t('experience_dashboard_list_recall', '经验召回次数'),
  rate: i18next.t('experience_dashboard_rate', '注入率'),
  injectionHint: i18next.t(
    'experience_dashboard_injection_hint',
    '经验被检索并注入 Agent 任务上下文的次数。',
  ),
  recallHint: i18next.t(
    'experience_dashboard_recall_hint',
    '经验被检索召回的次数。',
  ),
  range: i18next.t('experience_dashboard_range', '选择统计时间范围'),
  day3: i18next.t('experience_dashboard_day3', '最近 3 天'),
  week: i18next.t('experience_dashboard_week', '最近 7 天'),
  month: i18next.t('experience_dashboard_month', '最近 30 天'),
  all: i18next.t('experience_dashboard_all', '全部时间'),
  outcomes: i18next.t('experience_dashboard_outcomes', '任务结果分布'),
  trajectories: i18next.t('experience_dashboard_trajectories', '注入轨迹记录'),
  emptyTimeline: i18next.t(
    'experience_dashboard_empty_timeline',
    '暂无注入轨迹记录',
  ),
  latest: i18next.t('experience_dashboard_latest', '最新经验'),
  sourceCount: i18next.t(
    'experience_dashboard_source_count',
    '由 {count} 条轨迹生成',
  ),
  sourceUri: i18next.t(
    'experience_dashboard_source_uri',
    '来源 Trajectory URI',
  ),
  task: i18next.t('experience_dashboard_task', '任务描述'),
  testMessage: i18next.t(
    'experience_dashboard_test_message',
    '测试 Message {index}',
  ),
  trajectoryDetails: i18next.t(
    'experience_dashboard_trajectory_details',
    '轨迹详情',
  ),
  copy: i18next.t('experience_dashboard_copy', '复制'),
  copied: i18next.t('experience_dashboard_copied', '已复制'),
  copyTrajectoryUri: i18next.t(
    'experience_dashboard_copy_trajectory_uri',
    '复制轨迹 URI',
  ),
  trajectoryUriCopied: i18next.t(
    'experience_dashboard_trajectory_uri_copied',
    '轨迹 URI 已复制',
  ),
  copyFailed: i18next.t('experience_dashboard_copy_failed', '复制失败'),
  empty: i18next.t('experience_dashboard_empty', '暂无经验'),
  emptySource: i18next.t('experience_dashboard_empty_source', '暂无来源记录'),
  emptyTests: i18next.t('experience_dashboard_empty_tests', '暂无测试材料'),
  emptyOutcomes: i18next.t(
    'experience_dashboard_empty_outcomes',
    '暂无可用分布数据',
  ),
  loading: i18next.t('experience_dashboard_loading', '加载中…'),
  loadingMore: i18next.t('experience_dashboard_loading_more', '加载中…'),
  loadMore: i18next.t('experience_dashboard_load_more', '向下滚动加载更多'),
  failed: i18next.t('experience_dashboard_failed', '数据加载失败'),
  retry: i18next.t('experience_dashboard_retry', '重试'),
  previous: i18next.t('experience_dashboard_previous', '上一页'),
  next: i18next.t('experience_dashboard_next', '下一页'),
  page: i18next.t('experience_dashboard_page', '第 {page} 页'),
  jumpPrevious: i18next.t(
    'experience_dashboard_jump_previous',
    '向前跳转若干页',
  ),
  jumpNext: i18next.t('experience_dashboard_jump_next', '向后跳转若干页'),
  updated: i18next.t('experience_dashboard_updated', '更新于'),
  updatedTag: i18next.t('experience_dashboard_updated_tag', '更新'),
  success: i18next.t('experience_dashboard_success', '任务成功'),
  partial: i18next.t('experience_dashboard_partial', '部分成功'),
  unfinished: i18next.t('experience_dashboard_unfinished', '未完成'),
  failure: i18next.t('experience_dashboard_failure', '失败'),
  unknown: i18next.t('experience_dashboard_unknown', '未知'),
  unsupportedMetric: i18next.t(
    'experience_dashboard_unsupported_metric',
    '未提供此指标',
  ),
  open: i18next.t('experience_dashboard_open', '打开'),
}));

export const experienceLabels = (
  labels?: Partial<ExperienceDashboardLabels>,
): ExperienceDashboardLabels => {
  const merged = mergeLabels(getDefaultLabels(), labels);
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

export const trajectoryDetailLabels = () => getTrajectoryDetail();

/** Private render-failure copy; independent of request errors and public label overrides. */
export function useRenderErrors() {
  useI18nRevision();
  return getRenderErrors();
}
