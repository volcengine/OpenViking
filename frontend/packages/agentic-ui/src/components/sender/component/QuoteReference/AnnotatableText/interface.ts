/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { TriggerProps } from "@arco-design/web-react";
import type { ReactNode } from "react";

import type { QuoteReferenceItem } from "../interface";

/**
 * AnnotatableText 命令式实例：供父组件触发与「点击气泡」等价的编辑体验，
 * 例如 Sender.QuoteReference 面板里的编辑按钮联动到正文对应气泡。
 */
export type AnnotatableTextInstance = {
  /** 按索引打开某条注释的编辑卡片，并高亮其对应文本（等同点击该气泡） */
  editByIndex: (index: number) => void;
};

/**
 * 可注释文本（复刻 Codex）：在正文中选中一段 → 浮出操作 → 添加评论生成气泡，
 * 点击气泡可再次编辑评论并高亮对应文本。
 *
 * 设计原则：通用能力与业务解耦。
 * - 交互逻辑收敛在 useTextAnnotation Hook（选区↔偏移映射、几何重算、高亮），
 *   通过 containerRef 作用于任意已渲染 DOM，不接管渲染、不切 span；
 * - 本组件仅负责：渲染被注释内容 + overlay 气泡层 + 工具条/评论卡片；
 * - 数据受控（value/onChange），结构复用 {@link QuoteReferenceItem}，
 *   用 extra.start/end 记录偏移，可与 Sender.QuoteReference 共享同一份 quotes。
 */

/** 当前选区信息（字符偏移 + 原文片段） */
export type AnnotationSelection = {
  start: number;
  end: number;
  text: string;
};

/**
 * 工具条渲染上下文（renderless）。
 * 业务据此完全自定义整块工具条（含外壳），并可复用内置动作 / 按钮 / 外壳样式。
 */
export type ToolbarRenderContext = {
  /** 当前选区 */
  selection: AnnotationSelection;
  /** 打开评论输入（等价内置「添加到对话」动作） */
  addToConversation: () => void;
  /** 关闭工具条并清除原生选区 */
  close: () => void;
  /** 内置「添加到对话」按钮节点，便于「默认 + 自定义」组合，无需重造样式 */
  defaultActions: ReactNode;
  /** 默认工具条外壳的样式类，供自定义外壳时复用（保持一致视觉） */
  toolbarClassName: string;
  /** 默认工具条按钮样式类，供业务操作复用 */
  toolbarButtonClassName: string;
  /** 默认工具条分隔线样式类 */
  toolbarDividerClassName: string;
};

/**
 * 新建评论卡片渲染上下文（renderless）。
 * 业务据此完全自定义整块新建卡片，并可复用内置内容和动作。
 */
export type CreateRenderContext = {
  /** 当前选区 */
  selection: AnnotationSelection;
  /** 评论草稿值 */
  comment: string;
  /** 更新评论草稿 */
  setComment: (value: string) => void;
  /** 提交并关闭卡片 */
  submit: () => void;
  /** 取消并关闭卡片 */
  cancel: () => void;
  /** 内置新建卡片，供业务直接复用或组合 */
  defaultContent: ReactNode;
  /** 默认卡片外壳样式类，供自定义外壳复用 */
  boxClassName: string;
};

/**
 * 编辑评论卡片渲染上下文（renderless）。
 * 业务据此完全自定义整块编辑卡片，并可复用内置内容和动作。
 */
export type EditRenderContext = {
  /** 被编辑注释的索引 */
  index: number;
  /** 被编辑的注释项 */
  item: QuoteReferenceItem;
  /** 评论草稿值 */
  comment: string;
  /** 更新评论草稿 */
  setComment: (value: string) => void;
  /** 提交并关闭卡片 */
  submit: () => void;
  /** 取消并关闭卡片 */
  cancel: () => void;
  /** 删除该条注释 */
  remove: () => void;
  /** 内置编辑卡片，供业务直接复用或组合 */
  defaultContent: ReactNode;
  /** 默认卡片外壳样式类，供自定义外壳复用 */
  boxClassName: string;
};

export type AnnotatableTextProps = {
  /**
   * 被注释的内容。
   * - 传 string：组件渲染为一个段落；
   * - 传 ReactNode：直接渲染（如已排版的富文本），Hook 通过 containerRef 作用其上。
   */
  children?: ReactNode;
  /** 便捷入口：等价于 children 传纯文本 */
  text?: string;
  /** 受控注释列表（与 Sender.QuoteReference 共享同一份数据） */
  value?: QuoteReferenceItem[];
  /** 列表变化回调（新增 / 编辑 / 删除） */
  onChange?: (items: QuoteReferenceItem[]) => void;
  /**
   * 工具条渲染（renderless）：完全自定义整块工具条（含外壳）。
   * 不传时默认渲染「添加到对话」按钮；可用 ctx.defaultActions / toolbarClassName 复用内置样式。
   */
  renderToolbar?: (ctx: ToolbarRenderContext) => ReactNode;
  /** 自定义新建评论卡片 */
  renderCreate?: (ctx: CreateRenderContext) => ReactNode;
  /** 自定义编辑评论卡片 */
  renderEdit?: (ctx: EditRenderContext) => ReactNode;
  className?: string;
  /**
   * 浮层定位配置。组件内部固定管理 trigger、popup、popupVisible 与 onVisibleChange，
   * 其余 Arco Trigger 能力可按业务容器覆盖。
   */
  triggerProps?: Omit<
    TriggerProps,
    | "children"
    | "trigger"
    | "popup"
    | "popupVisible"
    | "onVisibleChange"
    | "getTargetDOMNode"
  >;
  /** 新增注释时的 id 生成器，缺省按已有数值 id 自增 */
  genId?: (items: QuoteReferenceItem[]) => string | number;
};
