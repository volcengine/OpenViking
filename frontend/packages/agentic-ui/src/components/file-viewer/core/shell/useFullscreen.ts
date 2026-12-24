/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useEffect, useState } from "react";

interface Options {
  fullscreen?: boolean;
  onFullscreenChange?: (fullscreen: boolean) => void;
}

export const useFullscreen = ({ fullscreen, onFullscreenChange }: Options) => {
  const [internalFullscreen, setInternalFullscreen] = useState(false);
  const isFullscreen = fullscreen ?? internalFullscreen;

  const setFullscreen = useCallback(
    (nextFullscreen: boolean) => {
      if (nextFullscreen === isFullscreen) return;
      if (fullscreen === undefined) setInternalFullscreen(nextFullscreen);
      onFullscreenChange?.(nextFullscreen);
    },
    [fullscreen, isFullscreen, onFullscreenChange],
  );

  useEffect(() => {
    if (!isFullscreen) return;
    const exitFullscreen = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", exitFullscreen);
    return () => window.removeEventListener("keydown", exitFullscreen);
  }, [isFullscreen, setFullscreen]);

  const toggleFullscreen = useCallback(() => {
    setFullscreen(!isFullscreen);
  }, [isFullscreen, setFullscreen]);

  return { isFullscreen, toggleFullscreen };
};
