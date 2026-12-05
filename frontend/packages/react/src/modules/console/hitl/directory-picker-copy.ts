import { i18next } from '../../../i18n/instance.js';

import type { SourceOverlap } from './uris.js';

export const directoryPickerCopy = () => ({
  back: i18next.t('console_hitl_back', '返回'),
  customDirectory: i18next.t('console_hitl_custom_directory', '自定义目录位置'),
  chooseDirectory: i18next.t('console_hitl_choose_directory', '选择目录'),
  targetPermissionHint: i18next.t(
    'console_hitl_target_permission_hint',
    '请选择具有写入权限的公共或个人 resources 目录',
  ),
  removeDirectory: (uri: string) =>
    i18next.t('console_hitl_remove_directory', '移除 {{uri}}', { uri }),
  clearSources: i18next.t('console_hitl_clear_sources', '清空'),
  selectedCustomDirectory: (name: string) =>
    i18next.t('console_hitl_selected_custom_directory', '目录 · {{name}}', {
      name,
    }),
  createChildDirectory: i18next.t(
    'console_hitl_create_child_directory',
    '新建子目录',
  ),
  createDirectoryTitle: i18next.t(
    'console_hitl_create_directory_title',
    '子目录',
  ),
  createDirectoryParent: (uri: string) =>
    i18next.t('console_hitl_create_directory_parent', '父目录：{{uri}}', {
      uri,
    }),
  createDirectoryName: i18next.t(
    'console_hitl_create_directory_name',
    '目录名称',
  ),
  createDirectoryNameHint: i18next.t(
    'console_hitl_create_directory_name_hint',
    '在上述目录内创建一个直属目录；请填写名称，不填完整路径',
  ),
  createDirectoryAndSelect: i18next.t(
    'console_hitl_create_directory_and_select',
    '创建并选择',
  ),
  createDirectoryExists: i18next.t(
    'console_hitl_create_directory_exists',
    '同名目录已存在，请更换目录名称',
  ),
  createDirectoryFailed: i18next.t(
    'console_hitl_create_directory_failed',
    '无法创建目录，请确认目录权限后重试',
  ),
  createDirectoryNameInvalid: i18next.t(
    'console_hitl_create_directory_name_invalid',
    '请输入单个目录名称，不能包含路径分隔符、URL保留字符或首尾空格',
  ),
  createDirectoryUnsupported: i18next.t(
    'console_hitl_create_directory_unsupported',
    '当前环境未提供可用的创建目录能力',
  ),
  directoryPermissionRequired: i18next.t(
    'console_hitl_directory_permission_required',
    '请选择具有编辑或管理权限的目录',
  ),
  saveToDirectory: (uri: string) =>
    i18next.t('console_hitl_save_to_directory', '保存至 {{uri}}', { uri }),
  blockedTargetSuggestion: (
    source: string,
    relation: SourceOverlap['relation'],
  ) =>
    ({
      same: i18next.t(
        'console_hitl_blocked_target_suggestion_same',
        '{{source}} 已选为源目录，请另选保存位置。',
        { source },
      ),
      'inside-source': i18next.t(
        'console_hitl_blocked_target_suggestion_inside_source',
        '保存目录在源目录 {{source}} 内，请另选位置。',
        { source },
      ),
      'contains-source': i18next.t(
        'console_hitl_blocked_target_suggestion_contains_source',
        '保存目录包含源目录 {{source}}，请另选位置。',
        { source },
      ),
    })[relation],
  checkingSelection: i18next.t(
    'console_hitl_checking_selection',
    '正在确认建议资源…',
  ),
});
