import type { RootAttributes } from '../../shared/root-attributes.js';
import type { ErrorFallback } from '../../shared/error-boundary/types.js';
import type {
  InlineScopeProps,
  ScopeSelectorProps,
  ScopeSelectorLabels,
  ScopeSelectorOption,
} from '../../components/scope-selector/types.js';

export interface ScopeCascadeApi {
  /** 加载可用的库，传递 signal 以响应取消。三个加载函数均需保持引用稳定，身份变化时才替换。Load libraries with the abort signal. */
  loadLibraries: (
    signal: AbortSignal,
  ) => Promise<readonly ScopeSelectorOption[]>;
  /** 取指定库下的数据空间，库变化时取消旧请求。Load spaces for a library. */
  loadSpaces: (
    libraryId: string,
    signal: AbortSignal,
  ) => Promise<readonly ScopeSelectorOption[]>;
  /** 按库与空间加载用户，切换上级时取消。Load users for the given library and space. */
  loadUsers: (
    libraryId: string,
    spaceId: string,
    signal: AbortSignal,
  ) => Promise<readonly ScopeSelectorOption[]>;
}
export type ScopeCascadeIndex = 0 | 1 | 2;
export interface ScopeCascadeSnapshot {
  readonly options: readonly ScopeSelectorOption[];
  readonly selected?: ScopeSelectorOption;
  readonly enabled: boolean;
  readonly loading: boolean;
  readonly error: Error | null;
  /** Changes only when ancestor identities change. */
  readonly scopeKey: string;
  /** Ancestor IDs in library / space order, available to downstream consumers. */
  readonly parentIds: readonly string[];
}
export interface ScopeCascadeLevel {
  getSnapshot: () => ScopeCascadeSnapshot;
  subscribe: (listener: () => void) => () => void;
  select: (option: ScopeSelectorOption) => void;
  refresh: () => void;
}
export interface ScopeCascadeController {
  readonly levels: readonly [
    ScopeCascadeLevel,
    ScopeCascadeLevel,
    ScopeCascadeLevel,
  ];
}
export interface LoadedCascadeProps extends RootAttributes, ScopeCascadeApi {
  levels?: never;
  /** Accessible names and placeholders, in library / space / user order. */
  levelNames?: readonly [string, string, string];
  /** 加载失败时的重试文案。Retry label. */
  retryLabel?: string;
  /** 渲染异常时的替代内容，省略时继承外层或使用内置展示。Render-failure content; inherits or uses the default when omitted. */
  slots?: { errorFallback?: ErrorFallback };
  /** 按需覆盖内置文案。Override individual labels. */
  labels?: ScopeSelectorLabels;
  /** 自动选中或切换后返回完整身份，未选齐时可能为 null。Complete selection or null when incomplete. */
  onSelectionChange?: (selection: ScopeCascadeSelection | null) => void;
}

export interface ScopeCascadeSelection {
  libraryId: string;
  spaceId: string;
  userId: string;
}

type PopupStep = ScopeSelectorProps & {
  inline?: never;
  renderItem?: never;
  optionClassName?: never;
  onScroll?: never;
  query?: never;
  busy?: never;
};

/** 固定展示只需 trigger，已有面板可用 inline 嵌入一组选项。
 * Use a fixed trigger, a controlled choice or an inline list in a host panel. */
export type ScopeCascadeStep<
  T extends ScopeSelectorOption = ScopeSelectorOption,
> =
  | PopupStep
  | (Omit<InlineScopeProps<T>, 'className' | 'aria-label'> & {
      inline: true;
      trigger?: never;
      open?: never;
      onOpenChange?: never;
      state?: never;
      labels?: never;
      slots?: never;
    });

type ControlledLevels<T extends ScopeSelectorOption> =
  | readonly [ScopeCascadeStep<T>]
  | readonly [PopupStep, PopupStep]
  | readonly [PopupStep, PopupStep, PopupStep];

/** 三个加载函数自动联动，或传 levels 由应用管理选择。The two modes are exclusive. */
export type ScopeCascadeProps<
  T extends ScopeSelectorOption = ScopeSelectorOption,
> =
  | LoadedCascadeProps
  | (Pick<LoadedCascadeProps, 'slots'> & {
      /** 按显示顺序传入，应用提交成功后回写 selectedKey。No automatic requests or selection. */
      levels: ControlledLevels<T>;
      loadLibraries?: never;
      loadSpaces?: never;
      loadUsers?: never;
      levelNames?: never;
      retryLabel?: never;
      labels?: never;
      onSelectionChange?: never;
    } & RootAttributes);
