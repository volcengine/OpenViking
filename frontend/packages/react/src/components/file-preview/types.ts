import type { Ref } from 'react';
import type { RootAttributes } from '../../shared/root-attributes.js';
export type { FilePreviewHiddenPathMenuSlotProps } from './file-preview-breadcrumb-menu.js';
import type { FilePreviewHiddenPathMenuSlotProps } from './file-preview-breadcrumb-menu.js';
import type { FilePreviewLabels } from './label-types.js';
export type { FilePreviewLabels } from './label-types.js';
import type { ErrorFallback } from '../../shared/error-boundary/types.js';
import type { FilePreviewActionSource } from './action-types.js';
import type { FilePreviewEditing } from './editing-types.js';
export type * from './editing-types.js';
export type {
  FilePreviewAction,
  FilePreviewActionItems,
  FilePreviewActionSource,
} from './action-types.js';
import type { FilePreviewToolbarOptions } from './toolbar-types.js';
export type { FilePreviewToolbarOptions } from './toolbar-types.js';
import type {
  FilePreviewConfirmFallbackSlotProps,
  FilePreviewDownloadFallbackSlotProps,
  FileViewerResource,
  ViewerHandle,
} from './viewer-types.js';
export type {
  FilePreviewConfirmFallbackSlotProps,
  FilePreviewDownloadFallbackSlotProps,
  FileViewerResource,
  ViewerHandle,
} from './viewer-types.js';
import type { ComponentType, ReactNode } from 'react';

/**
 * 要预览的内容及文件信息。提供多个来源时，按 `content`、`file`、`url`
 * 的顺序使用第一个有值的来源。
 * The content and file information to preview. When multiple sources are
 * provided, the first available one is used in the order `content`, `file`, `url`.
 */
export interface FilePreviewSource {
  /**
   * 文本内容，适用于 Markdown、JSON、代码等可内联的格式。
   * Text content, for formats that can be inlined such as Markdown, JSON and code.
   */
  content?: string;
  /**
   * 二进制文件，适用于 PDF、Office 文档、表格与 3D 模型等。
   * Binary file, for PDF, Office documents, spreadsheets and 3D models.
   */
  file?: File | Blob;
  /**
   * 文件地址。宿主已经能提供可访问链接时使用，组件不自行鉴权。
   * File URL. Used when the host can already provide an accessible link; the
   * component performs no authentication of its own.
   */
  url?: string;
  /**
   * 文件名，用于识别格式与展示标题。无扩展名的文件按文件名匹配，
   * 例如 `Dockerfile` 与 `Makefile`。
   * File name, used for format detection and the header title. Extensionless
   * files match by name, for example `Dockerfile` and `Makefile`.
   */
  fileName: string;
  /**
   * 完整路径，显示为面包屑。省略时面包屑退化为文件名，不渲染祖先按钮。
   * Full path, rendered as the breadcrumb. When omitted the breadcrumb falls
   * back to the file name and renders no ancestor buttons.
   */
  path?: string;
  /**
   * 显式格式提示，优先级高于扩展名与 MIME。
   * Explicit format hint, taking precedence over extension and MIME.
   */
  fileType?: string;
  /**
   * 正文是否被截断。宿主按读取上限取回部分内容时置为 `true`，组件在正文
   * 下方提示，避免把「只读了一部分」当作完整文件。
   * Whether the body was truncated. A host that read only part of the content
   * sets this so the component can say so instead of passing a partial file off
   * as complete.
   */
  truncated?: boolean;
}

/**
 * 所有页签的公共配置，包括标识、标题、图标、文案及标题行操作。
 * Configuration shared by every tab, including identity, title, icon, copy and
 * header actions.
 */
export interface FilePreviewTabBase {
  /** Delays the path reveal while the host is still resolving adjacent controls. */
  breadcrumbPending?: boolean;

  /**
   * 页签唯一标识。
   * Unique tab key.
   */
  key: string;
  /**
   * 页签行显示的内容。可以是纯文本，也可以是带样式或图标的节点。
   * What the tab row shows. It can be plain text or a node with styling or icons.
   */
  title?: ReactNode;
  /** Positive count shown beside the title, capped at 99+. The label explains its unit. */
  badge?: { count: number; label: string };
  /**
   * 页签图标，由宿主提供；省略时该页签只显示标题，不占图标位。
   *
   * 组件不按文件名推断类型：格式识别属于上层职责，内置图标集会把整包图标
   * 拖进产物。需要按格式取图标的宿主可从 `@openviking/react/icons` 引入
   * `getFileTypeIcon`，把结果传进来。
   *
   * The tab icon, supplied by the host. Omit it and the tab shows only its title,
   * with no icon slot.
   *
   * The component does not infer a type from the file name: format detection
   * belongs to the caller, and bundling the icon set would pull every icon into
   * the output. A host that wants a per-format icon can import
   * `getFileTypeIcon` from `@openviking/react/icons` and pass the result in.
   */
  icon?: ReactNode;
  /**
   * 该页签的文案，逐项覆盖外层 `labels`。未提供的项回落到外层。
   * Copy of this tab, overriding the outer `labels` field by field. Fields left
   * out fall back to the outer ones.
   */
  labels?: Partial<FilePreviewLabels>;
  /**
   * 是否禁用该页签。
   * Whether the tab is disabled.
   */
  disabled?: boolean;
  /** 内置工具栏的逐项开关。Visibility of individual built-in toolbar controls. */
  toolbar?: FilePreviewToolbarOptions;
  /**
   * 祖先导航成功打开后触发，参数为被点击那一级的完整 URI；失败时不触发。
   * Called after an ancestor opens, with the full URI of the clicked level;
   * not called on failure.
   */
  onOpenParent?: (uri: string) => void;
  /**
   * 路径复制成功后触发，参数为已复制的路径；复制失败时不触发。
   * 省略回调不影响复制。文件页签提供 `source.path` 时显示复制路径按钮。
   * Called after path copying succeeds, with the copied path; not called on
   * failure. Omitting it does not affect copying. File tabs with `source.path`
   * show the copy-path button.
   */
  onCopyPath?: (path: string) => void;
}

/**
 * 文件预览页签或宿主自定义内容页签。
 * A file-preview tab or a tab with host-provided content.
 */
export type FilePreviewTab =
  FilePreviewFileTab | FilePreviewContentTab | FilePreviewDirectoryTab;

/**
 * 按文件格式预览 `source` 的页签。
 * A tab that previews `source` according to its file format.
 */
export interface FilePreviewFileTab extends FilePreviewTabBase {
  /**
   * 页签类型标记，固定为 `file`。
   * Tab kind discriminator, always `file`.
   */
  kind: 'file';
  /** Overrides the empty body label for this tab. */
  emptyLabel?: string;
  /** Injected commands; no copy/download/delete commands are supplied by default. */
  actions?: FilePreviewActionSource;
  /**
   * 正文是否还在读取。为真时组件渲染加载态而不是正文，外壳（页签行、路径行）
   * 照常显示——宿主切换文件时外壳因此不闪，只有正文区在等。
   *
   * `source` 在加载中可以为空；组件不会把它判成「空文件」。
   *
   * Whether the body is still being read. When true the component renders its
   * loading state instead of the body while the shell — tab row, path row — stays
   * put, so a host switching files does not flash the whole area. `source` may be
   * empty while loading; it is not treated as an empty file.
   */
  loading?: boolean;
  /**
   * 要预览的内容及文件信息。
   * The content and file information to preview.
   */
  source: FilePreviewSource;
  /**
   * 文件操作的执行能力；省略对应方法时该操作不可用。
   * File operation capabilities; omitting a method makes its operation unavailable.
   */
  operations?: FilePreviewOperations;
  /**
   * 主文件之外、按 key 读取的伴随资源，例如 3D 模型的贴图。
   * Companion resources read by key alongside the main file, for example
   * textures of a 3D model.
   */
  resources?: readonly FileViewerResource[];
  /** Load sibling image descriptors when the lightbox opens. */
  loadImageGallery?: (signal: AbortSignal) => Promise<
    readonly {
      key: string;
      name: string;
      load: (signal: AbortSignal) => Promise<Blob>;
    }[]
  >;
  /** Optional transcript and extracted frames supplied by the video host. */
  videoDetails?: {
    segments: readonly {
      startMs: number;
      endMs: number;
      text: string;
      speaker?: string;
    }[];
    frames: readonly {
      id: string;
      name: string;
      src?: string;
      failed?: boolean;
    }[];
    framesLoading?: boolean;
    onLoadFrames?: () => void;
    /** Report an image load/decode failure; the host invalidates the matching source. */
    onFrameError?: (frameId: string, src: string) => void;
  };
  /** 可选的分级内容，宿主提供 L0/L1/L2 等视图与内容。 Optional host-supplied content levels. */
  levels?: readonly FilePreviewLevel[];
  /** 受控分级 key。 Controlled content-level key. */
  activeLevelKey?: string;
  /** Markdown 图片地址解析；宿主负责相对路径、鉴权与 URL 生命周期。
   * Resolves Markdown images; the host owns relative paths, authentication and URL lifetime. */
  resolveImage?: (src: string, source: FilePreviewSource) => Promise<string>;
  /** 分级切换意图；受控时宿主更新 activeLevelKey。 Content-level selection intent. */
  onActiveLevelChange?: (key: string) => void;
  /**
   * 文件编辑配置；省略时只读。
   * File-editing options; omit them for a read-only preview.
   */
  editing?: FilePreviewEditing;
  /**
   * 文件页签的标题行插槽，在基类之上增加三类状态兜底。
   * Header slots of a file tab, adding the three state fallbacks on top of the base ones.
   */
  slots?: FilePreviewFileTabSlots;
  /**
   * 正文中的链接成功打开后触发，参数为被点击的 URI；失败时不触发。只有
   * Markdown 正文会触发。
   *
   * Called after a link inside the body opens, with the clicked URI; not called on
   * failure. Only Markdown bodies fire this.
   */
  onOpenUri?: (uri: string) => void;
}

/** 一个资源的内容层级，使用独立 source 与资源表。 One content level with its own source and resources. */
export interface FilePreviewLevel {
  key: string;
  label: ReactNode;
  source: FilePreviewSource;
  resources?: readonly FileViewerResource[];
  disabled?: boolean;
  /** 摘要默认只读；只有明确提供此能力时才可编辑。 Summaries are read-only unless explicitly editable. */
  editing?: FilePreviewEditing;
}

/**
 * 展示宿主自定义内容的页签，例如看板或图谱。
 *
 * 这类页签只有页签行由组件负责，正文整块交给宿主——组件不渲染内容区标题行，
 * 也不在中间套任何容器。宿主想加工具栏、标题或状态提示，都写在自己的
 * `content` 里，按需要怎么排就怎么排。
 *
 * A tab with host-provided content, such as a dashboard or graph.
 *
 * The component only renders the tab row for these; the whole body belongs to the
 * host. No content header row is rendered and no wrapper is placed in between, so
 * a host that wants a toolbar, a title or a status line puts it inside `content`
 * and lays it out however it needs.
 */
export interface FilePreviewContentTab extends FilePreviewTabBase {
  /**
   * 页签类型标记，固定为 `content`。
   * Tab kind discriminator, always `content`.
   */
  kind: 'content';
  /** 编辑文件时隐藏页签。Hide the tab while a file is being edited. */
  hideWhileEditing?: boolean;
  /**
   * 页签行显示的内容。内容页签没有 `source.fileName` 可以回落，因此这里是必填。
   * What the tab row shows. A content tab has no `source.fileName` to fall back
   * to, so it is required here.
   */
  title: ReactNode;
  /**
   * 页签正文，由宿主渲染，铺满页签行以下的整个区域。
   * The tab body, rendered by the host and filling everything below the tab row.
   */
  content: ReactNode;
}

/**
 * 目录页签：一个目录的若干级摘要，例如 L0 摘要与 L1 总览。
 *
 * 它和文件页签的区别在于**正文的层级**：文件页签只有正文；目录页签在标题行
 * 之下、正文之上还有一层同级视图切换（下划线页签），每一级各自是一份
 * Markdown。这一层属于目录这种实体，不属于所有文件页签，因此单独开一类，
 * 而不是给文件页签加一个通用插槽——那样每个文件页签都会多一个它用不到的
 * 空位。
 *
 * A tab for a directory's summary levels, for example its L0 abstract and L1
 * overview.
 *
 * It differs from a file tab in the layering of the body: a file tab has a body
 * and nothing else, while a directory tab has one more level between the header
 * and the body — an underlined switch between sibling views, each holding its own
 * Markdown. That level belongs to the directory entity rather than to every file
 * tab, so it gets its own kind instead of a generic slot on file tabs, which would
 * leave every file tab with an empty space it never uses.
 */
export interface FilePreviewDirectoryTab extends FilePreviewTabBase {
  /**
   * 页签类型标记，固定为 `directory`。
   * Tab kind discriminator, always `directory`.
   */
  kind: 'directory';
  /** Commands for the current summary level; content tabs do not have actions. */
  actions?: FilePreviewActionSource;
  /**
   * 摘要是否还在读取。与文件页签同义：为真时正文区显示加载态，外壳照常。
   * Whether the summary is still being read. Same as a file tab: the body shows
   * the loading state while the shell stays put.
   */
  loading?: boolean;
  /**
   * 可切换的摘要层级，至少一级。每级用 `source` 交给组件按格式渲染，与文件
   * 页签的正文同一条渲染路径。
   * The summary levels to switch between, at least one. Each level's `source` goes
   * through the same rendering path as a file tab's body.
   */
  levels: readonly [FilePreviewDirectoryLevel, ...FilePreviewDirectoryLevel[]];
  /**
   * 受控的当前层级 key。传入时由宿主决定层级，组件只上报切换意图。
   * The controlled active level key. When given, the host owns the level and the
   * component only reports switch intent.
   */
  activeLevelKey?: string;
  /**
   * 非受控时的初始层级 key，省略时选中第一级。
   * Initial level key when uncontrolled; the first level is selected when omitted.
   */
  defaultActiveLevelKey?: string;
  /** 目录摘要的伴随图片资源。 Companion images shared by directory summary levels. */
  resources?: readonly FileViewerResource[];
  /** 宿主解析当前摘要的 Markdown 图片。 Host resolution of Markdown images in the active summary. */
  resolveImage?: FilePreviewFileTab['resolveImage'];
  /**
   * 当前层级变化后触发，参数为新的层级 key。
   * Called after the active level changes, with the new level key.
   */
  onActiveLevelChange?: (key: string) => void;
  /**
   * 目录操作的执行能力，例如打开祖先目录或摘要中的资源链接。
   * 省略对应方法时该操作不可用。
   * Directory operation capabilities, such as opening an ancestor or a resource
   * link in a summary. Omitting a method makes its operation unavailable.
   */
  operations?: FilePreviewOperations;
  /**
   * 目录页签的插槽。标题行动作与状态兜底与文件页签一致。
   * Slots of a directory tab. Header actions and state fallbacks match a file tab.
   */
  slots?: FilePreviewFileTabSlots;
}

/**
 * 目录的一级摘要。One summary level of a directory.
 */
export interface FilePreviewDirectoryLevel {
  /** Custom level body. The source still supplies the breadcrumb path. */
  body?: ReactNode;
  /** Overrides the empty body label for this directory level. */
  emptyLabel?: string;
  /**
   * 层级唯一标识，用于切换与受控状态。
   * Unique level key, used for switching and controlled state.
   */
  key: string;
  /**
   * 页签行显示的名称，例如「L0 摘要」。
   * What the level switch shows, for example "L0 Summary".
   */
  label: ReactNode;
  /**
   * 该级的正文来源，与文件页签的 `source` 同形，交给组件按格式渲染。
   * The body source of this level, the same shape as a file tab's `source`, handed
   * to the component for format rendering.
   */
  source: FilePreviewSource;
  /** 该级独立的伴随资源。 Companion resources specific to this level. */
  resources?: readonly FileViewerResource[];
}

/**
 * 文件操作的执行能力。方法返回的 Promise 完成后才触发对应的成功通知。
 * File operation capabilities. The matching success notification fires only
 * after the returned promise resolves.
 */
export interface FilePreviewOperations {
  /**
   * 打开给定的祖先 URI，参数可能指向任意一级目录，不限于当前文件的直接父级。
   * Opens the given ancestor URI. The argument may point at any level, not only
   * the immediate parent of the current file.
   */
  openParent?: (uri: string) => Promise<void>;
  /**
   * 打开 Markdown 链接，参数为原始目标，完成后返回；地址解析由宿主负责。
   * 文件页签传入后由宿主接管所有链接，包括外链，组件阻止默认跳转。
   * 目录摘要只将 Viking URI 和相对资源链接交给宿主；HTTP(S)、mailto、tel 和
   * // 外链保留浏览器原生行为。指向带显式 id 的 HTML 标题的同文档锚点在目录预览内定位，
   * 无需此回调；普通 Markdown 标题不会自动生成 ID。
   *
   * 目前只有 Markdown 正文会触发：其它格式的渲染器不提供链接点击回调。
   *
   * Opens a Markdown link and resolves on completion. The host receives and resolves
   * the original target. In file tabs, supplying it takes over all links, including
   * external links, and prevents default navigation. Directory summaries only pass
   * Viking URIs and relative resource links to the host; HTTP(S), mailto, tel and //
   * external links retain native behavior. Same-document anchors targeting HTML
   * headings with explicit IDs scroll within the directory preview without this callback; plain
   * Markdown headings do not generate IDs.
   *
   * Only Markdown bodies fire this today: the other renderers expose no link-click
   * callback.
   */
  openUri?: (uri: string) => Promise<void>;
}

/**
 * 交给宿主的动作上下文：组件持有的视图与编辑状态，以及改变它们的方法。
 *
 * 默认工具栏与宿主自定义的 `slots.actions` 共用此上下文。
 *
 * The action context handed to the host: the view and editing state the component
 * owns, plus the methods that change it.
 *
 * The default toolbar and host overrides in `slots.actions` share this context.
 */
export interface FilePreviewActions {
  /** 当前编辑草稿，可为空字符串；未进入编辑态时省略。The current draft, which may be empty; omitted outside editing. */
  draft?: string;
  /** Active source/path for host commands; changing levels updates these values. */
  source?: FilePreviewSource;
  path?: string;
  /** Key of the active preview level, when the tab has levels. */
  levelKey?: string;
  /** 当前视图模式。The current view mode. */
  viewMode: FilePreviewViewMode;
  /** 切换到指定视图模式。Switches to the given view mode. */
  setViewMode: (mode: FilePreviewViewMode) => void;
  /**
   * 该页签的格式是否同时支持预览与源码。为 `false` 时不该渲染切换控件。
   * Whether the format supports both preview and source. Do not render a switch
   * when it is `false`.
   */
  canSwitchView: boolean;
  /** 是否处于编辑态。Whether the tab is being edited. */
  editing: boolean;
  /** 是否有保存或读取在进行中。Whether a save or load is in flight. */
  busy: boolean;
  /** 该页签是否可编辑，即可提供 `editing`。Whether the tab is editable. */
  canEdit: boolean;
  /** 进入编辑态。Enters editing. */
  startEditing: () => void;
  /** 保存草稿，成功返回 `true`。Saves the draft, resolving to `true` on success. */
  saveEditing: () => Promise<boolean>;
  /** 放弃草稿并退出编辑态。Discards the draft and leaves editing. */
  cancelEditing: () => void;
  /** 该页签是否有可复制的路径。Whether the tab has a copyable path. */
  canCopyPath: boolean;
  /** 复制路径，成功返回 `true`。Copies the path, resolving to `true` on success. */
  copyPath: () => Promise<boolean>;
}

/**
 * 文件页签内容区标题行的插槽。内容页签不消费这些——它整块正文由宿主渲染，
 * 没有组件提供的标题行可言。
 *
 * Slots of a file tab's content header. Content tabs do not use them: their whole
 * body is the host's, so there is no component-provided header to fill.
 */
export interface FilePreviewHeaderSlots {
  /** Replaces the menu for collapsed URI ancestors with the host's design-system menu. */
  hiddenPathMenu?: ComponentType<FilePreviewHiddenPathMenuSlotProps>;
  /** 追加到默认工具栏的宿主操作。Host actions appended to the default toolbar. */
  extraActions?: ReactNode;
  /**
   * 标题旁的额外内容，例如权限标记、状态徽标或版本号；不需要时不传。
   * Extra content next to the title, for example a permission tag, a status badge
   * or a version label; omit it when not needed.
   */
  titleExtra?: ReactNode;
  /** 替换默认工具栏。Replaces the default toolbar; use null to hide it. */
  actions?: ComponentType<FilePreviewActionsSlotProps> | null;
  /**
   * 正文下方的补充信息，例如字符数、更新时间或保留策略控件。渲染在正文与
   * 滚动容器之外，不随正文滚动。
   * Supplementary information under the body, for example a character count, an
   * update time or retention controls. Rendered outside the scrolling body.
   */
  footer?: ReactNode;
}

/**
 * 文件页签的标题行插槽，以及加载、失败或格式不支持时的替代内容。
 * Header slots of a file tab and replacement content for loading, failure or
 * unsupported formats.
 */
export interface FilePreviewFileTabSlots extends FilePreviewHeaderSlots {
  /** Replaces the body of an empty file or directory level. */
  emptyFallback?: ReactNode;
  /**
   * 内容读取中的兜底内容。不传时使用内置加载态。
   * Fallback while the content is being read. A built-in loading state is used
   * when omitted.
   */
  loadingFallback?: ReactNode;
  /**
   * 替换读取失败或当前正文的渲染错误；渲染错误时优先于组件级配置。
   * Replaces read failures or body-rendering errors; overrides the component
   * slot for rendering errors.
   * 渲染函数接收当前正文的重试方法：读取失败时重试读取，渲染异常时重试渲染。
   * Render functions receive the current body's retry action: retry loading
   * after a read failure, or retry rendering after a rendering failure.
   */
  errorFallback?: ErrorFallback;
  /**
   * 格式不支持时的兜底内容。格式是否可预览由底座判定，因此这个节点会交给
   * 底座，而不是在组件这边提前判断。传了就由它接管整个不支持态（含底座原本
   * 会给出的下载入口）；有来源时不传则保留底座默认下载兜底。
   *
   * Fallback when the format cannot be previewed. Whether a format can be
   * previewed is the base component's call, so this node is handed to it rather
   * than decided here. Supplying it takes over the whole unsupported state,
   * including the download entry the base would otherwise offer; omit it for the
   * base download fallback when a source is available.
   */
  unsupportedFallback?: ReactNode;
  /**
   * 大文件确认态的替代内容。需要拿到确认与取消回调，因此是组件而不是节点。
   * 不传时使用内置确认态与底座文案。
   * Replacement for the large-file confirmation state. It receives the confirm
   * and cancel callbacks, so it is a component rather than a node. A built-in
   * state with base copy is used when omitted.
   */
  confirmFallback?: ComponentType<FilePreviewConfirmFallbackSlotProps>;
  /**
   * 无法内联预览时的替代内容，通常包含下载入口。需要拿到下载与重试回调，
   * 因此是组件而不是节点。不传时使用内置提示与底座文案。
   * Replacement for the state where inline preview is impossible, usually with a
   * download entry. It receives the download and retry callbacks, so it is a
   * component rather than a node. A built-in message with base copy is used when
   * omitted.
   */
  downloadFallback?: ComponentType<FilePreviewDownloadFallbackSlotProps>;
}

/**
 * 可替换文案，组件内置中英文文案。
 * Replaceable copy with built-in Chinese and English defaults.
 */
/**
 * 通过组件 ref 切换或查询当前页签，并透传底座的命令式能力。
 * Switches or queries the active tab through the component ref, and exposes the
 * base component's imperative capabilities.
 */
export interface FilePreviewHandle {
  /** 从已提交的视图读取编辑状态与保存命令。Read the committed editor when handling an event. */
  getEditor: () => {
    editing: boolean;
    busy: boolean;
    dirty: boolean;
    draft?: string;
    path?: string;
    save: () => Promise<boolean>;
  };
  /**
   * 切到指定 key 的页签。等待放弃草稿确认时返回 `false`，确认后继续切换。
   * Switches to the tab with the given key. Returns `false` when the tab does not
   * exist, is disabled, or awaits discard confirmation. A confirmed discard resumes the switch.
   */
  setActiveTab: (key: string) => boolean;
  /** 取当前激活页签的 key。Returns the key of the active tab. */
  getActiveTab: () => string;
  /** Ask before leaving a dirty draft. Returns false while a save is pending. */
  confirmLeave: () => boolean | Promise<boolean>;
  /**
   * 取当前文件页签的底座句柄，用于翻页、搜索、缩放等命令式操作。
   * 当前页签不是文件页签、或底座尚未就绪时返回 `null`。
   * Returns the base handle of the active file tab for page, search and zoom
   * commands. Returns `null` when the active tab is a content tab or the base is
   * not ready yet.
   */
  getViewerHandle: () => ViewerHandle | null;
}

/**
 * 文件预览配置，支持文件页签与自定义内容页签。
 * 通过页签配置内容与操作，文件页签可提供编辑能力与状态提示。
 * File-preview options supporting file tabs and custom-content tabs. Configure
 * content and actions per tab; file tabs also support editing options and status
 * content.
 */
interface FilePreviewBaseProps extends RootAttributes {
  /**
   * 页签列表，至少一个。每个页签用 `source` 交给组件按格式渲染，或用 `content`
   * 完全自定义渲染。
   * The tab list, at least one entry. Each tab either hands `source` to the
   * component for format rendering or renders fully custom `content`.
   */
  tabs: readonly [FilePreviewTab, ...FilePreviewTab[]];
  /**
   * 受控的当前页签 key。传入时由宿主决定当前页签，组件只上报切换意图。
   * The controlled active tab key. When given, the host owns the active tab and
   * the component only reports switch intent.
   */
  activeKey?: string;
  /**
   * 非受控时的初始页签 key，省略时选中第一个。
   * Initial tab key when uncontrolled; the first tab is selected when omitted.
   */
  defaultActiveKey?: string;
  /**
   * 请求切换时上报目标 key。受控时由宿主更新 activeKey 后才退出原页签。
   * Requests the given tab. A controlled selection waits for the host to update activeKey.
   */
  onActiveChange?: (key: string) => void;
  /** Host visibility switches, true by default when supported. False hides the
   * control for every tab, even when that tab enables it. */
  toolbar?: FilePreviewToolbarOptions;
  /** 渲染异常时的替代内容，省略时继承外层或使用内置展示。Render-failure content; inherits or uses the default when omitted. */
  slots?: { errorFallback?: ErrorFallback };
  /**
   * 所有页签的默认文案，跟随 locale。页签可以逐项覆盖。
   * Default copy for every tab, following locale. A tab can override it field
   * by field.
   */
  labels?: FilePreviewLabels;
  /** Reports editing state to hosts that guard navigation outside this component. */
  onEditingStateChange?: (editing: boolean, dirty: boolean) => void;
}

/** 默认打开首个页签。受控时回写 activeKey。Pair activeKey with onActiveChange or use defaultActiveKey. */
export type FilePreviewProps = FilePreviewBaseProps &
  (
    | { activeKey?: never }
    | { defaultActiveKey?: never; onActiveChange: (key: string) => void }
  );

/**
 * 文件预览组件，可通过 ref 切换或查询当前页签。
 * A file-preview component whose ref supports switching and querying tabs.
 */
export type FilePreviewComponent = (
  props: FilePreviewProps & { ref?: Ref<FilePreviewHandle> },
) => import('react').ReactElement | null;

/**
 * 文件页签的视图模式。底座的 `ViewerViewMode` 是不透明的字符串，这里只收
 * 组件自己会切换的两种；其它格式的私有模式（Word 版式/阅读、CAD 2D/3D）
 * 由底座与 Adapter 自行管理，不经过组件。
 *
 * View modes of a file tab. The base `ViewerViewMode` is an opaque string; only
 * the two the component switches between are listed here. Format-private modes
 * (Word layout/reading, CAD 2D/3D) are managed by the base and its adapters.
 */
export type FilePreviewViewMode = 'preview' | 'source';

export type FilePreviewActionsSlotProps = FilePreviewActions;
