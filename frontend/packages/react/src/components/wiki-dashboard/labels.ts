import { useLocale } from '../../shared/locale-context.js';
import {
  dashboardTitle as titleEn,
  renderErrors as renderEn,
} from './locales/en-US.js';
import {
  dashboardTitle as titleZh,
  renderErrors as renderZh,
} from './locales/zh-CN.js';
import type { WikiDashboardLabels } from './types.js';
import { mergeLabels } from '../../shared/locale.js';
const en: Required<WikiDashboardLabels> = {
  title: titleEn,
  pendingLabel: 'Pending',
  conflicts: 'All conflicts',
  conflictFiles: 'Conflicting files',
  pending: 'Pending conflicts',
  all: 'All',
  conflictStatusFilter: 'Conflict status',
  currentVersion: 'Current version',
  severity: 'Severity',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  fixed: 'Fixed',
  fact: 'Factual conflict',
  opinion: 'Difference of opinion',
  human_conclusion: 'Conflicts with a manual conclusion',
  resolvedBy: 'Resolved by',
  reason: 'Reason',
  file: 'File',
  empty: 'No matching conflicts',
  loading: 'Loading…',
  failed: 'Could not load conflicts',
  retry: 'Retry',
  open: 'Open file',
  editConflict: (title) => `Edit conflict: ${title}`,
  solution: 'Solution',
  occurred: 'Detected',
  fixedAt: 'Resolved',
  evidence: 'Resolution basis',
  limited: 'Showing up to 100 conflicting files',
};
const zh: Required<WikiDashboardLabels> = {
  title: titleZh,
  pendingLabel: '待确认',
  conflicts: '全部冲突',
  conflictFiles: '冲突文件数',
  pending: '待确认冲突',
  all: '全部',
  conflictStatusFilter: '冲突状态',
  currentVersion: '当前版本',
  severity: '严重程度',
  high: '严重',
  medium: '中等',
  low: '普通',
  fixed: '已修复',
  fact: '事实冲突',
  opinion: '观点冲突',
  human_conclusion: '与人工结论冲突',
  resolvedBy: '冲突处理方',
  reason: '原因',
  file: '文件',
  empty: '暂无符合条件的冲突',
  loading: '加载中…',
  failed: '冲突加载失败',
  retry: '重试',
  open: '打开文件',
  editConflict: (title) => `人工修改：${title}`,
  solution: '修复方案',
  occurred: '检测时间',
  fixedAt: '修复时间',
  evidence: '修复依据',
  limited: '最多展示 100 个存在待确认冲突的文件',
};
export const wikiLabels = (
  locale?: string,
  labels?: Partial<WikiDashboardLabels>,
): Required<WikiDashboardLabels> =>
  mergeLabels<Required<WikiDashboardLabels>>(
    locale === 'zh-CN' ? zh : en,
    labels,
  );

/** Private render-failure copy; independent of request errors and public label overrides. */
export function useRenderErrors(locale?: Parameters<typeof useLocale>[0]) {
  return useLocale(locale) === 'zh-CN' ? renderZh : renderEn;
}
