/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ThreeDLightingPreset } from "./types";

export type ThreeDLightKind = "directional" | "point" | "spot";

export interface ThreeDLightConfig {
  intensity: number;
  color: number;
  position?: readonly [number, number, number];
  kind?: ThreeDLightKind;
  power?: number;
  distance?: number;
  decay?: number;
  angle?: number;
  penumbra?: number;
  shadowRadius?: number;
}

export interface ThreeDLightingConfig {
  exposure: number;
  ambient: ThreeDLightConfig;
  sun: ThreeDLightConfig;
  rim: ThreeDLightConfig;
  fill: ThreeDLightConfig;
  graze: ThreeDLightConfig;
}

/** Previous Seed3D bridge environment, retained for consumers that need it. */
export const SEED3D_BRIDGE_HDR_URL =
  "https://lf-data-3d.bytetos.com/obj/gen3d-data-public/HDR_for_PBR_task/bridge.hdr";

export const SEED3D_VIEWER_BACKGROUND =
  "radial-gradient(60.68% 60.68% at 50% 50%, color-mix(in srgb, var(--color-text-1) 6%, var(--color-bg-1)) 0%, color-mix(in srgb, var(--color-text-1) 3%, var(--color-bg-1)) 40%, var(--color-bg-1) 100%)";

/**
 * Blender 5.1 factory-startup Material Preview environment.
 * Source: Poly Haven "Ninomaru Teien" (CC0), bundled by Blender as forest.exr.
 */
export const BLENDER_MATERIAL_PREVIEW_HDR_URL =
  "https://lf3-static.bytednsdoc.com/obj/eden-cn/LM-STH-hahK/ljhwZthlaukjlkulzlp/ark/exp-presets/seed3d/blender-forest.exr";

export const SEED3D_DEFAULT_HDR_URL = BLENDER_MATERIAL_PREVIEW_HDR_URL;

/**
 * Blender uses Z-up. These values convert the factory-startup camera and point
 * light to Three.js Y-up with (x, y, z) -> (x, z, -y).
 */
export const BLENDER_DEFAULT_CAMERA_POSITION = [
  7.3588915, 4.9583092, 6.9257908,
] as const;
export const BLENDER_DEFAULT_CAMERA_FOCAL_LENGTH = 50;
export const BLENDER_DEFAULT_CAMERA_SENSOR_WIDTH = 36;
export const BLENDER_DEFAULT_POINT_LIGHT_POSITION = [
  4.0762453, 5.903862, -1.0054539,
] as const;

const BLENDER_LIGHTING_PRESET: ThreeDLightingConfig = {
  exposure: 1,
  // forest.exr supplies the soft fill and reflections; this safety fill also
  // keeps non-PBR/failed-environment assets readable.
  ambient: { intensity: 0.04, color: 0xffffff },
  // Blender factory startup: POINT, 1000 W, white, radius 0.1.
  sun: {
    kind: "point",
    intensity: 0,
    power: 1000,
    color: 0xffffff,
    position: BLENDER_DEFAULT_POINT_LIGHT_POSITION,
    distance: 0,
    decay: 2,
    shadowRadius: 0.1,
  },
  rim: { intensity: 0, color: 0x000000, position: [0, 0, 0] },
  fill: { intensity: 0, color: 0x000000, position: [0, 0, 0] },
  graze: { intensity: 0, color: 0x000000, position: [0, 0, 0] },
};

export const SEED3D_LIGHTING_PRESETS: Record<
  ThreeDLightingPreset,
  ThreeDLightingConfig
> = {
  blender: BLENDER_LIGHTING_PRESET,
  // Backwards-compatible alias: Blender lighting is now the default.
  default: BLENDER_LIGHTING_PRESET,
  outdoor_natural: {
    exposure: 0.95,
    ambient: { intensity: 0.25, color: 0xf2f7ff },
    sun: { intensity: 1.4, color: 0xffffff, position: [8, 12, 6] },
    rim: { intensity: 2, color: 0xffffff, position: [-2, 6, -9] },
    fill: { intensity: 0, color: 0x000000, position: [0, 0, 0] },
    graze: { intensity: 0, color: 0x000000, position: [0, 0, 0] },
  },
  outdoor_sunset: {
    exposure: 1.1,
    ambient: { intensity: 0.18, color: 0x9fb8ff },
    sun: { intensity: 1.6, color: 0xffc58a, position: [12, 3, 8] },
    rim: { intensity: 6, color: 0xffd8b0, position: [-8, 2.5, -6] },
    fill: { intensity: 0, color: 0x000000, position: [0, 0, 0] },
    graze: { intensity: 0, color: 0x000000, position: [0, 0, 0] },
  },
  indoor: {
    exposure: 1.05,
    ambient: { intensity: 0.55, color: 0xfff2dd },
    sun: { intensity: 0.15, color: 0xffffff, position: [0, 10, 0] },
    rim: { intensity: 3, color: 0xffe1bb, position: [3.5, 3.2, -3.5] },
    fill: { intensity: 5, color: 0xffe7c7, position: [-4.5, 2.8, 2.5] },
    graze: { intensity: 1.8, color: 0xfff0d8, position: [5.5, 1.8, 4] },
  },
  studio: {
    exposure: 1.25,
    ambient: { intensity: 0.16, color: 0xffffff },
    sun: { intensity: 1.1, color: 0xffffff, position: [-4, 7, 4] },
    rim: { intensity: 14, color: 0xffffff, position: [0, 6, -9] },
    fill: { intensity: 6, color: 0xcfe5ff, position: [6, 3.5, 5] },
    graze: { intensity: 4.5, color: 0xffffff, position: [-7, 2, -2] },
  },
};

export const buildSeed3DLighting = (
  preset: ThreeDLightingPreset,
  brightness = 1,
): ThreeDLightingConfig => {
  const value = SEED3D_LIGHTING_PRESETS[preset];
  const scale = (light: ThreeDLightConfig): ThreeDLightConfig => ({
    ...light,
    intensity: light.intensity * brightness,
    power: light.power == null ? undefined : light.power * brightness,
  });
  return {
    exposure: value.exposure,
    ambient: scale(value.ambient),
    sun: scale(value.sun),
    rim: scale(value.rim),
    fill: scale(value.fill),
    graze: scale(value.graze),
  };
};
