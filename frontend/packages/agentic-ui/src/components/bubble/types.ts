/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CSSProperties, MouseEventHandler, ReactNode } from "react";

/** 气泡对齐方式：start 靠左（对方），end 靠右（自己） */
export type BubblePlacement = "start" | "end";

/** 气泡视觉样式 */
export type BubbleVariant = "filled" | "outlined" | "text";

/** 气泡圆角形态；variant="text" 时忽略 */
export type BubbleShape = "default" | "round" | "corner";

export interface BubbleToolsMenuItem {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface BubbleToolsLabels {
  copy: string;
  copied: string;
  copyFailed: string;
  feedback: string;
  readAloud: string;
  stopReading: string;
  more: string;
  branch: string;
  hooks: string;
}

export type BubbleToolsBuiltinItem = "copy" | "feedback" | "readAloud" | "more";

export interface BubbleToolsCustomItem {
  /** 自定义工具的唯一标识。 */
  key: string;
  /** 工具提示及无障碍名称。 */
  label: string;
  icon: ReactNode;
  /** 未提供时禁用按钮。 */
  onClick?: MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
  /** 受控选中状态；传入时同时设置 aria-pressed。 */
  active?: boolean;
}

export type BubbleToolsItem = BubbleToolsBuiltinItem | BubbleToolsCustomItem;

export interface BubbleToolsProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "onCopy" | "children"> {
  /**
   * 按数组顺序渲染工具；省略的内置工具不展示，可插入自定义按钮。[] 仅保留时间。
   * @default ["copy", "feedback", "readAloud", "more"]
   */
  items?: readonly BubbleToolsItem[];
  /**
   * 完全替换工具区，优先于 items；时间仍独立渲染。null/false 表示不渲染工具。
   * 自定义子节点的交互、禁用态及浮层由调用方管理。
   */
  children?: ReactNode;
  /** 复制的纯文本；未提供时禁用复制按钮。富文本消息应显式传入对应文本。 */
  copyText?: string;
  /** 复制完成后回调，参数表示是否成功；组件负责写入剪贴板。 */
  onCopy?: (success: boolean) => void;
  /** 点击「评价回复」；未提供时禁用评价按钮。 */
  onFeedback?: () => void;
  /** 点击朗读或停止按钮；由调用方管理音频及朗读状态。 */
  onReadAloud?: () => void;
  /** 是否正在朗读，受控状态。 @default false */
  reading?: boolean;
  /**
   * 更多菜单；默认展示 key 为 branch、hooks 的两项。传入 [] 禁用更多按钮。
   */
  moreItems?: BubbleToolsMenuItem[];
  /** 点击更多菜单项；未提供时菜单项禁用。 */
  onMoreSelect?: (key: string) => void;
  /** 消息时间，悬停消息或工具栏、键盘聚焦及菜单打开时展示；触屏上常显。 */
  time?: ReactNode;
  /** 覆盖工具提示及默认菜单文案。 */
  labels?: Partial<BubbleToolsLabels>;
  /** 禁用内置及 items 中的按钮，不控制自定义 children。 @default false */
  disabled?: boolean;
}

export interface BubbleProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "content" | "onCopy"> {
  /**
   * 对齐方式
   * @default "start"
   */
  placement?: BubblePlacement;
  /**
   * 视觉样式
   * @default "filled"
   */
  variant?: BubbleVariant;
  /**
   * 圆角形态；variant="text" 时忽略
   * @default "default"
   */
  shape?: BubbleShape;
  /** 纯文本内容；当传入 children 时以 children 优先 */
  content?: string | null;
  /**
   * 内容超过 maxHeight 时是否允许折叠
   * @default true
   */
  collapsible?: boolean;
  /**
   * 加载态，展示三点动画占位
   * @default false
   */
  loading?: boolean;
  /**
   * 内容折叠阈值高度，超过后出现「查看更多」
   * @default "216px"
   */
  maxHeight?: string;
  /**
   * 展开按钮文案
   * @default "查看更多"
   */
  seeMoreLabel?: string;
  /**
   * 收起按钮文案
   * @default "收起"
   */
  seeLessLabel?: string;
  /**
   * 是否渲染引用区
   * @default false
   */
  hasQuote?: boolean;
  /** 引用文本，quote 插槽的兜底文案 */
  quoteLabel?: string;
  /**
   * 进入编辑态（文本域 + 操作按钮）
   * @default false
   */
  editable?: boolean;
  /**
   * 编辑态确认按钮文案
   * @default "发送"
   */
  editConfirmLabel?: string;
  /**
   * 编辑态取消按钮文案
   * @default "取消"
   */
  editCancelLabel?: string;
  /** 头像插槽 */
  avatar?: ReactNode;
  /** 头部插槽（角色名 / 时间戳等） */
  header?: ReactNode;
  /** 底部插槽（反馈操作等） */
  footer?: ReactNode;
  /** 引用内容插槽，优先于 quoteLabel */
  quote?: ReactNode;
  /** 自定义加载占位，优先于内置三点动画 */
  loadingNode?: ReactNode;
  /** 消息主体，优先于 content */
  children?: ReactNode;
  /** 编辑态点击「发送」回调 */
  onEditConfirm?: (content: string) => void;
  /** 编辑态点击「取消」回调 */
  onEditCancel?: () => void;
}

export interface BubbleListProps extends React.HTMLAttributes<HTMLDivElement> {
  /** 子项间距，任意 CSS 长度；默认回退到 32px */
  gap?: string;
  /**
   * 底部展示加载指示器
   * @default false
   */
  loading?: boolean;
  /**
   * 开启「滚动到底部」悬浮胶囊
   * @default false
   */
  scrollIndicator?: boolean;
  /** 点击「滚动到底部」胶囊时回调 */
  onScrollToBottom?: () => void;
  children?: ReactNode;
}

/** 分割线形态 */
export type BubbleDividerType = "divider" | "notice";

/** 系统提示状态 */
export type BubbleDividerStatus = "default" | "error";

export interface BubbleDividerActionDetail {
  type: BubbleDividerType;
  status: BubbleDividerStatus;
}

export interface BubbleDividerProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "onError"> {
  /**
   * 形态：分割线 / 系统提示
   * @default "divider"
   */
  type?: BubbleDividerType;
  /**
   * 分割线形态下是否展示居中标签
   * @default true
   */
  showLabel?: boolean;
  /** 系统提示文案，default 插槽（children）的兜底 */
  message?: string;
  /** 操作按钮文案，action 插槽的兜底 */
  actionText?: string;
  /**
   * 系统提示形态下是否展示操作按钮
   * @default false
   */
  showAction?: boolean;
  /**
   * 系统提示配色状态
   * @default "default"
   */
  status?: BubbleDividerStatus;
  /** 分割线标签插槽 */
  label?: ReactNode;
  /** 系统提示图标插槽，优先于内置信息图标 */
  icon?: ReactNode;
  /** 操作按钮插槽，优先于 actionText */
  action?: ReactNode;
  /** 系统提示消息内容（notice 形态） */
  children?: ReactNode;
  /** 点击操作按钮回调 */
  onAction?: (detail: BubbleDividerActionDetail) => void;
}

export type { CSSProperties };
