import { searchCopy } from './search-copy.js';
import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';
import type { ShellLabels } from './file-browser-labels.js';

export const getBuiltInLabels = localizedCopy((): Required<ShellLabels> => ({
  previewAiGenerated: i18next.t('file_browser_preview_ai_generated', 'AI 生成'),
  formatCharacterCount: (count: number) =>
    i18next.t(
      'file_browser_format_character_count',
      '{{formattedCount}} 字符数',
      { formattedCount: count.toLocaleString(i18next.language), count },
    ),
  formatPreviewUpdatedAt: (time: string) =>
    i18next.t('file_browser_format_preview_updated_at', '更新于 {{time}}', {
      time,
    }),
  previewModelNotice: i18next.t('file_browser_preview_model_notice', ''),
  accessDenied: i18next.t('file_browser_access_denied', '无权查看此节点。'),
  traverseOnly: i18next.t(
    'file_browser_traverse_only',
    '此目录仅可展开以访问有权限的子节点。',
  ),
  systemDirectory: i18next.t(
    'file_browser_system_directory',
    '选择此目录中的文件以预览内容。',
  ),
  empty: i18next.t('file_browser_empty', '从左侧选中一个文件预览'),
  error: i18next.t('file_browser_error', '目录加载失败'),
  retry: i18next.t('file_browser_retry', '重试'),
  refresh: i18next.t('file_browser_refresh', '刷新'),
  ...searchCopy(),
  loading: i18next.t('file_browser_loading', '加载中…'),
  searchDismiss: i18next.t('file_browser_search_dismiss', 'Esc 退出'),
  searchLoading: i18next.t('file_browser_search_loading', '搜索中…'),
  previewMode: i18next.t('file_browser_preview_mode', '预览'),
  sourceMode: i18next.t('file_browser_source_mode', '源码'),
  copyPath: i18next.t('file_browser_copy_path', '复制路径'),
  copyContent: i18next.t('file_browser_copy_content', '复制内容'),
  copyContentCopied: i18next.t(
    'file_browser_copy_content_copied',
    '内容已复制',
  ),
  download: i18next.t('file_browser_download', '下载'),
  history: i18next.t('file_browser_history', '查看历史版本'),
  importPack: i18next.t('file_browser_import_pack', '导入 .ovpack'),
  exportPack: i18next.t('file_browser_export_pack', '导出 .ovpack'),
  deleteFile: i18next.t('file_browser_delete_file', '删除'),
  deleteTitle: i18next.t('file_browser_delete_title', '删除文档？'),
  deleteMessage: (name: string) =>
    i18next.t(
      'file_browser_delete_message',
      '你正在删除文件“{{name}}”，删除后，将从文件系统移除，且你连接的 Agent 不会再读到它。确认删除吗？',
      { name },
    ),
  deleteFailed: i18next.t('file_browser_delete_failed', '删除文档失败'),
  deleteConfirm: i18next.t('file_browser_delete_confirm', '删除'),
  deleteCancel: i18next.t('file_browser_delete_cancel', '取消'),
  viewSwitch: i18next.t('file_browser_view_switch', '切换视图'),
  resizeTree: i18next.t('file_browser_resize_tree', '调整目录树大小'),
  l0Summary: i18next.t('file_browser_l0_summary', 'L0 摘要'),
  l1Overview: i18next.t('file_browser_l1_overview', 'L1 概览'),
  emptyL0Summary: i18next.t('file_browser_empty_l0_summary', '暂无 L0 摘要'),
  emptyL1Overview: i18next.t('file_browser_empty_l1_overview', '暂无 L1 概览'),
  summaryEmpty: i18next.t('file_browser_summary_empty', '暂无生成内容'),
  summaryFailed: i18next.t('file_browser_summary_failed', '摘要加载失败。'),
}));

export const getFileChangedDuringEdit = localizedCopy(() =>
  i18next.t(
    'file_browser_file_changed_during_edit',
    '文件已更新，草稿已保留。请基于最新内容重新编辑。',
  ),
);

export const getEmptySummaries = localizedCopy(() => ({
  l0: i18next.t('file_browser_empty_summaries_l0', '暂无 L0 摘要'),
  l1: i18next.t('file_browser_empty_summaries_l1', '暂无 L1 概览'),
}));

export const getStackedEmpty = localizedCopy(() =>
  i18next.t('file_browser_stacked_empty', '从上方选中一个文件预览'),
);

export const getMissingResource = localizedCopy(() =>
  i18next.t('file_browser_missing_resource', '此文件或目录不存在'),
);

export const getRenderErrors = localizedCopy(() => ({
  browser: i18next.t(
    'file_browser_render_errors_browser',
    '文件浏览器显示失败',
  ),
  tree: i18next.t('file_browser_render_errors_tree', '目录树显示失败'),
  preview: i18next.t('file_browser_render_errors_preview', '文件预览失败'),
  search: i18next.t('file_browser_render_errors_search', '搜索结果显示失败'),
}));
