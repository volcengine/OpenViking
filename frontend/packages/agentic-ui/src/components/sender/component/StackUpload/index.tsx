/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import {
  forwardRef,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";

import { useConfig } from "../../../config-provider";
import ScrollArea, { type ScrollAreaHandle } from "../../../scroll-area";
import Upload, {
  type UploadInstance,
  type UploadItem,
  type UploadProps,
} from "../../../upload";

type UploadRenderProps = Parameters<NonNullable<UploadProps["render"]>>[0];
const TriggerUploadButton = Upload.TriggerUploadButton;

export interface StackUploadProps
  extends Omit<
    UploadProps,
    | "children"
    | "fileItemSize"
    | "fileListDisplayMode"
    | "render"
    | "renderUploadList"
    | "showFileLabel"
    | "style"
  > {
  className?: string;
  style?: CSSProperties;
  /** 上传入口文案。 */
  label?: ReactNode;
  /** 是否允许通过悬停折叠素材卡展开文件列表。 */
  expandOnHover?: boolean;
  /** 受控展开状态。 */
  expanded?: boolean;
  /** 非受控初始展开状态。 */
  defaultExpanded?: boolean;
  /** 展开状态变化时触发。 */
  onExpandedChange?: (expanded: boolean) => void;
}

interface StackUploadLayoutProps {
  className?: string;
  style?: CSSProperties;
  expandOnHover: boolean;
  expanded: boolean;
  previewExpanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  renderProps: UploadRenderProps;
}

const DRAG_CLOSE_DELAY = 300;
const FLYOUT_MAX_WIDTH = 1200;

function StackUploadLayout(props: StackUploadLayoutProps) {
  const {
    className,
    style,
    expandOnHover,
    expanded,
    previewExpanded,
    onExpandedChange,
    renderProps,
  } = props;
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender-stack-upload");
  const senderPrefixCls = agenticConfig.getPrefixCls("sender");
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollAreaRef = useRef<ScrollAreaHandle>(null);
  const [dragExpanded, setDragExpanded] = useState(false);
  const [flyoutWidth, setFlyoutWidth] = useState<number>();
  const { fileList, fileListNode, triggerNode, isDraggingForBg, wrapperProps } =
    renderProps;
  const hasFiles = fileList.length > 0;
  const effectiveExpanded = expanded || dragExpanded || previewExpanded;

  useEffect(() => {
    if (isDraggingForBg) {
      setDragExpanded(true);
      return;
    }
    if (!dragExpanded) {
      return;
    }

    const timer = window.setTimeout(() => {
      setDragExpanded(false);
    }, DRAG_CLOSE_DELAY);
    return () => window.clearTimeout(timer);
  }, [dragExpanded, isDraggingForBg]);

  useEffect(() => {
    if (!effectiveExpanded) {
      scrollAreaRef.current?.scrollToStart({ smooth: false });
    }
  }, [effectiveExpanded]);

  useLayoutEffect(() => {
    if (!effectiveExpanded) {
      setFlyoutWidth(undefined);
      return;
    }

    const root = rootRef.current;
    if (!root) {
      return;
    }
    const sender = root.closest<HTMLElement>(`.${senderPrefixCls}`);
    const boundary = sender ?? root.parentElement;
    if (!boundary) {
      return;
    }
    const rootElement: HTMLDivElement = root;
    const boundaryElement: HTMLElement = boundary;

    function measure() {
      const rootRect = rootElement.getBoundingClientRect();
      const boundaryRect = boundaryElement.getBoundingClientRect();
      const paddingRight = sender
        ? Number.parseFloat(getComputedStyle(sender).paddingRight) || 0
        : 0;
      const available = boundaryRect.right - paddingRight - rootRect.left;
      if (available > 0) {
        setFlyoutWidth(Math.floor(Math.min(available, FLYOUT_MAX_WIDTH)));
      }
    }

    measure();
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    resizeObserver?.observe(boundaryElement);
    window.addEventListener("resize", measure);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [effectiveExpanded, senderPrefixCls]);

  function requestHoverExpanded(nextExpanded: boolean) {
    if (!expandOnHover) {
      return;
    }
    onExpandedChange(nextExpanded);
  }

  const {
    className: wrapperClassName,
    style: wrapperStyle,
    onDrop: wrapperOnDrop,
    ...dropProps
  } = wrapperProps;

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    wrapperOnDrop?.(event);
    if (event.defaultPrevented) {
      onExpandedChange(true);
    }
  }

  const flyoutStyle = {
    ...wrapperStyle,
    ...(effectiveExpanded && flyoutWidth ? { width: flyoutWidth } : null),
  };

  return (
    <div
      ref={rootRef}
      className={clsx(prefixCls, className)}
      style={style}
      data-state={effectiveExpanded ? "expanded" : "collapsed"}
      data-has-files={hasFiles}
      onMouseEnter={
        effectiveExpanded ? () => requestHoverExpanded(true) : undefined
      }
      onMouseLeave={() => requestHoverExpanded(false)}
    >
      <div
        {...dropProps}
        className={clsx(`${prefixCls}-flyout`, wrapperClassName)}
        style={flyoutStyle}
        onDrop={handleDrop}
      >
        <div className={`${prefixCls}-row`}>
          <div className={`${prefixCls}-trigger-slot`}>{triggerNode}</div>
          <ScrollArea
            ref={scrollAreaRef}
            className={`${prefixCls}-scroll-area`}
            viewportClassName={`${prefixCls}-viewport`}
            contentClassName={`${prefixCls}-content`}
            controlClassName={`${prefixCls}-scroll-control`}
            maskClassName={`${prefixCls}-scroll-mask`}
            direction="horizontal"
            maskSize={45}
            scrollStep={336}
            showControls="always"
            renderControlButton={({ className, edge, onClick }) => {
              const Icon = edge === "start" ? ChevronLeft : ChevronRight;
              return (
                <button
                  className={className}
                  type="button"
                  aria-label={
                    edge === "start" ? "向左滚动素材" : "向右滚动素材"
                  }
                  onClick={onClick}
                >
                  <Icon aria-hidden />
                </button>
              );
            }}
          >
            <div className={`${prefixCls}-list-slot`}>{fileListNode}</div>
          </ScrollArea>
          <div
            className={`${prefixCls}-collapsed-hot-zone`}
            onMouseEnter={() => requestHoverExpanded(true)}
            aria-hidden
          />
        </div>
      </div>
    </div>
  );
}

const StackUpload = forwardRef<UploadInstance, StackUploadProps>(
  (
    {
      accept = "image/*,video/*,audio/*",
      className,
      style,
      label = "参考内容",
      expandOnHover = true,
      expanded: controlledExpanded,
      defaultExpanded = false,
      onExpandedChange,
      onPreviewVisibleChange,
      disabled,
      ...uploadProps
    },
    ref,
  ) => {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("sender-stack-upload");
    const [uncontrolledExpanded, setUncontrolledExpanded] =
      useState(defaultExpanded);
    const [previewingFileUids, setPreviewingFileUids] = useState<
      ReadonlySet<string>
    >(() => new Set());
    const expanded = controlledExpanded ?? uncontrolledExpanded;

    function handleExpandedChange(nextExpanded: boolean) {
      if (controlledExpanded === undefined) {
        setUncontrolledExpanded(nextExpanded);
      }
      if (nextExpanded !== expanded) {
        onExpandedChange?.(nextExpanded);
      }
    }

    function handlePreviewVisibleChange(file: UploadItem, visible: boolean) {
      setPreviewingFileUids((current) => {
        const hasFile = current.has(file.uid);
        if (hasFile === visible) {
          return current;
        }

        const next = new Set(current);
        if (visible) {
          next.add(file.uid);
        } else {
          next.delete(file.uid);
        }
        return next;
      });
      onPreviewVisibleChange?.(file, visible);
    }

    return (
      <Upload
        {...uploadProps}
        ref={ref}
        accept={accept}
        disabled={disabled}
        fileItemSize={78}
        fileListDisplayMode="media"
        showFileLabel
        onPreviewVisibleChange={handlePreviewVisibleChange}
        render={(renderProps) => (
          <StackUploadLayout
            className={className}
            style={style}
            expandOnHover={expandOnHover}
            expanded={expanded}
            previewExpanded={previewingFileUids.size > 0}
            onExpandedChange={handleExpandedChange}
            renderProps={renderProps}
          />
        )}
      >
        <TriggerUploadButton
          className={`${prefixCls}-trigger`}
          disabled={disabled}
          icon={null}
        >
          <span className={`${prefixCls}-trigger-expanded`}>
            <Plus aria-hidden />
            <span>{label}</span>
          </span>
          <Plus className={`${prefixCls}-trigger-compact`} aria-hidden />
        </TriggerUploadButton>
      </Upload>
    );
  },
);

StackUpload.displayName = "StackUpload";

export default StackUpload;
