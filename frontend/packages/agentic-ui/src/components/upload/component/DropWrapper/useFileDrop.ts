/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { type DragEvent, useRef, useState } from "react";

const hasFiles = (event: DragEvent) =>
  Array.from(event.dataTransfer?.types ?? []).includes("Files");

export interface UseFileDropReturn {
  /** 是否正在拖入文件（可用于点亮浮层） */
  isDragging: boolean;
  /** 展开到落区容器上的拖拽事件 props */
  dragProps: {
    onDragEnter: (event: DragEvent) => void;
    onDragOver: (event: DragEvent) => void;
    onDragLeave: (event: DragEvent) => void;
    onDrop: (event: DragEvent) => void;
  };
}

/**
 * 文件拖拽落区逻辑：用 dragDepth 抵消子元素冒泡导致的 enter/leave 抖动，
 * 仅在真正拖入文件时点亮浮层，落下时把 File[] 交给上层处理。
 *
 * 纯逻辑，不含任何 UI，可单独复用；配合 DropOverlay / DropWrapper 使用。
 */
export const useFileDrop = (
  onDropFiles: (files: File[]) => void,
  disabled?: boolean,
): UseFileDropReturn => {
  const [isDragging, setIsDragging] = useState(false);
  const dragDepth = useRef(0);

  const reset = () => {
    dragDepth.current = 0;
    setIsDragging(false);
  };

  const onDragEnter = (event: DragEvent) => {
    if (disabled || !hasFiles(event)) {
      return;
    }
    event.preventDefault();
    dragDepth.current += 1;
    setIsDragging(true);
  };

  const onDragOver = (event: DragEvent) => {
    if (disabled || !hasFiles(event)) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const onDragLeave = (event: DragEvent) => {
    if (disabled || !hasFiles(event)) {
      return;
    }
    dragDepth.current -= 1;
    if (dragDepth.current <= 0) {
      reset();
    }
  };

  const onDrop = (event: DragEvent) => {
    if (disabled || !hasFiles(event)) {
      return;
    }
    event.preventDefault();
    reset();
    const files = Array.from(event.dataTransfer.files);
    if (files.length) {
      onDropFiles(files);
    }
  };

  return {
    isDragging,
    dragProps: { onDragEnter, onDragOver, onDragLeave, onDrop },
  };
};
