import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  region: i18next.t('primitives_notification_region', '通知'),
  close: i18next.t('primitives_notification_close', '关闭通知'),
}));
