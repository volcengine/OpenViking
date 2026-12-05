import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  title: i18next.t('file_browser_acl_title', '管理节点权限'),
  manage: i18next.t('file_browser_acl_manage', '管理权限'),
  read: i18next.t('file_browser_acl_read', '可阅读'),
  write: i18next.t('file_browser_acl_write', '可编辑'),
  manageLevel: i18next.t('file_browser_acl_manage_level', '可管理'),
  readDescription: i18next.t(
    'file_browser_acl_read_description',
    '可查看节点内容，不能编辑或管理节点权限。',
  ),
  writeDescription: i18next.t(
    'file_browser_acl_write_description',
    '可查看并编辑内容，不能管理节点权限。',
  ),
  manageDescription: i18next.t(
    'file_browser_acl_manage_description',
    '可管理该节点的权限配置。',
  ),
  effectivePermission: i18next.t(
    'file_browser_acl_effective_permission',
    '当前 User 有效权限',
  ),
  addPrincipal: i18next.t(
    'file_browser_acl_add_principal',
    '添加 User 或 Group',
  ),
  search: i18next.t('file_browser_acl_search', '搜索用户或用户组'),
  users: 'User',
  groups: 'Group',
  allUsers: i18next.t('file_browser_acl_all_users', '全部 user'),
  administrator: i18next.t('file_browser_acl_administrator', '数据空间管理员'),
  administratorDescription: i18next.t(
    'file_browser_acl_administrator_description',
    '管理员始终保留隐式管理权限。',
  ),
  systemDefaultUser: i18next.t(
    'file_browser_acl_system_default_user',
    '系统默认用户',
  ),
  administratorBadge: i18next.t(
    'file_browser_acl_administrator_badge',
    '管理员',
  ),
  currentUserBadge: i18next.t(
    'file_browser_acl_current_user_badge',
    '当前 User',
  ),
  direct: i18next.t('file_browser_acl_direct', '直接授权'),
  inherited: i18next.t('file_browser_acl_inherited', '从父级目录继承权限'),
  remove: i18next.t('file_browser_acl_remove', '移除权限'),
  add: i18next.t('file_browser_acl_add', '添加'),
  cancel: i18next.t('file_browser_acl_cancel', '取消'),
  confirm: i18next.t('file_browser_acl_confirm', '确定'),
  close: i18next.t('file_browser_acl_close', '关闭权限管理'),
  retry: i18next.t('file_browser_acl_retry', '重试'),
  loadMore: i18next.t('file_browser_acl_load_more', '加载更多'),
  loading: i18next.t('file_browser_acl_loading', '正在加载权限…'),
  saving: i18next.t('file_browser_acl_saving', '正在保存…'),
  saved: i18next.t('file_browser_acl_saved', '权限已保存'),
  permissionChanged: i18next.t(
    'file_browser_acl_permission_changed',
    '权限已变更，当前无法管理此节点。',
  ),
  loadFailed: i18next.t('file_browser_acl_load_failed', '权限加载失败'),
  saveFailed: i18next.t('file_browser_acl_save_failed', '权限保存失败'),
  principalsFailed: i18next.t(
    'file_browser_acl_principals_failed',
    '用户或用户组加载失败',
  ),
  empty: i18next.t('file_browser_acl_empty', '暂无可添加成员'),
  emptyGroups: i18next.t('file_browser_acl_empty_groups', '暂无可添加用户组'),
  noMatches: i18next.t('file_browser_acl_no_matches', '暂无匹配结果'),
  restricted: i18next.t(
    'file_browser_acl_restricted',
    '当前节点不继承父目录的权限。',
  ),
  restore: i18next.t('file_browser_acl_restore', '恢复继承'),
  stopTitle: i18next.t('file_browser_acl_stop_title', '停止继承上级权限？'),
  stopDescription: i18next.t(
    'file_browser_acl_stop_description',
    '确定后，此节点将不再继承父级目录的权限，并按当前设置的访问权限生效。',
  ),
  restoreTitle: i18next.t(
    'file_browser_acl_restore_title',
    '恢复继承上级权限？',
  ),
  restoreDescription: i18next.t(
    'file_browser_acl_restore_description',
    '将清空本节点的直接授权，重新跟随上级权限。',
  ),
  restoreRemoved: i18next.t(
    'file_browser_acl_restore_removed',
    '以下直接授权将不再生效：',
  ),
  readOnly: i18next.t('file_browser_acl_read_only', '宿主已禁止修改权限。'),
}));
