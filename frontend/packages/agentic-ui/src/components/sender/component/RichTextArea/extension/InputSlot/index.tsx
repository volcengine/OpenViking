/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */
import type React from "react";
import { useEffect, useRef } from "react";

import { Node, mergeAttributes } from "@tiptap/core";
import { ReactNodeViewRenderer, NodeViewWrapper } from "@tiptap/react";
import type { NodeViewProps } from "@tiptap/react";
import cn from "clsx";

import { getCustomSlotAttribute, getExtraAttribute } from "../../utils";
import { ERichTextType } from "../../../../../rich-text-block/rich-text";

/* -------------------------------------------------------------------------- */
/*                                NodeView UI                                 */
/* -------------------------------------------------------------------------- */

function InputSlotComponent(props: NodeViewProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { node, updateAttributes } = props;
  const { value = "", placeholder = "" } = node.attrs as {
    value?: string;
    placeholder?: string;
  };

  const fieldRef = useRef<HTMLSpanElement>(null);

  // 外部 value 变化时同步到 DOM（仅在不一致时写入），避免输入过程中光标跳动
  useEffect(() => {
    const el = fieldRef.current;
    if (el && el.textContent !== value) {
      el.textContent = value;
    }
  }, [value]);

  const isEmpty = !value;

  return (
    <NodeViewWrapper
      as="span"
      className={cn(
        `${prefixCls}-rich-text-area-extension-input-slot--input-slot-wrapper`,
        {
          [`${prefixCls}-empty` as string]: isEmpty,
        },
      )}
      contentEditable={false}
    >
      <span
        ref={fieldRef}
        className={`${prefixCls}-rich-text-area-extension-input-slot--input-slot-field`}
        contentEditable="plaintext-only"
        suppressContentEditableWarning
        data-placeholder={placeholder}
        onInput={(e: React.SyntheticEvent<HTMLSpanElement>) => {
          const el = e.currentTarget;
          const text = el.textContent ?? "";
          // contentEditable 删空后会残留 <br>/空节点，导致 :empty 失效、placeholder 不显示，
          // 这里在内容为空时清掉 innerHTML，保证 :empty 重新生效
          if (text === "" && el.innerHTML !== "") {
            el.innerHTML = "";
          }
          updateAttributes({ value: text });
        }}
        onKeyDown={(e: React.KeyboardEvent) => {
          // 单行输入：回车不换行，也不冒泡触发编辑器发送
          if (e.key === "Enter") {
            e.preventDefault();
          }
          e.stopPropagation();
        }}
        onMouseDown={(e: React.MouseEvent) => e.stopPropagation()}
      />
    </NodeViewWrapper>
  );
}

/* -------------------------------------------------------------------------- */
/*                                Tiptap Node                                 */
/* -------------------------------------------------------------------------- */

const InputSlot = Node.create({
  name: ERichTextType.Input,
  inline: true,
  group: "inline",
  atom: true,
  selectable: false,
  draggable: false,

  addAttributes() {
    return {
      value: {
        default: "",
        parseHTML: (element: HTMLElement) =>
          element.getAttribute("data-value") || "",
        renderHTML: (attributes: Record<string, any>) =>
          attributes.value ? { "data-value": attributes.value } : {},
      },
      placeholder: {
        default: "",
        parseHTML: (element: HTMLElement) =>
          element.getAttribute("placeholder") || "",
        renderHTML: (attributes: Record<string, any>) =>
          attributes.placeholder ? { placeholder: attributes.placeholder } : {},
      },
      extra: getExtraAttribute(),
      isCustomSlot: getCustomSlotAttribute(),
    };
  },

  parseHTML() {
    return [{ tag: "input-slot" }];
  },

  renderHTML({ HTMLAttributes: htmlAttributes }) {
    return ["input-slot", mergeAttributes(htmlAttributes)];
  },

  addNodeView() {
    // 内部为可编辑字段，需让 ProseMirror 放行其原生输入/选区事件
    return ReactNodeViewRenderer(InputSlotComponent, {
      stopEvent: () => true,
    });
  },
});

export default InputSlot;
