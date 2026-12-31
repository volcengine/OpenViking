/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  Group,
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

type Renderable = Mesh | Line | Points;

// STEP 的静态实例只在变换上有差异。相同几何和材质只需预热一次。
// 限制每批的几何字节数和绘制数，大网格仍独占一次提交。
function* uploadBatches(children: Renderable[], step: boolean) {
  const seen = new Map<Mesh["geometry"], Set<Mesh["material"]>>();
  let batch: Renderable[] = [];
  let bytes = 0;
  for (const child of children) {
    if (!step) {
      yield [child];
      continue;
    }
    const { geometry, material } = child;
    let materials = seen.get(geometry);
    if (materials?.has(material)) continue;
    if (!materials) {
      materials = new Set();
      seen.set(geometry, materials);
    }
    materials.add(material);
    const size = Object.values(geometry.attributes).reduce(
      (total, attr) => total + attr.array.byteLength,
      geometry.index?.array.byteLength ?? 0,
    );
    if (batch.length && (batch.length >= 16 || bytes + size > 4 * 1024 * 1024)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    bytes += size;
    batch.push(child);
  }
  if (batch.length) yield batch;
}

const makeProbe = (child: Renderable, scene: Scene) => {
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
  return probe;
};

export const warmModelForDisplay = async (
  object: Object3D,
  renderer: WebGLRenderer,
  scene: Scene,
  camera: PerspectiveCamera,
  signal: AbortSignal,
  step = false,
) => {
  const renderables: Renderable[] = [];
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
    for (const batch of uploadBatches(renderables, step)) {
      signal.throwIfAborted();
      const probes = batch.map((child) => makeProbe(child, scene));
      const probe = probes.length === 1 ? probes[0] : new Group().add(...probes);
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
      for (const material of batch.flatMap((child) => child.material)) {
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
