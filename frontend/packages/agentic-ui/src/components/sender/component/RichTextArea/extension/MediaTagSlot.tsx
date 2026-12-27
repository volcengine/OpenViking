/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Node, mergeAttributes } from "@tiptap/core";
import { ReactNodeViewRenderer, NodeViewWrapper } from "@tiptap/react";
import type { NodeViewProps } from "@tiptap/react";

import { getCustomSlotAttribute, getExtraAttribute } from "../utils";
import MediaTag from "../../../../rich-text-block/component/MediaTag";

function TagSlotComponent(props: NodeViewProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { node } = props;
  const { tagType, src, label, value } = node.attrs;

  return (
    <NodeViewWrapper
      as="span"
      className={`${prefixCls}-rich-text-area-extension--media-tag-slot-wrapper`}
      draggable
      data-drag-handle
      contentEditable={false}
    >
      <MediaTag
        label={label}
        key={value}
        tagType={tagType}
        src={src}
        className={agenticConfig.getPrefixCls(
          "sender-component-rich-text-area-extension-media-tag-slot-appearance-1",
        )}
      />
    </NodeViewWrapper>
  );
}

const MediaTagSlot = Node.create({
  name: "mediaTagSlot",
  inline: true,
  group: "inline",
  atom: true,

  selectable: false,
  draggable: true,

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
      tagType: {
        parseHTML: (element: HTMLElement) =>
          (element as HTMLElement).getAttribute("data-tag-type"),
        renderHTML: (attributes: Record<string, any>) => ({
          "data-tag-type": attributes.tagType,
        }),
      },
      src: {
        parseHTML: (element: HTMLElement) =>
          (element as HTMLElement).getAttribute("data-src"),
        renderHTML: (attributes: Record<string, any>) => ({
          "data-src": attributes.src,
        }),
      },
      extra: getExtraAttribute(),
      isCustomSlot: getCustomSlotAttribute(),
    };
  },

  parseHTML() {
    return [
      {
        tag: "mediaTag-slot",
      },
    ];
  },

  renderHTML({ HTMLAttributes: htmlAttributes }) {
    return ["mediaTag-slot", mergeAttributes(htmlAttributes)];
  },

  addNodeView() {
    return ReactNodeViewRenderer(TagSlotComponent);
  },
});

export default MediaTagSlot;
