/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { nextCadFrame } from "./scheduler";

export class CadGpuSynchronizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CadGpuSynchronizationError";
  }
}

/** 不把未完成的提交连续塞入驱动队列；零超时查询，等待期间让出主线程。 */
export async function waitForCadGpu(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  if (!("fenceSync" in gl))
    throw new CadGpuSynchronizationError(
      "CAD graphics synchronization is unavailable.",
    );
  const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!fence)
    throw new CadGpuSynchronizationError(
      "CAD graphics synchronization is unavailable.",
    );
  try {
    gl.flush();
    let yielded = false;
    for (;;) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const status = gl.clientWaitSync(fence, 0, 0);
      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED)
        return yielded;
      if (status === gl.WAIT_FAILED)
        throw new CadGpuSynchronizationError(
          "CAD graphics synchronization failed.",
        );
      await nextCadFrame(signal);
      yielded = true;
    }
  } finally {
    gl.deleteSync(fence);
  }
}
