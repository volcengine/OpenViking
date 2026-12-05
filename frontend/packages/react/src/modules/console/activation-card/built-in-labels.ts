import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  title: i18next.t(
    'console_activation_card_title',
    '将零散资料构建为结构化 Wiki',
  ),
  description: i18next.t(
    'console_activation_card_description',
    '可将目录编译成更易读的 Wiki、周报日报等形式，使得数据都更可用',
  ),
  enable: i18next.t('console_activation_card_enable', '开始使用 VikingBot'),
  checking: i18next.t(
    'console_activation_card_checking',
    '正在检查 VikingBot 状态…',
  ),
  cancelled: i18next.t(
    'console_activation_card_cancelled',
    'VikingBot 状态检查已取消。',
  ),
  activating: i18next.t(
    'console_activation_card_activating',
    '正在启用 VikingBot…',
  ),
  ready: i18next.t('console_activation_card_ready', 'VikingBot 已就绪。'),
  inactive: i18next.t(
    'console_activation_card_inactive',
    'VikingBot 尚未启用。',
  ),
  retry: i18next.t('console_activation_card_retry', '重试'),
}));
