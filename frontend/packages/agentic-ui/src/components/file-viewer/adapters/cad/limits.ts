/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CadLimits } from "./types";
export const CAD_MAX_BATCHES = 4096;
export const CAD_WORKER_BOOT_TIMEOUT_MS = 10_000;
export const CAD_HARD_LIMITS: Readonly<CadLimits> = {
  maxDecodedObjects: 200_000,
  maxExpandedEntities: 1_000_000,
  maxBlockDepth: 32,
  maxVertices: 2_000_000,
  maxGeometryBytes: 64 * 1024 * 1024,
  parseTimeoutMs: 30_000,
};
