import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  title: i18next.t('context_picker_title', '选择文件或目录'),
  search: i18next.t('context_picker_search', '搜索名称'),
  selected: i18next.t('context_picker_selected', '已选：'),
  unselected: i18next.t('context_picker_unselected', '未选择'),
  clearSearch: i18next.t('context_picker_clear_search', '清空搜索'),
  selectedCount: (count: number) =>
    i18next.t('context_picker_selected_count', '已选 {{count}} 个', { count }),
  cancel: i18next.t('context_picker_cancel', '取消'),
  confirm: i18next.t('context_picker_confirm', '确定'),
  empty: i18next.t('context_picker_empty', '没有匹配的文件或目录'),
}));
