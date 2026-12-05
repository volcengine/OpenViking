import type { FileBrowserDashboardLabels } from './types.js';
import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

import { mergeLabels } from '../../shared/locale.js';
const getDefaultLabels = localizedCopy(() => ({
  experienceTitle: i18next.t(
    'file_browser_dashboard_experience_title',
    '经验看板',
  ),
  wikiTitle: i18next.t('file_browser_dashboard_wiki_title', '看板'),
  openExperience: i18next.t(
    'file_browser_dashboard_open_experience',
    '打开经验看板',
  ),
  openWiki: i18next.t('file_browser_dashboard_open_wiki', '打开 Wiki 看板'),
  wikiConflicts: i18next.t(
    'file_browser_dashboard_wiki_conflicts',
    '查看 Wiki 待确认冲突',
  ),
  wikiConflictCount: (count: number) =>
    i18next.t(
      'file_browser_dashboard_wiki_conflict_count',
      '{{count}} 条待解决冲突',
      { count },
    ),
  wikiConflictFileCount: (count: number) =>
    i18next.t(
      'file_browser_dashboard_wiki_conflict_file_count',
      '{{displayCount}} 个存在待解决冲突的文件',
      { displayCount: count > 99 ? '99+' : count },
    ),
  failed: i18next.t('file_browser_dashboard_failed', '看板信息加载失败'),
}));

export const dashboardLabels = (labels?: FileBrowserDashboardLabels) =>
  mergeLabels(getDefaultLabels(), labels);
