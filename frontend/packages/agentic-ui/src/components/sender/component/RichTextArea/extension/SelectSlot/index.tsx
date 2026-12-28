/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */
import type React from "react";
import { useState } from "react";

import { Node, mergeAttributes } from "@tiptap/core";
import { ReactNodeViewRenderer, NodeViewWrapper } from "@tiptap/react";
import type { NodeViewProps } from "@tiptap/react";
import { Popover } from "@arco-design/web-react";
import { IconDown, IconPlus } from "@arco-design/web-react/icon/index.js";
import cn from "clsx";

import { getCustomSlotAttribute, getExtraAttribute } from "../../utils";
import { ERichTextType } from "../../../../../rich-text-block/rich-text";

type SelectOption = { label: string; value?: string };

/** 统一以 string 作为 option 的唯一标识：优先 value，缺省回退 label */
function getOptionKey(option: SelectOption) {
  return option.value ?? option.label;
}

function normalizeValue(value: unknown, isMultiple: boolean): string[] {
  if (isMultiple) {
    return Array.isArray(value) ? value : value != null ? [String(value)] : [];
  }
  if (Array.isArray(value)) {
    return value.length ? [String(value[0])] : [];
  }
  return value != null && value !== "" ? [String(value)] : [];
}

/* -------------------------------------------------------------------------- */
/*                                NodeView UI                                 */
/* -------------------------------------------------------------------------- */

function SelectSlotComponent(props: NodeViewProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { node, updateAttributes, editor } = props;
  const {
    options = [],
    value,
    isMultiple = false,
    title,
  } = node.attrs as {
    options: SelectOption[];
    value?: string | string[];
    isMultiple?: boolean;
    title?: string;
  };

  const [visible, setVisible] = useState(false);

  const selectedKeys = normalizeValue(value, isMultiple);
  const selectedLabels = options
    .filter((option) => selectedKeys.includes(getOptionKey(option)))
    .map((option) => option.label);

  const displayText = selectedLabels.length
    ? selectedLabels.join("、")
    : (title ?? "");

  function commitValue(nextKeys: string[]) {
    if (isMultiple) {
      updateAttributes({ value: nextKeys });
    } else {
      updateAttributes({ value: nextKeys[0] ?? "" });
    }
  }

  function handleSelect(option: SelectOption) {
    const key = getOptionKey(option);
    if (isMultiple) {
      const next = selectedKeys.includes(key)
        ? selectedKeys.filter((item) => item !== key)
        : [...selectedKeys, key];
      commitValue(next);
    } else {
      commitValue([key]);
      setVisible(false);
      editor?.commands.focus();
    }
  }

  const dropdown = isMultiple ? (
    <div
      className={`${prefixCls}-rich-text-area-extension-select-slot--select-slot-multi-panel`}
    >
      {title ? (
        <div
          className={`${prefixCls}-rich-text-area-extension-select-slot--select-slot-title`}
        >
          {title}
        </div>
      ) : null}
      <div
        className={`${prefixCls}-rich-text-area-extension-select-slot--select-slot-chips`}
      >
        {options.map((option) => {
          const key = getOptionKey(option);
          const isSelected = selectedKeys.includes(key);
          return (
            <span
              key={key}
              className={cn(
                `${prefixCls}-rich-text-area-extension-select-slot--select-slot-chip`,
                {
                  [`${prefixCls}-rich-text-area-extension-select-slot--selected` as string]:
                    isSelected,
                },
              )}
              onMouseDown={(e: React.MouseEvent) => {
                // 阻止编辑器选区跳动，保证点击=选择
                e.preventDefault();
                handleSelect(option);
              }}
            >
              {!isSelected ? (
                <IconPlus
                  className={`${prefixCls}-rich-text-area-extension-select-slot--select-slot-chip-icon`}
                />
              ) : null}
              <span
                className={`${prefixCls}-rich-text-area-extension-select-slot--select-slot-chip-label`}
              >
                {option.label}
              </span>
            </span>
          );
        })}
      </div>
    </div>
  ) : (
    <div
      className={`${prefixCls}-rich-text-area-extension-select-slot--select-slot-dropdown`}
    >
      {options.map((option) => {
        const key = getOptionKey(option);
        const isSelected = selectedKeys.includes(key);
        return (
          <div
            key={key}
            className={cn(
              `${prefixCls}-rich-text-area-extension-select-slot--select-slot-option`,
              {
                [`${prefixCls}-rich-text-area-extension-select-slot--selected` as string]:
                  isSelected,
              },
            )}
            onMouseDown={(e: React.MouseEvent) => {
              // 阻止编辑器选区跳动，保证点击=选择
              e.preventDefault();
              handleSelect(option);
            }}
          >
            <span
              className={`${prefixCls}-rich-text-area-extension-select-slot--select-slot-option-label`}
            >
              {option.label}
            </span>
          </div>
        );
      })}
    </div>
  );

  return (
    <NodeViewWrapper
      as="span"
      className={`${prefixCls}-rich-text-area-extension-select-slot--select-slot-wrapper`}
      contentEditable={false}
    >
      <Popover
        trigger="click"
        position="bl"
        popupVisible={visible}
        onVisibleChange={setVisible}
        className={`${prefixCls}-rich-text-area-extension-select-slot--select-slot-popover`}
        content={dropdown}
        disabled={!options.length}
      >
        <span
          className={cn(
            `${prefixCls}-rich-text-area-extension-select-slot--select-slot-trigger`,
            {
              [`${prefixCls}-rich-text-area-extension-select-slot--placeholder` as string]:
                !selectedLabels.length,
              [`${prefixCls}-active` as string]: visible,
            },
          )}
          onMouseDown={(e: React.MouseEvent) => e.preventDefault()}
        >
          <span
            className={`${prefixCls}-rich-text-area-extension-select-slot--select-slot-value`}
          >
            {displayText}
          </span>
          <IconDown
            className={`${prefixCls}-rich-text-area-extension-select-slot--select-slot-arrow`}
          />
        </span>
      </Popover>
    </NodeViewWrapper>
  );
}

/* -------------------------------------------------------------------------- */
/*                                Tiptap Node                                 */
/* -------------------------------------------------------------------------- */

const SelectSlot = Node.create({
  name: ERichTextType.Select,
  inline: true,
  group: "inline",
  atom: true,
  selectable: false,
  draggable: false,

  addAttributes() {
    return {
      value: {
        default: "",
        parseHTML: (element: HTMLElement) => {
          const raw = element.getAttribute("data-value");
          if (!raw) {
            return "";
          }
          try {
            return JSON.parse(raw);
          } catch {
            return raw;
          }
        },
        renderHTML: (attributes: Record<string, any>) => ({
          "data-value":
            typeof attributes.value === "string"
              ? attributes.value
              : JSON.stringify(attributes.value ?? ""),
        }),
      },
      options: {
        default: [],
        parseHTML: (element: HTMLElement) => {
          const raw = element.getAttribute("data-options");
          if (!raw) {
            return [];
          }
          try {
            return JSON.parse(raw);
          } catch {
            return [];
          }
        },
        renderHTML: (attributes: Record<string, any>) =>
          attributes.options?.length
            ? { "data-options": JSON.stringify(attributes.options) }
            : {},
      },
      isMultiple: {
        default: false,
        parseHTML: (element: HTMLElement) =>
          element.getAttribute("data-multiple") === "true",
        renderHTML: (attributes: Record<string, any>) =>
          attributes.isMultiple ? { "data-multiple": "true" } : {},
      },
      title: {
        default: "",
        parseHTML: (element: HTMLElement) =>
          element.getAttribute("data-title") || "",
        renderHTML: (attributes: Record<string, any>) =>
          attributes.title ? { "data-title": attributes.title } : {},
      },
      extra: getExtraAttribute(),
      isCustomSlot: getCustomSlotAttribute(),
    };
  },

  parseHTML() {
    return [{ tag: "select-slot" }];
  },

  renderHTML({ HTMLAttributes: htmlAttributes }) {
    return ["select-slot", mergeAttributes(htmlAttributes)];
  },

  addNodeView() {
    return ReactNodeViewRenderer(SelectSlotComponent);
  },
});

export default SelectSlot;
