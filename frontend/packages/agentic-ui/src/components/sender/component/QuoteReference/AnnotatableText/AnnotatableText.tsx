/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import { Button, Input, Trigger } from "@arco-design/web-react";
import classNames from "clsx";
import { ArrowUp, Trash2 } from "lucide-react";
import {
  type ComponentRef,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import type { QuoteReferenceItem } from "../interface";
import type {
  AnnotatableTextInstance,
  AnnotatableTextProps,
} from "./interface";

import { useTextAnnotation } from "./useTextAnnotation";
import { useT } from "../../../../../i18n";

/** 浮层状态机：工具条 / 新建评论 / 编辑评论；null 表示关闭 */
type Composer =
  | { mode: "toolbar"; start: number; end: number; text: string }
  | { mode: "create"; start: number; end: number; text: string }
  | { mode: "edit"; index: number };

const EMPTY_ITEMS: QuoteReferenceItem[] = [];

/**
 * 可注释文本（复刻 Codex）。
 *
 * 相比旧版「切 segments 自渲染 + inline 气泡」，本版把交互逻辑全部下沉到
 * useTextAnnotation Hook（选区↔偏移映射、几何重算、CSS Highlight），
 * 组件只做三件事：渲染内容 + overlay 气泡层 + 工具条/评论卡片。
 * 因此气泡走 overlay 绝对定位于片段末尾上方，不占文字流、不改原布局，
 * 且可作用于任意已渲染 DOM（纯文本或富文本）。
 */
export const AnnotatableText = forwardRef<
  AnnotatableTextInstance,
  AnnotatableTextProps
>((props, ref) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const t = useT("quoteReference");
  const {
    children,
    text,
    value,
    onChange,
    renderToolbar,
    renderCreate,
    renderEdit,
    className,
    triggerProps,
  } = props;

  const items = value ?? EMPTY_ITEMS;

  const containerRef = useRef<HTMLDivElement>(null);
  const createInputRef = useRef<ComponentRef<typeof Input>>(null);
  const editInputRef = useRef<ComponentRef<typeof Input.TextArea>>(null);
  const [composer, setComposer] = useState<Composer | null>(null);
  const [draftComment, setDraftComment] = useState("");
  const [editAutoSize, setEditAutoSize] = useState(false);
  const [pos, setPos] = useState<{
    top: number;
    left: number;
    height: number;
  }>({
    top: 0,
    left: 0,
    height: 0,
  });
  const activeIndex = composer?.mode === "edit" ? composer.index : -1;
  const activeItem = activeIndex >= 0 ? items[activeIndex] : undefined;
  const highlightStart =
    composer?.mode === "create" ? composer.start : activeItem?.extra?.start;
  const highlightEnd =
    composer?.mode === "create" ? composer.end : activeItem?.extra?.end;
  const highlightRange =
    typeof highlightStart === "number" && typeof highlightEnd === "number"
      ? { start: highlightStart, end: highlightEnd }
      : undefined;

  const {
    captureSelection,
    rects,
    highlightRects,
    canUseHighlight,
    clearNativeSelection,
  } = useTextAnnotation({
    containerRef,
    items,
    highlightRange,
    forceOverlayHighlight: composer?.mode === "create",
  });

  /** 用片段末行作为 Trigger 锚点，以便正确处理上下翻转 */
  function locate(anchor: { top: number; left: number; height?: number }) {
    setPos({
      top: anchor.top,
      left: anchor.left,
      height: Number.isFinite(anchor.height) ? (anchor.height ?? 0) : 0,
    });
  }

  /** 选区结束 → 弹出工具条 */
  function handleMouseUp() {
    const captured = captureSelection();
    if (!captured) {
      return;
    }
    locate(captured.anchor);
    setComposer({
      mode: "toolbar",
      start: captured.start,
      end: captured.end,
      text: captured.text,
    });
  }

  /** 打开某条注释的编辑卡片（等同点击气泡）：定位到其锚点 + 回填草稿 + 高亮 */
  function openEdit(index: number) {
    if (index < 0 || index >= items.length) {
      return;
    }
    const rect = rects.find((r) => r.index === index);
    if (rect) {
      locate(rect.anchor);
    }
    setDraftComment(items[index]?.comment ?? "");
    setComposer({ mode: "edit", index });
  }

  useImperativeHandle(ref, () => ({ editByIndex: openEdit }));

  // 进入 create / edit 时聚焦输入框
  useEffect(() => {
    setEditAutoSize(false);
    const frame = requestAnimationFrame(() => {
      if (composer?.mode === "create") {
        createInputRef.current?.dom?.focus({ preventScroll: true });
      } else if (composer?.mode === "edit") {
        // Trigger Portal 挂载完成后再启用 Arco TextArea 自动高度，
        // 避免其镜像节点在未连接 DOM 时计算出 NaN。
        setEditAutoSize(true);
        editInputRef.current?.dom?.focus({ preventScroll: true });
      }
    });

    return () => {
      cancelAnimationFrame(frame);
    };
  }, [composer?.mode]);

  function nextId() {
    const maxNum = items.reduce<number>((max, it) => {
      const n = typeof it.id === "number" ? it.id : Number(it.id);
      return Number.isFinite(n) ? Math.max(max, n) : max;
    }, 0);
    return maxNum + 1;
  }

  /** 新建：把当前选区连同评论落库 */
  function commitCreate() {
    if (composer?.mode !== "create") {
      return;
    }
    const { start, end, text: quoteText } = composer;
    const comment = draftComment.trim();
    const item: QuoteReferenceItem = {
      id: props.genId ? props.genId(items) : nextId(),
      text: quoteText,
      comment: comment || undefined,
      extra: { start, end },
    };
    onChange?.([...items, item]);
    setComposer(null);
    clearNativeSelection();
  }

  /** 编辑：回写评论 */
  function commitEdit() {
    if (composer?.mode !== "edit") {
      return;
    }
    const comment = draftComment.trim();
    onChange?.(
      items.map((it, i) =>
        i === composer.index ? { ...it, comment: comment || undefined } : it,
      ),
    );
    setComposer(null);
  }

  /** 删除某条注释 */
  function removeAt(index: number) {
    onChange?.(items.filter((_, i) => i !== index));
    setComposer(null);
  }

  /** 打开评论输入（内置「添加到对话」动作） */
  function openCreate() {
    if (composer?.mode !== "toolbar") {
      return;
    }
    setDraftComment("");
    setComposer({ ...composer, mode: "create" });
  }

  /** 关闭工具条并清除原生选区（供 renderToolbar 回调使用） */
  function closeToolbar() {
    setComposer(null);
    clearNativeSelection();
  }

  function renderToolbarContent(
    current: Extract<Composer, { mode: "toolbar" }>,
  ) {
    const defaultActions = (
      <button
        type="button"
        className={`${prefixCls}-quote-reference-annotatable-text--toolbar-btn`}
        onClick={openCreate}
      >
        {t("addToConversation")}
      </button>
    );

    if (renderToolbar) {
      return renderToolbar({
        selection: {
          start: current.start,
          end: current.end,
          text: current.text,
        },
        addToConversation: openCreate,
        close: closeToolbar,
        defaultActions,
        toolbarClassName: `${prefixCls}-quote-reference-annotatable-text--toolbar`,
        toolbarButtonClassName: `${prefixCls}-quote-reference-annotatable-text--toolbar-btn`,
        toolbarDividerClassName: `${prefixCls}-quote-reference-annotatable-text--toolbar-divider`,
      });
    }

    return (
      <div className={`${prefixCls}-quote-reference-annotatable-text--toolbar`}>
        {defaultActions}
      </div>
    );
  }

  function renderCreateContent(current: Extract<Composer, { mode: "create" }>) {
    const defaultContent = (
      <div
        className={`${prefixCls}-quote-reference-annotatable-text--create-box`}
      >
        <Input
          ref={createInputRef}
          className={`${prefixCls}-quote-reference-annotatable-text--create-input`}
          placeholder={t("commentPlaceholder")}
          value={draftComment}
          onChange={setDraftComment}
          onPressEnter={commitCreate}
        />
        <Button
          shape="circle"
          type="primary"
          className={`${prefixCls}-quote-reference-annotatable-text--send-btn`}
          icon={<ArrowUp size={16} strokeWidth={2.4} />}
          onClick={commitCreate}
        />
      </div>
    );

    return renderCreate
      ? renderCreate({
          selection: {
            start: current.start,
            end: current.end,
            text: current.text,
          },
          comment: draftComment,
          setComment: setDraftComment,
          submit: commitCreate,
          cancel: closeToolbar,
          defaultContent,
          boxClassName: `${prefixCls}-quote-reference-annotatable-text--create-box`,
        })
      : defaultContent;
  }

  function renderEditContent(current: Extract<Composer, { mode: "edit" }>) {
    const editIndex = current.index;
    const defaultContent = (
      <div
        className={`${prefixCls}-quote-reference-annotatable-text--edit-box`}
      >
        <Input.TextArea
          ref={editInputRef}
          className={`${prefixCls}-quote-reference-annotatable-text--edit-area`}
          autoSize={editAutoSize ? { minRows: 2, maxRows: 6 } : false}
          value={draftComment}
          onChange={setDraftComment}
          placeholder={t("commentPlaceholder")}
        />
        <div
          className={`${prefixCls}-quote-reference-annotatable-text--edit-footer`}
        >
          <button
            type="button"
            className={`${prefixCls}-quote-reference-annotatable-text--icon-btn`}
            aria-label={t("deleteAriaLabel")}
            onClick={() => removeAt(editIndex)}
          >
            <Trash2 size={16} strokeWidth={2} />
          </button>
          <div
            className={`${prefixCls}-quote-reference-annotatable-text--edit-footer-right`}
          >
            <Button size="small" onClick={() => setComposer(null)}>
              {t("cancel")}
            </Button>
            <Button
              size="small"
              type="primary"
              className={`${prefixCls}-quote-reference-annotatable-text--save-btn`}
              onClick={commitEdit}
            >
              {t("save")}
            </Button>
          </div>
        </div>
      </div>
    );
    const item = items[editIndex];

    return renderEdit && item
      ? renderEdit({
          index: editIndex,
          item,
          comment: draftComment,
          setComment: setDraftComment,
          submit: commitEdit,
          cancel: () => setComposer(null),
          remove: () => removeAt(editIndex),
          defaultContent,
          boxClassName: `${prefixCls}-quote-reference-annotatable-text--edit-box`,
        })
      : defaultContent;
  }

  function renderComposerContent() {
    if (!composer) {
      return null;
    }

    switch (composer.mode) {
      case "toolbar":
        return renderToolbarContent(composer);
      case "create":
        return renderCreateContent(composer);
      case "edit":
        return renderEditContent(composer);
    }
  }

  return (
    // containerRef 指向定位容器本身：overlay 与内容同处一个坐标系，
    // 避免富文本(如 MDRenderer)自带 margin 造成的几何错位。
    <div
      ref={containerRef}
      className={classNames(
        `${prefixCls}-quote-reference-annotatable-text--container`,
        className,
      )}
    >
      {/* 内容层：纯文本走内置排版；富文本(children)不套内置排版，避免干扰其自身布局 */}
      <div
        className={
          children
            ? undefined
            : `${prefixCls}-quote-reference-annotatable-text--text`
        }
        onMouseUp={handleMouseUp}
      >
        {children ?? text}
      </div>

      {/* overlay 层：气泡 + 降级高亮，绝对定位、不占文字流。
          data-annotation-ui 使 TreeWalker 跳过其文本，不污染字符偏移。 */}
      <div
        className={`${prefixCls}-quote-reference-annotatable-text--overlay`}
        data-annotation-ui
      >
        {!canUseHighlight
          ? highlightRects.map((line, index) => (
              <span
                key={`highlight-${index}`}
                className={`${prefixCls}-quote-reference-annotatable-text--highlight-rect`}
                style={{
                  top: line.top,
                  left: line.left,
                  width: line.width,
                  height: line.height,
                }}
              />
            ))
          : null}

        {rects.map((r) => (
          <button
            type="button"
            key={`b-${r.index}`}
            data-bubble={r.index}
            className={classNames(
              `${prefixCls}-quote-reference-annotatable-text--bubble`,
              {
                [`${prefixCls}-quote-reference-annotatable-text--bubble-active`]:
                  r.index === activeIndex,
              },
            )}
            aria-label={t("editAnnotationAriaLabel", {
              index: r.index + 1,
            })}
            style={{ top: r.anchor.top, left: r.anchor.left }}
            onClick={(e) => {
              e.stopPropagation();
              openEdit(r.index);
            }}
          >
            {r.index + 1}
          </button>
        ))}
      </div>

      {composer ? (
        // Arco disables pointer events during its enter transition, which lets
        // the first toolbar click pass through to the document selection.
        <Trigger
          duration={0}
          position="bottom"
          autoFitPosition
          autoFixPosition
          updateOnScroll
          showArrow={false}
          escToClose
          getPopupContainer={agenticConfig.getPopupContainer}
          boundaryDistance={{ right: 8, bottom: 8 }}
          popupAlign={{ top: 8, bottom: 8 }}
          {...triggerProps}
          trigger="click"
          popupVisible
          popup={renderComposerContent}
          onVisibleChange={(visible) => {
            if (!visible) {
              closeToolbar();
            }
          }}
        >
          <span
            className={`${prefixCls}-quote-reference-annotatable-text--float-anchor`}
            style={{
              top: pos.top,
              left: pos.left,
              height: Math.max(pos.height || 0, 1),
            }}
            data-annotation-ui
            aria-hidden
          />
        </Trigger>
      ) : null}
    </div>
  );
});

AnnotatableText.displayName = "AnnotatableText";

export default AnnotatableText;
