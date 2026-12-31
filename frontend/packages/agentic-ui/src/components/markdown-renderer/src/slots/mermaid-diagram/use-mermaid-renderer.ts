/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useReducer, useRef } from "react";

import type {
  MDRendererMermaidStreamStatus,
  MDRendererMermaidThemeConfig,
  OnMermaidRenderErrorCallback,
} from "../../types";
import {
  enqueueMermaidRender,
  type MermaidQueueResult,
  type MermaidRenderResult,
} from "./render-queue";
import {
  classifyMermaidSourceUpdate,
  createMermaidConfigKey,
  isMermaidPrefixCompatible,
  normalizeMermaidComparableCode,
  type MermaidSourceIdentity,
} from "./source-identity";

interface MermaidInputSnapshot extends MermaidSourceIdentity {
  generation: number;
  revision: number;
}

export interface MermaidDiagramState {
  result?: MermaidRenderResult;
  error?: unknown;
  pending: boolean;
  lastValidRevision: number;
}

type MermaidStateAction =
  | { type: "reset"; pending: boolean }
  | { type: "pending" }
  | { type: "paused" }
  | {
      type: "commit";
      result: MermaidRenderResult;
      revision: number;
      pending: boolean;
      compatible: boolean;
    }
  | { type: "error"; error: unknown };

const reducer = (
  state: MermaidDiagramState,
  action: MermaidStateAction,
): MermaidDiagramState => {
  switch (action.type) {
    case "reset":
      return {
        pending: action.pending,
        lastValidRevision: 0,
      };
    case "pending":
      return {
        ...state,
        error: undefined,
        pending: true,
      };
    case "paused":
      return {
        ...state,
        pending: false,
      };
    case "commit":
      if (action.compatible && action.revision <= state.lastValidRevision) {
        return state;
      }
      return {
        result: action.result,
        pending: action.pending,
        lastValidRevision: action.revision,
      };
    case "error":
      return {
        error: action.error,
        pending: false,
        lastValidRevision: 0,
      };
    default:
      return state;
  }
};

const DEFAULT_THROTTLE_MS = 100;

interface UseMermaidRendererOptions {
  code: string;
  config: MDRendererMermaidThemeConfig;
  enabled: boolean;
  instanceId: number;
  onIdentityReset: () => void;
  onRenderError?: OnMermaidRenderErrorCallback;
  streamStatus: MDRendererMermaidStreamStatus;
  throttleMs?: number;
}

const isHardIdentityChange = (
  update: ReturnType<typeof classifyMermaidSourceUpdate>,
): boolean => update === "replace" || update === "config-change";

export const useMermaidRenderer = ({
  code,
  config,
  enabled,
  instanceId,
  onIdentityReset,
  onRenderError,
  streamStatus,
  throttleMs = DEFAULT_THROTTLE_MS,
}: UseMermaidRendererOptions): MermaidDiagramState => {
  const [state, dispatch] = useReducer(reducer, {
    pending: enabled,
    lastValidRevision: 0,
  });
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const nextRevisionRef = useRef(0);
  const nextAttemptRef = useRef(0);
  const latestInputRef = useRef<MermaidInputSnapshot | undefined>(undefined);
  const previousIdentityRef = useRef<MermaidSourceIdentity | undefined>(
    undefined,
  );
  const enabledRef = useRef(enabled);
  const lastRenderStartedAtRef = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);
  const callbackRef = useRef(onRenderError);
  const resetRef = useRef(onIdentityReset);
  callbackRef.current = onRenderError;
  resetRef.current = onIdentityReset;

  const configKey = createMermaidConfigKey(config);
  const normalizedThrottleMs = Math.max(0, throttleMs);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      nextRevisionRef.current += 1;
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const nextIdentity: MermaidSourceIdentity = {
      code,
      comparableCode: normalizeMermaidComparableCode(code),
      configKey,
      streamStatus,
    };
    const update = classifyMermaidSourceUpdate(
      previousIdentityRef.current,
      nextIdentity,
    );
    const enabledChanged = enabledRef.current !== enabled;

    if (isHardIdentityChange(update) || enabledChanged) {
      generationRef.current += 1;
    }

    const input: MermaidInputSnapshot = {
      ...nextIdentity,
      generation: generationRef.current,
      revision: ++nextRevisionRef.current,
    };

    // Publish the new revision before scheduling. Any older Promise resolving
    // during the throttle window now sees the latest source immediately.
    latestInputRef.current = input;
    previousIdentityRef.current = nextIdentity;
    enabledRef.current = enabled;

    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }

    if (isHardIdentityChange(update)) {
      dispatch({ type: "reset", pending: enabled });
      resetRef.current();
    } else if (enabledChanged && enabled) {
      dispatch({ type: "pending" });
    }

    if (!enabled) {
      dispatch({ type: "paused" });
      return;
    }

    dispatch({ type: "pending" });

    const commitOutcome = (
      task: MermaidInputSnapshot,
      outcome: MermaidQueueResult,
    ) => {
      const latest = latestInputRef.current;
      if (
        !mountedRef.current ||
        !enabledRef.current ||
        !latest ||
        task.generation !== latest.generation ||
        task.configKey !== latest.configKey ||
        outcome.status === "stale"
      ) {
        return;
      }

      const exact = task.revision === latest.revision;
      const compatible =
        !exact &&
        latest.streamStatus === "loading" &&
        task.revision < latest.revision &&
        isMermaidPrefixCompatible(task.code, latest.code);

      if (!exact && !compatible) {
        return;
      }

      if (outcome.status === "rendered") {
        dispatch({
          type: "commit",
          result: outcome.result,
          revision: task.revision,
          pending: compatible || latest.streamStatus === "loading",
          compatible,
        });
        return;
      }

      if (exact && latest.streamStatus === "done") {
        const error = new Error("Invalid Mermaid syntax");
        dispatch({ type: "error", error });
        callbackRef.current?.(error, task.code);
      }
    };

    const commitFailure = (task: MermaidInputSnapshot, error: unknown) => {
      const latest = latestInputRef.current;
      if (
        !mountedRef.current ||
        !enabledRef.current ||
        !latest ||
        task.generation !== latest.generation ||
        task.configKey !== latest.configKey ||
        task.revision !== latest.revision
      ) {
        return;
      }

      if (latest.streamStatus === "done") {
        dispatch({ type: "error", error });
        callbackRef.current?.(error, task.code);
      }
    };

    const runLatest = () => {
      timerRef.current = undefined;
      const task = latestInputRef.current;
      if (!task || !mountedRef.current || !enabledRef.current) {
        return;
      }

      lastRenderStartedAtRef.current = Date.now();
      const attempt = ++nextAttemptRef.current;
      const isGenerationCurrent = () => {
        const latest = latestInputRef.current;
        return Boolean(
          mountedRef.current &&
            enabledRef.current &&
            latest &&
            latest.generation === task.generation &&
            latest.configKey === task.configKey,
        );
      };

      void enqueueMermaidRender({
        id: `agentic-markdown-mermaid-${instanceId}-${attempt}`,
        code: task.code,
        config,
        shouldStart: () => {
          const latest = latestInputRef.current;
          return Boolean(
            isGenerationCurrent() &&
              latest &&
              latest.revision === task.revision,
          );
        },
        isGenerationCurrent,
      })
        .then((outcome) => commitOutcome(task, outcome))
        .catch((error: unknown) => commitFailure(task, error));
    };

    const elapsed = Date.now() - lastRenderStartedAtRef.current;
    const delay =
      streamStatus === "done" ? 0 : Math.max(0, normalizedThrottleMs - elapsed);

    if (delay === 0) {
      runLatest();
    } else {
      timerRef.current = window.setTimeout(runLatest, delay);
    }

    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };
  }, [
    code,
    config,
    configKey,
    enabled,
    instanceId,
    normalizedThrottleMs,
    streamStatus,
  ]);

  return state;
};
