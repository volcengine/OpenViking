/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** Renderer work is split at frame boundaries; abort removes the pending RAF. */
export function nextCadFrame(signal: AbortSignal): Promise<void> {
  if (signal.aborted)
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cancelAnimationFrame(frame);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const frame = requestAnimationFrame(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class CadRenderLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CadRenderLimitError";
  }
}
