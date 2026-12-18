/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ComponentType, CSSProperties, ReactNode } from "react";

import type {
  DownloadReason,
  DownloadSlotProps,
  CapabilityConfig,
  ResolvedCapabilities,
} from "./capabilities";
import type { ResolvedContent, ResolvedReference } from "./resource";
import type { EnvCapabilities } from "../shared";
import type {
  FileSource,
  FileViewerLocale,
  FileViewerResource,
  FileViewerTheme,
} from "../types";

/** FileViewer 格式标识；内置与自定义 Adapter 均可声明任意非空字符串。 */
export type FileViewerFileType = string;

/** Adapter 消费完整内容或直接消费资源引用的运行模式。 */
export type FileViewerMode = "content-based" | "reference-based";

/** Adapter 自己拥有的不透明视图模式值。 */
export type ViewerViewMode = string;

/** 页式渲染器的初始缩放策略。 */
export type PageFitStrategy = "fit-page" | "fit-width";

/** Adapter 暴露给公共工具栏的视图模式项。 */
export interface ViewerViewModeOption {
  /** 公共 Toolbar 分段控件中展示的已本地化文案。 */
  label: string;
  /** 由 Adapter 消费的不透明模式值。 */
  value: ViewerViewMode;
  /** 当前模式是否临时不可用。 */
  disabled?: boolean;
}

/** 持久化注解共享的业务元信息。 */
export interface BaseAnnotation {
  /** Core diff 与外部交叉引用使用的稳定 ID。 */
  id: string;
  /** 同一 Adapter 内部的目标视图模式。 */
  viewMode?: ViewerViewMode;
  /** tooltip、侧边栏或无障碍描述使用的文案。 */
  label?: string;
  /** 高亮颜色；省略时由 Adapter 使用默认色板。 */
  color?: string;
  /** Core 不解释也不校验的只读业务扩展数据。 */
  meta?: Readonly<Record<string, unknown>>;
}

/** 自定义格式可具化的持久化注解公共类型。 */
export type FileViewerAnnotation<
  TFileType extends string = string,
  TAnchor = unknown,
> = BaseAnnotation & {
  /** 与 Adapter `match.fileTypes` 对齐的格式标识。 */
  fileType: TFileType;
  /** 由对应 Adapter 解释的必需定位数据。 */
  anchor: TAnchor;
};

/** 纯文本、代码及源码视图使用的字符偏移锚点。 */
export interface TextAnchor {
  /** 选区结束字符偏移，不包含该位置。 */
  end: number;
  /** 选区起始字符偏移。 */
  start: number;
}

/** Markdown 与 HTML Preview 使用的 DOM 文本锚点。 */
export interface DOMAnchor {
  /** 锚点后的文本上下文，用于 DOM 轻微变化后的回退定位。 */
  contextAfter?: string;
  /** 锚点前的文本上下文，用于 DOM 轻微变化后的回退定位。 */
  contextBefore?: string;
  /** XPath 目标内的结束文本偏移，不包含该位置。 */
  endOffset: number;
  /** XPath 目标内的起始文本偏移。 */
  startOffset: number;
  /** 相对 Preview 文档根节点的 XPath。 */
  xpath: string;
}

/** 图片注解的归一化矩形或多边形区域。 */
export type ImageRegion =
  | {
      /** 区域类型。 */
      kind: "rect";
      /** 归一化高度，取值范围为 [0, 1]。 */
      height: number;
      /** 归一化宽度，取值范围为 [0, 1]。 */
      width: number;
      /** 归一化横坐标，取值范围为 [0, 1]。 */
      x: number;
      /** 归一化纵坐标，取值范围为 [0, 1]。 */
      y: number;
    }
  | {
      /** 区域类型。 */
      kind: "polygon";
      /** 归一化顶点序列，每个坐标值取值范围为 [0, 1]。 */
      points: readonly (readonly [number, number])[];
    };

/** 图片 mask 高亮使用的区域集合。 */
export interface ImageAnchor {
  /** 可混用矩形与多边形的归一化区域。 */
  regions: readonly ImageRegion[];
}

/** PDF 页面内的矩形区域。 */
export interface PDFRect {
  /** 页面坐标高度。 */
  height: number;
  /** 页面坐标宽度。 */
  width: number;
  /** 页面坐标横坐标。 */
  x: number;
  /** 页面坐标纵坐标。 */
  y: number;
}

/** PDF 页码、glyph range 与备用矩形锚点。 */
export interface PDFAnchor {
  /** 页内 glyph 的起止索引。 */
  glyphRange?: TextAnchor;
  /** 一基页码。 */
  page: number;
  /** 无法解析 glyph range 时使用的页面坐标矩形。 */
  rects?: readonly PDFRect[];
}

/** PPTX 文本块在幻灯片坐标系中的边界。 */
export interface PowerPointBounds {
  /** 文本块高度，对齐渲染器 `TextBounds.h`。 */
  h: number;
  /** 文本块宽度，对齐渲染器 `TextBounds.w`。 */
  w: number;
  /** 文本块横坐标。 */
  x: number;
  /** 文本块纵坐标。 */
  y: number;
}

/** PPTX 文本节点与匹配区间锚点，对齐渲染库公开搜索结果。 */
export interface PowerPointAnchor {
  /** 文本块在幻灯片坐标系中的边界。 */
  bounds: PowerPointBounds;
  /** 匹配结束字符偏移。 */
  matchEnd: number;
  /** 匹配起始字符偏移。 */
  matchStart: number;
  /** 文本节点稳定 ID。 */
  nodeId: string;
  /** 文本节点路径。 */
  nodePath: string;
  /** 零基幻灯片索引。 */
  slideIndex: number;
  /** 结果上下文片段。 */
  snippet: string;
  /** 节点完整文本。 */
  text: string;
  /** 文本来自形状或表格单元格。 */
  textKind: "shape" | "table-cell";
}

/** XLSX 工作表单元格范围锚点。 */
export interface XLSXAnchor {
  /** 工作表零基、闭区间单元格范围。 */
  range: {
    /** 零基起始列，包含该列。 */
    c1: number;
    /** 零基结束列，包含该列。 */
    c2: number;
    /** 零基起始行，包含该行。 */
    r1: number;
    /** 零基结束行，包含该行。 */
    r2: number;
  };
  /** 工作表稳定 ID。 */
  sheetId: string;
}

/** 内置格式注解的判别式联合，不包含宽字符串兜底分支。 */
export type BuiltinFileViewerAnnotation =
  | FileViewerAnnotation<"text", TextAnchor>
  | FileViewerAnnotation<"code", TextAnchor>
  | FileViewerAnnotation<"markdown", TextAnchor | DOMAnchor>
  | FileViewerAnnotation<"html", TextAnchor | DOMAnchor>
  | FileViewerAnnotation<"image", ImageAnchor>
  | FileViewerAnnotation<"pdf", PDFAnchor>
  | FileViewerAnnotation<"table", XLSXAnchor>
  | FileViewerAnnotation<"word", DOMAnchor>
  | FileViewerAnnotation<"powerpoint", PowerPointAnchor>;

/** Adapter 上报给调用方的瞬时用户选区。 */
export interface FileViewerSelection {
  /** 可用于放置业务浮层的选区几何信息。 */
  anchor?: {
    /** 当前视口坐标下的只读矩形集合。 */
    rects: readonly DOMRectReadOnly[];
  };
  /** 产生选区的格式标识。 */
  fileType: FileViewerFileType;
  /** 由对应 Adapter 定义并维护稳定性的选区数据。 */
  payload: unknown;
  /** 产生选区的格式视图模式。 */
  viewMode?: ViewerViewMode;
}

/** Adapter 选择默认视图模式时收到的通用上下文。 */
export interface AdapterViewModeContext {
  /** 当前设备与运行环境能力。 */
  env: EnvCapabilities;
  /** 当前文件格式。 */
  fileType: FileViewerFileType;
  /** 当前 Adapter 的资源读取模式。 */
  mode: FileViewerMode;
}

/** 实际传给 Adapter 的页面主题。 */
export type ResolvedTheme = FileViewerTheme;

/** FileViewer 外壳对外报告的生命周期状态。 */
export type FileViewerState =
  | "idle"
  | "resolving"
  | "loading"
  | "assessing"
  | "preparing"
  | "ready"
  | "confirm"
  | "unsupported"
  | "error";

/** 不可预期错误的稳定分类；可解释的不支持场景使用 DownloadReason。 */
export type FileViewerErrorCode =
  | "resolve"
  | "network"
  | "decode"
  | "render"
  | "aborted";

/** FileViewer 通过 `onError` 与错误插槽暴露的结构化错误。 */
export interface FileViewerError {
  /** 原始异常，仅用于诊断，不应直接展示给终端用户。 */
  cause?: unknown;
  /** 稳定错误分类。 */
  code: FileViewerErrorCode;
  /** 可安全记录或展示的错误说明。 */
  message: string;
}

/** 资源层解析出的文件元信息。 */
export interface FileMeta {
  /** 用于展示和扩展名识别的文件名。 */
  fileName?: string;
  /** 已知的文件字节数。 */
  fileSize?: number;
  /** 路由阶段识别出的格式标识。 */
  fileType?: FileViewerFileType;
  /** 不含参数的 MIME 类型。 */
  mimeType?: string;
}

/** 部分预览允许读取或渲染的上限。 */
export interface AdmissionPartialLimit {
  /** 最多读取的字节数。 */
  bytes?: number;
  /** 最多渲染的文本行数。 */
  lines?: number;
  /** 最多渲染的结构化记录数。 */
  records?: number;
}

/** 准入阶段返回的完整、部分、待确认或下载降级决策。 */
export type Admission =
  | {
      /** 允许完整预览的判别字段。 */
      mode: "full";
    }
  | {
      /** 只允许部分预览的判别字段。 */
      mode: "partial";
      /** 本次部分预览的数据上限。 */
      limit: AdmissionPartialLimit;
    }
  | {
      /** 需要用户确认后继续的判别字段。 */
      mode: "confirm";
      /** 由 Adapter 提供的安全、本地化说明。 */
      description?: string;
      /** 需要确认的稳定原因。 */
      reason: DownloadReason;
    }
  | {
      /** 必须进入下载兜底的判别字段。 */
      mode: "download";
      /** 由 Adapter 提供的安全、本地化说明。 */
      description?: string;
      /** 无法继续内联预览的稳定原因。 */
      reason: DownloadReason;
    };

/** 已允许进入渲染阶段的准入结果。 */
export type RenderAdmission = Extract<
  Admission,
  {
    /** 可进入渲染阶段的准入模式。 */
    mode: "full" | "partial";
  }
>;

/** Adapter 显式跳过内容准入检查的标记，仅适用于引用式能力。 */
export const SKIP_ASSESS = Symbol("FileViewerSkipAssess");

/** Adapter 执行内容准入判断时收到的上下文。 */
export interface AssessContext {
  /** 当前设备和运行环境能力。 */
  env: EnvCapabilities;
  /** 当前文件的展示名称。 */
  fileName?: string;
  /** 已识别的格式标识。 */
  fileType: FileViewerFileType;
  /** 当前文件的 MIME 类型。 */
  mimeType?: string;
  /** 当前主文件的已知字节数；未知长度时由 Adapter 有界探测。 */
  size: number | undefined;
  /** 主文件与伴随资源的合计字节数。 */
  totalSize?: number;
}

/** Core 注入 Adapter 的轻量日志接口。 */
export interface Logger {
  /** 输出开发期调试信息。 */
  debug: (...args: unknown[]) => void;
  /** 输出不可恢复错误信息。 */
  error: (...args: unknown[]) => void;
  /** 输出不阻断运行的诊断警告。 */
  warn: (...args: unknown[]) => void;
}

/** Core 在每个组件实例注册 Adapter 时注入的环境上下文。 */
export interface AdapterSetupCtx {
  /** Core 统一检测的设备与运行环境能力。 */
  env: EnvCapabilities;
  /** 向当前 FileViewer 实例上报瞬时选区；仅供 Adapter setup 闭包内部使用。 */
  emitSelection?: (selection: FileViewerSelection | null) => void;
  /** 当前生效的内置语言。 */
  locale: FileViewerLocale;
  /** 带 FileViewer 前缀的实例日志通道。 */
  logger: Logger;
  /** 当前解析后的亮色或暗色主题。 */
  theme: ResolvedTheme;
}

/** Adapter 计算公共工具栏能力时收到的上下文。 */
export interface ToolbarCapabilityContext {
  /** 当前设备和运行环境能力。 */
  env: EnvCapabilities;
  /** 当前文件的格式标识。 */
  fileType: FileViewerFileType;
  /** 当前 Adapter 的资源读取模式。 */
  mode: FileViewerMode;
  /** 当前激活的格式视图模式。 */
  viewMode?: ViewerViewMode;
}

/** 渲染器搜索能力的当前状态。 */
export interface ViewerSearchState {
  /** 当前命中的一基索引；无命中时为 0。 */
  current: number;
  /** 是否只搜索了部分预览内容。 */
  partial?: boolean;
  /** 搜索流程的当前状态。 */
  status?: "idle" | "searching" | "ready" | "unavailable";
  /** 当前查询的命中总数。 */
  total: number;
}

/** 渲染器缩放能力的当前状态。 */
export interface ViewerZoomState {
  /** 当前自动适配策略。 */
  fit?: "container" | "width" | "none";
  /** 允许的最大缩放倍率。 */
  max?: number;
  /** 允许的最小缩放倍率。 */
  min?: number;
  /** 当前缩放倍率，1 表示 100%。 */
  value: number;
}

/** 渲染器分页能力的当前状态，页码从 1 开始。 */
export interface ViewerPageState {
  /** 当前页码。 */
  current: number;
  /** 文档总页数。 */
  total: number;
}

/** 渲染器用户选区工具的当前状态。 */
export interface ViewerSelectionToolState {
  /** 当前工具是否处于可创建选区的激活状态。 */
  active: boolean;
  /** 工具是否可被当前渲染器使用。 */
  enabled: boolean;
  /** 公共 Toolbar 中展示的已本地化文案。 */
  label?: string;
}

/** Adapter 用户选区工具的启用配置。 */
export interface SelectionToolOptions {
  /** 是否显示并启用选区工具；默认 false。 */
  enabled?: boolean;
  /** 工具初始是否激活；默认 false。 */
  defaultActive?: boolean;
}

/** 渲染器向 Core 汇报的可选能力状态集合。 */
export interface ViewerState {
  /** 当前文档可用模式；仅可收紧 Adapter 已声明的模式。 */
  availableViewModes?: readonly ViewerViewMode[];
  /** 分页状态；不支持分页时省略。 */
  page?: ViewerPageState;
  /** 搜索状态；不支持搜索时省略。 */
  search?: ViewerSearchState;
  /** 用户选区工具状态；不支持工具时省略。 */
  selectionTool?: ViewerSelectionToolState;
  /** 当前格式视图模式。 */
  viewMode?: ViewerViewMode;
  /** 缩放状态；不支持缩放时省略。 */
  zoom?: ViewerZoomState;
}

/**
 * 渲染器注册给公共工具栏的命令句柄。
 *
 * 未实现的能力应省略对应字段，Core 会自动隐藏入口。
 */
export interface ViewerHandle {
  /** 分页命令集合。 */
  page?: {
    /** 读取渲染器的最新分页状态。 */
    getState?: () => ViewerPageState;
    /** 跳转到指定的一基页码。 */
    goTo: (page: number) => void;
    /** 跳转到下一页。 */
    next: () => void;
    /** 跳转到上一页。 */
    prev: () => void;
  };
  /** 搜索命令集合。 */
  search?: {
    /** 清空查询和命中状态。 */
    clear: () => void;
    /** 读取渲染器的最新搜索状态。 */
    getState?: () => ViewerSearchState;
    /** 跳转到下一个命中。 */
    next: () => void;
    /** 跳转到上一个命中。 */
    prev: () => void;
    /** 执行新的文本查询。 */
    query: (value: string) => void;
  };
  /** 用户选区工具命令集合。 */
  selectionTool?: {
    /** 读取渲染器的最新选区工具状态。 */
    getState?: () => ViewerSelectionToolState;
    /** 设置选区工具是否激活。 */
    setActive: (active: boolean) => void;
    /** 切换选区工具激活状态。 */
    toggle: () => void;
  };
  /** 缩放命令集合。 */
  zoom?: {
    /** 缩放到完整内容适配容器。 */
    fitContainer?: () => void;
    /** 缩放到内容宽度适配容器。 */
    fitWidth?: () => void;
    /** 读取渲染器的最新缩放状态。 */
    getState?: () => ViewerZoomState;
    /** 恢复渲染器默认缩放倍率。 */
    reset: () => void;
    /** 缩放到指定倍率。 */
    zoomTo?: (scale: number) => void;
    /** 增大一级缩放倍率。 */
    zoomIn: () => void;
    /** 减小一级缩放倍率。 */
    zoomOut: () => void;
  };
}

/** 所有格式渲染器共享的运行时属性。 */
export interface RendererBaseProps {
  /** 当前渲染器是否处于激活状态。 */
  active: boolean;
  /** 已按当前格式与视图模式过滤的持久化注解。 */
  annotations?: readonly FileViewerAnnotation[];
  /** 宿主与 Adapter 约束合并后的公共能力。 */
  capabilities: ResolvedCapabilities;
  /** 当前设备和运行环境能力。 */
  env: EnvCapabilities;
  /** 请求 Core 进入可解释的下载兜底态。 */
  fallbackToDownload: (
    reason: DownloadReason,
    details?: { description?: string },
  ) => void;
  /** 当前文件的展示名称。 */
  fileName?: string;
  /** 当前文件的格式标识。 */
  fileType: FileViewerFileType;
  /** 当前生效的内置语言。 */
  locale: FileViewerLocale;
  /** 向 Core 合并渲染器能力状态。 */
  onViewerStateChange: (state: Partial<ViewerState>) => void;
  /** 向 Core 报告不可预期的渲染错误。 */
  reportError: (cause: unknown) => void;
  /** 上报渲染阶段的 0..1 进度；null 表示内容已可见。省略时保持挂载即就绪。 */
  onLoadingChange?: (progress: PreviewProgress | null) => void;
  /** 注册或注销公共工具栏命令句柄。 */
  registerHandle: (handle: ViewerHandle | null) => void;
  /** 已归一化的伴随资源。 */
  resources: ReadonlyMap<string, ResolvedContent>;
  /** 当前解析后的亮色或暗色主题。 */
  theme: ResolvedTheme;
  /** 当前格式视图模式。 */
  viewMode?: ViewerViewMode;
}

/** 内容式 Adapter 渲染组件收到的属性。 */
export interface ContentRendererProps<Prepared = unknown>
  extends RendererBaseProps {
  /** 允许进入渲染阶段的准入结果。 */
  admission: RenderAdmission;
  /** 可重复读取并由 Core 管理生命周期的主文件内容。 */
  content: ResolvedContent;
  /** 内容式渲染判别字段。 */
  mode: "content-based";
  /** Adapter 一次性预处理产生的数据。 */
  prepared?: Prepared;
}

/** 引用式 Adapter 渲染组件收到的属性。 */
export interface ReferenceRendererProps<Prepared = unknown>
  extends RendererBaseProps {
  /** 引用式渲染判别字段。 */
  mode: "reference-based";
  /** Adapter 一次性预处理产生的数据。 */
  prepared?: Prepared;
  /** 可获取稳定引用 URL 的主文件资源。 */
  reference: ResolvedReference;
}

/** 根据 Adapter 模式分派的渲染组件属性。 */
export type RendererProps<Prepared = unknown> =
  | ContentRendererProps<Prepared>
  | ReferenceRendererProps<Prepared>;

/** Adapter 声明的格式匹配信号；各数组中的值必须在注册表内唯一。 */
export interface FileAdapterMatch {
  /** 不带点号、使用小写形式的扩展名集合。 */
  extensions?: readonly string[];
  /** 与 FileSource.fileType 对应的格式标识集合。 */
  fileTypes?: readonly FileViewerFileType[];
  /** 不含参数、使用小写形式的 MIME 集合。 */
  mimeTypes?: readonly string[];
  /** 声明信号未命中时执行的轻量文件头判断。 */
  sniff?: (head: Uint8Array, ctx: RouteSniffContext) => boolean;
}

/** 文件头嗅探函数收到的轻量识别上下文。 */
export interface RouteSniffContext {
  /** 已归一化为小写且不含点号的扩展名。 */
  extension?: string;
  /** 调用方在 FileSource 中提供的显式格式提示。 */
  explicitFileType?: FileViewerFileType;
  /** 当前文件的展示名称。 */
  fileName?: string;
  /** 已归一化且不含参数的 MIME 类型。 */
  mimeType?: string;
}

/** Adapter 命中后加载运行时所需的轻量文件上下文；不包含未准入的内容。 */
export interface PreviewProgress {
  /** 格式提供的不透明阶段标识。 */
  phase: string;
  /** 安全、本地化的阶段文案。 */
  label: string;
  /** 0..1；省略表示不确定进度。 */
  value?: number;
  /** 当前数值是否为估算。 */
  estimated?: boolean;
}

/** 仅约束本任务消费的源字节，不代表解析或 GPU 总内存。 */
export interface PreviewReadLimits {
  maxMainBytes: number;
  maxResourceBytes?: number;
  maxTotalBytes?: number;
}

export interface AdapterLoadContext {
  /** 上报当前任务的加载阶段，取消后的通知会被忽略。 */
  reportProgress?: (progress: PreviewProgress) => void;
  /** 与 Renderer 一致的文件名，可能来自显式名称、File.name 或 URL 路径。 */
  fileName?: string;
  /** 当前 source 切换或卸载时触发；不可用于取消其他实例共享的模块加载。 */
  signal: AbortSignal;
}

/**
 * Adapter 完成实例级 setup 后交给 Core 的注册描述。
 *
 * `prepare()` 是准入后的独立预处理生命周期；渲染组件由 `load()` 延迟提供。
 */
export interface FileAdapter<Prepared = unknown> {
  /** 完整读取前生效的可选源字节预算。 */
  readLimits?: PreviewReadLimits;
  /** 内容式 Adapter 的准入策略；省略时使用 Core 默认阈值。 */
  assess?:
    | typeof SKIP_ASSESS
    | ((
        content: ResolvedContent,
        ctx: AssessContext,
      ) => Admission | Promise<Admission>);
  /** 命中格式后加载渲染模块，不得在注册阶段静态引入重型运行时。 */
  load: (ctx: AdapterLoadContext) => Promise<AdapterModule>;
  /** 当前 Adapter 支持的格式匹配信号。 */
  match: FileAdapterMatch;
  /** 声明 Adapter 使用内容式或引用式读取链路。 */
  mode: FileViewerMode;
  /** 注册表内唯一、用于诊断和日志的名称。 */
  name: string;
  /** 准入通过后、组件挂载前执行的一次性格式预处理。 */
  prepare?: (
    source: ResolvedContent | ResolvedReference,
    ctx: PrepareContext,
  ) => Prepared | Promise<Prepared>;
  /** 释放当前 `prepare()` 产物持有的外部资源。 */
  disposePrepared?: (prepared: Prepared) => void | Promise<void>;
  /** 按当前环境和格式状态收紧公共工具栏能力。 */
  resolveToolbarCapabilities?: (
    ctx: ToolbarCapabilityContext,
  ) => Partial<ResolvedCapabilities>;
  /** 当前 Adapter 暴露给公共 Toolbar 的视图模式。 */
  supportedViewModes?: readonly ViewerViewModeOption[];
  /** 返回 Adapter 的初始模式；省略时使用模式列表第一项。 */
  getDefaultViewMode?: (ctx: AdapterViewModeContext) => ViewerViewMode;
  /** Core 写入注册表前执行的 Adapter 自校验。 */
  validate?: () => void;
}

/** Core 注册表内部使用的异构 FileAdapter；公共 API 继续保留 Prepared 泛型。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ErasedFileAdapter = FileAdapter<any>;

/** Adapter 命中后异步加载的渲染模块。 */
export interface AdapterModule {
  /** Core 在 ready 状态挂载的格式渲染组件。 */
  // Adapter 模式决定运行时传入的具体渲染属性。
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Component: ComponentType<any>;
}

/** 接收 Core 上下文并产出运行期格式 Adapter 的注册函数。 */
export type Adapter<Prepared = unknown> = (
  ctx: AdapterSetupCtx,
) => FileAdapter<Prepared>;

/** 接收格式配置并产出 Adapter 注册函数的公共工厂。 */
export type AdapterFactory<Options = void, Prepared = unknown> = (
  options?: Options,
) => Adapter<Prepared>;

/** Adapter 在挂载渲染组件前执行一次性预处理时收到的上下文。 */
export interface PrepareContext {
  /** 上报当前任务的准备阶段，取消后的通知会被忽略。 */
  reportProgress?: (progress: PreviewProgress) => void;
  /** 内容式准入的最终结果；引用式 Adapter 不提供。 */
  admission?: RenderAdmission;
  /** 已归一化的伴随资源，只允许按调用方提供的 key 读取。 */
  resources: ReadonlyMap<string, ResolvedContent>;
  /** source 切换或组件卸载时触发的取消信号。 */
  signal: AbortSignal;
}

/** 3D Adapter 预处理后交给渲染器的稳定数据。 */
export interface Prepared3DModel {
  /** 只声明 Adapter 使用的能力，避免共享类型依赖具体渲染引擎。 */
  Component: ComponentType<{
    active?: boolean;
    ariaLabel?: string;
    environment?: { url?: string | null };
    renderer?: { toneMapping?: "none" };
    showToolbar?: boolean;
    locale?: FileViewerLocale;
    format?: Prepared3DModel["format"];
    onProgress?: (progress: number) => void;
    onLoad?: () => void;
    loadingFallback?: (progress: number) => ReactNode;
    onError?: (error: Error) => void;
    resourcePolicy?: "allow-external" | "provided-only";
    resources?: readonly File[];
    maxFileBytes?: number | false;
    source?: string | Blob;
  }>;
  /** 当前子格式配置传递到底层读取器的完整文件上限。 */
  maxFileBytes?: number | false;
  /** 已识别的 3D 文件子格式。 */
  format: "gltf" | "glb" | "obj" | "fbx" | "step";
  /** 由主文件内容构造的 File。 */
  mainFile: File;
  /** 调用方显式提供的模型伴随资源。 */
  resourceFiles: File[];
}

/** PowerPoint 渲染库实例的最小能力面。 */
export interface PptxViewerLike {
  /** 清理渲染库内置的文本结果 overlay。 */
  clearSearchHighlights?: () => void;
  /** 当前幻灯片的零基索引。 */
  currentSlideIndex: number;
  /** 销毁渲染实例并释放内部资源。 */
  destroy: () => void;
  /** 当前页面适配模式。 */
  fitMode: string;
  /** 跳转到指定零基幻灯片索引。 */
  goToSlide: (index: number) => Promise<void>;
  /** 使用渲染库公开文本结果结构绘制持久化 overlay。 */
  highlightSearchResult?: (
    result: unknown,
    options?: Record<string, unknown>,
  ) => Promise<{ dispose: () => void } | null>;
  /** 订阅渲染库事件。 */
  on: (type: string, listener: (event: unknown) => void) => unknown;
  /** 取消订阅渲染库事件。 */
  off: (type: string, listener: (event: unknown) => void) => unknown;
  /** 设置页面适配模式。 */
  setFitMode: (mode: string) => Promise<void>;
  /** 设置百分比缩放值。 */
  setZoom: (percent: number) => Promise<void>;
  /** 幻灯片总数。 */
  slideCount: number;
  /** 当前文稿的标准幻灯片高度。 */
  slideHeight: number;
  /** 当前文稿的标准幻灯片宽度。 */
  slideWidth: number;
  /** 当前百分比缩放值。 */
  zoomPercent: number;
}

/** PowerPoint Adapter 预处理后交给渲染器的数据。 */
export interface PreparedPowerPoint {
  /** 已延迟加载的 PowerPoint 渲染器构造器与快捷打开方法。 */
  PptxViewer: (new (
    container: HTMLElement,
    options?: Record<string, unknown>,
  ) => PptxViewerLike) & {
    /** 从 PPTX 字节创建并挂载渲染实例。 */
    open: (
      input: ArrayBuffer,
      container: HTMLElement,
      options?: Record<string, unknown>,
    ) => Promise<PptxViewerLike>;
  };
  /** 已通过安全预检的原始 PPTX 内容。 */
  buffer: ArrayBuffer;
}

/** Word Adapter 预处理后交给版式与阅读视图的数据。 */
export interface PreparedWord {
  /** 已通过安全预检的原始 DOCX 内容。 */
  blob: Blob;
  /** 从 OOXML 文档结构提取的纯文本。 */
  sourceText: string;
  /** 提取文本的字符数，用于准入和诊断。 */
  sourceTextLength: number;
}

/** 表格 Adapter 预处理后交给 Univer 的工作簿数据。 */
export interface PreparedTable {
  /** 已转换为 Univer 数据模型的工作簿。 */
  workbookData: Record<string, unknown>;
  /** 解析或兼容转换过程中产生的非阻断警告。 */
  warnings: string[];
  /** 来源是否为 CSV 或 TSV 文本格式。 */
  isTextFormat: boolean;
  /** 是否因准入限制只解析了部分记录。 */
  isPartial: boolean;
}

/** 自定义加载插槽收到的属性。 */
export interface LoadingSlotProps {
  /** 当前任务的可选阶段与进度。 */
  progress?: PreviewProgress;
  /** 中止当前预览，进入原文件下载兜底。 */
  onCancel?: () => void;
  /** 当前文件的展示名称。 */
  fileName?: string;
  /** 当前尚未进入终态的加载阶段。 */
  state: Exclude<
    FileViewerState,
    "ready" | "confirm" | "unsupported" | "error"
  >;
}

/** 自定义错误插槽收到的属性。 */
export interface ErrorSlotProps {
  /** 当前不可预期错误。 */
  error: FileViewerError;
  /** 重新执行当前文件加载流程。 */
  retry: () => void;
  /** 下载当前原文件，复用组件内部的下载与宿主保存逻辑。 */
  onDownload: () => void;
}

/** 自定义大文件确认插槽收到的属性。 */
export interface ConfirmSlotProps {
  /** 需要用户确认后才能继续的准入结果。 */
  admission: Extract<
    Admission,
    {
      /** 用户确认态的准入模式。 */
      mode: "confirm";
    }
  >;
  /** 当前文件的展示名称。 */
  fileName?: string;
  /** 取消预览并进入下载兜底。 */
  onCancel: () => void;
  /** 确认风险并继续完整预览。 */
  onConfirm: () => void;
}

/** FileViewer 各非正常状态可替换的渲染插槽。 */
export interface FileViewerSlots {
  /** 大文件或高成本内容确认态。 */
  confirm?: ComponentType<ConfirmSlotProps>;
  /** 无法内联预览时的下载兜底态。 */
  downloadFallback?: ComponentType<DownloadSlotProps>;
  /** 不可预期错误态。 */
  error?: ComponentType<ErrorSlotProps>;
  /** 识别、加载、准入与预处理阶段。 */
  loading?: ComponentType<LoadingSlotProps>;
}

/**
 * 可组合 FileViewerCore 的属性。
 *
 * Core 负责路由、准入、状态、资源生命周期和公共工具栏；格式行为由
 * `adapters` 提供。所有回调均为通知式接口，不控制 Core 内部状态。
 */
export interface FileViewerCoreProps {
  /** 已执行 options factory 的异构 Adapter 列表；Prepared 泛型在注册表边界擦除。 */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adapters: readonly Adapter<any>[];
  /** 由调用方控制生命周期并按稳定 ID diff 的持久化高亮。 */
  annotations?: readonly FileViewerAnnotation[];
  /** 控制下载、全屏、分页、搜索和缩放入口是否可用。 */
  capabilities?: CapabilityConfig;
  /** 外层容器类名。 */
  className?: string;
  /** 受控全屏状态；传入后由调用方通过 onFullscreenChange 更新。 */
  fullscreen?: boolean;
  /** 点击全屏按钮或按 Escape 请求切换全屏时调用。 */
  onFullscreenChange?: (fullscreen: boolean) => void;
  /**
   * 受控视图模式；传入后由调用方通过 onViewModeChange 更新。
   *
   * 取值需在当前 Adapter 声明的 `supportedViewModes` 内，否则回退到可用模式中的默认项。
   */
  viewMode?: ViewerViewMode;
  /** 工具栏切换或 Adapter 主动降级请求改变视图模式时调用。 */
  onViewModeChange?: (viewMode: ViewerViewMode) => void;
  /** 未提供 loading 插槽时使用的简易加载内容。 */
  loadingFallback?: ReactNode;
  /** 内置文案语言；未传时跟随环境并回退到支持语言。 */
  locale?: FileViewerLocale;
  /** 每次准入决策完成后触发。 */
  onAdmission?: (admission: Admission) => void;
  /** 用户或降级态触发下载时调用。 */
  onDownload?: (reason: DownloadReason) => void;
  /** 进入不可预期错误态时调用，不用于可解释的 unsupported 降级。 */
  onError?: (error: FileViewerError) => void;
  /** 瞬时用户选区变化回调；`null` 表示当前无选区。 */
  onSelectionChange?: (selection: FileViewerSelection | null) => void;
  /** 外壳生命周期状态变化时调用。 */
  onStateChange?: (state: FileViewerState) => void;
  /** 3D 等格式可按 key 读取的伴随资源。 */
  resources?: readonly FileViewerResource[];
  /** 非正常状态的自定义渲染插槽。 */
  slots?: FileViewerSlots;
  /** 要预览的主文件来源。 */
  source: FileSource;
  /** 外层容器内联样式。 */
  style?: CSSProperties;
  /** 是否渲染内置公共工具栏，默认 true。 */
  toolbar?: boolean;
  /** 未提供 downloadFallback 插槽时使用的兼容兜底内容。 */
  unsupportedFallback?: ReactNode;
}
