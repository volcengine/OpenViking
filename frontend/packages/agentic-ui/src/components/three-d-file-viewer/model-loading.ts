/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export type ModelLoadPhase = "reading" | "parsing" | "preparing";

/** 在读取比例与无法精确计量的解析阶段之间提供单调递增的展示进度。 */
export const createModelLoadProgress = (
  onChange: (progress: number, phase: ModelLoadPhase) => void,
) => {
  let value = 0;
  let phase: ModelLoadPhase = "reading";
  let stopped = false;
  const publish = (next: number) => {
    if (stopped) return;
    value = Math.max(value, Math.min(99, next));
    onChange(Math.floor(value), phase);
  };
  const timer = setInterval(() => {
    const ceiling = phase === "reading" ? 35 : phase === "parsing" ? 85 : 97;
    publish(Math.min(ceiling, value + Math.max(0.1, (ceiling - value) * 0.04)));
  }, 200);
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  onChange(0, phase);
  return {
    reading: (percentage: number) => {
      if (Number.isFinite(percentage))
        publish(Math.min(100, Math.max(0, percentage)) * 0.35);
    },
    phase: (next: ModelLoadPhase) => {
      phase = next;
      publish(next === "parsing" ? 40 : next === "preparing" ? 88 : 0);
    },
    complete: () => {
      if (stopped) return;
      stop();
      onChange(100, phase);
    },
    stop,
  };
};

/** 让出浏览器任务队列，使加载状态、点击和动画能继续处理。 */
export const yieldModelTask = (signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, 0);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export const runModelTasks = async <T>(
  tasks: Generator<void, T>,
  signal?: AbortSignal,
): Promise<T> => {
  let sliceStart = performance.now();
  try {
    while (true) {
      signal?.throwIfAborted();
      const next = tasks.next();
      if (next.done) return next.value;
      if (performance.now() - sliceStart >= 8) {
        await yieldModelTask(signal);
        sliceStart = performance.now();
      }
    }
  } finally {
    tasks.return(undefined as never);
  }
};
