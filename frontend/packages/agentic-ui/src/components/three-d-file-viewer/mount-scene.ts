/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
'use client';

import {
  ACESFilmicToneMapping,
  AgXToneMapping,
  AnimationMixer,
  CineonToneMapping,
  Clock,
  Group,
  LinearToneMapping,
  NeutralToneMapping,
  NoToneMapping,
  PerspectiveCamera,
  ReinhardToneMapping,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
  type Object3D,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import { createModelHelpers } from './model-helpers';

import { BLENDER_DEFAULT_CAMERA_POSITION } from './config';
import { disposeModel } from './model-geometry';
import type { Loaded3DModel } from './model-loader';
import {
  applyPerspectiveCameraOptions,
  fitModelToCamera,
  type ThreeDMaterialController,
} from './model-presentation';
import type { ThreeDToneMapping } from './types';

import type { RefObject, Dispatch, SetStateAction } from 'react';
import type { ThreeDCameraOptions, ThreeDRendererOptions } from './types';

const TONE_MAPPING_VALUES = {
  none: NoToneMapping,
  linear: LinearToneMapping,
  reinhard: ReinhardToneMapping,
  cineon: CineonToneMapping,
  aces: ACESFilmicToneMapping,
  agx: AgXToneMapping,
  neutral: NeutralToneMapping,
} as const;

export const resolveToneMapping = (value?: ThreeDToneMapping) => TONE_MAPPING_VALUES[value ?? 'agx'];

export interface ViewerRuntime {
  ready: boolean;
  scene: Scene;
  camera: PerspectiveCamera;
  renderer: WebGLRenderer;
  controls: OrbitControls;
  lights: Group;
  helpers: ReturnType<typeof createModelHelpers>;
  object: Object3D | null;
  loaded: Loaded3DModel | null;
  materials: ThreeDMaterialController | null;
  mixer: AnimationMixer | null;
  fit: () => void;
  setActive: (active: boolean) => void;
}

export const releaseLoadedModel = (runtime: ViewerRuntime) => {
  runtime.ready = false;
  runtime.mixer?.stopAllAction();
  runtime.mixer = null;
  runtime.materials?.dispose();
  runtime.materials = null;
  runtime.helpers.update(null, false, false);
  if (runtime.loaded) {
    runtime.scene.remove(runtime.loaded.object);
    disposeModel(runtime.loaded.object);
    runtime.loaded.revoke();
  }
  runtime.loaded = null;
  runtime.object = null;
};

export function mountScene({
  mount,
  camera,
  rendererOptions,
  effectiveShadows,
  cameraOptionsRef,
  helperOptionsRef,
  behaviorRef,
  runtimeRef,
  setRuntimeVersion,
}: {
  mount: HTMLDivElement | null;
  camera: ThreeDCameraOptions;
  rendererOptions: ThreeDRendererOptions;
  effectiveShadows: boolean;
  cameraOptionsRef: RefObject<ThreeDCameraOptions>;
  helperOptionsRef: RefObject<{ grid: boolean; axes: boolean }>;
  behaviorRef: RefObject<{
    active: boolean;
    autoRotate: boolean;
    autoRotateSpeed: number;
    autoPlayAnimations: boolean;
  }>;
  runtimeRef: RefObject<ViewerRuntime | null>;
  setRuntimeVersion: Dispatch<SetStateAction<number>>;
}) {
  if (!mount) return;
  let disposed = false;
  let animationFrame = 0;
  let rendering = false;
  const scene = new Scene();
  const position = camera.position ?? BLENDER_DEFAULT_CAMERA_POSITION;
  const perspective = new PerspectiveCamera(camera.fov ?? 50, 1, camera.near ?? 0.01, camera.far ?? 10_000);
  applyPerspectiveCameraOptions(perspective, camera);
  perspective.position.set(...position);
  const renderer = new WebGLRenderer({
    antialias: rendererOptions.antialias ?? true,
    alpha: rendererOptions.alpha ?? true,
    preserveDrawingBuffer: rendererOptions.preserveDrawingBuffer ?? true,
  });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = resolveToneMapping(rendererOptions.toneMapping);
  renderer.shadowMap.enabled = effectiveShadows;
  const configuredDpr = rendererOptions.dpr ?? [1, 2];
  const maxDpr = typeof configuredDpr === 'number' ? configuredDpr : configuredDpr[1];
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
  renderer.domElement.tabIndex = 0;
  mount.appendChild(renderer.domElement);
  try {
    const orbit = new OrbitControls(perspective, renderer.domElement);
    const lights = new Group();
    scene.add(lights);
    const helpers = createModelHelpers();
    scene.add(helpers.group);
    const runtime: ViewerRuntime = {
      ready: false,
      scene,
      camera: perspective,
      renderer,
      controls: orbit,
      lights,
      helpers,
      object: null,
      loaded: null,
      materials: null,
      mixer: null,
      fit: () => {
        if (runtime.object) {
          fitModelToCamera(runtime.object, perspective, cameraOptionsRef.current);
          runtime.helpers.update(runtime.object, helperOptionsRef.current.grid, helperOptionsRef.current.axes);
        }
      },
      setActive: (nextActive) => {
        if (nextActive) {
          startRender();
        } else {
          rendering = false;
          cancelAnimationFrame(animationFrame);
          animationFrame = 0;
        }
      },
    };
    runtimeRef.current = runtime;
    const resize = () => {
      const width = Math.max(1, mount.clientWidth);
      const height = Math.max(1, mount.clientHeight);
      renderer.setSize(width, height, false);
      perspective.aspect = width / height;
      applyPerspectiveCameraOptions(perspective, cameraOptionsRef.current);
      runtime.fit();
    };
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(mount);
    resize();
    const clock = new Clock();
    const render = () => {
      if (disposed || !behaviorRef.current.active) {
        rendering = false;
        return;
      }
      const delta = Math.min(clock.getDelta(), 0.1);
      orbit.autoRotate = behaviorRef.current.autoRotate;
      orbit.autoRotateSpeed = behaviorRef.current.autoRotateSpeed;
      orbit.update(delta);
      if (behaviorRef.current.autoPlayAnimations) runtime.mixer?.update(delta);
      renderer.render(scene, perspective);
      animationFrame = requestAnimationFrame(render);
    };
    const startRender = () => {
      if (disposed || rendering || !behaviorRef.current.active) return;
      rendering = true;
      clock.getDelta();
      animationFrame = requestAnimationFrame(render);
    };
    startRender();
    setRuntimeVersion((value) => value + 1);
    return () => {
      disposed = true;
      cancelAnimationFrame(animationFrame);
      resizeObserver.disconnect();
      releaseLoadedModel(runtime);
      helpers.dispose();
      orbit.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
      if (runtimeRef.current === runtime) runtimeRef.current = null;
    };
  } catch (error) {
    renderer.dispose();
    renderer.forceContextLoss();
    renderer.domElement.remove();
    throw error;
  }
}
