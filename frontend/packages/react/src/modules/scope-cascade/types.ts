import type { RootAttributes } from '../../shared/root-attributes.js';
import type { ErrorFallback } from '../../shared/error-boundary/types.js';
import type { Locale } from '../../shared/locale.js';
import type {
  ScopeSwitcherLabels,
  ScopeSwitcherOption,
} from '../../components/scope-switcher/index.js';

export interface ScopeCascadeApi {
  /** 加载可用的库，传递 signal 以响应取消。三个加载函数均需保持引用稳定，身份变化时才替换。Load libraries with the abort signal. */
  loadLibraries: (
    signal: AbortSignal,
  ) => Promise<readonly ScopeSwitcherOption[]>;
  /** 取指定库下的数据空间，库变化时取消旧请求。Load spaces for a library. */
  loadSpaces: (
    libraryId: string,
    signal: AbortSignal,
  ) => Promise<readonly ScopeSwitcherOption[]>;
  /** 按库与空间加载用户，切换上级时取消。Load users for the given library and space. */
  loadUsers: (
    libraryId: string,
    spaceId: string,
    signal: AbortSignal,
  ) => Promise<readonly ScopeSwitcherOption[]>;
}
export type ScopeCascadeIndex = 0 | 1 | 2;
export interface ScopeCascadeSnapshot {
  readonly options: readonly ScopeSwitcherOption[];
  readonly selected?: ScopeSwitcherOption;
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
  select: (option: ScopeSwitcherOption) => void;
  refresh: () => void;
}
export interface ScopeCascadeController {
  readonly levels: readonly [
    ScopeCascadeLevel,
    ScopeCascadeLevel,
    ScopeCascadeLevel,
  ];
}
export interface ScopeCascadeProps extends RootAttributes, ScopeCascadeApi {
  /** Optional locale; inherits the nearest module or Provider. */
  locale?: Locale;
  /** Accessible names and placeholders, in library / space / user order. */
  levelNames?: readonly [string, string, string];
  /** 加载失败时的重试文案。Retry label. */
  retryLabel?: string;
  /** 渲染异常时的替代内容，省略时继承外层或使用内置展示。Render-failure content; inherits or uses the default when omitted. */
  slots?: { errorFallback?: ErrorFallback };
  /** 按需覆盖内置文案。Override individual labels. */
  labels?: ScopeSwitcherLabels;
  /** 自动选中或切换后返回完整身份，未选齐时可能为 null。Complete selection or null when incomplete. */
  onSelectionChange?: (selection: ScopeCascadeSelection | null) => void;
}

export interface ScopeCascadeSelection {
  libraryId: string;
  spaceId: string;
  userId: string;
}
