import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  title: i18next.t('viking_bot_confirmation_title', '请确认创建配置'),
  edit: i18next.t('viking_bot_confirmation_edit', '自定义'),
  confirm: i18next.t('viking_bot_confirmation_confirm', '确认并提交'),
  submitFailed: i18next.t(
    'viking_bot_confirmation_submit_failed',
    '提交失败，请重试',
  ),
}));
