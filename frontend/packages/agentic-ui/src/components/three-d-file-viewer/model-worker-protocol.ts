/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ModelLoadPhase } from "./model-loading";
import type { ModelPacket } from "./model-transfer";
import type {
  Supported3DFileFormat,
  ThreeDFileSource,
  ThreeDGeometryOptions,
  ThreeDResourcePolicy,
} from "./types";

export interface ModelWorkerRequest {
  source: ThreeDFileSource;
  maxFileBytes?: number | false;
  format: Exclude<Supported3DFileFormat, "step">;
  resources: readonly File[];
  resourcePolicy: ThreeDResourcePolicy;
  geometry: ThreeDGeometryOptions;
  workerLoaderUrl?: string;
}
export type ModelWorkerResponse =
  | { type: "progress"; progress: number }
  | { type: "phase"; phase: ModelLoadPhase }
  | { type: "warning"; message: string }
  | { type: "loaded"; packet: ModelPacket }
  | {
      type: "error";
      message: string;
      downloadReason?: "3d-security-limit" | "3d-worker-unavailable";
    };
