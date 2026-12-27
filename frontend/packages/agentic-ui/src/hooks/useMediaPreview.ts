/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useEffect, useMemo, useState } from "react";

export interface UseMediaPreviewParams {
  items: { type: "image" | "video"; src: string; alt?: string }[];
  initialIndex?: number;
}

export default function useMediaPreview({
  items,
  initialIndex,
}: UseMediaPreviewParams) {
  const total = items.length;
  const [currentIndex, setCurrentIndex] = useState(initialIndex ?? 0);

  useEffect(() => {
    if (initialIndex !== undefined) {
      setCurrentIndex(initialIndex);
    }
  }, [initialIndex]);

  const currentMedia = useMemo(
    () => items[currentIndex],
    [currentIndex, items],
  );

  const handleNext = useCallback(() => {
    setCurrentIndex((prevIndex) => Math.min(prevIndex + 1, total - 1));
  }, [total]);

  const handlePrev = useCallback(() => {
    setCurrentIndex((prevIndex) => Math.max(prevIndex - 1, 0));
  }, []);

  const handleSetIndex = useCallback((index: number) => {
    setCurrentIndex(index);
  }, []);

  return {
    total,
    currentIndex,
    currentMedia,
    handleNext,
    handlePrev,
    handleSetIndex,
  };
}
