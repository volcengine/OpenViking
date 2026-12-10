/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import clsx from "clsx";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { BubbleProps } from "./types";
import { BubbleTools } from "./BubbleTools";

const DEFAULT_MAX_HEIGHT = "216px";

const resolveMaxHeight = (maxHeight?: string) => {
  const trimmed = maxHeight?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_MAX_HEIGHT;
};

/**
 * Bubble 气泡组件
 *
 * 迁移自 @ve-design/react 的 ve-bubble Web Component，改写为原生 React 实现：
 * 原插槽（avatar/header/footer/quote/loading）改为 ReactNode props，
 * 原自定义事件（ve-bubble-edit-confirm/cancel）改为 onEditConfirm/onEditCancel 回调。
 */
const BubbleRoot = forwardRef<HTMLDivElement, BubbleProps>(
  (
    {
      placement = "start",
      variant = "filled",
      shape = "default",
      content = null,
      collapsible = true,
      loading = false,
      maxHeight = DEFAULT_MAX_HEIGHT,
      seeMoreLabel = "查看更多",
      seeLessLabel = "收起",
      hasQuote = false,
      quoteLabel = "",
      editable = false,
      editConfirmLabel = "发送",
      editCancelLabel = "取消",
      avatar,
      header,
      footer,
      quote,
      loadingNode,
      children,
      onEditConfirm,
      onEditCancel,
      className,
      ...rest
    },
    ref,
  ) => {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("bubble");

    const rootRef = useRef<HTMLDivElement>(null);
    useImperativeHandle(ref, () => rootRef.current as HTMLDivElement);

    const contentInnerRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    const [expanded, setExpanded] = useState(false);
    const [overflowing, setOverflowing] = useState(false);
    const [editValue, setEditValue] = useState<string>(content ?? "");
    const [editMinWidth, setEditMinWidth] = useState<number | null>(null);

    const resolvedMaxHeight = resolveMaxHeight(maxHeight);
    const hasDefaultContent =
      children !== undefined && children !== null && children !== false;

    // ── 溢出检测：内容超过折叠阈值时展示「查看更多」 ──
    const measureOverflow = useCallback(() => {
      // 加载态 / 编辑态不参与折叠
      if (!collapsible || loading || editable) {
        setOverflowing(false);
        return;
      }
      const inner = contentInnerRef.current;
      if (!inner) {
        return;
      }
      const parent = inner.parentElement;
      if (!parent) {
        return;
      }
      const styles = getComputedStyle(parent);
      const paddingBlock =
        parseFloat(styles.paddingTop || "0") +
        parseFloat(styles.paddingBottom || "0");

      // 用隐藏探针把 max-height 字符串换算成像素阈值
      const probe = document.createElement("div");
      probe.style.cssText = `position:absolute;visibility:hidden;height:${resolvedMaxHeight};`;
      parent.appendChild(probe);
      const thresholdPx = probe.getBoundingClientRect().height;
      parent.removeChild(probe);

      setOverflowing(inner.scrollHeight + paddingBlock > thresholdPx);
    }, [collapsible, loading, editable, resolvedMaxHeight]);

    // content/children 变化时需重新测量溢出（measureOverflow 本身不依赖它们）
    // biome-ignore lint/correctness/useExhaustiveDependencies: 内容变化需触发重新测量
    useLayoutEffect(() => {
      measureOverflow();
    }, [measureOverflow, content, children]);

    useEffect(() => {
      const inner = contentInnerRef.current;
      if (!inner || typeof ResizeObserver === "undefined") {
        return;
      }
      const observer = new ResizeObserver(() => measureOverflow());
      observer.observe(inner);
      return () => observer.disconnect();
    }, [measureOverflow]);

    // ── 编辑态：进入时锁定当前内容宽度并聚焦 ──
    // 仅在进入/退出编辑态时重置草稿与宽度，不随 content 变化重跑
    // biome-ignore lint/correctness/useExhaustiveDependencies: 仅在切换编辑态时读取当前 content 作为草稿初值
    useLayoutEffect(() => {
      if (!editable) {
        return;
      }
      setEditValue(content ?? "");
      const contentEl = rootRef.current?.querySelector<HTMLElement>(
        `.${prefixCls}__content`,
      );
      if (contentEl) {
        setEditMinWidth(Math.ceil(contentEl.getBoundingClientRect().width));
      }
    }, [editable]);

    useEffect(() => {
      if (editable && textareaRef.current) {
        const el = textareaRef.current;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }, [editable]);

    const handleToggle = () => setExpanded((prev) => !prev);

    const handleEditConfirm = () => onEditConfirm?.(editValue);
    const handleEditCancel = () => onEditCancel?.();

    const rootClassName = clsx(
      prefixCls,
      `${prefixCls}--${placement}`,
      loading && `${prefixCls}--loading`,
      className,
    );

    // ── 编辑态渲染 ──
    if (editable) {
      return (
        <div ref={rootRef} className={rootClassName} {...rest}>
          <div className={`${prefixCls}__inner`}>
            {avatar ? (
              <div className={`${prefixCls}__avatar`}>{avatar}</div>
            ) : null}
            <div className={`${prefixCls}__body`}>
              <div
                className={`${prefixCls}__edit`}
                style={
                  editMinWidth ? { minWidth: `${editMinWidth}px` } : undefined
                }
              >
                <textarea
                  ref={textareaRef}
                  className={`${prefixCls}__edit-textarea`}
                  value={editValue}
                  rows={1}
                  onChange={(e) => setEditValue(e.target.value)}
                />
                <div className={`${prefixCls}__edit-actions`}>
                  <button
                    type="button"
                    className={`${prefixCls}__edit-btn ${prefixCls}__edit-btn--cancel`}
                    onClick={handleEditCancel}
                  >
                    {editCancelLabel}
                  </button>
                  <button
                    type="button"
                    className={`${prefixCls}__edit-btn ${prefixCls}__edit-btn--confirm`}
                    onClick={handleEditConfirm}
                  >
                    {editConfirmLabel}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      );
    }

    const isText = variant === "text";
    const canCollapse = collapsible && overflowing;
    const collapsed = canCollapse && !expanded;

    const contentClassName = clsx(
      `${prefixCls}__content`,
      `${prefixCls}__content--${variant}`,
      !isText && `${prefixCls}__content--${shape}`,
      canCollapse && `${prefixCls}__content--overflowing`,
      canCollapse &&
        (expanded
          ? `${prefixCls}__content--expanded`
          : `${prefixCls}__content--collapsed`),
    );

    return (
      <div ref={rootRef} className={rootClassName} {...rest}>
        <div className={`${prefixCls}__inner`}>
          {avatar ? (
            <div className={`${prefixCls}__avatar`}>{avatar}</div>
          ) : null}
          <div className={`${prefixCls}__body`}>
            {header ? (
              <div className={`${prefixCls}__header`}>{header}</div>
            ) : null}

            {loading ? (
              <div className={`${prefixCls}__loading`}>
                {loadingNode ?? (
                  <span
                    className={`${prefixCls}__loading-dots`}
                    aria-hidden="true"
                  >
                    <span className={`${prefixCls}__loading-dot`} />
                    <span className={`${prefixCls}__loading-dot`} />
                    <span className={`${prefixCls}__loading-dot`} />
                  </span>
                )}
              </div>
            ) : (
              <div
                className={contentClassName}
                style={
                  {
                    "--agentic-bubble-current-max-height": resolvedMaxHeight,
                  } as React.CSSProperties
                }
              >
                <div
                  ref={contentInnerRef}
                  className={`${prefixCls}__content-inner`}
                >
                  {hasQuote ? (
                    <div className={`${prefixCls}__quote`}>
                      <span
                        className={`${prefixCls}__quote-bar`}
                        aria-hidden="true"
                      />
                      <span className={`${prefixCls}__quote-inner`}>
                        {quote ?? quoteLabel}
                      </span>
                    </div>
                  ) : null}
                  {hasDefaultContent ? children : content}
                </div>

                {canCollapse ? (
                  collapsed ? (
                    <button
                      type="button"
                      className={`${prefixCls}__toggle ${prefixCls}__toggle--overlay`}
                      aria-expanded="false"
                      onClick={handleToggle}
                    >
                      {seeMoreLabel}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={`${prefixCls}__toggle`}
                      aria-expanded="true"
                      onClick={handleToggle}
                    >
                      {seeLessLabel}
                    </button>
                  )
                ) : null}
              </div>
            )}

            {footer ? (
              <div className={`${prefixCls}__footer`}>{footer}</div>
            ) : null}
          </div>
        </div>
      </div>
    );
  },
);

BubbleRoot.displayName = "Bubble";

export const Bubble = Object.assign(BubbleRoot, { Tools: BubbleTools });
