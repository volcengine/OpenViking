/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { DownloadReason } from "../capabilities";
import type { ResolvedContent, ResolvedReference } from "../resource";
import type {
  Admission,
  FileAdapter,
  AdapterModule,
  FileViewerError,
  FileViewerMode,
  RenderAdmission,
  PreviewProgress,
} from "../types";
import type { PreviewTask } from "./preview-task";

export type WorkState =
  | {
      state: "idle" | "resolving" | "loading" | "assessing" | "preparing";
      progress?: PreviewProgress;
    }
  | {
      admission: Extract<Admission, { mode: "confirm" }>;
      adapter: FileAdapter;
      main: ResolvedContent;
      resources: Map<string, ResolvedContent>;
      state: "confirm";
      continuePreview: (confirmed: boolean) => void;
    }
  | {
      error: FileViewerError;
      state: "error";
    }
  | {
      main?: ResolvedContent | ResolvedReference;
      reason: DownloadReason;
      description?: string;
      resources?: Map<string, ResolvedContent>;
      state: "unsupported";
    }
  | {
      adapter: FileAdapter;
      admission?: RenderAdmission;
      Component: AdapterModule["Component"];
      main: ResolvedContent | ResolvedReference;
      mode: FileViewerMode;
      prepared?: unknown;
      resources: Map<string, ResolvedContent>;
      state: "ready";
      progress?: PreviewProgress;
      task?: PreviewTask;
    };

export type ReadyWorkState = Extract<WorkState, { state: "ready" }>;
