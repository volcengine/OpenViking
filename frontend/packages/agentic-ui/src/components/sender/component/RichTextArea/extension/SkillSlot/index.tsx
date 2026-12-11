/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../../config-provider";
import { Node, type NodeViewProps, mergeAttributes } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer } from "@tiptap/react";
import SkillTag from "./SkillTag";

import { getCustomSlotAttribute, getExtraAttribute } from "../../utils";
import { ERichTextType } from "../../../../../rich-text-block/rich-text";

function SkillTagSlotComponent(props: NodeViewProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { node } = props;
  const { label, value, tips } = node.attrs;

  return (
    <NodeViewWrapper
      as="span"
      contentEditable={false}
      className={`${prefixCls}-rich-text-area-extension-skill-slot--skill-tag-slot-wrapper`}
    >
      <SkillTag key={value} label={label} tips={tips} />
    </NodeViewWrapper>
  );
}

const SkillTagExtension = Node.create({
  name: ERichTextType.skillTag,
  inline: true,
  group: "inline",
  atom: true,
  selectable: false,

  addAttributes() {
    return {
      value: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-value"),
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-value": attributes.value,
        }),
      },
      label: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-label"),
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-label": attributes.label,
        }),
      },
      tips: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-tips"),
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-tips": attributes.tips,
        }),
      },
      extra: getExtraAttribute(),
      isCustomSlot: getCustomSlotAttribute(),
    };
  },

  parseHTML() {
    return [{ tag: "skill-tag-slot" }];
  },

  renderHTML({ HTMLAttributes: htmlAttributes }) {
    return ["skill-tag-slot", mergeAttributes(htmlAttributes)];
  },

  addNodeView() {
    return ReactNodeViewRenderer(SkillTagSlotComponent);
  },
});

export default SkillTagExtension;
