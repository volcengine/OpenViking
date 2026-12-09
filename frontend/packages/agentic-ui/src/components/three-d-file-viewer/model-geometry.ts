/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  Box3,
  BufferAttribute,
  type BufferGeometry,
  Material,
  Mesh,
  Line,
  Points,
  Skeleton,
  SkinnedMesh,
  Object3D,
  Texture,
  Vector3,
} from "three";
import type { ThreeDGeometryOptions, ThreeDModelStats } from "./types";
const DEFAULT_NORMAL_CREASE_ANGLE = 60;
const DEFAULT_NORMAL_SMOOTHING_ITERATIONS = 2;
const DEFAULT_NORMAL_SMOOTHING_STRENGTH = 0.6;
const POSITION_WELD_TOLERANCE = 1e-6;

/**
 * Smooths the source normals across neighboring triangles. Vertices duplicated
 * by UV or material seams are welded for shading when their source normals fall
 * within the crease angle, while positions and texture attributes stay intact.
 */
export const smoothGeometryNormals = (
  geometry: BufferGeometry,
  creaseAngle = DEFAULT_NORMAL_CREASE_ANGLE,
  iterations = DEFAULT_NORMAL_SMOOTHING_ITERATIONS,
  strength = DEFAULT_NORMAL_SMOOTHING_STRENGTH,
) => {
  const position = geometry.getAttribute("position");
  if (!position || position.itemSize < 3 || position.count < 3) return false;
  if (geometry.morphAttributes.normal?.length) return false;

  if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
  const sourceNormal = geometry.getAttribute("normal");
  if (!sourceNormal) return false;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < position.count; index += 1) {
    const x = position.getX(index);
    const y = position.getY(index);
    const z = position.getZ(index);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  }
  const modelScale = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1);
  const inverseTolerance = 1 / (modelScale * POSITION_WELD_TOLERANCE);
  const clampedCreaseAngle = Math.min(180, Math.max(0, creaseAngle));
  const creaseDot = Math.cos((clampedCreaseAngle * Math.PI) / 180);
  const positionClusters = new Map<string, number | number[]>();
  const referenceX: number[] = [];
  const referenceY: number[] = [];
  const referenceZ: number[] = [];
  const sourceSumX: number[] = [];
  const sourceSumY: number[] = [];
  const sourceSumZ: number[] = [];
  const vertexClusters = new Int32Array(position.count);
  const matchesCluster = (
    clusterIndex: number,
    x: number,
    y: number,
    z: number,
  ) =>
    x * referenceX[clusterIndex] +
      y * referenceY[clusterIndex] +
      z * referenceZ[clusterIndex] >=
    creaseDot;
  for (let vertexIndex = 0; vertexIndex < position.count; vertexIndex += 1) {
    let nx = sourceNormal.getX(vertexIndex);
    let ny = sourceNormal.getY(vertexIndex);
    let nz = sourceNormal.getZ(vertexIndex);
    const normalLength = Math.hypot(nx, ny, nz);
    if (normalLength > 0) {
      nx /= normalLength;
      ny /= normalLength;
      nz /= normalLength;
    }
    const key = `${Math.round(position.getX(vertexIndex) * inverseTolerance)}:${Math.round(position.getY(vertexIndex) * inverseTolerance)}:${Math.round(position.getZ(vertexIndex) * inverseTolerance)}`;
    const candidates = positionClusters.get(key);
    let matchedCluster = -1;
    if (typeof candidates === "number") {
      if (matchesCluster(candidates, nx, ny, nz)) {
        matchedCluster = candidates;
      }
    } else if (candidates) {
      for (const clusterIndex of candidates) {
        if (matchesCluster(clusterIndex, nx, ny, nz)) {
          matchedCluster = clusterIndex;
          break;
        }
      }
    }
    if (matchedCluster < 0) {
      matchedCluster = referenceX.length;
      referenceX.push(nx);
      referenceY.push(ny);
      referenceZ.push(nz);
      sourceSumX.push(nx);
      sourceSumY.push(ny);
      sourceSumZ.push(nz);
      if (candidates === undefined) {
        positionClusters.set(key, matchedCluster);
      } else if (typeof candidates === "number") {
        positionClusters.set(key, [candidates, matchedCluster]);
      } else {
        candidates.push(matchedCluster);
      }
    } else {
      sourceSumX[matchedCluster] += nx;
      sourceSumY[matchedCluster] += ny;
      sourceSumZ[matchedCluster] += nz;
    }
    vertexClusters[vertexIndex] = matchedCluster;
  }

  const indexAttribute = geometry.getIndex();
  const indexCount = indexAttribute?.count ?? position.count;
  const getVertexIndex = (offset: number) =>
    indexAttribute ? indexAttribute.getX(offset) : offset;
  let currentX = new Float32Array(referenceX.length);
  let currentY = new Float32Array(referenceX.length);
  let currentZ = new Float32Array(referenceX.length);
  for (
    let clusterIndex = 0;
    clusterIndex < referenceX.length;
    clusterIndex += 1
  ) {
    let nx = sourceSumX[clusterIndex];
    let ny = sourceSumY[clusterIndex];
    let nz = sourceSumZ[clusterIndex];
    const normalLength = Math.hypot(nx, ny, nz);
    if (normalLength > 0) {
      nx /= normalLength;
      ny /= normalLength;
      nz /= normalLength;
    } else {
      nx = referenceX[clusterIndex];
      ny = referenceY[clusterIndex];
      nz = referenceZ[clusterIndex];
    }
    currentX[clusterIndex] = nx;
    currentY[clusterIndex] = ny;
    currentZ[clusterIndex] = nz;
  }

  const smoothingIterations = Math.min(8, Math.max(0, Math.round(iterations)));
  const smoothingStrength = Math.min(1, Math.max(0, strength));
  for (let pass = 0; pass < smoothingIterations; pass += 1) {
    const neighborX = new Float32Array(referenceX.length);
    const neighborY = new Float32Array(referenceX.length);
    const neighborZ = new Float32Array(referenceX.length);
    const neighborCount = new Uint32Array(referenceX.length);
    const connectClusters = (first: number, second: number) => {
      const firstCluster = vertexClusters[first];
      const secondCluster = vertexClusters[second];
      if (firstCluster === secondCluster) return;
      const normalDot =
        currentX[firstCluster] * currentX[secondCluster] +
        currentY[firstCluster] * currentY[secondCluster] +
        currentZ[firstCluster] * currentZ[secondCluster];
      if (normalDot < creaseDot) return;
      neighborX[firstCluster] += currentX[secondCluster];
      neighborY[firstCluster] += currentY[secondCluster];
      neighborZ[firstCluster] += currentZ[secondCluster];
      neighborCount[firstCluster] += 1;
      neighborX[secondCluster] += currentX[firstCluster];
      neighborY[secondCluster] += currentY[firstCluster];
      neighborZ[secondCluster] += currentZ[firstCluster];
      neighborCount[secondCluster] += 1;
    };
    for (let offset = 0; offset + 2 < indexCount; offset += 3) {
      const a = getVertexIndex(offset);
      const b = getVertexIndex(offset + 1);
      const c = getVertexIndex(offset + 2);
      connectClusters(a, b);
      connectClusters(b, c);
      connectClusters(c, a);
    }

    const nextX = new Float32Array(referenceX.length);
    const nextY = new Float32Array(referenceX.length);
    const nextZ = new Float32Array(referenceX.length);
    for (
      let clusterIndex = 0;
      clusterIndex < referenceX.length;
      clusterIndex += 1
    ) {
      const count = neighborCount[clusterIndex];
      if (count === 0 || smoothingStrength === 0) {
        nextX[clusterIndex] = currentX[clusterIndex];
        nextY[clusterIndex] = currentY[clusterIndex];
        nextZ[clusterIndex] = currentZ[clusterIndex];
        continue;
      }
      let averageX = neighborX[clusterIndex] / count;
      let averageY = neighborY[clusterIndex] / count;
      let averageZ = neighborZ[clusterIndex] / count;
      const averageLength = Math.hypot(averageX, averageY, averageZ);
      if (averageLength > 0) {
        averageX /= averageLength;
        averageY /= averageLength;
        averageZ /= averageLength;
      }
      let nx =
        currentX[clusterIndex] * (1 - smoothingStrength) +
        averageX * smoothingStrength;
      let ny =
        currentY[clusterIndex] * (1 - smoothingStrength) +
        averageY * smoothingStrength;
      let nz =
        currentZ[clusterIndex] * (1 - smoothingStrength) +
        averageZ * smoothingStrength;
      const normalLength = Math.hypot(nx, ny, nz);
      if (normalLength > 0) {
        nx /= normalLength;
        ny /= normalLength;
        nz /= normalLength;
      }
      nextX[clusterIndex] = nx;
      nextY[clusterIndex] = ny;
      nextZ[clusterIndex] = nz;
    }
    currentX = nextX;
    currentY = nextY;
    currentZ = nextZ;
  }

  const normals = new Float32Array(position.count * 3);
  for (let vertexIndex = 0; vertexIndex < position.count; vertexIndex += 1) {
    const clusterIndex = vertexClusters[vertexIndex];
    const offset = vertexIndex * 3;
    normals[offset] = currentX[clusterIndex];
    normals[offset + 1] = currentY[clusterIndex];
    normals[offset + 2] = currentZ[clusterIndex];
  }
  geometry.setAttribute("normal", new BufferAttribute(normals, 3));
  if (geometry.getAttribute("tangent")) geometry.deleteAttribute("tangent");
  return true;
};

export const prepareModel = (
  object: Object3D,
  geometryOptions: ThreeDGeometryOptions = {},
) => {
  const processedGeometries = new Set<BufferGeometry>();
  object.traverse((child) => {
    if (child instanceof Mesh) {
      if (!processedGeometries.has(child.geometry)) {
        processedGeometries.add(child.geometry);
        const smoothed =
          (geometryOptions.smoothNormals ?? true) &&
          smoothGeometryNormals(
            child.geometry,
            geometryOptions.normalCreaseAngle,
            geometryOptions.normalSmoothingIterations,
            geometryOptions.normalSmoothingStrength,
          );
        if (!smoothed && !child.geometry.getAttribute("normal")) {
          child.geometry.computeVertexNormals();
        }
      }
      child.castShadow = true;
      child.receiveShadow = true;
    }
  });

  const bounds = new Box3().setFromObject(object);
  if (bounds.isEmpty()) {
    return { center: new Vector3(), radius: 1 };
  }
  const center = bounds.getCenter(new Vector3());
  const size = bounds.getSize(new Vector3());
  const radius = Math.max(size.length() / 2, 0.001);
  object.position.sub(center);
  return { center, radius };
};

export const getModelStats = (object: Object3D): ThreeDModelStats => {
  const stats = { triangles: 0, vertices: 0 };
  object.traverse((child) => {
    if (!(child instanceof Mesh)) {
      return;
    }
    const vertices = child.geometry.getAttribute("position")?.count ?? 0;
    stats.vertices += vertices;
    stats.triangles += Math.floor(
      (child.geometry.index?.count ?? vertices) / 3,
    );
  });
  return stats;
};

export const disposeModel = (object: Object3D) => {
  const geometries = new Set<BufferGeometry>();
  const skeletons = new Set<Skeleton>();
  const textures = new Set<Texture>();
  const materials = new Set<Material>();
  object.traverse((child) => {
    if (child instanceof SkinnedMesh && child.skeleton instanceof Skeleton)
      skeletons.add(child.skeleton);
    if (
      !(
        child instanceof Mesh ||
        child instanceof Line ||
        child instanceof Points
      )
    ) {
      return;
    }
    geometries.add(child.geometry);
    const childMaterials = Array.isArray(child.material)
      ? child.material
      : [child.material];
    childMaterials.forEach((material) => {
      materials.add(material);
      Object.values(material).forEach((value) => {
        if (value instanceof Texture) textures.add(value);
      });
    });
  });
  geometries.forEach((geometry) => geometry.dispose());
  skeletons.forEach((skeleton) => skeleton.dispose());
  textures.forEach((texture) => texture.dispose());
  materials.forEach((material) => material.dispose());
};
