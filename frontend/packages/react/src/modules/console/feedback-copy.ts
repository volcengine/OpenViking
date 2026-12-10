import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getFeedbackCopy = localizedCopy(() => ({
  requestFailed: i18next.t('console_feedback_request_failed', '对话请求失败'),
  persistFailed: i18next.t('console_feedback_persist_failed', '保存对话失败'),
  historyLoading: i18next.t(
    'console_feedback_history_loading',
    '正在加载会话…',
  ),
  historyFailed: i18next.t('console_feedback_history_failed', '会话加载失败'),
  retryHistory: i18next.t('console_feedback_retry_history', '重试'),
}));
