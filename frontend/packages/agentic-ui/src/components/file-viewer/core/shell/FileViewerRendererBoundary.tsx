/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { Component, type ReactNode } from "react";

/** 隔离格式 Renderer 的 render/effect 异常，保留外壳的重试和下载。 */
export class FileViewerRendererBoundary extends Component<
  { children: ReactNode; onError: (cause: unknown) => void },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(cause: unknown) {
    this.props.onError(cause);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}
