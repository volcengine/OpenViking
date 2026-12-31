/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Object3D, Scene } from "three";

export type CadDrawPhase = 0 | 1 | 2;
export interface CadSceneDrawControl {
  isThreeDimensional: () => boolean;
  setPhase: (phase: CadDrawPhase) => void;
}
const controls = new WeakMap<Scene, CadSceneDrawControl>();
const masks = new WeakMap<Object3D, number>();
export function registerCadDrawControl(
  scene: Scene,
  control: CadSceneDrawControl,
) {
  controls.set(scene, control);
  return () => {
    if (controls.get(scene) === control) controls.delete(scene);
  };
}
export const getCadDrawControl = (scene: Scene) => controls.get(scene);
export function setCadObjectContent(object: Object3D, mask: number) {
  masks.set(object, mask);
}
export function cadObjectInPhase(object: Object3D, phase: CadDrawPhase) {
  return phase === 0 || ((masks.get(object) ?? 1) & phase) !== 0;
}
