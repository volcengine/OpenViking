/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type {
  GeometryKernelImportResult,
  GeometryKernelNode,
} from "@file-viewer/geometry-engine";
import {
  BufferAttribute,
  BufferGeometry,
  Box3,
  Color,
  DoubleSide,
  Group,
  Mesh,
  MeshStandardMaterial,
  Sphere,
  Vector3,
} from "three";
import type { ThreeDFileSource } from "./types";
import { runModelTasks, type ModelLoadPhase } from "./model-loading";
import { importStepGeometry, workerUnavailable } from "./step-worker-client";

const MAX_VERTICES = 5_000_000;
const MAX_TRIANGLES = 4_000_000;
const MAX_NODES = 50_000;
const MAX_DEPTH = 256;

const corrupt = () => new Error("STEP geometry is corrupt or unsupported.");
const securityLimit = () =>
  new Error("STEP geometry exceeds the 3D security limit.");

const readColor = (color?: readonly number[] | null) => {
  if (!color || color.length < 3) return new Color(0x4f8fba);
  if (color.slice(0, 3).some((value) => !Number.isFinite(value)))
    throw corrupt();
  return new Color().setRGB(...(color.slice(0, 3) as [number, number, number]));
};

/** 保留 OCCT 输出的装配层级和面颜色，转换前先限制几何规模。 */
function* stepObjectTasks(
  result: GeometryKernelImportResult,
): Generator<void, Group> {
  if (!result.success || !result.meshes?.length) throw corrupt();
  let vertices = 0;
  let triangles = 0;
  for (const mesh of result.meshes) {
    const positions = mesh.attributes?.position?.array;
    const indices = mesh.index?.array;
    if (
      !positions ||
      !indices ||
      Boolean(positions.length) !== Boolean(indices.length) ||
      positions.length % 3 ||
      indices.length % 3
    ) {
      throw corrupt();
    }
    vertices += positions.length / 3;
    triangles += indices.length / 3;
    if (
      vertices > MAX_VERTICES ||
      triangles > MAX_TRIANGLES ||
      result.meshes.length > MAX_NODES
    ) {
      throw securityLimit();
    }
    for (let i = 0; i < positions.length; i += 1) {
      if (!Number.isFinite(Math.fround(positions[i]))) throw corrupt();
      if (i % 16384 === 0) yield;
    }
    for (let i = 0; i < indices.length; i += 1) {
      if (
        !Number.isInteger(indices[i]) ||
        indices[i] < 0 ||
        indices[i] >= positions.length / 3
      ) {
        throw corrupt();
      }
      if (i % 16384 === 0) yield;
    }
    const normals = mesh.attributes.normal?.array;
    if (normals) {
      if (normals.length !== positions.length) throw corrupt();
      for (let i = 0; i < normals.length; i += 1) {
        if (!Number.isFinite(normals[i])) throw corrupt();
        if (i % 16384 === 0) yield;
      }
    }
    for (const face of mesh.brep_faces ?? []) {
      if (
        !Number.isInteger(face.first) ||
        !Number.isInteger(face.last) ||
        face.first < 0 ||
        face.first > indices.length / 3 ||
        // OCCT 用 last === first - 1 表示没有三角化结果的面。
        face.last < face.first - 1 ||
        face.last >= indices.length / 3
      ) {
        throw corrupt();
      }
      yield;
    }
  }
  if (!triangles) throw corrupt();

  const geometries: BufferGeometry[] = [];
  const materials: MeshStandardMaterial[] = [];
  const meshes: Array<Mesh | Group> = [];
  const root = new Group();
  let complete = false;
  try {
    for (const mesh of result.meshes) {
      // OCCT 可能输出完全未三角化的零件；保留索引与名称，不创建空 GPU 网格。
      if (!mesh.index.array.length) {
        const group = new Group();
        group.name = mesh.name ?? "";
        meshes.push(group);
        yield;
        continue;
      }
      const geometry = new BufferGeometry();
      geometries.push(geometry);
      geometry.setAttribute(
        "position",
        new BufferAttribute(
          mesh.attributes.position.array instanceof Float32Array
            ? mesh.attributes.position.array
            : Float32Array.from(mesh.attributes.position.array),
          3,
        ),
      );
      geometry.setIndex(
        new BufferAttribute(
          mesh.index.array instanceof Uint32Array
            ? mesh.index.array
            : Uint32Array.from(mesh.index.array),
          1,
        ),
      );
      if (mesh.attributes.normal) {
        geometry.setAttribute(
          "normal",
          new BufferAttribute(
            mesh.attributes.normal.array instanceof Float32Array
              ? mesh.attributes.normal.array
              : Float32Array.from(mesh.attributes.normal.array),
            3,
          ),
        );
      } else {
        yield* stepNormalTasks(geometry);
      }
      // 顶点颜色保留 CAD 面颜色，同时避免每个面单独创建材质和 draw call。
      const defaultColor = readColor(mesh.color);
      const colors = new Float32Array(mesh.attributes.position.array.length);
      for (let i = 0; i < colors.length; i += 3) {
        defaultColor.toArray(colors, i);
        if (i % 12288 === 0) yield;
      }
      for (const face of mesh.brep_faces ?? []) {
        yield;
        if (!face.color || face.last < face.first) continue;
        const color = readColor(face.color);
        for (let i = face.first * 3; i < (face.last + 1) * 3; i += 1) {
          color.toArray(colors, mesh.index.array[i] * 3);
          if (i % 12288 === 0) yield;
        }
      }
      geometry.setAttribute("color", new BufferAttribute(colors, 3));
      const positions = geometry.getAttribute("position");
      const min = new Vector3(Infinity, Infinity, Infinity);
      const max = new Vector3(-Infinity, -Infinity, -Infinity);
      for (let i = 0; i < positions.count; i += 1) {
        min.x = Math.min(min.x, positions.getX(i));
        min.y = Math.min(min.y, positions.getY(i));
        min.z = Math.min(min.z, positions.getZ(i));
        max.x = Math.max(max.x, positions.getX(i));
        max.y = Math.max(max.y, positions.getY(i));
        max.z = Math.max(max.z, positions.getZ(i));
        if (i % 4096 === 0) yield;
      }
      geometry.boundingBox = new Box3(min, max);
      geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(
        new Sphere(),
      );
      const material = new MeshStandardMaterial({
        vertexColors: true,
        side: DoubleSide,
        metalness: 0.06,
        roughness: 0.72,
      });
      materials.push(material);
      const object = new Mesh(geometry, material);
      object.name = mesh.name ?? "";
      meshes.push(object);
      yield;
    }

    const used = new Set<number>();
    let renderedVertices = 0;
    let renderedTriangles = 0;
    const addMesh = (parent: Group, index: number) => {
      if (!Number.isInteger(index) || !meshes[index]) throw corrupt();
      const mesh = meshes[index];
      if (mesh instanceof Mesh) {
        renderedVertices += mesh.geometry.getAttribute("position").count;
        renderedTriangles += mesh.geometry.index!.count / 3;
      }
      if (
        renderedVertices > MAX_VERTICES ||
        renderedTriangles > MAX_TRIANGLES
      ) {
        throw securityLimit();
      }
      parent.add(used.has(index) ? mesh.clone() : mesh);
      used.add(index);
    };
    const stack: Array<{
      node: GeometryKernelNode;
      parent: Group;
      depth: number;
    }> = [];
    if (result.root) stack.push({ node: result.root, parent: root, depth: 0 });
    let nodeCount = 0;
    let meshCount = 0;
    while (stack.length) {
      const { node, parent, depth } = stack.pop()!;
      if (nodeCount % 128 === 0) yield;
      nodeCount += 1;
      meshCount += node.meshes.length;
      if (
        nodeCount + stack.length + node.children.length > MAX_NODES ||
        meshCount > MAX_NODES ||
        depth > MAX_DEPTH
      )
        throw securityLimit();
      const group = new Group();
      group.name = node.name ?? "";
      parent.add(group);
      for (let index = 0; index < node.meshes.length; index += 1) {
        addMesh(group, node.meshes[index]);
        if (index % 128 === 0) yield;
      }
      for (const child of node.children)
        stack.push({ node: child, parent: group, depth: depth + 1 });
    }
    for (let index = 0; index < meshes.length; index += 1) {
      if (!used.has(index)) addMesh(root, index);
      if (index % 128 === 0) yield;
    }
    complete = true;
    return root;
  } finally {
    if (!complete) {
      geometries.forEach((geometry) => geometry.dispose());
      materials.forEach((material) => material.dispose());
    }
  }
}

function* stepNormalTasks(geometry: BufferGeometry): Generator<void, void> {
  const position = geometry.getAttribute("position");
  const index = geometry.index!;
  const normals = new Float32Array(position.count * 3);
  const normal = new BufferAttribute(normals, 3);
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3();
  for (let i = 0; i < index.count; i += 3) {
    const ia = index.getX(i),
      ib = index.getX(i + 1),
      ic = index.getX(i + 2);
    a.fromBufferAttribute(position, ia);
    b.fromBufferAttribute(position, ib);
    c.fromBufferAttribute(position, ic);
    c.sub(b).cross(a.sub(b));
    for (const vertex of [ia, ib, ic]) {
      normal.setXYZ(
        vertex,
        normal.getX(vertex) + c.x,
        normal.getY(vertex) + c.y,
        normal.getZ(vertex) + c.z,
      );
    }
    if (i % 12288 === 0) yield;
  }
  for (let i = 0; i < position.count; i += 1) {
    a.fromBufferAttribute(normal, i).normalize();
    normal.setXYZ(i, a.x, a.y, a.z);
    if (i % 4096 === 0) yield;
  }
  geometry.setAttribute("normal", normal);
}

/** 同步入口用于纯几何转换；实际预览始终使用分片入口。 */
export const createStepObject = (result: GeometryKernelImportResult): Group => {
  const tasks = stepObjectTasks(result);
  let next = tasks.next();
  while (!next.done) next = tasks.next();
  return next.value;
};

export const createStepObjectAsync = (
  result: GeometryKernelImportResult,
  signal?: AbortSignal,
) => runModelTasks(stepObjectTasks(result), signal);

export const loadStepModel = async (
  source: ThreeDFileSource,
  signal?: AbortSignal,
  onPhase?: (phase: ModelLoadPhase) => void,
  onProgress?: (progress: number) => void,
  maxFileBytes: number | false = 80 * 1024 * 1024,
) => {
  signal?.throwIfAborted();
  if (typeof Worker !== "function") throw workerUnavailable();
  if (
    typeof source !== "string" &&
    maxFileBytes !== false &&
    source.size > maxFileBytes
  )
    throw securityLimit();
  const result = await importStepGeometry(source, {
    signal,
    onPhase,
    onProgress,
    maxFileBytes,
  });
  signal?.throwIfAborted();
  onPhase?.("preparing");
  return createStepObjectAsync(result, signal);
};
