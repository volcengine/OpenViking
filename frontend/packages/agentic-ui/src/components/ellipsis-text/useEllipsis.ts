/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useState, type RefObject } from "react";

export interface UseEllipsisParams {
  wrapperRef: RefObject<HTMLSpanElement | HTMLAnchorElement | null>;
  onEllipsisChange?: (isEllipsis: boolean) => void;
}

export function useEllipsis({
  wrapperRef,
  onEllipsisChange,
}: UseEllipsisParams) {
  const [isEllipsis, setIsEllipsis] = useState(false);

  const measure = useCallback(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const { scrollWidth, clientWidth } = wrapper;
    const isOverSize = scrollWidth > clientWidth;
    setIsEllipsis(isOverSize);
    onEllipsisChange?.(isOverSize);
  }, [wrapperRef, onEllipsisChange]);

  return { isEllipsis, measure };
}
