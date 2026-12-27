/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { PopoverProps } from "@arco-design/web-react";
import type { ReactNode } from "react";

/**
 * 单条引用（注释）。
 * 复刻 Codex 输入框的引用能力：由用户选中的一段文本（text）与
 * 可选的用户评论（comment）共同组成一条注释。
 */
export type QuoteReferenceItem = {
  /** 唯一标识，用于受控删除 / 编辑；缺省时按索引处理 */
  id?: string | number;
  /** 所选文本内容 */
  text: string;
  /** 用户评论内容（可选） */
  comment?: string;
  /** 注释定位信息及业务扩展数据 */
  extra?: {
    start?: number;
    end?: number;
    [key: string]: unknown;
  };
};

export type QuoteReferenceProps = {
  className?: string;
  /** 受控引用列表 */
  value?: QuoteReferenceItem[];
  /** 非受控默认列表 */
  defaultValue?: QuoteReferenceItem[];
  /** 列表变化（删除 / 清空）回调 */
  onChange?: (items: QuoteReferenceItem[]) => void;
  /** 删除单条引用回调 */
  onRemove?: (item: QuoteReferenceItem, index: number) => void;
  /**
   * 编辑单条引用回调。
   * 仅当传入该回调时，条目 hover 才会显示「编辑」按钮；
   * 组件只负责抛出回调，具体编辑交互（弹窗 / 内联输入）由使用方实现。
   */
  onEdit?: (item: QuoteReferenceItem, index: number) => void;
  /** 清空全部引用回调 */
  onClear?: () => void;

  /** 触发器行首图标，缺省使用内置注释图标 */
  icon?: ReactNode;
  /**
   * 自定义触发器文案。缺省为「N 条注释」。
   * 传入 ReactNode 时完全替换，传入函数时可基于数量自定义。
   */
  summary?: ReactNode | ((count: number) => ReactNode);
  /** 是否展示触发器上的清空按钮，默认 true */
  clearable?: boolean;
  /** 片段最多展示行数（超出省略），默认 3 */
  maxLines?: number;

  /** 自定义单条片段渲染 */
  renderItem?: (item: QuoteReferenceItem, index: number) => ReactNode;

  /** 透传给 Arco Popover 的配置 */
  popoverProps?: Omit<
    PopoverProps,
    "content" | "children" | "popupVisible" | "onVisibleChange"
  >;
};
