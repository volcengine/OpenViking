/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { RefObject } from "react";

import { useIsomorphicLayoutEffect, useRafState } from "ahooks";

interface CoreElementSize {
  width: number;
  height: number;
}

export const useCoreElementSize = (
  target: HTMLElement | null | RefObject<HTMLElement | null>,
) => {
  const [size, setSize] = useRafState<CoreElementSize>();

  useIsomorphicLayoutEffect(() => {
    const element = target && "current" in target ? target.current : target;
    if (!element) {
      setSize(undefined);
      return;
    }
    const publish = (width: number, height: number) => {
      setSize((previous: CoreElementSize | undefined) =>
        previous?.width === width && previous.height === height
          ? previous
          : { width, height },
      );
    };
    const rect = element.getBoundingClientRect();
    publish(rect.width, rect.height);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        const borderBox = entry.borderBoxSize?.[0];
        if (borderBox) {
          publish(borderBox.inlineSize, borderBox.blockSize);
        } else {
          const nextRect = element.getBoundingClientRect();
          publish(nextRect.width, nextRect.height);
        }
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [setSize, target]);

  return size;
};
