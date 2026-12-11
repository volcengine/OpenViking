/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { MDRendererMermaidThemeConfig } from "../../types";

export type MermaidApi = typeof import("mermaid")["default"];
export type MermaidRenderResult = Awaited<ReturnType<MermaidApi["render"]>>;

export type MermaidQueueResult =
  | { status: "rendered"; result: MermaidRenderResult }
  | { status: "invalid" }
  | { status: "stale" };

export interface MermaidRenderTask {
  id: string;
  code: string;
  config: MDRendererMermaidThemeConfig;
  /**
   * Only the latest revision may enter the global queue. This prevents queued
   * work from spending time in Mermaid after a newer revision has arrived.
   */
  shouldStart: () => boolean;
  /**
   * Once work has started, an older prefix revision may still produce a useful
   * last-valid snapshot. Only hard identity changes invalidate that work.
   */
  isGenerationCurrent: () => boolean;
}

let mermaidPromise: Promise<MermaidApi> | undefined;
let renderQueue: Promise<void> = Promise.resolve();

const loadMermaid = () => {
  mermaidPromise ??= import("mermaid")
    .then((module) => module.default)
    .catch((error: unknown) => {
      mermaidPromise = undefined;
      throw error;
    });

  return mermaidPromise;
};

export const enqueueMermaidRender = ({
  id,
  code,
  config,
  shouldStart,
  isGenerationCurrent,
}: MermaidRenderTask): Promise<MermaidQueueResult> => {
  const render = async (): Promise<MermaidQueueResult> => {
    if (!shouldStart()) {
      return { status: "stale" };
    }

    const mermaid = await loadMermaid();
    if (!isGenerationCurrent()) {
      return { status: "stale" };
    }

    mermaid.initialize({
      ...config,
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
    });

    let valid = false;
    try {
      valid = Boolean(
        await mermaid.parse(code, {
          suppressErrors: true,
        }),
      );
    } catch {
      valid = false;
    }

    if (!isGenerationCurrent()) {
      return { status: "stale" };
    }
    if (!valid) {
      return { status: "invalid" };
    }

    const result = await mermaid.render(id, code);
    return isGenerationCurrent()
      ? { status: "rendered", result }
      : { status: "stale" };
  };

  const result = renderQueue.then(render, render);
  renderQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
};
