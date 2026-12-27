/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useEffect, useRef } from "react";

import type { ResolvedContent, ResolvedReference } from "../resource";
import { disposeResources } from "./helpers";
import type { WorkState } from "./state";

interface TrackedResources {
  main?: ResolvedContent | ResolvedReference;
  resources?: Map<string, ResolvedContent>;
}

export const useTrackedResources = (workState: WorkState) => {
  const trackedRef = useRef<TrackedResources | null>(null);

  const disposeTracked = useCallback(() => {
    trackedRef.current?.main?.dispose();
    disposeResources(trackedRef.current?.resources);
    trackedRef.current = null;
  }, []);

  useEffect(() => {
    if ("main" in workState) {
      trackedRef.current = {
        main: workState.main,
        resources: workState.resources,
      };
    }
  }, [workState]);

  useEffect(() => disposeTracked, [disposeTracked]);

  return disposeTracked;
};
