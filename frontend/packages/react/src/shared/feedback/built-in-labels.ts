import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  requestFailed: i18next.t('feedback_request_failed', '请求失败'),
  closeNotification: i18next.t('feedback_close_notification', '关闭通知'),
  copyError: i18next.t('feedback_copy_error', '复制错误信息'),
  copied: i18next.t('feedback_copied', '已复制'),
  copyFailed: i18next.t('feedback_copy_failed', '复制失败，请重试'),
  code: i18next.t('feedback_code', '错误码'),
  statusCode: i18next.t('feedback_status_code', 'HTTP 状态码'),
  requestId: i18next.t('feedback_request_id', 'Request ID'),
  unavailable: i18next.t('feedback_unavailable', '请求未完成，请重试'),
  moreNotices: (count: number) =>
    i18next.t('feedback_more_notices', '还有 {count} 条通知', {
      count,
    }),
  collapseNotices: i18next.t('console_task_notice_collapse', '收起'),
}));
