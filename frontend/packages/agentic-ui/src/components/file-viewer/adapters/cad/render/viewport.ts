/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  Color,
  MOUSE,
  TOUCH,
  OrthographicCamera,
  Scene,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { ViewerHandle, ViewerZoomState } from "../../../core/types";
import type { PreparedCadGeometry } from "../types";
import { createCadCompositor, type CadCompositor } from "./compositor";
import { createCadGpuLease } from "./gpu-budget";
import { CadGpuSynchronizationError } from "./gpu-scheduler";
import { CadRenderLimitError } from "./scheduler";
import { populateCadScene, type CadSceneResources } from "./scene";
import { nextCadFrame } from "./scheduler";
import { createCadUpdateMonitor, type CadUpdateState } from "./update-monitor";
import {
  boundedPixelRatio,
  cadDepthRange,
  fitCadBounds,
  MAX_RENDER_TARGET_PIXELS,
} from "./view";

export interface CadViewport {
  handle: ViewerHandle;
  setLayerVisible: (id: string, visible: boolean) => void;
  setViewMode: (mode: string) => void;
  setBackground: (color: string, theme: "light" | "dark") => void;
  setFocusMain: (enabled: boolean) => void;
  cancelUpdate: () => void;
  resumeUpdate: () => void;
  dispose: () => void;
}
export class CadWebglError extends Error {
  constructor() {
    super("WebGL is unavailable for CAD preview.");
    this.name = "CadWebglError";
  }
}

export async function createCadViewport(
  host: HTMLDivElement,
  prepared: PreparedCadGeometry,
  options: {
    signal: AbortSignal;
    background: string;
    theme: "light" | "dark";
    viewMode: string;
    onProgress: (value: number) => void;
    onZoom: (state: ViewerZoomState) => void;
    onContextLost: () => void;
    onError: (error: unknown) => void;
    onLimitExceeded: () => void;
    onUpdate?: (state: CadUpdateState) => void;
    hiddenLayers?: ReadonlySet<string>;
    focusMain?: boolean;
  },
): Promise<CadViewport> {
  const ratioForSize = (width: number, height: number) =>
    Math.min(
      boundedPixelRatio(width, height, window.devicePixelRatio),
      Math.sqrt(MAX_RENDER_TARGET_PIXELS / (width * height)),
    );
  const lease = createCadGpuLease();
  lease.setFramebuffer(
    Math.max(1, host.clientWidth),
    Math.max(1, host.clientHeight),
    ratioForSize(Math.max(1, host.clientWidth), Math.max(1, host.clientHeight)),
    true,
  );
  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({
      antialias: false,
      alpha: false,
      powerPreference: "low-power",
    });
  } catch {
    lease.dispose();
    throw new CadWebglError();
  }
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = () => {
    throw new CadWebglError();
  };
  const scene = new Scene();
  const uploadScene = new Scene();
  scene.background = new Color(options.background);
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.001, 1_000_000);
  camera.up.set(0, 1, 0);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = false;
  controls.screenSpacePanning = true;
  controls.minZoom = 0.01;
  controls.maxZoom = 1000;
  let resources: CadSceneResources | undefined;
  let clippingBounds = prepared.bounds;
  let compositor: CadCompositor | undefined;
  let frame = 0;
  let resizeFrame = 0;
  let disposed = false;
  let built = false;
  let drawing = false;
  let drawingRevision = 0;
  let renderRevision = 0;
  let suspended = false;
  let lastWidth = 0,
    lastHeight = 0,
    lastRatio = 0;
  let adaptiveTheme: "light" | "dark" = options.theme;
  let threeDimensional = options.viewMode === "3d";
  let focusMain = !!options.focusMain;
  const canvas = renderer.domElement;
  const updates = createCadUpdateMonitor(
    (state) => {
      if (!disposed && !options.signal.aborted) options.onUpdate?.(state);
    },
    () => {
      suspended = true;
      controls.enabled = false;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      compositor?.cancel();
    },
  );
  canvas.tabIndex = 0;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "CAD");
  host.append(canvas);
  const zoomState = (): ViewerZoomState => ({
    min: 0.01,
    max: 1000,
    value: camera.zoom,
    fit: camera.zoom === 1 ? "container" : "none",
  });
  const draw = () => {
    frame = 0;
    if (
      !disposed &&
      !options.signal.aborted &&
      !suspended &&
      !drawing &&
      compositor
    ) {
      drawing = true;
      const revision = renderRevision;
      drawingRevision = revision;
      const report = updates.begin();
      void compositor
        .draw(report)
        .then(() => {
          if (disposed || suspended) return;
          if (revision === renderRevision) updates.finish();
          else updates.completeFrame();
        })
        .catch((error: unknown) => {
          if (
            options.signal.aborted ||
            (error instanceof DOMException && error.name === "AbortError")
          )
            return;
          dispose();
          options.onError(
            error instanceof CadGpuSynchronizationError
              ? new CadWebglError()
              : error,
          );
        })
        .finally(() => {
          drawing = false;
          // 合并连续输入；让在途画面完成，避免每次移动都从头开始而无法更新。
          if (
            !disposed &&
            !options.signal.aborted &&
            !suspended &&
            revision !== renderRevision
          )
            draw();
        });
    }
  };
  const invalidate = () => {
    if (disposed) return;
    renderRevision++;
    if (!frame && built && !suspended && !drawing)
      frame = requestAnimationFrame(draw);
  };
  const resumeUpdate = () => {
    if (disposed || options.signal.aborted || !suspended) return;
    suspended = false;
    controls.enabled = true;
    invalidate();
  };
  const finishInteraction = () => {
    // 连续输入期间完成整帧；手势结束后优先提交最终视角，跳过在途的过时视角。
    if (!disposed && drawing && drawingRevision !== renderRevision)
      compositor?.cancel();
  };
  canvas.addEventListener("pointerup", finishInteraction);
  canvas.addEventListener("pointercancel", finishInteraction);
  const forward = new Vector3();
  const reportZoom = () => {
    camera.getWorldDirection(forward);
    const { near, far } = cadDepthRange(
      clippingBounds,
      [camera.position.x, camera.position.y, camera.position.z],
      [forward.x, forward.y, forward.z],
    );
    if (camera.near !== near || camera.far !== far) {
      camera.near = near;
      camera.far = far;
      camera.updateProjectionMatrix();
    }
    options.onZoom(zoomState());
    invalidate();
  };
  controls.addEventListener("change", reportZoom);
  const fit = () => {
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    const {
      center,
      height: planarHeight,
      radius,
    } = fitCadBounds(
      focusMain && prepared.focusBounds
        ? prepared.focusBounds
        : prepared.bounds,
      width / height,
    );
    const fitHeight = threeDimensional
      ? radius * 2.2 * Math.max(1, height / width)
      : planarHeight;
    const target = new Vector3(center[0], center[1], center[2]);
    camera.left = (-fitHeight * width) / height / 2;
    camera.right = -camera.left;
    camera.top = fitHeight / 2;
    camera.bottom = -camera.top;
    camera.zoom = 1;
    controls.target.copy(target);
    camera.position
      .copy(target)
      .add(
        threeDimensional
          ? new Vector3(radius * 2, -radius * 2, radius * 2)
          : new Vector3(0, 0, radius * 4),
      );
    camera.up.set(0, 1, 0);
    camera.lookAt(target);
    camera.updateProjectionMatrix();
    controls.update();
    reportZoom();
  };
  const resize = () => {
    if (disposed) return;
    const width = Math.max(1, Math.floor(host.clientWidth));
    const height = Math.max(1, Math.floor(host.clientHeight));
    const ratio = ratioForSize(width, height);
    if (width === lastWidth && height === lastHeight && ratio === lastRatio)
      return;
    lastWidth = width;
    lastHeight = height;
    lastRatio = ratio;
    lease.setFramebuffer(width, height, ratio, true);
    renderer.setPixelRatio(ratio);
    renderer.setSize(width, height, false);
    compositor?.resize(width, height, ratio);
    resources?.setViewport(width, height);
    const halfHeight = camera.top;
    camera.left = (-halfHeight * width) / height;
    camera.right = -camera.left;
    camera.updateProjectionMatrix();
    invalidate();
  };
  const onContextLost = (event: Event) => {
    event.preventDefault();
    if (!disposed) options.onContextLost();
  };
  canvas.addEventListener("webglcontextlost", onContextLost);
  const observer = new ResizeObserver(() => {
    if (disposed || resizeFrame) return;
    // Canvas dimensions can affect layout; apply them outside observer delivery.
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = 0;
      try {
        resize();
      } catch (error) {
        dispose();
        if (error instanceof CadRenderLimitError) options.onLimitExceeded();
        else options.onError(error);
      }
    });
  });
  observer.observe(host);
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    updates.dispose();
    if (frame) cancelAnimationFrame(frame);
    if (resizeFrame) cancelAnimationFrame(resizeFrame);
    observer.disconnect();
    controls.removeEventListener("change", reportZoom);
    controls.dispose();
    canvas.removeEventListener("webglcontextlost", onContextLost);
    canvas.removeEventListener("pointerup", finishInteraction);
    canvas.removeEventListener("pointercancel", finishInteraction);
    compositor?.dispose();
    resources?.dispose();
    scene.clear();
    uploadScene.clear();
    lease.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.width = canvas.height = 0;
    canvas.remove();
    options.signal.removeEventListener("abort", dispose);
  };
  options.signal.addEventListener("abort", dispose, { once: true });
  try {
    fit();
    resize();
    resources = await populateCadScene(
      scene,
      prepared,
      options.signal,
      async (value, pending) => {
        let uploadStarted = performance.now();
        for (let i = 0; i < pending.length; i += 4) {
          const slice = pending.slice(i, i + 4);
          uploadScene.add(...slice);
          // compileAsync owns an uncancellable polling timer in Three.js. Use its public
          // compile operation and native completion flag with our abortable RAF instead.
          renderer.compile(uploadScene, camera);
          const gl = renderer.getContext();
          const extension = gl.getExtension("KHR_parallel_shader_compile");
          if (extension) {
            while (
              (renderer.info.programs ?? []).some((program) => {
                const nativeProgram: unknown = program.program;
                return (
                  nativeProgram instanceof WebGLProgram &&
                  !gl.getProgramParameter(
                    nativeProgram,
                    extension.COMPLETION_STATUS_KHR,
                  )
                );
              })
            )
              await nextCadFrame(options.signal);
          }
          if (options.signal.aborted)
            throw new DOMException("Aborted", "AbortError");
          // First uploads and draws belong to the bounded compositor slices.
          // Rendering here repeats geometry work and uploads changing atlases.
          scene.add(...slice);
          if (performance.now() - uploadStarted >= 4) {
            await nextCadFrame(options.signal);
            uploadStarted = performance.now();
          }
        }
        options.onProgress(value * 0.95);
      },
      lease,
    );
    if (disposed || options.signal.aborted) {
      resources.dispose();
      throw new DOMException("Aborted", "AbortError");
    }
    resources.setViewport(
      Math.max(1, host.clientWidth),
      Math.max(1, host.clientHeight),
    );
    resources.setThreeDimensional(threeDimensional);
    clippingBounds = resources.bounds;
    reportZoom();
    for (const id of options.hiddenLayers ?? [])
      resources.setLayerVisible(id, false);
    const initialBackground = scene.background as Color;
    const backgroundTheme =
      initialBackground.r * 0.2126 +
        initialBackground.g * 0.7152 +
        initialBackground.b * 0.0722 >
      0.3
        ? "light"
        : "dark";
    adaptiveTheme = options.background.trim() ? backgroundTheme : options.theme;
    resources.setTheme(adaptiveTheme);
    controls.enableRotate = threeDimensional;
    controls.mouseButtons.LEFT = threeDimensional ? MOUSE.ROTATE : MOUSE.PAN;
    controls.touches.ONE = threeDimensional ? TOUCH.ROTATE : TOUCH.PAN;
    compositor = createCadCompositor(
      renderer,
      scene,
      camera,
      options.signal,
      lease,
    );
    compositor.resize(lastWidth, lastHeight, lastRatio);
    // 首帧期间的尺寸或相机变化需要重画；只有当前视图完整呈现后才能结束加载。
    while (!built) {
      const revision = renderRevision;
      try {
        await compositor.draw((value) => {
          if (revision === renderRevision)
            options.onProgress(0.95 + Math.min(value, 0.99) * 0.05);
        });
      } catch (error) {
        if (
          disposed ||
          options.signal.aborted ||
          revision === renderRevision ||
          !(error instanceof DOMException && error.name === "AbortError")
        )
          throw error;
      }
      // A resize observer may still have a queued frame when composition ends.
      resize();
      built = revision === renderRevision;
    }
    if (disposed || options.signal.aborted)
      throw new DOMException("Aborted", "AbortError");
    options.onProgress(1);
    if (disposed || options.signal.aborted)
      throw new DOMException("Aborted", "AbortError");
    const zoomTo = (scale: number) => {
      if (disposed || !Number.isFinite(scale)) return;
      resumeUpdate();
      camera.zoom = Math.min(1000, Math.max(0.01, scale));
      camera.updateProjectionMatrix();
      reportZoom();
    };
    const refit = () => {
      if (disposed) return;
      resumeUpdate();
      fit();
    };
    return {
      handle: {
        zoom: {
          fitContainer: refit,
          reset: refit,
          zoomIn: () => zoomTo(camera.zoom * 1.25),
          zoomOut: () => zoomTo(camera.zoom / 1.25),
          zoomTo,
          getState: zoomState,
        },
      },
      setLayerVisible: (id, visible) => {
        if (disposed || suspended) return;
        compositor?.cancel();
        resources?.setLayerVisible(id, visible);
        invalidate();
      },
      setFocusMain: (enabled) => {
        if (disposed || suspended) return;
        focusMain = enabled;
        fit();
      },
      setBackground: (color, theme) => {
        const background = scene.background as Color;
        const next = color.trim() ? new Color(color) : background;
        const changedColor = !next.equals(background);
        const backgroundTheme =
          next.r * 0.2126 + next.g * 0.7152 + next.b * 0.0722 > 0.3
            ? "light"
            : "dark";
        const nextTheme = color.trim() ? backgroundTheme : theme;
        if (!changedColor && nextTheme === adaptiveTheme) return;
        compositor?.cancel();
        if (changedColor) background.copy(next);
        adaptiveTheme = nextTheme;
        resources?.setTheme(nextTheme);
        invalidate();
      },
      setViewMode: (mode) => {
        if (disposed) return;
        if (threeDimensional === (mode === "3d")) return;
        compositor?.cancel();
        threeDimensional = mode === "3d";
        controls.enableRotate = threeDimensional;
        controls.mouseButtons.LEFT = threeDimensional
          ? MOUSE.ROTATE
          : MOUSE.PAN;
        controls.touches.ONE = threeDimensional ? TOUCH.ROTATE : TOUCH.PAN;
        resources?.setThreeDimensional(threeDimensional);
        fit();
        resumeUpdate();
      },
      cancelUpdate: () => updates.pause("cancelled"),
      resumeUpdate,
      dispose,
    };
  } catch (error) {
    dispose();
    throw error instanceof CadGpuSynchronizationError
      ? new CadWebglError()
      : error;
  }
}
