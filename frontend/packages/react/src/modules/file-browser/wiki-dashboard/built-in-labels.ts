import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getDashboardTitle = localizedCopy(() =>
  i18next.t('wiki_dashboard_dashboard_title', 'Wiki 看板'),
);

export const getRenderErrors = localizedCopy(() => ({
  dashboard: i18next.t(
    'wiki_dashboard_render_errors_dashboard',
    'Wiki 看板显示失败',
  ),
}));
