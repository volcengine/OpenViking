/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import { clsx } from "clsx";
import { Button } from "@arco-design/web-react";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  ACESFilmicToneMapping,
  AgXToneMapping,
  AnimationMixer,
  CineonToneMapping,
  Clock,
  EquirectangularReflectionMapping,
  Group,
  LinearToneMapping,
  NeutralToneMapping,
  NoToneMapping,
  PerspectiveCamera,
  ReinhardToneMapping,
  Scene,
  Spherical,
  SRGBColorSpace,
  WebGLRenderer,
  type Object3D,
  type Texture,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { warmModelForDisplay } from "./model-upload";
import { ModelToolbar } from "./ModelToolbar";
import { createModelHelpers } from "./model-helpers";
import {
  createModelLoadProgress,
  yieldModelTask,
  type ModelLoadPhase,
} from "./model-loading";
import { EXRLoader } from "three/examples/jsm/loaders/EXRLoader.js";
import { HDRLoader } from "three/examples/jsm/loaders/HDRLoader.js";
import {
  BLENDER_DEFAULT_CAMERA_POSITION,
  SEED3D_DEFAULT_HDR_URL,
  SEED3D_VIEWER_BACKGROUND,
} from "./config";
import {
  disposeModel,
  getModelStats,
  load3DModel,
  prepareModel,
  type Loaded3DModel,
} from "./model-loader";
import {
  applyPerspectiveCameraOptions,
  configureSeed3DLights,
  createMaterialController,
  fitModelToCamera,
  upgradeModelMaterials,
  type ThreeDMaterialController,
} from "./model-presentation";
import type {
  ThreeDFileViewerProps,
  ThreeDFileViewerRef,
  ThreeDLightingPreset,
  ThreeDShaderMode,
  ThreeDToneMapping,
} from "./types";

const EMPTY_RESOURCES: readonly File[] = [];
const MIN_BRIGHTNESS = 0;
const MAX_BRIGHTNESS = 3;
const WHITE_PREVIEW_BRIGHTNESS = 0.4;
const WHITE_PREVIEW_ENVIRONMENT_INTENSITY = 0.18;
const WHITE_PREVIEW_EXPOSURE = 0.52;

const TONE_MAPPING_VALUES = {
  none: NoToneMapping,
  linear: LinearToneMapping,
  reinhard: ReinhardToneMapping,
  cineon: CineonToneMapping,
  aces: ACESFilmicToneMapping,
  agx: AgXToneMapping,
  neutral: NeutralToneMapping,
} as const;

const resolveToneMapping = (value?: ThreeDToneMapping) =>
  TONE_MAPPING_VALUES[value ?? "agx"];

const getDefaultLightingPreset = (
  shaderMode: ThreeDShaderMode,
): ThreeDLightingPreset => (shaderMode === "white" ? "studio" : "blender");

const normalizeLightingPreset = (
  preset: ThreeDLightingPreset,
): ThreeDLightingPreset => (preset === "default" ? "blender" : preset);

const getDefaultBrightness = (shaderMode: ThreeDShaderMode) =>
  shaderMode === "white" ? WHITE_PREVIEW_BRIGHTNESS : 1;

const clampProgress = (progress: number) =>
  Number.isFinite(progress) ? Math.min(100, Math.max(0, progress)) : 0;

const LoadingState = ({
  progress,
  phase,
}: {
  progress: number;
  phase: ModelLoadPhase;
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("3d-viewer");

  const value = clampProgress(progress);
  const circumference = 2 * Math.PI * 50;
  return (
    <div
      className={`${prefixCls}__state ${prefixCls}__loading`}
      role="status"
      aria-live="polite"
      aria-label="模型加载中"
    >
      <div
        className={`${prefixCls}__progress`}
        role="progressbar"
        aria-label="模型加载进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(value)}
      >
        <svg viewBox="0 0 120 120" aria-hidden="true">
          <circle
            cx="60"
            cy="60"
            r="50"
            fill="none"
            stroke="rgb(var(--success-6))"
            strokeWidth="8"
            strokeLinecap="round"
            strokeDasharray={`${circumference * (value / 100)} ${circumference}`}
          />
        </svg>
        <span>{Math.round(value)}%</span>
      </div>
      <span className={`${prefixCls}__phase`}>
        {phase === "reading"
          ? "正在读取模型"
          : phase === "parsing"
            ? "正在解析模型"
            : "正在准备场景"}
      </span>
    </div>
  );
};

const DefaultError = ({ error }: { error: Error }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("3d-viewer");
  return (
    <div className={`${prefixCls}__state ${prefixCls}__error`} role="alert">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 3 2.8 19h18.4L12 3Zm0 5.5v5m0 3v.1" />
      </svg>
      <strong>模型加载失败</strong>
      <span>{error.message}</span>
    </div>
  );
};

const MouseGlyph = ({ action }: { action: "left" | "wheel" | "right" }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("3d-viewer");
  return (
    <svg
      className={`${prefixCls}__mouse`}
      viewBox="0 0 18 24"
      aria-hidden="true"
    >
      <path d="M9 1.5c-4 0-6.5 3-6.5 7v7c0 4 2.5 7 6.5 7s6.5-3 6.5-7v-7c0-4-2.5-7-6.5-7Z" />
      {action === "left" ? <path d="M3 8.5h6v-7" /> : null}
      {action === "right" ? <path d="M9 1.5v7h6" /> : null}
      {action === "wheel" ? <path d="M9 4.5v4" /> : null}
    </svg>
  );
};

const InteractionHint = () => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("3d-viewer");
  return (
    <div className={`${prefixCls}__hint`} role="note" aria-label="操作提示">
      <Button
        type="text"
        size="mini"
        shape="circle"
        aria-label="显示操作提示"
        icon={
          <svg
            className={`${prefixCls}__bulb`}
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path d="M4 11a1 1 0 0 1 0 2H3a1 1 0 0 1 0-2h1Zm8-9a1 1 0 0 1 1 1v1a1 1 0 0 1-2 0V3a1 1 0 0 1 1-1Zm9 9a1 1 0 0 1 0 2h-1a1 1 0 0 1 0-2h1ZM4.9 4.9a1 1 0 0 1 1.4 0l.7.7A1 1 0 0 1 5.6 7l-.7-.7a1 1 0 0 1 0-1.4Zm12.8 0a1 1 0 0 1 1.4 1.4l-.7.7A1 1 0 0 1 17 5.6l.7-.7ZM14 18a1 1 0 0 1 1 1 3 3 0 0 1-6 0 1 1 0 0 1 1-1h4Zm-2-12a6 6 0 0 1 3.6 10.8 1 1 0 0 1-.6.2H9a1 1 0 0 1-.6-.2A6 6 0 0 1 12 6Z" />
          </svg>
        }
      />
      <div className={`${prefixCls}__hint-details`}>
        <i />
        <span>
          <MouseGlyph action="left" />
          旋转
        </span>
        <span>
          <MouseGlyph action="wheel" />
          缩放
        </span>
        <span>
          <MouseGlyph action="right" />
          平移
        </span>
      </div>
    </div>
  );
};

interface ViewerRuntime {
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

const releaseLoadedModel = (runtime: ViewerRuntime) => {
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

export const ThreeDFileViewer = forwardRef<
  ThreeDFileViewerRef,
  ThreeDFileViewerProps
>((props, forwardedRef) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("3d-viewer");

  const {
    source,
    model,
    format,
    resources = EMPTY_RESOURCES,
    resourcePolicy = "allow-external",
    maxFileBytes,
    active = true,
    className,
    style,
    ariaLabel = "3D 模型预览",
    background = SEED3D_VIEWER_BACKGROUND,
    transparent = false,
    material = {},
    geometry = {},
    environment = {},
    camera = {},
    controls: controlsOptions = {},
    renderer: rendererOptions = {},
    autoRotate,
    onAutoRotateChange,
    autoRotateSpeed = 2,
    showToolbar = false,
    locale = "zh-CN",
    enablePan,
    enableZoom,
    autoPlayAnimations = false,
    showInteractionHint = true,
    showModelStats = false,
    showLevaPanel = false,
    levaCollapsed = false,
    extendLoader,
    workerLoaderUrl,
    onProgress,
    onLoad,
    onModelStats,
    onError,
    onEnvironmentError,
    loadingFallback,
    errorFallback,
  } = props;
  const mountRef = useRef<HTMLDivElement>(null);
  const runtimeRef = useRef<ViewerRuntime | null>(null);
  const callbacksRef = useRef({
    onProgress,
    onLoad,
    onModelStats,
    onError,
    onEnvironmentError,
  });
  const behaviorRef = useRef({
    autoRotate: autoRotate ?? false,
    autoRotateSpeed,
    autoPlayAnimations,
    active,
  });
  const cameraOptionsRef = useRef(camera);
  const [runtimeVersion, setRuntimeVersion] = useState(0);
  const [progress, setProgress] = useState(0);
  const [loadPhase, setLoadPhase] = useState<ModelLoadPhase>("reading");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [stats, setStats] = useState<{
    triangles: number;
    vertices: number;
  } | null>(null);
  const [panelCollapsed, setPanelCollapsed] = useState(levaCollapsed);
  const [internalAutoRotate, setInternalAutoRotate] = useState(false);
  const [toolbarShader, setToolbarShader] = useState<ThreeDShaderMode | null>(
    null,
  );
  const [showGrid, setShowGrid] = useState(true);
  const [showAxes, setShowAxes] = useState(true);
  const effectiveAutoRotate = autoRotate ?? internalAutoRotate;
  const [panelShader, setPanelShader] = useState<ThreeDShaderMode>(
    props.shaderMode ?? "none",
  );
  const [panelLighting, setPanelLighting] = useState<ThreeDLightingPreset>(
    normalizeLightingPreset(
      props.lightingPreset ??
        getDefaultLightingPreset(props.shaderMode ?? "none"),
    ),
  );
  const [panelBrightness, setPanelBrightness] = useState(
    props.brightness ?? getDefaultBrightness(props.shaderMode ?? "none"),
  );

  callbacksRef.current = {
    onProgress,
    onLoad,
    onModelStats,
    onError,
    onEnvironmentError,
  };
  behaviorRef.current = {
    autoRotate: effectiveAutoRotate,
    autoRotateSpeed,
    autoPlayAnimations,
    active,
  };
  cameraOptionsRef.current = camera;

  useEffect(() => {
    setPanelShader(props.shaderMode ?? "none");
    setToolbarShader(null);
  }, [props.shaderMode]);
  useEffect(
    () =>
      setPanelLighting(
        normalizeLightingPreset(
          props.lightingPreset ??
            getDefaultLightingPreset(props.shaderMode ?? "none"),
        ),
      ),
    [props.lightingPreset, props.shaderMode],
  );
  useEffect(
    () =>
      setPanelBrightness(
        props.brightness ?? getDefaultBrightness(props.shaderMode ?? "none"),
      ),
    [props.brightness, props.shaderMode],
  );
  useEffect(() => setPanelCollapsed(levaCollapsed), [levaCollapsed]);

  const baseShader = showLevaPanel ? panelShader : (props.shaderMode ?? "none");
  const effectiveShader = showToolbar
    ? (toolbarShader ?? baseShader)
    : baseShader;
  const helperOptionsRef = useRef({ grid: false, axes: false });
  helperOptionsRef.current = {
    grid: showToolbar && showGrid,
    axes: showToolbar && showAxes,
  };
  const effectiveLighting = showLevaPanel
    ? panelLighting
    : normalizeLightingPreset(
        props.lightingPreset ?? getDefaultLightingPreset(effectiveShader),
      );
  const effectiveBrightness = showLevaPanel
    ? panelBrightness
    : (props.brightness ?? getDefaultBrightness(effectiveShader));
  const effectiveExposure =
    rendererOptions.exposure ??
    (effectiveShader === "white" ? WHITE_PREVIEW_EXPOSURE : undefined);
  const effectiveEnvironmentIntensity =
    environment.intensity ??
    (effectiveShader === "white" ? WHITE_PREVIEW_ENVIRONMENT_INTENSITY : 1);
  const effectiveShadows = rendererOptions.shadows ?? false;
  const effectiveSource = source ?? model?.pbrMeshUrl ?? model?.meshUrl;
  const effectiveFormat = format ?? model?.modelType;
  const resourcesSignature = resources
    .map((file) => `${file.name}:${file.size}:${file.lastModified}`)
    .join("|");
  const materialSignature = JSON.stringify(material);
  const geometrySignature = JSON.stringify(geometry);
  const cameraSignature = JSON.stringify(camera);

  useImperativeHandle(
    forwardedRef,
    () => ({
      resetCamera: () => runtimeRef.current?.controls.reset(),
      getObject: () =>
        runtimeRef.current?.ready ? runtimeRef.current.object : null,
    }),
    [],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: The WebGL context is recreated only for immutable context options; camera and runtime settings are synchronized by the effects below.
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;
    let animationFrame = 0;
    let rendering = false;
    const scene = new Scene();
    const position = camera.position ?? BLENDER_DEFAULT_CAMERA_POSITION;
    const perspective = new PerspectiveCamera(
      camera.fov ?? 50,
      1,
      camera.near ?? 0.01,
      camera.far ?? 10_000,
    );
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
    const maxDpr = Array.isArray(configuredDpr)
      ? configuredDpr[1]
      : configuredDpr;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
    renderer.domElement.tabIndex = 0;
    mount.appendChild(renderer.domElement);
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
          fitModelToCamera(
            runtime.object,
            perspective,
            cameraOptionsRef.current,
          );
          runtime.helpers.update(
            runtime.object,
            helperOptionsRef.current.grid,
            helperOptionsRef.current.axes,
          );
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
    // WebGL context settings are immutable; these intentionally recreate it.
  }, [
    rendererOptions.antialias,
    rendererOptions.alpha,
    rendererOptions.preserveDrawingBuffer,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runtimeVersion also applies the class after immutable options recreate the renderer.
  useEffect(() => {
    const canvas = runtimeRef.current?.renderer.domElement;
    if (canvas) canvas.className = `${prefixCls}__canvas`;
  }, [prefixCls, runtimeVersion]);

  useEffect(() => {
    runtimeRef.current?.setActive(active);
  }, [active]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runtimeVersion reapplies helper visibility when the WebGL runtime is recreated.
  useEffect(() => {
    const runtime = runtimeRef.current;
    runtime?.helpers.update(
      runtime.object,
      showToolbar && showGrid,
      showToolbar && showAxes,
    );
  }, [showToolbar, showGrid, showAxes, runtimeVersion]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runtimeVersion intentionally reruns this ref-backed effect after the imperative renderer is initialized.
  useEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    runtime.scene.background = null;
    runtime.renderer.setClearAlpha(0);
  }, [runtimeVersion]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runtimeVersion intentionally reruns this ref-backed effect after the imperative renderer is initialized.
  useEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    runtime.renderer.shadowMap.enabled = effectiveShadows;
    runtime.renderer.toneMapping = resolveToneMapping(
      rendererOptions.toneMapping,
    );
    const configuredDpr = rendererOptions.dpr ?? [1, 2];
    const maxDpr = Array.isArray(configuredDpr)
      ? configuredDpr[1]
      : configuredDpr;
    runtime.renderer.setPixelRatio(
      Math.min(window.devicePixelRatio || 1, maxDpr),
    );
    runtime.fit();
  }, [
    rendererOptions.dpr,
    effectiveShadows,
    rendererOptions.toneMapping,
    runtimeVersion,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runtimeVersion intentionally reruns this ref-backed effect after the imperative controls are initialized.
  useEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    const options = controlsOptions;
    runtime.controls.enableDamping = options.enableDamping ?? true;
    runtime.controls.dampingFactor = options.dampingFactor ?? 0.05;
    runtime.controls.enablePan = enablePan ?? options.enablePan ?? true;
    runtime.controls.enableRotate = options.enableRotate ?? true;
    runtime.controls.enableZoom = enableZoom ?? options.enableZoom ?? true;
    runtime.controls.minDistance = options.minDistance ?? 0.5;
    runtime.controls.maxDistance = options.maxDistance ?? 50;
    runtime.controls.minPolarAngle = options.minPolarAngle ?? Math.PI * 0.05;
    runtime.controls.maxPolarAngle = options.maxPolarAngle ?? Math.PI * 0.95;
  }, [controlsOptions, enablePan, enableZoom, runtimeVersion]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runtimeVersion intentionally reruns this ref-backed effect after the imperative lights are initialized.
  useEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    configureSeed3DLights(
      runtime.lights,
      runtime.renderer,
      effectiveLighting,
      effectiveBrightness,
      effectiveExposure,
      environment.url === undefined || Boolean(environment.url),
    );
  }, [
    effectiveBrightness,
    effectiveExposure,
    effectiveLighting,
    environment.url,
    runtimeVersion,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: materialSignature compares the serializable options while runtimeVersion initializes the ref-backed material controller.
  useEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    runtime.materials?.apply(effectiveShader, material);
  }, [effectiveShader, materialSignature, runtimeVersion]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: cameraSignature compares the serializable camera options while runtimeVersion initializes the ref-backed camera.
  useEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    const position = camera.position ?? BLENDER_DEFAULT_CAMERA_POSITION;
    applyPerspectiveCameraOptions(runtime.camera, camera);
    runtime.camera.position.set(...position);
    runtime.controls.target.set(0, 0, 0);
    runtime.controls.update();
    runtime.controls.saveState();
    runtime.fit();
  }, [cameraSignature, runtimeVersion]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runtimeVersion intentionally reruns this ref-backed effect after the imperative scene is initialized.
  useEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    const url =
      environment.url === undefined ? SEED3D_DEFAULT_HDR_URL : environment.url;
    runtime.scene.environmentIntensity = effectiveEnvironmentIntensity;
    runtime.scene.environmentRotation.y = environment.rotationY ?? 0;
    runtime.scene.backgroundIntensity = environment.backgroundIntensity ?? 1;
    runtime.scene.backgroundBlurriness =
      environment.backgroundBlurriness ?? 0.5;
    if (!url) {
      runtime.scene.environment = null;
      return;
    }
    let disposed = false;
    let texture: Texture | null = null;
    const loader = /\.exr(?:$|[?#])/i.test(url)
      ? new EXRLoader()
      : new HDRLoader();
    void loader.loadAsync(url).then(
      (loaded) => {
        if (disposed) {
          loaded.dispose();
          return;
        }
        texture = loaded;
        loaded.mapping = EquirectangularReflectionMapping;
        runtime.scene.environment = loaded;
        if ((environment.background ?? false) && !transparent) {
          runtime.scene.background = loaded;
          runtime.renderer.setClearAlpha(1);
        }
      },
      (cause) => {
        if (disposed) return;
        callbacksRef.current.onEnvironmentError?.(
          cause instanceof Error ? cause : new Error(String(cause)),
        );
      },
    );
    return () => {
      disposed = true;
      if (runtime.scene.environment === texture)
        runtime.scene.environment = null;
      if (runtime.scene.background === texture) {
        runtime.scene.background = null;
        runtime.renderer.setClearAlpha(0);
      }
      texture?.dispose();
    };
  }, [
    environment.background,
    environment.backgroundBlurriness,
    environment.backgroundIntensity,
    effectiveEnvironmentIntensity,
    environment.rotationY,
    environment.url,
    runtimeVersion,
    transparent,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: resource and material signatures avoid reloads caused only by new array/object identities; runtimeVersion starts the first load.
  useEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    let cancelled = false;
    const abortController = new AbortController();
    const loadProgress = createModelLoadProgress((value, phase) => {
      if (cancelled) return;
      setProgress(value);
      setLoadPhase(phase);
      callbacksRef.current.onProgress?.(value);
    });
    releaseLoadedModel(runtime);
    setLoading(true);
    setProgress(0);
    setError(null);
    setStats(null);
    callbacksRef.current.onModelStats?.(null);
    if (!effectiveSource) {
      loadProgress.stop();
      const nextError = new Error(
        "缺少模型资源：请传入 source 或 model.meshUrl。",
      );
      setLoading(false);
      setError(nextError);
      callbacksRef.current.onError?.(nextError);
      return;
    }
    const fail = (cause: unknown) => {
      loadProgress.stop();
      if (cancelled) return;
      releaseLoadedModel(runtime);
      const nextError =
        cause instanceof Error ? cause : new Error(String(cause));
      setLoading(false);
      setError(nextError);
      callbacksRef.current.onError?.(nextError);
    };
    void yieldModelTask(abortController.signal)
      .then(() =>
        load3DModel({
          signal: abortController.signal,
          source: effectiveSource,
          format: effectiveFormat,
          resources,
          resourcePolicy,
          maxFileBytes,
          extendLoader,
          workerLoaderUrl,
          geometry,
          onProgress: loadProgress.reading,
          onPhase: loadProgress.phase,
        }),
      )
      .then(async (loaded) => {
        if (cancelled) {
          disposeModel(loaded.object);
          loaded.revoke();
          return;
        }
        loadProgress.phase("preparing");
        try {
          await yieldModelTask(abortController.signal);
        } catch (cause) {
          disposeModel(loaded.object);
          loaded.revoke();
          throw cause;
        }
        if (cancelled) {
          disposeModel(loaded.object);
          loaded.revoke();
          return;
        }
        // STEP 保留 CAD 解析器的法线；通用平滑的默认开销留给原有网格格式。
        runtime.loaded = loaded;
        runtime.object = loaded.object;
        if (!loaded.prepared)
          prepareModel(loaded.object, {
            ...geometry,
            smoothNormals: geometry.smoothNormals ?? loaded.format !== "step",
          });
        upgradeModelMaterials(
          loaded.object,
          material.upgradePhongToPhysical ?? false,
        );
        runtime.materials = createMaterialController(loaded.object);
        runtime.materials.apply(effectiveShader, material);
        runtime.scene.add(loaded.object);
        runtime.fit();
        if (loaded.prepared) {
          await warmModelForDisplay(
            loaded.object,
            runtime.renderer,
            runtime.scene,
            runtime.camera,
            abortController.signal,
          );
          if (cancelled) return;
        }
        runtime.renderer.render(runtime.scene, runtime.camera);
        runtime.mixer =
          loaded.animations.length > 0
            ? new AnimationMixer(loaded.object)
            : null;
        if (runtime.mixer) {
          loaded.animations.forEach((clip) =>
            runtime.mixer?.clipAction(clip).play(),
          );
        }
        const nextStats = getModelStats(loaded.object);
        runtime.ready = true;
        setStats(nextStats);
        loadProgress.complete();
        setLoading(false);
        callbacksRef.current.onModelStats?.(nextStats);
        callbacksRef.current.onLoad?.({
          format: loaded.format,
          object: loaded.object,
          stats: nextStats,
        });
      })
      .catch(fail);
    return () => {
      cancelled = true;
      abortController.abort();
      loadProgress.stop();
      releaseLoadedModel(runtime);
    };
  }, [
    effectiveFormat,
    effectiveSource,
    extendLoader,
    workerLoaderUrl,
    geometrySignature,
    resourcesSignature,
    resourcePolicy,
    maxFileBytes,
    runtimeVersion,
    material.upgradePhongToPhysical,
  ]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      event.target instanceof Element &&
      event.target.closest("button, input, select")
    )
      return;
    const runtime = runtimeRef.current;
    if (!runtime) return;
    const rotateStep = 0.12;
    if (event.key.toLowerCase() === "r") {
      runtime.controls.reset();
    } else if (event.key.startsWith("Arrow")) {
      const offset = runtime.camera.position
        .clone()
        .sub(runtime.controls.target);
      const spherical = new Spherical().setFromVector3(offset);
      if (event.key === "ArrowLeft") spherical.theta -= rotateStep;
      else if (event.key === "ArrowRight") spherical.theta += rotateStep;
      else if (event.key === "ArrowUp") spherical.phi -= rotateStep;
      else if (event.key === "ArrowDown") spherical.phi += rotateStep;
      spherical.makeSafe();
      runtime.camera.position
        .copy(runtime.controls.target)
        .add(offset.setFromSpherical(spherical));
    } else return;
    event.preventDefault();
    runtime.controls.update();
  };

  return (
    <div
      className={clsx(
        prefixCls,
        showToolbar && `${prefixCls}--with-toolbar`,
        className,
      )}
      style={{
        background: transparent ? "transparent" : background,
        ...style,
      }}
      role="application"
      aria-roledescription="3D model viewer"
      aria-label={ariaLabel}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: The application surface receives focus so its documented arrow-key and reset controls are operable.
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      {showToolbar ? (
        <ModelToolbar
          locale={locale}
          disabled={loading || Boolean(error)}
          disabledReason={
            error
              ? locale === "en-US"
                ? "Preview failed. Reopen the file to try again."
                : "预览失败，请重新打开文件后再试。"
              : undefined
          }
          autoRotate={effectiveAutoRotate}
          rotateDisabled={autoRotate !== undefined && !onAutoRotateChange}
          wireframe={effectiveShader === "wireframe"}
          grid={showGrid}
          axes={showAxes}
          onFit={() => {
            const runtime = runtimeRef.current;
            if (!runtime) return;
            runtime.controls.reset();
            runtime.fit();
          }}
          onRotate={() => {
            const next = !effectiveAutoRotate;
            if (autoRotate === undefined) setInternalAutoRotate(next);
            onAutoRotateChange?.(next);
          }}
          onWireframe={() =>
            setToolbarShader(
              effectiveShader === "wireframe"
                ? baseShader === "wireframe"
                  ? "none"
                  : baseShader
                : "wireframe",
            )
          }
          onGrid={() => setShowGrid((value) => !value)}
          onAxes={() => setShowAxes((value) => !value)}
        />
      ) : null}
      <div ref={mountRef} className={`${prefixCls}__mount`} />
      {loading &&
        (loadingFallback ? (
          loadingFallback(progress)
        ) : (
          <LoadingState progress={progress} phase={loadPhase} />
        ))}
      {error &&
        (errorFallback ? errorFallback(error) : <DefaultError error={error} />)}
      {showModelStats && stats ? (
        <div
          className={`${prefixCls}__stats`}
          role="group"
          aria-label="模型统计"
        >
          <span>{stats.triangles.toLocaleString()} 面</span>
          <i />
          <span>{stats.vertices.toLocaleString()} 顶点</span>
        </div>
      ) : null}
      {showLevaPanel ? (
        <section
          className={clsx(
            `${prefixCls}__panel`,
            panelCollapsed && "is-collapsed",
          )}
          aria-label="3D 渲染参数"
        >
          <Button
            type="text"
            size="small"
            long
            onClick={() => setPanelCollapsed((value) => !value)}
            aria-expanded={!panelCollapsed}
          >
            <span className={`${prefixCls}__panel-heading`}>
              <span>3D 渲染参数</span>
              <span aria-hidden="true">{panelCollapsed ? "+" : "−"}</span>
            </span>
          </Button>
          {!panelCollapsed ? (
            <div className={`${prefixCls}__panel-content`}>
              <label>
                着色
                <select
                  value={panelShader}
                  onChange={(event) => {
                    const nextShader = event.target.value as ThreeDShaderMode;
                    setPanelShader(nextShader);
                    setToolbarShader(null);
                    if (props.lightingPreset === undefined) {
                      setPanelLighting(getDefaultLightingPreset(nextShader));
                    }
                    if (props.brightness === undefined) {
                      setPanelBrightness(getDefaultBrightness(nextShader));
                    }
                  }}
                >
                  <option value="none">原始</option>
                  <option value="textured">纹理</option>
                  <option value="white">白模</option>
                  <option value="wireframe">线框</option>
                  <option value="solid">实色</option>
                  <option value="matcap">Matcap</option>
                  <option value="normal">法线检查</option>
                </select>
              </label>
              <label>
                灯光
                <select
                  value={panelLighting}
                  onChange={(event) =>
                    setPanelLighting(event.target.value as ThreeDLightingPreset)
                  }
                >
                  <option value="blender">默认（Blender）</option>
                  <option value="outdoor_natural">户外自然光</option>
                  <option value="outdoor_sunset">户外夕阳</option>
                  <option value="indoor">室内</option>
                  <option value="studio">工作室</option>
                </select>
              </label>
              <label>
                亮度<output>{panelBrightness.toFixed(2)}</output>
                <input
                  type="range"
                  min={MIN_BRIGHTNESS}
                  max={MAX_BRIGHTNESS}
                  step="0.05"
                  value={panelBrightness}
                  style={
                    {
                      "--agentic-3d-range-progress": `${Math.min(
                        100,
                        Math.max(
                          0,
                          ((panelBrightness - MIN_BRIGHTNESS) /
                            (MAX_BRIGHTNESS - MIN_BRIGHTNESS)) *
                            100,
                        ),
                      )}%`,
                    } as CSSProperties
                  }
                  onChange={(event) =>
                    setPanelBrightness(Number(event.target.value))
                  }
                />
              </label>
            </div>
          ) : null}
        </section>
      ) : null}
      {showInteractionHint && !error ? <InteractionHint /> : null}
    </div>
  );
});

ThreeDFileViewer.displayName = "ThreeDFileViewer";

export default ThreeDFileViewer;
