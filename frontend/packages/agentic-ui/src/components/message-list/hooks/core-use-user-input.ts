/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, type RefObject } from "react";

import { isCoreScrollableKeyboardEvent } from "../internal/core-user-input";

export const useCoreUserInput = (
  scrollerRef: RefObject<HTMLElement | null>,
  onUserInput: () => void,
  onUserInputQuiet: () => void,
) => {
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) {
      return;
    }
    let quietTimer: number | undefined;
    const markUserInput = () => {
      onUserInput();
      if (quietTimer !== undefined) {
        window.clearTimeout(quietTimer);
      }
      quietTimer = window.setTimeout(() => {
        quietTimer = undefined;
        onUserInputQuiet();
      }, 180);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isCoreScrollableKeyboardEvent(event)) {
        markUserInput();
      }
    };
    scroller.addEventListener("wheel", markUserInput, { passive: true });
    scroller.addEventListener("touchstart", markUserInput, { passive: true });
    scroller.addEventListener("pointerdown", markUserInput, { passive: true });
    scroller.addEventListener("keydown", handleKeyDown);
    return () => {
      if (quietTimer !== undefined) {
        window.clearTimeout(quietTimer);
      }
      scroller.removeEventListener("wheel", markUserInput);
      scroller.removeEventListener("touchstart", markUserInput);
      scroller.removeEventListener("pointerdown", markUserInput);
      scroller.removeEventListener("keydown", handleKeyDown);
    };
  }, [onUserInput, onUserInputQuiet, scrollerRef]);
};
