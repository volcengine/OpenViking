import type { OvClient, OvRequestOptions } from '../../client/types.js';

export type FileBrowserAclLevel = 'read' | 'write' | 'manage';
export interface FileBrowserAclEntry {
  principal: string;
  level: FileBrowserAclLevel;
}
export interface FileBrowserAclReport {
  uri: string;
  acl_mode: 'none' | 'inherit' | 'restricted';
  direct_entries: FileBrowserAclEntry[];
  inherited_entries: FileBrowserAclEntry[];
  effective_entries: FileBrowserAclEntry[];
}
export interface FileBrowserAclContext {
  client: OvClient;
  requestOptions: OvRequestOptions;
}
export interface FileBrowserAclPrincipalPage {
  principals: string[];
  hasMore: boolean;
}
/** Optional integration where a service has additional permission metadata. */
export interface FileBrowserAclOptions {
  /** 启用权限管理。仅过滤展示时使用 enabled: false。Set false only in the display-only branch. */
  enabled?: true;
  /** 仅过滤显示，不改变服务分页或授权。Hide denied rows without changing pagination. */
  deniedEntries?: 'hide' | 'show';
  /** 禁止授权修改，仍可查看。Prevent mutations while retaining the grant list. */
  readOnly?: boolean;
  /** 宿主确认拥有隐式管理权的用户。User known by the host to have implicit management access. */
  administratorUserId?: string;
  /** 能添加的主体类型，默认两种皆可。Types available for new grants; defaults to both. */
  supportedPrincipalTypes?: readonly ('user' | 'group')[];
  /** 指定只对可编辑或管理成员开放 Wiki 看板的资源。Requires write or manage access to view the Wiki dashboard for matching URIs. */
  wikiDashboardRequiresWrite?: (uri: string) => boolean;
  /**
   * 自身有效权限；默认先读 fs/stat.access，缺失时仅探测管理权限。
   * Own effective level. Defaults to fs/stat.access, then a manage-only ACL probe.
   * No particular user ID is assumed to be an administrator.
   */
  resolvePermission?: (
    uri: string,
    context: FileBrowserAclContext,
  ) => Promise<FileBrowserAclLevel | undefined>;
  /**
   * 可选候选目录；默认调用原生账号用户/用户组接口，不读取密钥。
   * Optional principal directory; defaults to native account APIs without credentials.
   */
  listPrincipals?: (
    query: { type: 'user' | 'group'; keyword: string; page: number },
    context: FileBrowserAclContext,
  ) => Promise<FileBrowserAclPrincipalPage>;
  /** 保存成功后的通知；失败不触发。Notification after a successful ACL mutation. */
  onChange?: (report: FileBrowserAclReport) => void;
}

export interface FileBrowserAclLabels {
  title?: string;
  manage?: string;
  read?: string;
  write?: string;
  manageLevel?: string;
  readDescription?: string;
  writeDescription?: string;
  manageDescription?: string;
  effectivePermission?: string;
  addPrincipal?: string;
  search?: string;
  users?: string;
  groups?: string;
  allUsers?: string;
  administrator?: string;
  administratorDescription?: string;
  systemDefaultUser?: string;
  administratorBadge?: string;
  currentUserBadge?: string;
  direct?: string;
  inherited?: string;
  remove?: string;
  add?: string;
  cancel?: string;
  confirm?: string;
  close?: string;
  retry?: string;
  loadMore?: string;
  loading?: string;
  saving?: string;
  saved?: string;
  permissionChanged?: string;
  loadFailed?: string;
  saveFailed?: string;
  principalsFailed?: string;
  empty?: string;
  emptyGroups?: string;
  noMatches?: string;
  restricted?: string;
  restore?: string;
  stopTitle?: string;
  stopDescription?: string;
  restoreTitle?: string;
  restoreDescription?: string;
  readOnly?: string;
}
