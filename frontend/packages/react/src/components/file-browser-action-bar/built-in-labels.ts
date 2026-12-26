import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  close: i18next.t('file_browser_action_bar_close', '关闭'),
  connectAgent: i18next.t(
    'file_browser_action_bar_connect_agent',
    '连接 Agent',
  ),
  importResources: i18next.t(
    'file_browser_action_bar_import_resources',
    '导入资源',
  ),
}));
