/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ResolvedContent, ResolvedReference } from "../resource";
import { disposeResources } from "./helpers";

/** 单次来源任务的内部所有权；不会进入公共 Adapter 协议。 */
export class PreviewTask {
  readonly controller = new AbortController();
  private stopped = false;
  private released = false;
  private main?: ResolvedContent | ResolvedReference;
  private resources?: Map<string, ResolvedContent>;
  private disposePrepared?: () => void;
  private deadline?: ReturnType<typeof setTimeout>;

  constructor(private readonly current: () => boolean) {}

  startDeadline(milliseconds: number, onTimeout: () => void) {
    this.clearDeadline();
    this.deadline = setTimeout(() => {
      if (this.isActive()) onTimeout();
    }, milliseconds);
  }

  clearDeadline = () => {
    clearTimeout(this.deadline);
    this.deadline = undefined;
  };

  isActive = () => !this.stopped && this.current();

  track(
    main: ResolvedContent | ResolvedReference,
    resources: Map<string, ResolvedContent>,
  ) {
    if (this.released) {
      main.dispose();
      disposeResources(resources);
      return;
    }
    this.main = main;
    this.resources = resources;
  }

  ownPrepared(dispose: () => void) {
    if (this.released) dispose();
    else this.disposePrepared = dispose;
  }

  stop = () => {
    this.stopped = true;
    this.clearDeadline();
    this.controller.abort();
  };

  release = () => {
    if (this.released) return;
    this.stop();
    this.released = true;
    const dispose = this.disposePrepared;
    this.disposePrepared = undefined;
    dispose?.();
    this.main?.dispose();
    disposeResources(this.resources);
    this.main = undefined;
    this.resources = undefined;
  };
}
