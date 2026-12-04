import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  failed: i18next.t('error_boundary_en_us_failed', '此区域暂时无法显示。'),
  retry: i18next.t('error_boundary_en_us_retry', '重试显示'),
}));
