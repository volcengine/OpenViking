import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  region: i18next.t('primitives_notification_region', '通知'),
  close: i18next.t('primitives_notification_close', '关闭通知'),
}));

export const getStackLabels = localizedCopy(() => ({
  moreNotices: i18next.t(
    'console_task_notice_more_notices',
    '{count} 个更多通知',
  ),
  closeNotification: i18next.t(
    'console_task_notice_close_notification',
    '关闭通知',
  ),
  collapseAll: i18next.t('console_task_notice_collapse_all', '收起'),
}));
