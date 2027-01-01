/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Node, mergeAttributes } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { ReactNodeViewRenderer, NodeViewWrapper } from "@tiptap/react";
import type { NodeViewProps } from "@tiptap/react";

import LongTextTag from "./LongTextTag";

import type RichTextEditor from "../../editor";
import { useT } from "../../../../../../i18n";
import type { LongTextPasteConfig } from "../../interface";
import { ERichTextType } from "../../../../../rich-text-block/rich-text";
import { getCustomSlotAttribute, getExtraAttribute } from "../../utils";

const DEFAULT_MAX_LENGTH = 5000;
const DEFAULT_SUMMARY_LENGTH = 40;
const DEFAULT_PREVIEW_LENGTH = 5000;

/** 折叠多余空白为单空格，便于在一行内展示摘要 */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

/** 由完整内容生成 chip 摘要文案 */
export function getLongTextSummary(
  content: string,
  config?: LongTextPasteConfig,
): string {
  if (config?.getLabel) {
    return config.getLabel(content);
  }
  const summaryLength = config?.summaryLength ?? DEFAULT_SUMMARY_LENGTH;
  return truncate(collapseWhitespace(content), summaryLength);
}

/* -------------------------------------------------------------------------- */
/*                                NodeView UI                                  */
/* -------------------------------------------------------------------------- */

function genLongTextTagView(
  richTextEditorRef: React.RefObject<RichTextEditor>,
) {
  return function LongTextTagSlotComponent(props: NodeViewProps) {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("sender");

    const { node } = props;
    const t = useT("longTextTag");
    const content: string = node.attrs.content ?? "";
    // longTextPasteConfig 支持 boolean | 配置对象，取值时归一化：true → 默认配置
    const rawConfig =
      richTextEditorRef.current?.getProps()?.longTextPasteConfig;
    const config = typeof rawConfig === "object" ? rawConfig : undefined;
    const maxLength = config?.maxLength ?? DEFAULT_MAX_LENGTH;

    const label = node.attrs.label || getLongTextSummary(content, config);
    // 弹窗标题展示折叠后的完整文本，超出部分交给 CSS 双行省略（对齐设计稿）
    const modalTitle =
      config?.getModalTitle?.(content) ?? collapseWhitespace(content);
    // 业务自定义文案（getTooltip）优先；缺省走 i18n 默认文案
    const tooltip =
      config?.getTooltip?.(content, maxLength) ?? t("tooltip", { maxLength });
    const previewLength = config?.previewLength ?? DEFAULT_PREVIEW_LENGTH;

    return (
      <NodeViewWrapper
        as="span"
        className={`${prefixCls}-rich-text-area-extension-long-text-tag-slot--long-text-tag-wrapper`}
        contentEditable={false}
        data-drag-handle
      >
        <LongTextTag
          content={content}
          label={label}
          tooltip={tooltip}
          modalTitle={modalTitle}
          previewLength={previewLength}
          modalClassName={config?.modalClassName}
        />
      </NodeViewWrapper>
    );
  };
}

/* -------------------------------------------------------------------------- */
/*                                Tiptap Node                                  */
/* -------------------------------------------------------------------------- */

const longTextTagPasteKey = new PluginKey(
  "ark-material-rich-text-area-long-text-paste",
);

/**
 * 超长文本粘贴折叠扩展。
 *
 * 通过 `richTextEditorRef` 读取实时的 `longTextPasteConfig`：
 * - 配置存在且粘贴纯文本超过阈值时，`handlePaste` 拦截并折叠为一个 LongTextTag 节点；
 * - 未配置时完全不介入，其它粘贴逻辑（URL / 文件等）不受影响。
 */
export function genLongTextTagSlot(
  richTextEditorRef: React.RefObject<RichTextEditor>,
) {
  return Node.create({
    name: ERichTextType.LongTextTag,
    inline: true,
    group: "inline",
    atom: true,
    selectable: false,
    draggable: false,

    addAttributes() {
      return {
        content: {
          default: "",
          parseHTML: (element: HTMLElement) =>
            element.getAttribute("data-content") ?? "",
          renderHTML: (attributes: Record<string, any>) => ({
            "data-content": attributes.content,
          }),
        },
        label: {
          default: "",
          parseHTML: (element: HTMLElement) =>
            element.getAttribute("data-label") ?? "",
          renderHTML: (attributes: Record<string, any>) => ({
            "data-label": attributes.label,
          }),
        },
        extra: getExtraAttribute(),
        isCustomSlot: getCustomSlotAttribute(),
      };
    },

    parseHTML() {
      return [{ tag: "long-text-tag-slot" }];
    },

    renderHTML({ HTMLAttributes: htmlAttributes }) {
      return ["long-text-tag-slot", mergeAttributes(htmlAttributes)];
    },

    addNodeView() {
      return ReactNodeViewRenderer(genLongTextTagView(richTextEditorRef));
    },

    addProseMirrorPlugins() {
      const nodeType = this.type;
      return [
        new Plugin({
          key: longTextTagPasteKey,
          props: {
            handlePaste: (view, event, slice) => {
              // longTextPasteConfig 支持 boolean | 配置对象：
              // false/undefined → 关闭；true → 默认配置；对象 → 定制
              const rawConfig =
                richTextEditorRef.current?.getProps()?.longTextPasteConfig;
              if (!rawConfig) {
                return false;
              }
              const config = rawConfig === true ? {} : rawConfig;
              // 含文件（图片 / 附件）时不拦截，交给文件粘贴逻辑处理
              if (event.clipboardData?.files?.length) {
                return false;
              }
              const text = event.clipboardData?.getData("text/plain") ?? "";
              const maxLength = config.maxLength ?? DEFAULT_MAX_LENGTH;
              if (text.length <= maxLength) {
                return false;
              }
              const label = getLongTextSummary(text, config);
              const insertLongTextTag = (
                attrs: Partial<{
                  content: string;
                  label: string;
                  extra: Record<string, any>;
                }> = {},
              ) => {
                const content = attrs.content ?? text;
                const node = nodeType.create({
                  ...attrs,
                  content,
                  label: attrs.label ?? getLongTextSummary(content, config),
                });
                view.dispatch(
                  view.state.tr.replaceSelectionWith(node).scrollIntoView(),
                );
              };

              const handled = config.onLongTextPaste?.({
                content: text,
                maxLength,
                label,
                event,
                slice,
                editor: richTextEditorRef.current?.getEditor() ?? null,
                insertLongTextTag,
              });
              if (!handled) {
                insertLongTextTag({ label });
              }
              event.preventDefault();
              return true;
            },
          },
        }),
      ];
    },
  });
}

export default genLongTextTagSlot;
