import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  loading: i18next.t('scope_switcher_loading', '加载中…'),
  searchPlaceholder: i18next.t('scope_switcher_search_placeholder', '搜索'),
  empty: i18next.t('scope_switcher_empty', '暂无选项'),
  noMatch: i18next.t('scope_switcher_no_match', '没有匹配项'),
  error: i18next.t('scope_switcher_error', '选项加载失败'),
}));
