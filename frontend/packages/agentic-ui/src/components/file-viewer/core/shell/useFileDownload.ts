/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useEffect, useRef } from "react";

import { type DownloadReason } from "../capabilities";
import {
  ResolvedContent,
  ResolvedReference,
  ResourceNetworkError,
} from "../resource";
import type { FileViewerCoreProps } from "../types";
import {
  resolveBrowserDownloadURL,
  saveWithHostBridge,
  triggerBrowserDownload,
} from "../../shared";
import { isAbort, isSupportedFileSource } from "./helpers";
import type { WorkState } from "./state";

interface Options {
  fileName?: string;
  onDownload: FileViewerCoreProps["onDownload"];
  onError?: (cause: unknown) => void;
  source: FileViewerCoreProps["source"];
  workState: WorkState;
}

export const useFileDownload = ({
  fileName,
  onDownload,
  onError,
  source,
  workState,
}: Options) => {
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const active = useRef<AbortController | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: downloads belong to one source and must abort when it changes.
  useEffect(() => {
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [source]);

  return useCallback(
    async (reason: DownloadReason = "unsupported") => {
      if (active.current || sourceRef.current !== source) return;
      const controller = new AbortController();
      active.current = controller;
      const isActive = () =>
        !controller.signal.aborted && sourceRef.current === source;
      let owned: ResolvedContent | undefined;
      try {
        let blob: Blob | undefined;
        let href: string | undefined;
        const sourceURL =
          source.kind === "url"
            ? resolveBrowserDownloadURL(source.url)
            : undefined;
        if (
          (workState.state === "ready" || workState.state === "confirm") &&
          workState.main.source === source &&
          workState.main instanceof ResolvedContent
        ) {
          blob = await workState.main.getOriginalBlob();
        } else if (
          (workState.state === "ready" || workState.state === "confirm") &&
          workState.main.source === source &&
          workState.main instanceof ResolvedReference
        ) {
          href = await workState.main.getReferenceURL();
        } else if (isSupportedFileSource(source)) {
          if (source.kind === "url" && source.mode === "reference") {
            href = sourceURL;
          } else {
            // Preview failure releases its response and byte budgets. A user
            // download owns a fresh resource and always reads the original.
            owned = new ResolvedContent(source, { signal: controller.signal });
            try {
              blob = await owned.getOriginalBlob();
            } catch (cause) {
              if (!sourceURL || !(cause instanceof ResourceNetworkError))
                throw cause;
              // CORS can block JS reads while allowing a native download.
              href = sourceURL;
            }
          }
        }
        if (!isActive()) return;
        if (blob && (await saveWithHostBridge({ blob, fileName }))) {
          if (isActive()) onDownload?.(reason);
          return;
        }
        if (!isActive()) return;
        triggerBrowserDownload({ blob, fileName, href });
        onDownload?.(reason);
      } catch (cause) {
        if (isActive() && !isAbort(cause)) onError?.(cause);
      } finally {
        owned?.dispose();
        if (active.current === controller) active.current = null;
      }
    },
    [fileName, onDownload, onError, source, workState],
  );
};
