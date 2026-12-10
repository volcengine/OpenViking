/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Object3D } from "three";
import type {
  Supported3DFileFormat,
  ThreeDFileSource,
  ThreeDGeometryOptions,
  ThreeDLoaderExtension,
  ThreeDResourcePolicy,
} from "./types";
import type { ModelLoadPhase } from "./model-loading";
import { get3DFileFormat } from "./model-resources";
export { get3DFileFormat, resolveLocalResourceUrl } from "./model-resources";
export {
  smoothGeometryNormals,
  prepareModel,
  getModelStats,
  disposeModel,
} from "./model-geometry";
export interface Loaded3DModel {
  object: Object3D;
  animations: Object3D["animations"];
  format: Supported3DFileFormat;
  revoke: () => void;
  prepared?: boolean;
}

export const load3DModel = async (options: {
  source: ThreeDFileSource;
  maxFileBytes?: number | false;
  format?: Supported3DFileFormat;
  resources?: readonly File[];
  resourcePolicy?: ThreeDResourcePolicy;
  onProgress?: (progress: number) => void;
  extendLoader?: ThreeDLoaderExtension;
  onWarning?: (warning: Error) => void;
  signal?: AbortSignal;
  geometry?: ThreeDGeometryOptions;
  workerLoaderUrl?: string;
  onPhase?: (phase: ModelLoadPhase) => void;
}): Promise<Loaded3DModel> => {
  const format = get3DFileFormat(options.source, options.format);
  if (format === "step") {
    const { loadStepModel } = await import("./step-loader");
    const object = await loadStepModel(
      options.source,
      options.signal,
      options.onPhase,
      options.onProgress,
      options.maxFileBytes,
    );
    return { object, animations: [], format, revoke: () => {} };
  }
  const { loadMeshModelInWorker } = await import("./model-worker-client");
  return loadMeshModelInWorker({ ...options, format });
};
