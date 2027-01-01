/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { MTLLoader } from "three/examples/jsm/loaders/MTLLoader.js";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import {
  createSourceContext,
  get3DFileFormat,
  loadWithProgress,
} from "./model-resources";
import type { ModelLoadPhase } from "./model-loading";
import type { Loaded3DModel } from "./model-loader";
import type {
  ThreeDFileSource,
  Supported3DFileFormat,
  ThreeDResourcePolicy,
  ThreeDLoaderExtension,
} from "./types";
import type { LoadingManager } from "three";
import {
  validateFBXBuffer,
  validateGLTFMetadata,
  validateOBJText,
} from "./model-preflight";

class BudgetOBJLoader extends OBJLoader {
  override parse(text: string) {
    validateOBJText(text);
    return super.parse(text);
  }
}
class BudgetFBXLoader extends FBXLoader {
  override parse(buffer: ArrayBuffer, path: string) {
    validateFBXBuffer(buffer);
    return super.parse(buffer, path);
  }
}
export const parseMeshModel = async (options: {
  source: ThreeDFileSource;
  onMainUrl?: (url: string) => void;
  format: Supported3DFileFormat;
  resources?: readonly File[];
  resourcePolicy?: ThreeDResourcePolicy;
  extendLoader?: ThreeDLoaderExtension;
  onProgress?: (progress: number) => void;
  onPhase?: (phase: ModelLoadPhase) => void;
  onWarning?: (error: Error) => void;
  configureManager?: (manager: LoadingManager) => void;
}): Promise<Loaded3DModel> => {
  const format = get3DFileFormat(options.source, options.format);
  if (format === "step") throw new Error("STEP requires its dedicated worker.");
  const context = createSourceContext(
    options.source,
    options.resources ?? [],
    options.resourcePolicy ?? "allow-external",
  );

  options.configureManager?.(context.manager);
  options.onMainUrl?.(context.url);
  try {
    if (format === "gltf" || format === "glb") {
      const loader = new GLTFLoader(context.manager);
      loader.register((parser) => {
        validateGLTFMetadata(parser.json as unknown);
        return { name: "ARK_model_budget" };
      });
      options.extendLoader?.(loader);
      const result = await loadWithProgress(
        loader,
        context.url,
        options.onProgress,
        options.onPhase,
      );
      return {
        object: result.scene,
        animations: result.animations,
        format,
        revoke: context.revoke,
      };
    }

    if (format === "obj") {
      const loader = new BudgetOBJLoader(context.manager);
      options.extendLoader?.(loader);
      const mtlUrl = context.findResource("mtl");
      if (mtlUrl) {
        try {
          const materials = await new MTLLoader(context.manager).loadAsync(
            mtlUrl,
          );
          materials.preload();
          loader.setMaterials(materials);
        } catch (cause) {
          // Seed3D falls back to the OBJ loader's default material when MTL parsing fails.
          options.onWarning?.(
            cause instanceof Error ? cause : new Error(String(cause)),
          );
        }
      }
      const object = await loadWithProgress(
        loader,
        context.url,
        options.onProgress,
        options.onPhase,
      );
      return {
        object,
        animations: object.animations,
        format,
        revoke: context.revoke,
      };
    }
    const loader = new BudgetFBXLoader(context.manager);
    options.extendLoader?.(loader);
    const object = await loadWithProgress(
      loader,
      context.url,
      options.onProgress,
      options.onPhase,
    );
    return {
      object,
      animations: object.animations,
      format,
      revoke: context.revoke,
    };
  } catch (error) {
    context.revoke();
    throw error;
  }
};
