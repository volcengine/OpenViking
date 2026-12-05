import { i18next } from '../../i18n/instance.js';

import type { ShellLabels } from './file-browser-labels.js';

export const searchCopy = () => ({
  searchPlaceholder: i18next.t(
    'file_browser_search_placeholder',
    '搜索文件和内容',
  ),
  searchTitle: i18next.t('file_browser_search_title', '搜索文件和内容'),
  searchEmptyTitle: i18next.t('file_browser_search_empty_title', '开始搜索'),
  searchHint: i18next.t(
    'file_browser_search_hint',
    '输入关键词后即可搜索上下文文件或目录',
  ),
  searchEmpty: i18next.t('file_browser_search_empty', '没有匹配的资源'),
  searchFailed: i18next.t('file_browser_search_failed', '搜索失败'),
  searchInvalidPattern: i18next.t(
    'file_browser_search_invalid_pattern',
    '正则表达式无效。请使用 ^test.* 匹配行首为 test 的内容；查找星号本身请用 \\*。',
  ),
  searchErrorDetails: i18next.t(
    'file_browser_search_error_details',
    '错误详情',
  ),
  searchModePlaceholders: {
    find: i18next.t(
      'file_browser_search_mode_placeholders_find',
      '搜索文件或目录',
    ),
    search: i18next.t(
      'file_browser_search_mode_placeholders_search',
      '输入需要结合会话理解的问题',
    ),
    grep: i18next.t(
      'file_browser_search_mode_placeholders_grep',
      '输入正文正则，例如 test.*',
    ),
    glob: i18next.t(
      'file_browser_search_mode_placeholders_glob',
      '输入文件模式，例如 **/*.md',
    ),
  },
  searchModeHints: {
    find: i18next.t(
      'file_browser_search_mode_hints_find',
      '基于向量匹配的语义检索',
    ),
    search: i18next.t(
      'file_browser_search_mode_hints_search',
      '携带上下文的语义检索',
    ),
    grep: i18next.t(
      'file_browser_search_mode_hints_grep',
      '按正则表达式检索正文',
    ),
    glob: i18next.t(
      'file_browser_search_mode_hints_glob',
      '按通配符匹配文件名',
    ),
  },
  searchAdvanced: i18next.t('file_browser_search_advanced', '高级选项'),
  searchClear: i18next.t('file_browser_search_clear', '清空'),
  searchScopes: i18next.t('file_browser_search_scopes', '目录'),
  searchPickScope: i18next.t('file_browser_search_pick_scope', '选择目录'),
  searchAllScopes: i18next.t('file_browser_search_all_scopes', '全部目录'),
  searchCancelScopes: i18next.t('file_browser_search_cancel_scopes', '取消'),
  searchConfirmScopes: i18next.t('file_browser_search_confirm_scopes', '确认'),
  searchScopesUnsupported: i18next.t(
    'file_browser_search_scopes_unsupported',
    '当前范围不支持按目录筛选',
  ),
  searchLevels: i18next.t('file_browser_search_levels', '内容'),
  searchLevelLabels: [
    i18next.t('file_browser_search_level_labels_1', 'L0 摘要'),
    i18next.t('file_browser_search_level_labels_2', 'L1 概览'),
    i18next.t('file_browser_search_level_labels_3', 'L2 全文'),
  ] satisfies NonNullable<ShellLabels['searchLevelLabels']>,
  searchTime: i18next.t('file_browser_search_time', '时间'),
  searchCreatedAt: i18next.t('file_browser_search_created_at', '按创建时间'),
  searchUpdatedAt: i18next.t('file_browser_search_updated_at', '按更新时间'),
  searchSince: i18next.t('file_browser_search_since', '起始时间'),
  searchUntil: i18next.t('file_browser_search_until', '结束时间'),
  searchIgnoreCase: i18next.t('file_browser_search_ignore_case', '忽略大小写'),
  searchFilterUnsupported: i18next.t(
    'file_browser_search_filter_unsupported',
    '当前检索方式不支持此筛选',
  ),
  searchResultCount: (count: number) =>
    i18next.t('file_browser_search_result_count', '检索到 {{count}} 条结果', {
      count,
    }),
  searchVia: i18next.t('file_browser_search_via', '检索方式'),
  searchVectorMode: i18next.t(
    'file_browser_search_vector_mode',
    '向量检索方式',
  ),
  searchSwitchMode: i18next.t('file_browser_search_switch_mode', '切换'),
  searchAdvancedLabel: i18next.t(
    'file_browser_search_advanced_label',
    '高级筛选',
  ),
  searchAdvancedLabelWithCount: (label: string, count: string) =>
    i18next.t(
      'file_browser_search_advanced_label_with_count',
      '{{label}}（{{formattedCount}}）',
      { label, formattedCount: count },
    ),
});
