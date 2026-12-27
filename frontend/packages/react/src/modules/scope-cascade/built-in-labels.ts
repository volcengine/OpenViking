import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  levelNames: [
    i18next.t('scope_cascade_level_names_1', '知识库'),
    i18next.t('scope_cascade_level_names_2', '数据空间'),
    i18next.t('scope_cascade_level_names_3', '用户'),
  ],
  error: i18next.t('scope_cascade_error', '选项加载失败'),
  retry: i18next.t('scope_cascade_retry', '重试'),
}));

export const getRenderErrors = localizedCopy(() => ({
  selector: i18next.t(
    'scope_cascade_render_errors_selector',
    '作用域选择器显示失败',
  ),
}));
