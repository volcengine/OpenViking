import { i18next } from '../../i18n/instance.js';

export const versionHistoryCopy = () => ({
  selectFile: i18next.t(
    'file_browser_preview_workflow_select_file',
    '选择文件',
  ),
  selectVersion: i18next.t(
    'file_browser_preview_workflow_select_version',
    '选择历史版本',
  ),
  comparisonVersion: i18next.t(
    'file_browser_preview_workflow_comparison_version',
    '对比版本',
  ),
  latest: i18next.t('file_browser_preview_workflow_latest', '最新'),
  rollback: i18next.t('file_browser_preview_workflow_rollback', '回滚至此版本'),
  rollbackBadge: i18next.t(
    'file_browser_preview_workflow_rollback_badge',
    '回滚',
  ),
  deletedBadge: i18next.t(
    'file_browser_preview_workflow_deleted_badge',
    '已删除',
  ),
  deletedVersion: i18next.t(
    'file_browser_preview_workflow_deleted_version',
    '此版本的文件已被删除，暂无正文',
  ),
  rollbackTitle: i18next.t(
    'file_browser_preview_workflow_rollback_title',
    '回滚此文档至此版本？',
  ),
  rollbackConfirm: i18next.t(
    'file_browser_preview_workflow_rollback_confirm',
    '确定回滚',
  ),
  rollbackHint: i18next.t(
    'file_browser_preview_workflow_rollback_hint',
    '将用所选历史版本替换当前文件，其他文件不受影响。内容一致时不会生成新版本。',
  ),
  rollbackUnchanged: i18next.t(
    'file_browser_preview_workflow_rollback_unchanged',
    '所选版本内容与当前文件一致，未生成新版本',
  ),
  rollbackSaved: i18next.t(
    'file_browser_preview_workflow_rollback_saved',
    '回滚已完成',
  ),
  historyEmpty: i18next.t(
    'file_browser_preview_workflow_history_empty',
    '暂无历史版本',
  ),
  historyLimit: i18next.t(
    'file_browser_preview_workflow_history_limit',
    '最多显示最近 500 条快照。',
  ),
  compareChanges: i18next.t(
    'file_browser_preview_workflow_compare_changes',
    '查看变更',
  ),
  noChanges: i18next.t(
    'file_browser_preview_workflow_no_changes',
    '两个版本的内容相同。',
  ),
  addedLines: i18next.t(
    'file_browser_preview_workflow_added_lines',
    '新增内容',
  ),
  removedLines: i18next.t(
    'file_browser_preview_workflow_removed_lines',
    '删除内容',
  ),
  copyPath: i18next.t(
    'file_browser_preview_workflow_copy_path',
    '复制文件路径',
  ),
  pathCopied: i18next.t(
    'file_browser_preview_workflow_path_copied',
    '路径已复制',
  ),
  copyOriginal: i18next.t(
    'file_browser_preview_workflow_copy_original',
    '复制原文',
  ),
  copied: i18next.t('file_browser_preview_workflow_copied', '已复制'),
  historyView: i18next.t(
    'file_browser_preview_workflow_history_view',
    '历史版本正文视图',
  ),
  historyPreview: i18next.t(
    'file_browser_preview_workflow_history_preview',
    '预览',
  ),
  historyMarkdown: i18next.t(
    'file_browser_preview_workflow_history_markdown',
    '源码',
  ),
  version: i18next.t('file_browser_preview_workflow_version', '版本'),
});
