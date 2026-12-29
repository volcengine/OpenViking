/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CSSProperties, ReactNode } from "react";
import type { Object3D } from "three";
import type { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import type { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";

export const SUPPORTED_3D_FILE_FORMATS = [
  "gltf",
  "glb",
  "obj",
  "fbx",
  "step",
] as const;

export type Supported3DFileFormat = (typeof SUPPORTED_3D_FILE_FORMATS)[number];
export type ThreeDFileSource = string | Blob;
export type ThreeDResourcePolicy = "allow-external" | "provided-only";

/** Seed3D-compatible model descriptor. PBR assets take precedence when present. */
export interface ThreeDViewerModel {
  meshUrl?: string;
  pbrMeshUrl?: string;
  modelType?: Supported3DFileFormat;
}

export type ThreeDShaderMode =
  | "none"
  | "solid"
  | "wireframe"
  | "white"
  | "textured"
  | "matcap"
  | "normal";

export type ThreeDLightingPreset =
  | "blender"
  | "default"
  | "outdoor_natural"
  | "outdoor_sunset"
  | "indoor"
  | "studio";

export interface ThreeDMaterialOptions {
  envMapIntensity?: number;
  /** Convert FBX Phong materials using Blender's shininess-to-roughness approximation. */
  upgradePhongToPhysical?: boolean;
  whiteColor?: string;
  whiteMetalness?: number;
  whiteRoughness?: number;
  wireframeColor?: string;
  /** Apply a shared physical-material override while preserving source textures. */
  override?: {
    enabled?: boolean;
    color?: string;
    metalness?: number;
    roughness?: number;
    clearcoat?: number;
    clearcoatRoughness?: number;
    transmission?: number;
    opacity?: number;
  };
}

export interface ThreeDEnvironmentOptions {
  /** HDR URL. Pass null to disable image-based lighting. */
  url?: string | null;
  /** Defaults to 0.18 in white mode and 1 otherwise. */
  intensity?: number;
  rotationY?: number;
  /** Show the HDRI itself as the scene background. Defaults to false. */
  background?: boolean;
  backgroundIntensity?: number;
  backgroundBlurriness?: number;
}

export interface ThreeDCameraOptions {
  /**
   * Vertical field of view in degrees. When omitted, focalLength and
   * sensorWidth are used so the framing remains physically consistent.
   */
  fov?: number;
  /** Physical focal length in millimeters. Defaults to Blender's 50 mm. */
  focalLength?: number;
  /** Camera sensor width in millimeters. Defaults to Blender's 36 mm. */
  sensorWidth?: number;
  near?: number;
  far?: number;
  position?: readonly [number, number, number];
  fillRatio?: number;
  verticalAnchorRatio?: number;
  autoFit?: boolean;
}

export interface ThreeDControlsOptions {
  enableDamping?: boolean;
  dampingFactor?: number;
  enablePan?: boolean;
  enableRotate?: boolean;
  enableZoom?: boolean;
  minDistance?: number;
  maxDistance?: number;
  minPolarAngle?: number;
  maxPolarAngle?: number;
}

export interface ThreeDGeometryOptions {
  /**
   * Rebuild vertex normals with angle weighting to reduce visible triangle
   * patterns on generated meshes. Defaults to false for STEP (preserving CAD
   * normals) and true for other formats.
   */
  smoothNormals?: boolean;
  /**
   * Maximum angle in degrees across which duplicated seam vertices are
   * smoothed. Defaults to 60 so intentional hard edges stay sharp.
   */
  normalCreaseAngle?: number;
  /** Number of neighboring-normal smoothing passes. Defaults to 2. */
  normalSmoothingIterations?: number;
  /** Blend strength per smoothing pass, from 0 to 1. Defaults to 0.6. */
  normalSmoothingStrength?: number;
}

export interface ThreeDRendererOptions {
  /** Defaults to true. */
  antialias?: boolean;
  alpha?: boolean;
  dpr?: number | readonly [number, number];
  /** Defaults to 0.52 in white mode and the active lighting preset otherwise. */
  exposure?: number;
  /** Color transform applied after lighting. Defaults to Blender-like AgX. */
  toneMapping?: ThreeDToneMapping;
  /** Defaults to false to avoid self-shadow artifacts on generated meshes. */
  shadows?: boolean;
  preserveDrawingBuffer?: boolean;
}

export type ThreeDToneMapping =
  | "none"
  | "linear"
  | "reinhard"
  | "cineon"
  | "aces"
  | "agx"
  | "neutral";

export interface ThreeDModelStats {
  triangles: number;
  vertices: number;
}

export interface ThreeDFileViewerLoadResult {
  format: Supported3DFileFormat;
  object: Object3D;
  stats: ThreeDModelStats;
}

export type SupportedThreeDLoader = GLTFLoader | OBJLoader | FBXLoader;
export type ThreeDLoaderExtension = (loader: SupportedThreeDLoader) => void;

export interface ThreeDFileViewerRef {
  resetCamera: () => void;
  getObject: () => Object3D | null;
}

export interface ThreeDFileViewerProps {
  /** 完整模型文件的读取上限，默认 80 MiB；false 关闭体积检查。 */
  maxFileBytes?: number | false;
  /** URL, File, or Blob containing a GLTF, GLB, OBJ, FBX, or STEP/STP model. */
  source?: ThreeDFileSource;
  /** Seed3D-compatible alternative to source. pbrMeshUrl wins over meshUrl. */
  model?: ThreeDViewerModel;
  /** Required for a plain Blob or URL without a recognizable extension. */
  format?: Supported3DFileFormat;
  /** Companion files used by GLTF or OBJ, such as .bin, .mtl, and textures. */
  resources?: readonly File[];
  /** Controls whether unresolved companion resource URLs may fall through to the network. */
  resourcePolicy?: ThreeDResourcePolicy;
  /** Pauses rendering work while keeping the loaded model and WebGL context alive. */
  active?: boolean;
  className?: string;
  style?: CSSProperties;
  ariaLabel?: string;
  /** CSS background for the viewer wrapper. Defaults to Seed3D's radial gradient. */
  background?: string;
  transparent?: boolean;
  shaderMode?: ThreeDShaderMode;
  /** Defaults to studio in white mode and Blender otherwise. */
  lightingPreset?: ThreeDLightingPreset;
  /** Defaults to 0.4 in white mode and 1 otherwise. */
  brightness?: number;
  material?: ThreeDMaterialOptions;
  geometry?: ThreeDGeometryOptions;
  environment?: ThreeDEnvironmentOptions;
  camera?: ThreeDCameraOptions;
  controls?: ThreeDControlsOptions;
  renderer?: ThreeDRendererOptions;
  autoRotate?: boolean;
  /** Called by the toolbar; autoRotate is controlled when provided. */
  onAutoRotateChange?: (autoRotate: boolean) => void;
  autoRotateSpeed?: number;
  /** Show the shared 3D view tools. Defaults to false; FileViewer enables them. */
  showToolbar?: boolean;
  /** Language of the 3D toolbar. Defaults to zh-CN. */
  locale?: "zh-CN" | "en-US";
  /** Legacy shortcuts. Prefer controls.enablePan / controls.enableZoom. */
  enablePan?: boolean;
  enableZoom?: boolean;
  autoPlayAnimations?: boolean;
  showInteractionHint?: boolean;
  showModelStats?: boolean;
  /** Seed3D compatibility alias for the built-in parameter panel. */
  showLevaPanel?: boolean;
  levaCollapsed?: boolean;
  /** @deprecated Callbacks cannot cross Worker boundaries. Migrate to workerLoaderUrl. */
  extendLoader?: ThreeDLoaderExtension;
  /** ESM module URL whose default export configures the loader inside the parsing Worker. */
  workerLoaderUrl?: string;
  /** Estimated overall loading progress; reaches 100 after the first frame is submitted. */
  onProgress?: (progress: number) => void;
  onLoad?: (result: ThreeDFileViewerLoadResult) => void;
  /** Seed3D compatibility callback. Receives null while a new model loads. */
  onModelStats?: (stats: ThreeDModelStats | null) => void;
  onError?: (error: Error) => void;
  onEnvironmentError?: (error: Error) => void;
  loadingFallback?: (progress: number) => ReactNode;
  errorFallback?: (error: Error) => ReactNode;
}
