/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export const CAD_UPDATE_FEEDBACK_DELAY = 500;
export const CAD_UPDATE_STALL_TIMEOUT = 20_000;
export const CAD_UPDATE_TOTAL_TIMEOUT = 90_000;

export type CadUpdateState =
  | { status: "idle" }
  | { status: "updating"; progress: number }
  | { status: "paused"; reason: "cancelled" | "timeout" };

/** 只监测交互重绘；首帧继续使用 Renderer 的加载与取消协议。 */
export function createCadUpdateMonitor(
  onChange: (state: CadUpdateState) => void,
  onPause: () => void,
) {
  let generation = 0;
  let session = 0;
  let disposed = false;
  let running = false;
  let shown = false;
  let progress = 0;
  let feedback: ReturnType<typeof setTimeout> | undefined;
  let stalled: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(feedback);
    clearTimeout(stalled);
    clearTimeout(deadline);
  };
  const pause = (reason: "cancelled" | "timeout") => {
    if (disposed || !running) return;
    running = false;
    session++;
    clear();
    const version = ++generation;
    shown = true;
    onPause();
    if (!disposed && version === generation)
      onChange({ status: "paused", reason });
  };
  const isActive = (version: number) =>
    !disposed && running && version === session;
  const armStall = () => {
    clearTimeout(stalled);
    const version = session;
    stalled = setTimeout(() => {
      if (isActive(version)) pause("timeout");
    }, CAD_UPDATE_STALL_TIMEOUT);
  };
  const armDeadline = () => {
    clearTimeout(deadline);
    const version = session;
    deadline = setTimeout(() => {
      if (isActive(version)) pause("timeout");
    }, CAD_UPDATE_TOTAL_TIMEOUT);
  };
  return {
    begin: () => {
      if (disposed) return (_value: number) => {};
      const version = ++generation;
      progress = 0;
      // 替换未完成的帧只更新版本，不能推迟连续等待的提示和停滞期限。
      if (!running) {
        clear();
        running = true;
        const activeSession = ++session;
        armStall();
        armDeadline();
        if (!shown)
          feedback = setTimeout(() => {
            if (!isActive(activeSession)) return;
            shown = true;
            onChange({ status: "updating", progress });
          }, CAD_UPDATE_FEEDBACK_DELAY);
      }
      if (shown) onChange({ status: "updating", progress });
      // 过时画面、取消与卸载之后的迟到回调不能推进新任务或重置期限。
      return (value: number) => {
        if (
          disposed ||
          !running ||
          version !== generation ||
          !Number.isFinite(value)
        )
          return;
        const next = Math.max(0, Math.min(0.99, value));
        if (next <= progress) return;
        progress = next;
        armStall();
        if (shown) onChange({ status: "updating", progress });
      };
    },
    completeFrame: () => {
      if (disposed || !running) return;
      // 已实际呈现完整帧：即使有更新的视角在排队，也不是无进展的替换。
      armStall();
      armDeadline();
    },
    finish: () => {
      if (disposed) return;
      running = false;
      session++;
      generation++;
      clear();
      const notify = shown;
      shown = false;
      if (notify) onChange({ status: "idle" });
    },
    pause,
    dispose: () => {
      disposed = true;
      running = false;
      session++;
      generation++;
      clear();
    },
  };
}
