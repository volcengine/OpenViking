/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  BufferGeometry,
  InstancedMesh,
  Mesh,
  Points,
  Line,
  Texture,
  type Object3D,
} from "three";

export { STEP_BYTES } from "../file-viewer/adapters/step/detect";

// 文件字节数不能代表解码后的规模；限制传输、CPU 分配和单次 GPU 上传。
export const MODEL_LIMITS = {
  fileBytes: 80 * 1024 * 1024,
  resourceBytes: 128 * 1024 * 1024,
  geometryBytes: 128 * 1024 * 1024,
  attributeBytes: 8 * 1024 * 1024,
  geometryUploadBytes: 16 * 1024 * 1024,
  metadataBytes: 2 * 1024 * 1024,
  vertices: 2_000_000,
  triangles: 2_000_000,
  nodes: 10_000,
  depth: 128,
  drawCalls: 512,
  materials: 256,
  textures: 64,
  texturePixels: 16_777_216,
  textureDimension: 4096,
  textureUploadBytes: 16 * 1024 * 1024,
  textureHeaderBytes: 1024 * 1024,
} as const;

export const modelLimitError = () =>
  Object.assign(new Error("模型规模超出当前预览上限，请下载后查看。"), {
    downloadReason: "3d-security-limit" as const,
  });

export const workerUnavailableError = (cause?: unknown) =>
  Object.assign(
    new Error("当前环境无法在后台预览此 3D 文件，请下载后查看。", { cause }),
    { downloadReason: "3d-worker-unavailable" as const },
  );

export const modelNodes = (object: Object3D) => {
  const nodes: Object3D[] = [];
  const stack = [{ object, depth: 0 }];
  while (stack.length) {
    const next = stack.pop()!;
    if (
      next.depth > MODEL_LIMITS.depth ||
      nodes.length + stack.length >= MODEL_LIMITS.nodes
    )
      throw modelLimitError();
    nodes.push(next.object);
    for (const child of next.object.children)
      stack.push({ object: child, depth: next.depth + 1 });
  }
  return nodes;
};

export const validateModel = (object: Object3D) => {
  const nodes = modelNodes(object);
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<import("three").Material>();
  const textures = new Set<Texture>();
  let vertices = 0,
    triangles = 0,
    bytes = 0,
    calls = 0;
  const buffers = new Set<ArrayBufferLike>();
  for (const node of nodes) {
    if (
      !(node instanceof Mesh || node instanceof Line || node instanceof Points)
    )
      continue;
    const geometry = node.geometry;
    const count = node instanceof InstancedMesh ? node.count : 1;
    vertices += (geometry.getAttribute("position")?.count ?? 0) * count;
    triangles +=
      ((geometry.index?.count ??
        geometry.getAttribute("position")?.count ??
        0) /
        3) *
      count;
    calls += Math.max(1, geometry.groups.length);
    if (
      vertices > MODEL_LIMITS.vertices ||
      triangles > MODEL_LIMITS.triangles ||
      calls > MODEL_LIMITS.drawCalls
    )
      throw modelLimitError();
    if (!geometries.has(geometry)) {
      geometries.add(geometry);
      const attributes = [
        ...Object.values(geometry.attributes),
        geometry.index,
        ...Object.values(geometry.morphAttributes).flat(),
      ];
      let uploadBytes = 0;
      for (const attribute of attributes) {
        if (!attribute) continue;
        const array = attribute.array;
        uploadBytes += array.byteLength;
        if (uploadBytes > MODEL_LIMITS.geometryUploadBytes)
          throw modelLimitError();
        if (array.byteLength > MODEL_LIMITS.attributeBytes)
          throw modelLimitError();
        if (!buffers.has(array.buffer)) {
          bytes += array.buffer.byteLength;
          buffers.add(array.buffer);
        }
        if (bytes > MODEL_LIMITS.geometryBytes) throw modelLimitError();
        for (let i = 0; i < array.length; i += 1) {
          if (!Number.isFinite(array[i]))
            throw new Error("3D geometry contains invalid values.");
        }
      }
      if (geometry.index) {
        const positions = geometry.getAttribute("position")?.count ?? 0;
        for (const index of geometry.index.array) {
          if (!Number.isInteger(index) || index < 0 || index >= positions)
            throw new Error("3D geometry contains invalid indices.");
        }
      }
    }
    for (const material of Array.isArray(node.material)
      ? node.material
      : [node.material]) {
      materials.add(material);
      for (const value of Object.values(material))
        if (value instanceof Texture) textures.add(value);
    }
  }
  if (
    materials.size > MODEL_LIMITS.materials ||
    textures.size > MODEL_LIMITS.textures
  )
    throw modelLimitError();
  let pixels = 0;
  const sources = new Set<unknown>();
  for (const texture of textures) {
    const image = texture.image as
      | { width?: number; height?: number }
      | undefined;
    if (!image || sources.has(image)) continue;
    sources.add(image);
    const width = image.width ?? 0,
      height = image.height ?? 0;
    const imageBytes =
      "data" in image && ArrayBuffer.isView(image.data)
        ? image.data.byteLength
        : width * height * 4;
    pixels += width * height;
    if (
      imageBytes > MODEL_LIMITS.textureUploadBytes ||
      width > MODEL_LIMITS.textureDimension ||
      height > MODEL_LIMITS.textureDimension ||
      pixels > MODEL_LIMITS.texturePixels
    )
      throw modelLimitError();
  }
  return { nodes, geometries, materials, textures };
};
