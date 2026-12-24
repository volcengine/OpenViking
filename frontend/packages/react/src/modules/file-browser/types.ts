import type { RootAttributes } from '../../shared/root-attributes.js';
import type { FileBrowserImportResourcesSlotProps } from '../../components/file-browser-action-bar/types.js';
export type { FileBrowserImportResourcesSlotProps } from '../../components/file-browser-action-bar/types.js';
import type { DirectoryExpansionSnapshot } from '../../shared/directory-tree/types.js';
import type { ErrorFallback } from '../../shared/error-boundary/types.js';
import type { FileBrowserWorkflowLabels } from './preview-workflow-types.js';
export type {
  FileBrowserComponent,
  FileBrowserHandle,
  FileBrowserOpenResourceOptions,
} from './resource-navigation-types.js';
export type { FileBrowserWorkflowLabels } from './preview-workflow-types.js';
import type {
  FileBrowserPreviewActions,
  FileBrowserPreviewSlots,
} from './preview-types.js';
export type {
  FileBrowserPreviewActions,
  FileBrowserPreviewActionContext,
} from './preview-types.js';
import type { AgentConnectProps } from '../../components/agent-connect/index.js';
import type { FileBrowserActionBarLabels } from '../../components/file-browser-action-bar/types.js';
import type { ExperienceDataSource } from '../experience-dashboard/experience-data-source.js';
import type { FileBrowserDashboard } from './dashboard-model.js';
import type { FileBrowserWikiConflicts } from './wiki-dashboard/host.js';
import type { FilePreviewLabels } from '../../components/file-preview/index.js';
import type {
  FileTreeEntryRow,
  FileTreeLabels,
} from '../../components/file-tree/index.js';
import type {
  FileBrowserAclLabels,
  FileBrowserAclOptions,
} from './acl-types.js';
import type { SearchMode } from './search-types.js';
import type { ReactNode } from 'react';

/**
 * 文件浏览模块的可替换文案。入口、树与预览的文案分别透传，模块外壳只提供
 * 自己渲染的那几条。
 *
 * Replaceable copy of the file browser module. Entry, tree and preview copy is
 * passed through as-is; the module shell only carries the strings
 * it renders itself.
 */
export interface FileBrowserDashboardLabels {
  experienceTitle?: string;
  wikiTitle?: string;
  openExperience?: string;
  openWiki?: string;
  wikiConflicts?: string;
  /** Number of unresolved conflict records in a file. */
  wikiConflictCount?: (count: number) => string;
  /** Number of files with unresolved conflicts in a directory. */
  wikiConflictFileCount?: (count: number) => string;
  failed?: string;
}

export interface FileBrowserLabels {
  workflows?: Partial<FileBrowserWorkflowLabels>;
  systemDirectory?: string;
  accessDenied?: string;
  traverseOnly?: string;
  /** 权限管理文案。Permission management copy. */
  acl?: FileBrowserAclLabels;
  /** 预览底部字符数。Character count in the preview footer. */
  formatCharacterCount?: (count: number) => string;
  /** 预览底部更新时间的文案。Copy for the formatted update time. */
  formatPreviewUpdatedAt?: (time: string) => string;
  /** AI 生成标识。AI-generated content label. */
  previewAiGenerated?: string;
  /** 未选中资源时的提示。Message shown when no resource is selected. */
  empty?: string;
  /** 加载失败提示。Load failure message. */
  error?: string;
  /** 重试按钮文案。Retry button label. */
  retry?: string;
  /** 刷新按钮的无障碍名称。Accessible name of the refresh control. */
  refresh?: string;
  /** 搜索入口的文案。Label of the search trigger. */
  searchPlaceholder?: string;
  /** 内置搜索弹窗的无障碍标题。Accessible title of the built-in search dialog. */
  searchTitle?: string;
  /** 尚未输入查询时的标题。Title shown before any query is entered. */
  searchEmptyTitle?: string;
  /** 尚未输入查询时的说明。Explanation shown before any query is entered. */
  searchHint?: string;
  /** 搜索无结果提示。Message shown when a search returns nothing. */
  searchEmpty?: string;
  /** 搜索请求失败的结论，原因由服务端返回。Conclusion when the search request fails; the reason comes from the server. */
  searchFailed?: string;
  /** Grep 正则无效时的语法说明。Syntax guidance when a Grep expression is invalid. */
  searchInvalidPattern?: string;
  /** 展开服务端原始错误的入口。Disclosure label for the original server error. */
  searchErrorDetails?: string;
  /** 各检索方式的输入提示。Input placeholder of each retrieval mode. */
  searchModePlaceholders?: Record<SearchMode, string>;
  /** 各检索方式的说明。One-line description of each retrieval mode. */
  searchModeHints?: Record<SearchMode, string>;
  /** 高级筛选面板的标题。Title of the advanced filter panel. */
  searchAdvanced?: string;
  /** 清空筛选。Clears the filters. */
  searchClear?: string;
  /** 目录筛选的标题。Title of the directory filter. */
  searchScopes?: string;
  /** 选择目录的入口。Entry that opens the directory picker. */
  searchPickScope?: string;
  /** 选择所有支持目录。Selects every supported directory. */
  searchAllScopes?: string;
  /** 放弃目录选择草稿。Discards the directory selection draft. */
  searchCancelScopes?: string;
  /** 应用目录选择草稿。Applies the directory selection draft. */
  searchConfirmScopes?: string;
  /** 目录筛选项为空时的说明。Shown when no scope can be filtered. */
  searchScopesUnsupported?: string;
  /** 内容层级的标题。Title of the content-level filter. */
  searchLevels?: string;
  /** 三级内容的名称。Names of the three content levels. */
  searchLevelLabels?: [string, string, string];
  /** 时间筛选的标题。Title of the time filter. */
  searchTime?: string;
  /** 按创建时间。Filter by creation time. */
  searchCreatedAt?: string;
  /** 按更新时间。Filter by update time. */
  searchUpdatedAt?: string;
  /** 起始时间。Start of the time range. */
  searchSince?: string;
  /** 结束时间。End of the time range. */
  searchUntil?: string;
  /** 忽略大小写。Case-insensitive matching. */
  searchIgnoreCase?: string;
  /** 某个筛选在当前检索方式下不可用的原因。Why a filter is unavailable in the current mode. */
  searchFilterUnsupported?: string;
  /** 检索结果数量，参数为条数。Result count; receives the number. */
  searchResultCount?: (count: number) => string;
  /** 搜索结果上方的向量检索标签。Vector retrieval label above results. */
  searchVectorMode?: string;
  /** 切换检索方式的入口。Entry that switches the retrieval mode. */
  searchSwitchMode?: string;
  /** 高级筛选按钮的无障碍名称。Accessible name of the advanced-filter button. */
  searchAdvancedLabel?: string;
  /** 带生效筛选数量的名称，接收按钮名称和本地化数字。Label with active filters; receives the label and formatted count. */
  searchAdvancedLabelWithCount?: (label: string, count: string) => string;
  /** 搜索进行中的提示。Message shown while a search runs. */
  searchLoading?: string;
  searchDismiss?: string;
  /** 预览读取正文时的提示。Message shown while the preview reads a resource. */
  loading?: string;
  /** 复制正文按钮的无障碍名称。Accessible name of the copy-content button. */
  copyContent?: string;
  copyContentCopied?: string;
  /** 下载按钮的无障碍名称。Accessible name of the download button. */
  download?: string;
  /** 版本历史按钮的无障碍名称。Accessible name of the version-history button. */
  history?: string;
  importPack?: string;
  exportPack?: string;
  deleteFile?: string;
  deleteTitle?: string;
  deleteMessage?: (name: string) => string;
  deleteFailed?: string;
  deleteCancel?: string;
  deleteConfirm?: string;
  /** 树与详情之间分隔条的无障碍名称。Accessible name of the divider between the tree and the detail. */
  resizeTree?: string;
  /** 目录预览的 L0 摘要页签。The L0 summary tab of a directory preview. */
  l0Summary?: string;
  /** 目录预览的 L1 总览页签。The L1 overview tab of a directory preview. */
  l1Overview?: string;
  /** L0 摘要为空时的提示。Message shown when the L0 summary is absent. */
  emptyL0Summary?: string;
  /** L1 总览为空时的提示。Message shown when the L1 overview is absent. */
  emptyL1Overview?: string;
  /** 目录某一级摘要尚未生成时的提示。Message shown when a summary level is empty. */
  summaryEmpty?: string;
  /**
   * 目录某一级摘要请求失败、且服务端没给消息时的兜底文案。与 `summaryEmpty` 是两
   * 件事：前者是「取不到」，后者是「还没生成」，处置完全不同。
   *
   * Fallback copy when a summary level's request failed without a server message. It
   * differs from `summaryEmpty`: the former is "could not load", the latter is "not
   * generated yet", and the two call for different actions.
   */
  summaryFailed?: string;
  /** 操作栏与接入抽屉文案。Copy of the action bar and connection drawer. */
  actionBar?: FileBrowserActionBarLabels;
  /** 目录树文案。Copy of the file tree. */
  tree?: FileTreeLabels;
  dashboard?: FileBrowserDashboardLabels;
  /** 预览文案。Copy of the file preview. */
  preview?: FilePreviewLabels;
}

/**
 * 文件浏览模块的属性。
 *
 * 模块自己通过 Hook 取数，props 里没有数据字段：宿主给配置、受控的当前资源、
 * 接入配置、导入交互、文案与请求配置。操作栏、目录、搜索、预览页签与行级
 * 状态都在模块内维护，包含基础搜索弹窗与接口调用。
 *
 * 模块包含文件树、文件预览与顶部操作栏。命令面板属于 `console`。
 *
 * Props of the file browser module.
 *
 * The module loads its own data through a Hook, so no prop carries data: the
 * host supplies configuration, the controlled current resource, import interactions,
 * copy and request configuration. The action bar, directory, search, preview tabs
 * and per-row state all live inside the module, including basic search UI and requests.
 *
 * The module includes the file tree, file preview and top action bar. The command panel
 * belongs to `console`.
 */
/** Serializable expansion state for one FileBrowser root and identity scope. */
export interface FileBrowserExpansionSnapshot extends DirectoryExpansionSnapshot {
  /** 历史选择仅用于区分新链接与恢复，省略时保留手动折叠。A saved selection distinguishes a new link from a restored view. */
  selectedUri?: string | null;
}

export interface FileBrowserEditingOptions {
  /** 切资源、看板或预览页签前确认，拒绝时保留原视图。Confirm before changing resources, dashboards or preview tabs. */
  confirmLeave?: () => boolean | Promise<boolean>;
  /** Reports the active preview's editing state for host navigation guards. */
  onStateChange?: (editing: boolean, dirty: boolean) => void;
  /** 系统文件编辑配置，实际权限由宿主和服务校验。Host-provided system file editing options. */
  systemFile?: {
    uri: string;
    editing: NonNullable<
      import('../../components/file-preview/index.js').FilePreviewFileTab['editing']
    >;
  };
}

interface FileBrowserBaseProps extends RootAttributes {
  /**
   * 目录树的根，缺省为 `viking://`。宿主据此把浏览范围收敛到某个子树。
   * Root of the tree, `viking://` by default. A host narrows the browsed scope
   * with it.
   */
  rootUri?: string;
  /** 受控资源。null 清空选择，undefined 由组件管理。
   * Controlled resource. Null clears the selection. Omit for local state. */
  uri?: string | null;
  /** 非受控模式的初始资源。Initial resource for local state. */
  defaultUri?: string | null;
  /** 初始目录或已保存的树状态。Expand one directory or restore a saved tree. */
  defaultExpansion?: string | FileBrowserExpansionSnapshot;
  /**
   * 共享资源 ACL；默认关闭。开启后显示有效权限并通过 Modal 管理授权。
   * Shared-resource ACL, off by default. Shows effective permissions and manages grants in a Modal.
   */
  acl?:
    | boolean
    | FileBrowserAclOptions
    | ({ enabled: false; deniedEntries: 'hide' } & Partial<
        Record<
          Exclude<keyof FileBrowserAclOptions, 'deniedEntries' | 'enabled'>,
          never
        >
      >);
  /** 禁用所有写入或限制某项编辑。A predicate can restrict but never grant write access. */
  readOnly?: boolean | ((target: FileBrowserWriteTarget) => boolean);
  /** 内置预览操作的显隐开关，默认按资源能力显示。Visibility flags for native preview operations. */
  previewActions?: FileBrowserPreviewActions;
  /**
   * 内置接入抽屉的配置；传入后显示连接入口，省略时隐藏。
   * Configuration of the built-in connection drawer; enables its entry when provided.
   */
  agentConnect?: AgentConnectProps;
  /** Overrides individual requests for the built-in experience dashboard. */
  experienceDataSource?: ExperienceDataSource;
  /** 编辑生命周期：离开确认、编辑态通知与系统文件编辑配置。Editing lifecycle: leave guard, state callback, and system-file editing. */
  editing?: FileBrowserEditingOptions;
  /** 具名渲染位置。Named regions for the tree, toolbar and preview. */
  slots?: FileBrowserSlots;
  /** 只回写 row 和 resource。重选与失效保留原目标。Only row and resource request a new selection. */
  onNavigate?: (intent: FileBrowserNavigation) => void;
  /** 按账号与根目录保存完整快照。Persist the complete expansion snapshot per scope. */
  onExpansionSnapshotChange?: (snapshot: FileBrowserExpansionSnapshot) => void;
  /**
   * 默认导入按钮的点击回调，单独传入即可显示导入入口。
   * Click handler of the default import button; enables its entry on its own.
   */
  onImportResources?: () => void;
}

export type FileBrowserNavigation =
  /** 当前文件已不存在。宿主决定是否清空当前选择。Only the owner may clear this selection. */
  | { kind: 'missing'; uri: string }
  | { kind: 'resource'; uri: string | null }
  | {
      kind: 'row' | 'reselect';
      uri: string;
      entry: Pick<FileTreeEntryRow, 'name' | 'type'>;
    };

export type FileBrowserWriteTarget =
  | { kind: 'resource' }
  | { kind: 'compileSkill'; skillUri: string; compileName?: string };

import type { FileBrowserConnectSlotProps } from '../../components/file-browser-action-bar/types.js';
export type { FileBrowserConnectSlotProps } from '../../components/file-browser-action-bar/types.js';
export interface FileBrowserSlots extends FileBrowserPreviewSlots {
  /** 宿主渲染连接入口，和内置抽屉二选一。Host connection entry instead of the built-in drawer. */
  connectAgent?: import('react').ComponentType<FileBrowserConnectSlotProps>;

  /** 省略时显示内置看板，null 关闭看板和专属查询。Pass null to disable board discovery. Preview ownership checks still apply. */
  dashboard?:
    import('react').ComponentType<FileBrowserDashboardSlotProps> | null;
  importResources?:
    import('react').ComponentType<FileBrowserImportResourcesSlotProps> | null;
  /** 目录栏底部内容，不随目录树滚动。Tree-pane footer, outside the tree's scroll area. */
  treeFooter?: ReactNode;
  /** 渲染异常时的替代内容，省略时继承外层或使用内置展示。Render-failure content; inherits or uses the default when omitted. */
  errorFallback?: ErrorFallback;
}

/** 初始选择传 defaultUri，路由传 uri 和 onNavigate。Use defaultUri or pair uri with onNavigate. */
export type FileBrowserProps = FileBrowserBaseProps &
  (
    | { uri?: never }
    | {
        uri: string | null;
        defaultUri?: never;
        onNavigate: (intent: FileBrowserNavigation) => void;
      }
  ) &
  (
    | { agentConnect?: never }
    | { slots?: FileBrowserSlots & { connectAgent?: never } }
  );

export interface FileBrowserDashboardSlotProps {
  dashboard: FileBrowserDashboard;
  createWikiView?: (input: FileBrowserWikiConflicts) => ReactNode;
  children: ReactNode;
}
