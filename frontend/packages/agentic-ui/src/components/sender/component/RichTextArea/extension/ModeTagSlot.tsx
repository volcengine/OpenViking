/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import type React from "react";
import { useState } from "react";

import { Node, type NodeViewProps, mergeAttributes } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer } from "@tiptap/react";
import { Badge, Tooltip } from "@arco-design/web-react";

import { getExtraAttribute } from "../utils";
import { ERichTextType } from "../../../../rich-text-block/rich-text";

import { ReactComponent as IconClose } from "../../../../../assets/richText/close.svg";

function ModeTagSlotComponent(props: NodeViewProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { node, deleteNode } = props;
  const { label, value, tips } = node.attrs;
  const [isHover, setIsHover] = useState(false);

  function onRemove(e: React.MouseEvent) {
    deleteNode();
    e.preventDefault();
    e.stopPropagation();
  }

  return (
    <NodeViewWrapper
      as="span"
      contentEditable={false}
      className={`${prefixCls}-rich-text-area-extension--mode-tag-slot-wrapper`}
      onMouseEnter={() => setIsHover(true)}
      onMouseLeave={() => setIsHover(false)}
    >
      <Tooltip content={tips} position="top" disabled={!tips}>
        <Badge
          offset={[5, -5]}
          dotStyle={{
            height: 10,
            width: 10,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
          count={
            isHover ? (
              <IconClose
                onClick={(e: React.MouseEvent<Element, MouseEvent>) =>
                  onRemove(e)
                }
              />
            ) : null
          }
        >
          <span key={value}>{label}</span>
        </Badge>
      </Tooltip>
    </NodeViewWrapper>
  );
}

const ModeTagSlot = Node.create({
  name: ERichTextType.ModeTag,
  inline: true,
  group: "inline",
  atom: true,

  selectable: false,

  addAttributes() {
    return {
      value: {
        default: "",
        parseHTML: (element: HTMLElement) =>
          (element as HTMLElement).getAttribute("data-value"),
        renderHTML: (attributes: Record<string, any>) => ({
          "data-value": attributes.value,
        }),
      },
      label: {
        parseHTML: (element: HTMLElement) =>
          (element as HTMLElement).getAttribute("data-label"),
        renderHTML: (attributes: Record<string, any>) => ({
          "data-label": attributes.label,
        }),
      },
      tips: {
        default: "",
        parseHTML: (element: HTMLElement) =>
          (element as HTMLElement).getAttribute("data-tips"),
        renderHTML: (attributes: Record<string, any>) => ({
          "data-tips": attributes.tips,
        }),
      },
      extra: getExtraAttribute(),
    };
  },
  parseHTML() {
    return [
      {
        tag: "modeTag-slot",
      },
    ];
  },
  renderHTML({ HTMLAttributes: htmlAttributes }) {
    return ["modeTag-slot", mergeAttributes(htmlAttributes)];
  },

  addNodeView() {
    return ReactNodeViewRenderer(ModeTagSlotComponent);
  },
});

export default ModeTagSlot;
