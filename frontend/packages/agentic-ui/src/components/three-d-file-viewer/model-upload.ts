/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  InstancedMesh,
  Line,
  Mesh,
  Points,
  Texture,
  type Object3D,
  type PerspectiveCamera,
  type Scene,
  type WebGLRenderer,
} from "three";
import { yieldModelTask } from "./model-loading";

/** 每批只提交一个可绘制对象，避免首帧集中编译和上传整个装配体。 */
export const warmModelForDisplay = async (
  object: Object3D,
  renderer: WebGLRenderer,
  scene: Scene,
  camera: PerspectiveCamera,
  signal: AbortSignal,
) => {
  const renderables: Array<Mesh | Line | Points> = [];
  object.traverseVisible((child) => {
    if (
      child instanceof Mesh ||
      child instanceof Line ||
      child instanceof Points
    ) {
      renderables.push(child);
    }
  });
  const visible = object.visible;
  object.visible = false;
  const textures = new Set<Texture>();
  try {
    for (const child of renderables) {
      signal.throwIfAborted();
      child.updateWorldMatrix(true, false);
      const probe = child.clone(false);
      probe.visible = true;
      // 独立探针不受父 Mesh 的隐藏状态影响，同时保留原世界变换与 GPU 资源。
      probe.matrix.copy(scene.matrixWorld).invert().multiply(child.matrixWorld);
      probe.matrixAutoUpdate = false;
      probe.matrixWorldAutoUpdate = true;
      probe.frustumCulled = false;
      if (probe instanceof InstancedMesh && child instanceof InstancedMesh) {
        probe.instanceMatrix = child.instanceMatrix;
        probe.instanceColor = child.instanceColor;
        probe.morphTexture = child.morphTexture;
      }
      renderer.compile(probe, camera, scene);
      // compileAsync 内部的轮询不能取消，卸载后还会访问已释放的材质。
      // 使用标准扩展查询完成状态，每次等待都受当前加载任务的 AbortSignal 控制。
      const gl = renderer.getContext();
      const parallel = gl.getExtension("KHR_parallel_shader_compile");
      await yieldModelTask(signal);
      while (
        parallel &&
        renderer.info.programs?.some(
          ({ program }) =>
            !gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR),
        )
      )
        await yieldModelTask(signal);
      signal.throwIfAborted();
      for (const material of Array.isArray(child.material)
        ? child.material
        : [child.material]) {
        for (const value of Object.values(material)) {
          if (!(value instanceof Texture) || textures.has(value)) continue;
          renderer.initTexture(value);
          textures.add(value);
          await yieldModelTask(signal);
        }
      }
      signal.throwIfAborted();
      scene.add(probe);
      try {
        renderer.render(scene, camera);
      } finally {
        scene.remove(probe);
      }
      await yieldModelTask(signal);
    }
  } finally {
    object.visible = visible;
  }
};
