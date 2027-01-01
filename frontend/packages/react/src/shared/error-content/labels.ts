import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../localized-copy.js';

export const getErrorContentLabels = localizedCopy(() => ({
  details: i18next.t('error_content_details', '查看详情'),
  hideDetails: i18next.t('error_content_hide_details', '收起详情'),
  detailsTitle: i18next.t('error_content_details_title', '诊断信息'),
  copyDetails: i18next.t('error_content_copy_details', '复制详情'),
  copied: i18next.t('error_content_copied', '已复制'),
  copyFailed: i18next.t('error_content_copy_failed', '复制失败'),
}));
