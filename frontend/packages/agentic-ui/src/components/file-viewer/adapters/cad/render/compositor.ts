/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  Color,
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  WebGLRenderTarget,
  type Camera,
  type WebGLRenderer,
} from "three";
import { CAD_MAX_BATCHES } from "../limits";
import { waitForCadGpu } from "./gpu-scheduler";
import type { CadGpuLease } from "./gpu-budget";
import { CadRenderLimitError, nextCadFrame } from "./scheduler";
import {
  cadObjectInPhase,
  getCadDrawControl,
  type CadDrawPhase,
} from "./draw-phase";

/** 离屏分帧绘制，页面只展示完整画面；重绘期间复用上一张完整画面。 */
export function createCadCompositor(
  renderer: WebGLRenderer,
  scene: Scene,
  camera: Camera,
  signal: AbortSignal,
  lease?: CadGpuLease,
) {
  const target = new WebGLRenderTarget(1, 1, {
    depthBuffer: true,
    stencilBuffer: false,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    generateMipmaps: false,
  });
  const completed = new WebGLRenderTarget(1, 1, {
    depthBuffer: false,
    stencilBuffer: false,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    generateMipmaps: false,
  });
  const geometry = new PlaneGeometry(2, 2);
  const material = new MeshBasicMaterial({
    map: target.texture,
    depthTest: false,
    depthWrite: false,
  });
  const quadScene = new Scene();
  quadScene.add(new Mesh(geometry, material));
  const quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const sliceScene = new Scene();
  let width = 1,
    height = 1;
  let disposed = false;
  let task: AbortController | null = null;
  let generation = 0;
  let hasCompleted = false;
  let savedAutoClear: boolean | undefined;
  // Abort 不能撤销已提交给驱动的命令。替换任务必须先排空这部分工作。
  let unsettledGpu = false;
  const present = () => {
    if (!hasCompleted) return;
    material.map = completed.texture;
    renderer.setRenderTarget(null);
    renderer.setViewport(0, 0, width, height);
    renderer.autoClear = true;
    unsettledGpu = true;
    renderer.render(quadScene, quadCamera);
  };
  const restore = () => {
    renderer.setRenderTarget(null);
    if (savedAutoClear !== undefined) {
      renderer.autoClear = savedAutoClear;
      savedAutoClear = undefined;
    }
  };
  return {
    cancel: () => {
      task?.abort();
      generation++;
    },
    resize: (cssWidth: number, cssHeight: number, ratio: number) => {
      if (disposed || signal.aborted) return;
      task?.abort();
      generation++;
      width = cssWidth;
      height = cssHeight;
      target.setSize(
        Math.max(1, Math.floor(width * ratio)),
        Math.max(1, Math.floor(height * ratio)),
      );
      present();
    },
    draw: async (onProgress?: (value: number) => void) => {
      if (disposed || signal.aborted)
        throw new DOMException("Aborted", "AbortError");
      task?.abort();
      savedAutoClear ??= renderer.autoClear;
      const current = new AbortController();
      task = current;
      const version = ++generation;
      const abort = () => current.abort();
      signal.addEventListener("abort", abort, { once: true });
      // 控件可以在 await 期间继续更新相机；同一画面必须使用同一份矩阵。
      camera.updateWorldMatrix(true, false);
      const drawingCamera = camera.clone();
      const objects = [...scene.children]
        .filter((object) => object.visible)
        .sort((a, b) => a.renderOrder - b.renderOrder);
      const control = getCadDrawControl(scene);
      const phases: CadDrawPhase[] = control?.isThreeDimensional()
        ? [1, 2]
        : [0];
      const passes = phases.map((phase) => ({
        phase,
        objects: objects.filter((object) => cadObjectInPhase(object, phase)),
      }));
      const total = passes.reduce((sum, pass) => sum + pass.objects.length, 0);
      const check = () => {
        if (disposed || current.signal.aborted || version !== generation)
          throw new DOMException("Aborted", "AbortError");
      };
      const synchronize = async () => {
        const yielded = await waitForCadGpu(
          renderer.getContext(),
          current.signal,
        );
        check();
        unsettledGpu = false;
        return yielded;
      };
      try {
        if (total > CAD_MAX_BATCHES)
          throw new CadRenderLimitError(
            "CAD draw passes exceed the submission budget.",
          );
        if (unsettledGpu) await synchronize();
        check();
        renderer.setRenderTarget(target);
        renderer.setClearColor(
          scene.background instanceof Color ? scene.background : new Color(),
          1,
        );
        unsettledGpu = true;
        renderer.clear(true, true, true);
        let sliceStarted = performance.now();
        let submitted = 0;
        let pendingGpu = false;
        onProgress?.(0);
        check();
        for (const pass of passes) {
          check();
          control?.setPhase(pass.phase);
          for (let index = 0; index < pass.objects.length; index += 4) {
            check();
            const slice = pass.objects.slice(index, index + 4);
            sliceScene.add(...slice);
            try {
              renderer.setRenderTarget(target);
              renderer.autoClear = false;
              unsettledGpu = true;
              renderer.render(sliceScene, drawingCamera);
            } finally {
              scene.add(...slice);
            }
            pendingGpu = true;
            submitted += slice.length;
            if (performance.now() - sliceStarted >= 4 || submitted % 16 === 0) {
              const yielded = await synchronize();
              pendingGpu = false;
              check();
              present();
              onProgress?.(Math.min(0.99, submitted / Math.max(1, total)));
              check();
              if (!yielded) await nextCadFrame(current.signal);
              check();
              sliceStarted = performance.now();
            }
          }
        }
        if (pendingGpu) await synchronize();
        check();
        lease?.setRetainedFramebuffer(target.width, target.height);
        completed.setSize(target.width, target.height);
        material.map = target.texture;
        renderer.setRenderTarget(completed);
        renderer.autoClear = false;
        unsettledGpu = true;
        renderer.render(quadScene, quadCamera);
        hasCompleted = true;
        present();
        const yielded = await synchronize();
        check();
        if (!yielded) await nextCadFrame(current.signal);
        onProgress?.(1);
        check();
      } finally {
        signal.removeEventListener("abort", abort);
        if (task === current) {
          task = null;
          control?.setPhase(0);
          restore();
        }
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      task?.abort();
      task = null;
      generation++;
      restore();
      sliceScene.clear();
      quadScene.clear();
      target.dispose();
      completed.dispose();
      lease?.setRetainedFramebuffer(0, 0);
      geometry.dispose();
      material.dispose();
    },
  };
}

export type CadCompositor = ReturnType<typeof createCadCompositor>;
