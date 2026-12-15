import type { ReactNode, UIEventHandler } from 'react';

/**
 * 搜索框的显示阈值。已加载条数超过它，或关键字非空时，面板才渲染搜索框。
 * 组件内部按该值判断，不开放为 Props。
 *
 * Threshold above which a panel renders its search box. The panel shows search
 * once the loaded count exceeds it, or when a keyword is set. The
 * component applies it internally and does not expose it as a prop.
 */
export const SCOPE_SWITCHER_SEARCH_THRESHOLD = 10;

/**
 * 一个层级中的可选项。宿主把库、数据空间、账号或用户记录映射成该结构。
 *
 * One selectable value in a level. Hosts map their own library, data space,
 * account or user records onto this shape.
 */
export interface ScopeSelectorOption {
  /**
   * 选项唯一标识。
   * Unique option key.
   */
  id: string;
  /**
   * 选项显示文本。搜索命中时由组件高亮匹配片段。
   * Option label. The component highlights the matching part while searching.
   */
  label: string;
  /**
   * 行首图标，例如库、数据空间或用户的头像。
   * Row leading icon, for example a library, data space or user avatar.
   */
  icon?: ReactNode;
  /**
   * 显示在标签下方的次要说明，例如套餐或地址。
   * Secondary line under the label, for example a plan or an address.
   */
  description?: string;
  /**
   * 是否禁用该选项：渲染置灰样式且不响应点击。
   * Whether the option is disabled: rendered dimmed and ignoring clicks.
   */
  disabled?: boolean;
}

/**
 * 触发器展示的内容：当前值文本与图标。
 *
 * What the trigger shows: the current value and its icon.
 */
export interface ScopeSelectorTrigger {
  /**
   * 触发器上展示的当前选中项文本。不传时按 `selectedKey` 从 `options`
   * 里取对应项的 `label`；两者都没有时触发器为空。
   *
   * 当前值不在已加载的那一页里时，传这一项由宿主给出文本。
   *
   * Text shown on the trigger for the current selection. When omitted it is read
   * from the matching `options` entry by `selectedKey`; with neither the
   * trigger is empty.
   *
   * Supply it when the current value is not on the loaded page.
   */
  label?: string;
  /**
   * 触发器图标，也可以是头像。不传时用选中项的 `icon`。
   * Trigger icon, which can also be an avatar. Falls back to the selected
   * option's `icon` when omitted.
   */
  icon?: ReactNode;
}

/**
 * 层级的交互状态。随用户操作与请求进度变化。
 *
 * A level's interaction state. Changes with user actions and request progress.
 */
export interface ScopeSelectorState {
  /**
   * 选项列表是否正在首次加载。为 `true` 时面板显示加载态，不渲染列表。
   * Whether the option list is loading for the first time. While true the panel
   * shows a loading state instead of the list.
   */
  loading?: boolean;
  /**
   * 选项列表是否加载失败。为 `true` 时面板渲染 `slots.errorFallback`。
   * Whether the option list failed to load. While true the panel renders
   * `slots.errorFallback`.
   */
  error?: boolean;
  /**
   * 该层级是否有一个变更正在进行，例如正在删除某个库或正在切换数据空间。
   * 为 `true` 时组件禁用整个列表，避免并发切换。
   *
   * Whether a change is in flight for this level, for example deleting a library
   * or switching the data space. While true the component disables the whole
   * list so no second switch can start.
   */
  busy?: boolean;
  /**
   * 该层级是否暂时不可切换，例如权限尚未就绪。为 `true` 时触发器置灰、不响应
   * 点击，也不渲染下拉。恒为可切换的宿主不传。
   *
   * Whether the level is temporarily not switchable, for example while
   * permissions load. While true the trigger is dimmed, ignores clicks and
   * renders no dropdown. Hosts whose levels are always switchable leave it out.
   */
  disabled?: boolean;
}

/**
 * 层级的插槽：由宿主替换或补充组件渲染的内容。
 *
 * A level's slots: content the host replaces or adds to what the component
 * renders.
 */
export interface ScopeSelectorSlots {
  /**
   * 面板内除列表以外的全部内容，由宿主自行实现。
   *
   * 参数是组件渲染好的两块内容：`search` 是搜索框，`list` 是选项列表与加载/空/
   * 失败三态。宿主可以分别摆放它们，也可以只放其中一块；面板标题、顶部入口、底部
   * 管理入口、说明文字都由宿主用自己的组件、链接和路由渲染。不传时面板只渲染
   * `search` 与 `list`。
   *
   * Everything in the panel except the list, implemented by the host.
   *
   * The argument holds two blocks the component rendered: `search` is the search
   * box and `list` is the option list with its loading, empty and failed states.
   * The host can place them separately or use only one. Panel headings, top
   * entries, bottom management entries and explanatory text are all rendered by
   * the host with its own components, links and router. When omitted the panel
   * renders `search` and `list` alone.
   *
   * The panel keeps its height cap either way: a host layout that needs more room
   * scrolls inside the panel instead of growing it.
   */
  panel?: import('react').ComponentType<ScopeSelectorPanelSlotProps>;

  /**
   * 加载失败时替代列表显示的内容。不传时使用 `labels.error`。
   * Rendered instead of the list when loading failed. `labels.error` is used
   * when omitted.
   */
  errorFallback?: ReactNode;
}

/**
 * 组件渲染好的面板内容，作为参数传给 `slots.panel`。
 *
 * Panel content the component rendered, passed to `slots.panel`.
 */
export interface ScopeSelectorPanelSlotProps {
  /** 当前本地搜索词及修改入口。Use for an application-specific search field. */
  query: string;
  onQueryChange: (query: string) => void;

  /**
   * 搜索框。搜索框不可见时为空节点。
   * The search box; an empty node when it is not shown.
   */
  search: ReactNode;
  /**
   * 选项列表与加载、空、失败三态。
   * The option list with its loading, empty and failed states.
   */
  list: ReactNode;
}

/**
 * 可替换文案，组件内置中英文文案。
 * Replaceable copy with built-in Chinese and English defaults.
 */
export interface ScopeSelectorLabels {
  /** Loading status text / 加载提示。 */
  loading?: string;
  /**
   * 搜索框占位文本。
   * Search input placeholder.
   */
  searchPlaceholder?: string;
  /**
   * 没有可选项时的提示。
   * Message shown when there are no options.
   */
  empty?: string;
  /**
   * 有关键字但没有命中项时的提示。不传时回落到 `empty`。
   * Message shown when a keyword matches nothing. Falls back to `empty` when
   * omitted.
   */
  noMatch?: string;
  /**
   * 加载失败时的提示。
   * Message shown when loading failed.
   */
  error?: string;
}

/**
 * 固定与可切换层级共用的触发器和无障碍名称。
 *
 * Both level forms share a trigger and an accessible name.
 */
export interface ScopeSelectorBaseProps {
  /**
   * 触发器展示的当前值文本与图标。不传时从 `options` 里按 `selectedKey`
   * 取对应项；固定层级没有 `options`，因此固定层级需要在这里给出 `label`。
   *
   * The current value and icon shown on the trigger. When omitted they are read
   * from `options` by `selectedKey`; a fixed level has no `options`, so it
   * supplies `label` here.
   */
  trigger?: ScopeSelectorTrigger;
  /**
   * 可替换文案，未提供的项使用当前 locale 的内置文案。
   * Replaceable copy; omitted fields follow locale.
   */
  labels?: ScopeSelectorLabels;
  /** 为触发器、面板和列表提供无障碍名称。Accessible name shared by trigger, popup and list. */
  'aria-label'?: string;
}

/**
 * 固定层级的入参：只展示当前值，不渲染下拉，也不接收任何选项或面板字段。
 *
 * 用于当前作用域不可切换的情形，例如个人终端里跟随登录态固定的库与数据空间、
 * 管理模式下不能切换的数据空间。这类层级在视觉上同样是一条面包屑，只是没有
 * 展开箭头、不可点击，也不需要宿主伪造一份空选项列表。
 *
 * Props of a fixed level: shows the current value only, renders no dropdown and
 * takes no option or panel fields.
 *
 * Used where the current scope cannot be switched, for example a library and
 * data space fixed by the sign-in in a personal terminal, or a data space that
 * cannot be switched in management mode. It still looks like a breadcrumb
 * segment, just without an expand affordance and not clickable, and the host
 * does not have to fabricate an empty option list.
 */
export interface ScopeSelectorFixedProps extends ScopeSelectorBaseProps {
  options?: never;
  selectedKey?: never;
  onSelectionChange?: never;
  open?: never;
  onOpenChange?: never;
  trigger: ScopeSelectorTrigger & { label: string };
  state?: never;
  slots?: never;
  labels?: never;
}

/** 传入选项、选中 ID 和回写回调。An empty array is still a selectable level. */
interface SelectableLevel extends ScopeSelectorBaseProps {
  /** 所有已加载的选项。All loaded options. */
  options: readonly ScopeSelectorOption[];
  /** 当前作用域 ID，筛选结果不改变此值。Current ID, independent of filtering. */
  selectedKey: string;
  /**
   * 选中时触发；组件关闭本级面板，业务选中值由宿主回写。
   * Invoked on selection. Reports the selection and asks the panel to close.
   */
  onSelectionChange: (key: string, option: ScopeSelectorOption) => void;
  /** 加载、切换中、禁用和失败状态。Loading, busy, disabled and error states. */
  state?: ScopeSelectorState;
  /** 自定义面板和错误回退。Panel and error overrides. */
  slots?: ScopeSelectorSlots;
}

/** 传入 open 时由宿主响应开关请求。Omit open to let the level manage its popup. */
export type ScopeSelectorSelectableProps = SelectableLevel &
  (
    | { open: boolean; onOpenChange: (open: boolean) => void }
    | { open?: never; onOpenChange?: (open: boolean) => void }
  );
export type ScopeSelectorProps =
  ScopeSelectorFixedProps | ScopeSelectorSelectableProps;

export interface InlineScopeProps<
  T extends ScopeSelectorOption = ScopeSelectorOption,
> {
  /** 传入可见选项，回调保留附加字段。Visible options with their original item type. */
  options: readonly T[];
  /** 当前选中项的 id，过滤时仍由宿主保留。Selected ID, independent of filtering. */
  selectedKey: string;
  /** 选中或重选时回传 ID 和完整选项。Write back the key after selection or reselection. */
  onSelectionChange: (key: string, option: T) => void;
  /** 高亮匹配文本，过滤由外层处理。Highlights matches without filtering the list. */
  query?: string;
  /** 切换期间禁用选择。Prevents selection while switching. */
  busy?: boolean;
  /** 自定义行内容，可复用已高亮的标签。Render an option with its highlighted label. */
  renderItem?: (option: T, highlightedLabel: ReactNode) => ReactNode;
  /** 列表滚动事件，宿主按需加载下一页。Use the scroll event for pagination. */
  onScroll?: UIEventHandler<HTMLDivElement>;
  /** 为嵌入的列表提供可访问名称。Accessible name for the listbox. */
  'aria-label'?: string;
  /** 附加样式类。Additional CSS class. */
  className?: string;
  /** 选项行的附加类名。Additional option class. */
  optionClassName?: string;
}
