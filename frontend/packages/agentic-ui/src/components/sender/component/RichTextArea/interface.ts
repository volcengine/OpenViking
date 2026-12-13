/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type React from "react";

import type { Editor, Extensions } from "@tiptap/react";
import type { Node, Slice } from "@tiptap/pm/model";
import type { SuggestionOptions } from "@tiptap/suggestion";
import type {
  ModeTagValue,
  RichTextValue,
  TagType,
} from "../../../rich-text-block/rich-text";

type suggestItemProps = {
  onMouseDown: (e: React.MouseEvent) => void;
  key: string;
  index: number;
};

export type mentionItem = {
  tagType: TagType;
  src?: string;
  label: string;
  value?: string;
  extra?: Record<string, any>;
};

type SuggestionConfig<T = mentionItem> = {
  char?: string;
  option: T[];
  shouldShow?: SuggestionOptions<T>["shouldShow"];
  onSelect?: (
    item: T,
    extra: { editor: Editor; range: { from: number; to: number } },
  ) => void;
  renderItem?: (item: T, commonProps: suggestItemProps) => React.ReactNode;
  render?: (extra: {
    editor: Editor;
    query: string;
    command: (item: T) => void;
    items: T[];
  }) => React.ReactNode;
};

export type mentionConfig = SuggestionConfig<mentionItem>;

export type slashCommandItem = {
  label: string;
  value?: string;
  extra?: Record<string, any>;
};

export type slashCommandConfig = SuggestionConfig<slashCommandItem>;

/**
 * 命令面板（Codex 风格）：在 Sender 容器上方弹出、与容器同宽的浮层。
 * 与 mention / slashCommand 解耦，作为独立能力存在。
 */
export type commandPanelItem = {
  label: string;
  value?: string;
  /** 次要描述，渲染在标题右侧 */
  description?: string;
  /** 行首图标 */
  icon?: React.ReactNode;
  /** 行尾后缀（如 Codex 里的「个人」标签） */
  suffix?: React.ReactNode;
  /** 是否禁用该项 */
  disabled?: boolean;
  extra?: Record<string, any>;
};

export type commandPanelGroup = {
  /** 分组标题，省略则不渲染分组头 */
  title?: string;
  key?: string;
  items: commandPanelItem[];
};

/** option 可传扁平数组或分组数组，二者择一 */
export type commandPanelOption = commandPanelItem[] | commandPanelGroup[];

export type commandPanelConfig = {
  /** 触发字符，默认 "/" */
  char?: string;
  option: commandPanelOption;
  /** 自定义过滤逻辑，默认按 label/value/description 模糊匹配 */
  filter?: (item: commandPanelItem, query: string) => boolean;
  onSelect?: (
    item: commandPanelItem,
    extra: {
      editor: Editor;
      range: { from: number; to: number };
      /** 该项所属分组（扁平数组数据时为 undefined），业务可据 group.key 判定归属 */
      group?: commandPanelGroup;
    },
  ) => void;
  /** 自定义单行渲染 */
  renderItem?: (
    item: commandPanelItem,
    commonProps: {
      onMouseDown: (e: React.MouseEvent) => void;
      onMouseEnter: (e: React.MouseEvent) => void;
      key: string;
      active: boolean;
      className: string;
    },
  ) => React.ReactNode;
  /** 自定义分组标题渲染 */
  renderGroupTitle?: (group: commandPanelGroup) => React.ReactNode;
  /** 空态渲染 */
  renderEmpty?: (query: string) => React.ReactNode;
  /**
   * 无搜索结果时是否仍展示空态面板，默认 `false`（一级命令面板搜不到即整块隐藏）。
   * 设为 `true` 可保留面板并渲染 `renderEmpty` 的空态内容。
   */
  showEmptyState?: boolean;
  /**
   * 浮层锚点元素。Sender 默认注入其根容器，使浮层贴着 Sender 弹出。
   * 单独使用 RichTextArea 时可自定义，缺省回退到光标位置。
   */
  getAnchorElement?: (editor: Editor) => HTMLElement | null;
  /** 浮层与锚点的间距，默认 8 */
  gap?: number;
  /** 自定义浮层容器类名 */
  className?: string;
};

/**
 * 超长文本粘贴折叠配置。
 * 当粘贴的纯文本长度超过 `maxLength` 时，将其折叠成一个 LongTextTag 节点，
 * 点击 Tag 可在弹窗中查看完整内容。与 URL 粘贴等其它 pasteRule 解耦、独立启用。
 */
export type LongTextPasteContext = {
  /** 粘贴命中的完整纯文本 */
  content: string;
  /** 本次命中的阈值 */
  maxLength: number;
  /** 按当前配置生成的默认摘要 */
  label: string;
  event: ClipboardEvent;
  slice?: Slice;
  editor: Editor | null;
  /**
   * 业务需要「做副作用 + 仍插入默认 Tag」时可调用。
   * 如果完全接管粘贴行为，`onLongTextPaste` 返回 true 即可。
   */
  insertLongTextTag: (
    attrs?: Partial<{
      content: string;
      label: string;
      extra: Record<string, any>;
    }>,
  ) => void;
};

export type LongTextPasteConfig = {
  /** 触发折叠的字符数阈值，默认 5000 */
  maxLength?: number;
  /** Tag 上展示的摘要长度，默认 40 */
  summaryLength?: number;
  /**
   * 自定义 Tag 摘要文案，缺省时取内容前 `summaryLength` 个字符
   */
  getLabel?: (content: string) => string;
  /** 弹窗标题，缺省时取摘要文案 */
  getModalTitle?: (content: string) => React.ReactNode;
  /** 自定义 Tooltip 文案，缺省为「粘贴内容超 N 字符，点击查看全部」 */
  getTooltip?: (content: string, maxLength: number) => React.ReactNode;
  /**
   * 「查看全文」弹窗的预览长度，默认 5000。
   * 内容超过该长度时弹窗只渲染前 `previewLength` 个字符，
   * 并提供「下载原文」入口获取完整内容，避免一次性全量渲染导致卡顿。
   * 设为 0 或负数则不截断（始终全量渲染）。
   */
  previewLength?: number;
  /**
   * 「查看全文」弹窗根节点的自定义类名，与内置类名合并（内置在前）。
   * 供业务方覆盖弹窗样式（如宽度、内边距，或覆盖 Arco Modal 内部结构）。
   */
  modalClassName?: string;
  /**
   * 长文本命中后的业务策略入口。
   * - 返回 true：业务已消费本次粘贴，编辑器不会再插入 LongTextTag；
   * - 返回 false / undefined：继续走内置 LongTextTag 插入。
   */
  onLongTextPaste?: (context: LongTextPasteContext) => boolean | void;
};

/**
 * 链接解析器：命中特定 URL 时以自定义形态展示（如飞书文档、GitHub 链接）。
 * 通过 Sender / RichTextArea 的 `linkTagConfig` 注入，与内核解耦。
 */
export type LinkParser = {
  /** 唯一标识，会持久化到节点 attrs.parserKey，渲染时据此回溯到对应 parser */
  key: string;
  /** 命中判定：正则或函数，返回 true 表示该 URL 归此 parser 处理 */
  test: RegExp | ((url: string) => boolean);
  /**
   * 自定义渲染整个 Tag 内容（图标 + 文案等）。
   * 内部可自行用 hooks 异步拉取标题；缺省则回退默认 host+path 展示。
   */
  render?: (props: { src: string }) => React.ReactNode;
};

/**
 * 链接标签配置。粘贴 / 输入 URL 时折叠成 LinkTag 节点，
 * 命中 `parsers` 时以自定义形态展示，否则走默认 host+path 展示。
 * 与 `longTextPasteConfig` 对称，作为一等能力由 Sender / RichTextArea 内置。
 */
export type linkTagConfig = {
  /** 按顺序匹配，命中第一个即用；都不命中则走默认 URL 展示 */
  parsers?: LinkParser[];
};

export type RichTextAreaProps = {
  style?: React.CSSProperties | undefined;
  minRows?: number | undefined;
  maxRows?: number | undefined;
  lineHeight?: number | undefined;
  maxLength?: number | undefined;
  onMaxLengthExceed?:
    | ((info: {
        maxLength: number;
        nextLength: number;
        nextValue: RichTextValue[];
        preLength: number;
        preValue: RichTextValue[];
      }) => void)
    | undefined;
  /**
   * 自定义富文本节点字符统计
   * @param doc
   * @returns
   */
  getTextCount?: ((node: Node) => string) | undefined;
  defaultValue?: (string | RichTextValue[]) | undefined;
  onChange?: ((value: RichTextValue[]) => void) | undefined;
  placeholder?: string | undefined;
  extensions?: Extensions | undefined;
  mentionConfig?: mentionConfig | undefined;
  slashCommandConfig?: slashCommandConfig | undefined;
  /**
   * 命令面板配置（Codex 风格，贴 Sender 容器弹出，支持分组与搜索）
   */
  commandPanelConfig?: commandPanelConfig | undefined;
  /**
   * 超长文本粘贴折叠配置：
   * - `false` / 不传（默认）：关闭，不做折叠；
   * - `true`：以默认配置开启；
   * - 传入配置对象：开启并定制（阈值、摘要等）。
   */
  longTextPasteConfig?: boolean | LongTextPasteConfig;
  /**
   * 链接标签配置：
   * - `false` / 不传（默认）：关闭，URL 保持纯文本；
   * - `true`：以默认配置开启（所有 URL 走默认 host+path 展示）；
   * - 传入配置对象：开启并可通过 `parsers` 自定义特定链接的展示形态。
   */
  linkTagConfig?: boolean | linkTagConfig;
  className?: string | undefined;
  // customParseValue2Content?: Record<string, (value: any) => string>;
  transformerJson2Value?:
    | Record<
        string,
        (
          obj: any,
          traverse: (obj: any) => void | RichTextValue,
          output: RichTextValue[],
        ) => void | RichTextValue
      >
    | undefined;
  /**
   * 回车出发发送事件
   */
  handleSend?: ((e: Event) => Promise<void> | void) | undefined;

  /**
   * 点击删除模式标签事件
   */
  onRemoveModeTag?: ((value: ModeTagValue, editor: Editor) => void) | undefined;

  /**
   * 粘贴事件
   */
  onPaste?: ((e: ClipboardEvent, slice: Slice) => void) | undefined;

  /**
   * 粘贴文件事件
   */
  onPasteFile?: ((files: File[], slice: Slice) => void) | undefined;

  /**
   * 是否立即创建 Tiptap 编辑器。SSR 环境应保持为 `false`，避免 hydration mismatch。
   * @default false
   */
  immediatelyRender?: boolean;
  /**
   * 是否禁用输入框
   */
  disabled?: boolean;
};

export type RichTextAreaInstance = {
  getValue: () => RichTextValue[];
  setValue: React.Dispatch<React.SetStateAction<RichTextValue[]>>;
  getEditor: () => Editor | null;
  clearStack: () => void;
};
