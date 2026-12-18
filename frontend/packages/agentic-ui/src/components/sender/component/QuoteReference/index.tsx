/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../../../config-provider";

import { Popover } from "@arco-design/web-react";
import classNames from "clsx";
import { useControllableValue } from "ahooks";
import { useState } from "react";

import AnnotatableText from "./AnnotatableText";
import QuoteChip from "./QuoteChip";
import QuotePanel from "./QuotePanel";
import type { QuoteReferenceItem, QuoteReferenceProps } from "./interface";

/**
 * 引用能力（复刻 Codex 输入框「已选文本片段」）。
 *
 * 职责分层：
 * - 状态：useControllableValue 统一受控 / 非受控；
 * - 展示：QuoteChip（触发器）+ QuotePanel（列表）为纯 UI；
 * - 容器：本组件负责组合状态与展示，并处理删除 / 清空的交互。
 */
const QuoteReferenceRoot = (props: QuoteReferenceProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const {
    className,
    onRemove,
    onEdit,
    onClear,
    icon,
    summary,
    clearable = true,
    maxLines = 3,
    renderItem,
    popoverProps,
  } = props;

  const [items, setItems] = useControllableValue<QuoteReferenceItem[]>(props, {
    defaultValue: [],
  });

  const [open, setOpen] = useState(false);

  const list = items ?? [];
  const count = list.length;

  if (!count) {
    return null;
  }

  function handleRemove(item: QuoteReferenceItem, index: number) {
    const next = list.filter((_, i) => i !== index);
    setItems(next);
    onRemove?.(item, index);
    if (!next.length) {
      setOpen(false);
    }
  }

  function handleClear(e: React.MouseEvent) {
    e.stopPropagation();
    setItems([]);
    onClear?.();
    setOpen(false);
  }

  function handleEdit(item: QuoteReferenceItem, index: number) {
    // 先收起面板，再把编辑交给业务（如联动正文气泡的编辑卡片），避免面板遮挡
    setOpen(false);
    onEdit?.(item, index);
  }

  const summaryNode = typeof summary === "function" ? summary(count) : summary;

  return (
    <Popover
      trigger="hover"
      position="tl"
      popupVisible={open}
      onVisibleChange={setOpen}
      triggerProps={{ showArrow: false }}
      content={
        <QuotePanel
          items={list}
          maxLines={maxLines}
          renderItem={renderItem}
          onEdit={onEdit ? handleEdit : undefined}
          onRemove={handleRemove}
        />
      }
      {...popoverProps}
    >
      <div
        className={classNames(
          `${prefixCls}-quote-reference--wrapper`,
          className,
        )}
      >
        <QuoteChip
          count={count}
          summary={summaryNode}
          icon={icon}
          clearable={clearable}
          active={open}
          onClear={handleClear}
        />
      </div>
    </Popover>
  );
};

const QuoteReference = Object.assign(QuoteReferenceRoot, {
  AnnotatableText,
});

export default QuoteReference;
export { AnnotatableText } from "./AnnotatableText";
export type {
  AnnotatableTextInstance,
  AnnotatableTextProps,
  AnnotationSelection,
  CreateRenderContext,
  EditRenderContext,
  ToolbarRenderContext,
} from "./AnnotatableText";
export type { QuoteReferenceItem, QuoteReferenceProps } from "./interface";
