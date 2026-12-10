/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { AdapterFileSizeOptions } from "../../core/gate";

/** CAD-private worker payload. Colors are unmodified sRGB values in [0, 1]. */
export type CadPoint = readonly [number, number, number];
export interface CadBounds {
  min: CadPoint;
  max: CadPoint;
}
export interface CadLayer {
  id: string;
  name: string;
  visible: boolean;
}
export interface CadPrimitiveBatch {
  kind: "lines" | "triangles" | "mixed";
  /** Non-indexed xyz triples, consecutive pairs for lines / triples for triangles. */
  positions: Float32Array;
  /** sRGB rgb triples, one per vertex. */
  colors: Float32Array;
  /** ACI 7 follows the drawing background; true-color white remains unchanged. */
  adaptiveColors?: Uint8Array;
  /** Packed primitive boundaries: 0 is a line pair, 1 a triangle triple. */
  primitiveKinds?: Uint8Array;
  /** One index into PreparedCadGeometry.layers per primitive. */
  layerIndices?: Uint16Array;
  /** Original global primitive/text order; packing never changes drawing order. */
  drawOrders?: Uint32Array;
  layerId: string;
  drawOrder: number;
}
export interface CadText {
  value: string;
  position: CadPoint;
  /** WCS x/y baseline vector. Length includes width scale. */
  direction: CadPoint;
  normal: CadPoint;
  /** Normalized WCS vertical basis, preserving shear introduced by nested block transforms. */
  vertical?: CadPoint;
  height: number;
  color: CadPoint;
  adaptiveColor?: boolean;
  layerId: string;
  drawOrder: number;
  horizontalAlignment: "left" | "center" | "right";
}
export interface CadDiagnostic {
  code: string;
  message: string;
  count: number;
}
export interface CadDiagnostics {
  notices: readonly CadDiagnostic[];
  entityCount: number;
  renderedEntityCount: number;
  skippedEntityCount: number;
  has3d: boolean;
  partial: boolean;
}
export interface CadThumbnail {
  /** Bounded RGBA8 pixels decoded in Worker; no object URL ownership. */
  kind: "rgba";
  pixels: Uint8Array;
  width: number;
  height: number;
}
export interface PreparedCadGeometry {
  kind: "geometry";
  batches: readonly CadPrimitiveBatch[];
  texts: readonly CadText[];
  layers: readonly CadLayer[];
  bounds: CadBounds;
  /** Optional camera framing suggestion; never excludes drawing content. */
  focusBounds?: CadBounds;
  diagnostics: CadDiagnostics;
  thumbnail?: CadThumbnail;
}
export interface PreparedCadThumbnail {
  kind: "thumbnail";
  thumbnail: CadThumbnail;
  diagnostics: CadDiagnostics;
  fallbackDescription: string;
}
export type PreparedCadDocument = PreparedCadGeometry | PreparedCadThumbnail;
export interface CadLimits {
  maxDecodedObjects: number;
  maxExpandedEntities: number;
  maxBlockDepth: number;
  maxVertices: number;
  maxGeometryBytes: number;
  parseTimeoutMs: number;
}
export interface CadAdapterOptions {
  defaultViewMode?: "2d" | "3d";
  fileSize?: AdapterFileSizeOptions<"dwg">;
  onDiagnostics?: (diagnostics: CadDiagnostics) => void;
}
export const CAD_PROTOCOL_VERSION = 4;
export interface CadWorkerRequest {
  version: 4;
  taskId: number;
  bytes: ArrayBuffer;
  maxFileBytes: number | false;
  limits: CadLimits;
}
export type CadWorkerMessage =
  | { version: 4; type: "ready" }
  | { version: 4; taskId: number; type: "thumbnail"; thumbnail: CadThumbnail }
  | {
      version: 4;
      taskId: number;
      type: "progress";
      phase: "parse" | "compile";
      value?: number;
    }
  | {
      version: 4;
      taskId: number;
      type: "result";
      prepared: PreparedCadDocument;
    }
  | {
      version: 4;
      taskId: number;
      type: "failure";
      reason:
        | "oversized"
        | "corrupt-or-unsupported-cad"
        | "cad-security-limit"
        | "cad-no-drawable-content"
        | "unexpected";
      description: string;
    };
