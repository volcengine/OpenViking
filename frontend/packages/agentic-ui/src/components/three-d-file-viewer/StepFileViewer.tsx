/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import type { Ref } from "react";
import { loadStepModelInWorker } from "./step-worker-client";
import { ThreeDViewerCanvas } from "./ThreeDViewerCanvas";
import type { ThreeDFileViewerProps, ThreeDFileViewerRef } from "./types";

/** STEP-only 3D canvas that never pulls the generic glTF/OBJ/FBX mesh worker. */
export const StepFileViewer = (
  props: ThreeDFileViewerProps & { ref?: Ref<ThreeDFileViewerRef> },
) => <ThreeDViewerCanvas {...props} loadModel={loadStepModelInWorker} />;

StepFileViewer.displayName = "StepFileViewer";

export default StepFileViewer;
