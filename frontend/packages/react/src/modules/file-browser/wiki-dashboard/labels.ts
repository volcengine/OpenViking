import { getDashboardTitle, getRenderErrors } from './built-in-labels.js';
import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

import { useI18nRevision } from '../../../shared/locale-context.js';
import type { WikiDashboardLabels } from './types.js';
import { mergeLabels } from '../../../shared/locale.js';
const getDefaultLabels = localizedCopy(() => ({
  pendingLabel: i18next.t('wiki_dashboard_pending_label', '待确认'),
  conflicts: i18next.t('wiki_dashboard_conflicts', '全部冲突'),
  allConflictFiles: i18next.t(
    'wiki_dashboard_all_conflict_files',
    '全部冲突文件',
  ),
  hasConflict: i18next.t('wiki_dashboard_has_conflict', '有冲突'),
  conflictFiles: i18next.t('wiki_dashboard_conflict_files', '冲突文件数'),
  pending: i18next.t('wiki_dashboard_pending', '待确认冲突'),
  all: i18next.t('wiki_dashboard_all', '全部'),
  conflictStatusFilter: i18next.t(
    'wiki_dashboard_conflict_status_filter',
    '冲突状态',
  ),
  severity: i18next.t('wiki_dashboard_severity', '严重程度'),
  high: i18next.t('wiki_dashboard_high', '严重'),
  medium: i18next.t('wiki_dashboard_medium', '中等'),
  low: i18next.t('wiki_dashboard_low', '普通'),
  fixed: i18next.t('wiki_dashboard_fixed', '已修复'),
  fact: i18next.t('wiki_dashboard_fact', '事实冲突'),
  opinion: i18next.t('wiki_dashboard_opinion', '观点冲突'),
  factDescription: i18next.t(
    'wiki_dashboard_fact_description',
    '指的是对同一件事的事实说法不一致，可以通过记录或知情人核实出唯一答案。',
  ),
  opinionDescription: i18next.t(
    'wiki_dashboard_opinion_description',
    '指的是对同一件事该怎么做、按什么标准或选哪个方案，大家意见不一，需要对应负责人来定。',
  ),
  humanConclusion: i18next.t(
    'wiki_dashboard_human_conclusion',
    '与人工结论冲突',
  ),
  resolvedBy: i18next.t('wiki_dashboard_resolved_by', '修复人'),
  repairedBy: (name: string) =>
    i18next.t('wiki_dashboard_repaired_by', '{name} 修复', { name }),
  repairBy: (name: string, source?: 'automatic' | 'manual') =>
    source === 'automatic'
      ? i18next.t('wiki_dashboard_repair_by_detail', '{name} 自动修复', {
          name,
        })
      : i18next.t('wiki_dashboard_repair_by', '{name} 修复', { name }),
  repairDetails: i18next.t('wiki_dashboard_repair_details', '详细'),
  repairHistory: i18next.t('wiki_dashboard_repair_history', '修复回溯'),
  repairSummary: i18next.t('wiki_dashboard_repair_summary', '修复总结'),
  repairSummaryUnavailable: i18next.t(
    'wiki_dashboard_repair_summary_unavailable',
    '暂无修复方案',
  ),
  reason: i18next.t('wiki_dashboard_reason', '原因'),
  file: i18next.t('wiki_dashboard_file', '文件'),
  empty: i18next.t('wiki_dashboard_empty', '暂无符合条件的冲突'),
  loading: i18next.t('wiki_dashboard_loading', '加载中…'),
  failed: i18next.t('wiki_dashboard_failed', '冲突加载失败'),
  retry: i18next.t('wiki_dashboard_retry', '重试'),
  open: i18next.t('wiki_dashboard_open', '打开文件'),
  editConflict: (title: string) =>
    i18next.t('wiki_dashboard_edit_conflict', '人工修改：{title}', { title }),
  solution: i18next.t('wiki_dashboard_solution', '修复方案'),
  occurred: i18next.t('wiki_dashboard_occurred', '检测时间'),
  fixedAt: i18next.t('wiki_dashboard_fixed_at', '修复时间'),
  evidence: i18next.t('wiki_dashboard_evidence', '修复依据'),
  limited: i18next.t(
    'wiki_dashboard_limited',
    '最多展示 100 个存在待确认冲突的文件',
  ),
}));

export const wikiLabels = (
  labels?: Partial<WikiDashboardLabels>,
): Required<WikiDashboardLabels> =>
  mergeLabels<Required<WikiDashboardLabels>>(
    { title: getDashboardTitle(), ...getDefaultLabels() },
    labels,
  );

/** Private render-failure copy; independent of request errors and public label overrides. */
export function useRenderErrors() {
  useI18nRevision();
  return getRenderErrors();
}
