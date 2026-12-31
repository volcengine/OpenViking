/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import type { Ref } from "react";
import { load3DModel } from "./model-loader";
import { ThreeDViewerCanvas } from "./ThreeDViewerCanvas";
import type { ThreeDFileViewerProps, ThreeDFileViewerRef } from "./types";

export const ThreeDFileViewer = (
  props: ThreeDFileViewerProps & { ref?: Ref<ThreeDFileViewerRef> },
) => <ThreeDViewerCanvas {...props} loadModel={load3DModel} />;

ThreeDFileViewer.displayName = "ThreeDFileViewer";

export default ThreeDFileViewer;
