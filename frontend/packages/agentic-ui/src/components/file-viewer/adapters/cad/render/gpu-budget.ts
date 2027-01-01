/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { CadRenderLimitError } from "./scheduler";

export const CAD_GPU_BUDGET_BYTES = 192 * 1024 * 1024;
let residentBytes = 0;

/** 全部 CAD 实例共享预算；只估算可控附件，不声称隔离浏览器/驱动额外分配。 */
export function createCadGpuLease() {
  let allocatedBytes = 0;
  let framebufferBytes = 0;
  let retainedFramebufferBytes = 0;
  let disposed = false;
  const reserve = (bytes: number) => {
    if (
      disposed ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      residentBytes + bytes > CAD_GPU_BUDGET_BYTES
    ) {
      throw new CadRenderLimitError("CAD display memory budget exceeded.");
    }
    residentBytes += bytes;
    allocatedBytes += bytes;
  };
  const replace = (previous: number, next: number) => {
    if (disposed || !Number.isSafeInteger(next) || next < 0)
      throw new CadRenderLimitError("Invalid CAD framebuffer size.");
    const delta = next - previous;
    if (delta > 0) reserve(delta);
    else {
      residentBytes += delta;
      allocatedBytes += delta;
    }
    return next;
  };
  return {
    reserve,
    setRetainedFramebuffer: (width: number, height: number) => {
      if (
        ![width, height].every(
          (value) => Number.isSafeInteger(value) && value >= 0,
        )
      )
        throw new CadRenderLimitError("Invalid CAD retained framebuffer size.");
      retainedFramebufferBytes = replace(
        retainedFramebufferBytes,
        width * height * 4,
      );
    },
    setFramebuffer: (
      width: number,
      height: number,
      ratio: number,
      offscreen = false,
    ) => {
      // 完整画面缓存独立计费，缩小工作附件时仍需保留旧画面的实际显存。
      if (
        disposed ||
        ![width, height, ratio].every(
          (value) => Number.isFinite(value) && value > 0,
        )
      )
        throw new CadRenderLimitError("Invalid CAD framebuffer size.");
      const next = Math.ceil(
        Math.max(1, Math.floor(width * ratio)) *
          Math.max(1, Math.floor(height * ratio)) *
          (offscreen ? 20 : 12),
      );
      framebufferBytes = replace(framebufferBytes, next);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      residentBytes -= allocatedBytes;
      allocatedBytes = framebufferBytes = retainedFramebufferBytes = 0;
    },
  };
}

export type CadGpuLease = ReturnType<typeof createCadGpuLease>;
