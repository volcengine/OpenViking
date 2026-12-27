/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  BufferAttribute,
  CanvasTexture,
  DataTexture,
  DoubleSide,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  LinearFilter,
  Mesh,
  NearestFilter,
  RGBAFormat,
  ShaderMaterial,
  Vector2,
  Vector3,
  type Object3D,
  type Scene,
  type Texture,
} from "three";
import type {
  CadBounds,
  CadPrimitiveBatch,
  CadText,
  PreparedCadGeometry,
} from "../types";
import { CAD_MAX_BATCHES } from "../limits";
import type { CadGpuLease } from "./gpu-budget";
import { CadRenderLimitError, nextCadFrame } from "./scheduler";
import { ATLAS_SIZE, MAX_ATLAS_COUNT, srgbToLinear } from "./view";
import {
  CAD_LAYER_TEXTURE_SIZE,
  cadInstanceFragment,
  cadInstanceVertex,
} from "./instance-shaders";
import {
  registerCadDrawControl,
  setCadObjectContent,
  type CadDrawPhase,
} from "./draw-phase";

const INSTANCE_CHUNK_SIZE = 4096;
const INSTANCE_BYTES = 78;
export interface CadSceneResources {
  bounds: CadBounds;
  setTheme: (theme: "light" | "dark") => void;
  setLayerVisible: (id: string, visible: boolean) => void;
  setThreeDimensional: (enabled: boolean) => void;
  setViewport: (width: number, height: number) => void;
  dispose: () => void;
}
interface InstanceBatch {
  a: number[];
  b: number[];
  c: number[];
  colorA: number[];
  colorB: number[];
  colorC: number[];
  adaptive: number[];
  kinds: number[];
  layers: number[];
  mask: number;
}
const emptyBatch = (): InstanceBatch => ({
  a: [],
  b: [],
  c: [],
  colorA: [],
  colorB: [],
  colorC: [],
  adaptive: [],
  kinds: [],
  layers: [],
  mask: 0,
});

/** 按 CAD 顺序合并线、面和字形；图层切换仅更新有界可见性纹理。 */
export async function populateCadScene(
  scene: Scene,
  prepared: PreparedCadGeometry,
  signal: AbortSignal,
  onProgress: (
    value: number,
    pending: readonly Object3D[],
  ) => void | Promise<void>,
  lease?: CadGpuLease,
): Promise<CadSceneResources> {
  const boundsMin: [number, number, number] = [...prepared.bounds.min];
  const boundsMax: [number, number, number] = [...prepared.bounds.max];
  const bounds: CadBounds = { min: boundsMin, max: boundsMax };
  const geometries: InstancedBufferGeometry[] = [];
  const materials: ShaderMaterial[] = [];
  const textures: Texture[] = [];
  const objects: Object3D[] = [];
  let unsubmitted: Object3D[] = [];
  const foreground = new Vector3(0, 0, 0);
  let disposed = false;
  let threeDimensional = false;
  let phase: CadDrawPhase = 0;
  let unregister = () => {};
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unregister();
    for (const object of objects) scene.remove(object);
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    for (const texture of textures) {
      texture.dispose();
      if (texture.image instanceof HTMLCanvasElement)
        texture.image.width = texture.image.height = 0;
    }
    objects.length = geometries.length = materials.length = textures.length = 0;
  };
  signal.addEventListener("abort", dispose, { once: true });
  try {
    const layerIds = new Map<string, number>();
    const visibility = new Uint8Array(4096 * 4).fill(255);
    const layerIndex = (id: string) => {
      const existing = layerIds.get(id);
      if (existing !== undefined) return existing;
      if (layerIds.size >= 4096)
        throw new CadRenderLimitError(
          "CAD layer count exceeds the display budget.",
        );
      const index = layerIds.size;
      layerIds.set(id, index);
      return index;
    };
    for (const layer of prepared.layers) {
      const index = layerIndex(layer.id);
      visibility[index * 4] = layer.visible ? 255 : 0;
    }
    lease?.reserve(visibility.byteLength + 4);
    const visibilityTexture = new DataTexture(
      visibility,
      CAD_LAYER_TEXTURE_SIZE,
      CAD_LAYER_TEXTURE_SIZE,
      RGBAFormat,
    );
    visibilityTexture.minFilter = visibilityTexture.magFilter = NearestFilter;
    visibilityTexture.needsUpdate = true;
    const emptyTexture = new DataTexture(
      new Uint8Array([255, 255, 255, 0]),
      1,
      1,
      RGBAFormat,
    );
    emptyTexture.needsUpdate = true;
    textures.push(visibilityTexture, emptyTexture);
    const atlasUniforms = Array.from({ length: MAX_ATLAS_COUNT }, () => ({
      value: emptyTexture as Texture,
    }));
    const uniforms = {
      viewport: { value: new Vector2(1, 1) },
      cadForeground: { value: foreground },
      cadVisibility: { value: visibilityTexture },
      cadPhase: { value: 0 as CadDrawPhase },
      cadAtlas0: atlasUniforms[0],
      cadAtlas1: atlasUniforms[1],
      cadAtlas2: atlasUniforms[2],
      cadAtlas3: atlasUniforms[3],
      cadAtlas4: atlasUniforms[4],
      cadAtlas5: atlasUniforms[5],
      cadAtlas6: atlasUniforms[6],
      cadAtlas7: atlasUniforms[7],
    };
    const setPhase = (next: CadDrawPhase) => {
      phase = next;
      uniforms.cadPhase.value = next;
      for (const material of materials) {
        material.depthTest = threeDimensional;
        material.depthWrite = threeDimensional && next !== 2;
        material.uniformsNeedUpdate = true;
      }
    };
    unregister = registerCadDrawControl(scene, {
      isThreeDimensional: () => threeDimensional,
      setPhase,
    });
    let instances = emptyBatch();
    const flush = () => {
      const count = instances.kinds.length;
      if (!count) return;
      if (objects.length >= CAD_MAX_BATCHES)
        throw new CadRenderLimitError(
          "CAD scene exceeds the drawable-object budget.",
        );
      lease?.reserve(count * INSTANCE_BYTES + 72 + 256);
      const geometry = new InstancedBufferGeometry();
      geometries.push(geometry);
      geometry.setAttribute(
        "position",
        new BufferAttribute(
          new Float32Array([
            0, 0, 0, 1, 0, 0, 2, 0, 0, 0, 0, 0, 2, 0, 0, 3, 0, 0,
          ]),
          3,
        ),
      );
      for (const [name, values] of [
        ["cadA", instances.a],
        ["cadB", instances.b],
        ["cadC", instances.c],
        ["cadColorA", instances.colorA],
        ["cadColorB", instances.colorB],
        ["cadColorC", instances.colorC],
      ] as const)
        geometry.setAttribute(
          name,
          new InstancedBufferAttribute(new Float32Array(values), 3),
        );
      geometry.setAttribute(
        "cadAdaptive",
        new InstancedBufferAttribute(new Uint8Array(instances.adaptive), 3),
      );
      geometry.setAttribute(
        "cadKind",
        new InstancedBufferAttribute(new Uint8Array(instances.kinds), 1),
      );
      geometry.setAttribute(
        "cadLayer",
        new InstancedBufferAttribute(new Uint16Array(instances.layers), 1),
      );
      geometry.instanceCount = count;
      const material = new ShaderMaterial({
        vertexShader: cadInstanceVertex,
        fragmentShader: cadInstanceFragment,
        uniforms,
        transparent: true,
        depthTest: threeDimensional,
        depthWrite: threeDimensional && phase !== 2,
        side: DoubleSide,
        forceSinglePass: true,
      });
      materials.push(material);
      const object = new Mesh(geometry, material);
      object.renderOrder = objects.length;
      object.frustumCulled = false;
      setCadObjectContent(object, instances.mask);
      objects.push(object);
      unsubmitted.push(object);
      scene.add(object);
      instances = emptyBatch();
    };
    const linearValues = new Map<number, number>();
    const linear = (value: number) => {
      const cached = linearValues.get(value);
      if (cached !== undefined) return cached;
      const result = srgbToLinear(value);
      if (linearValues.size < 1024) linearValues.set(value, result);
      return result;
    };
    const pushPoint = (
      target: number[],
      source: ArrayLike<number>,
      offset: number,
    ) => target.push(source[offset], source[offset + 1], source[offset + 2]);
    const pushColor = (
      target: number[],
      source: ArrayLike<number>,
      offset: number,
    ) =>
      target.push(
        linear(source[offset]),
        linear(source[offset + 1]),
        linear(source[offset + 2]),
      );
    const addPrimitive = (
      batch: CadPrimitiveBatch,
      offset: number,
      kind: number,
      index: number,
    ) => {
      pushPoint(instances.a, batch.positions, offset);
      pushPoint(instances.b, batch.positions, offset + 3);
      pushPoint(
        instances.c,
        batch.positions,
        kind === 0 ? offset + 3 : offset + 6,
      );
      pushColor(instances.colorA, batch.colors, offset);
      pushColor(instances.colorB, batch.colors, offset + 3);
      pushColor(
        instances.colorC,
        batch.colors,
        kind === 0 ? offset + 3 : offset + 6,
      );
      const vertex = offset / 3;
      instances.adaptive.push(
        batch.adaptiveColors?.[vertex] ?? 0,
        batch.adaptiveColors?.[vertex + 1] ?? 0,
        batch.adaptiveColors?.[vertex + (kind === 0 ? 1 : 2)] ?? 0,
      );
      instances.kinds.push(kind);
      instances.layers.push(index);
      instances.mask |= 1;
      if (instances.kinds.length >= INSTANCE_CHUNK_SIZE) flush();
    };
    interface Atlas {
      index: number;
      canvas: HTMLCanvasElement;
      context: CanvasRenderingContext2D;
      texture: CanvasTexture;
      x: number;
      y: number;
    }
    const atlases: Atlas[] = [];
    const createAtlas = (): Atlas => {
      if (atlases.length >= MAX_ATLAS_COUNT)
        throw new CadRenderLimitError(
          "CAD text exceeds the texture atlas budget.",
        );
      lease?.reserve(ATLAS_SIZE * ATLAS_SIZE * 4);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = ATLAS_SIZE;
      const context = canvas.getContext("2d");
      if (!context)
        throw new CadRenderLimitError("CAD text canvas is unavailable.");
      const texture = new CanvasTexture(canvas);
      texture.generateMipmaps = false;
      texture.minFilter = texture.magFilter = LinearFilter;
      textures.push(texture);
      atlasUniforms[atlases.length].value = texture;
      const atlas = {
        index: atlases.length,
        canvas,
        context,
        texture,
        x: 0,
        y: 0,
      };
      atlases.push(atlas);
      return atlas;
    };
    interface TextRegion {
      atlas: Atlas;
      textWidth: number;
      width: number;
      u0: number;
      u1: number;
      v0: number;
      v1: number;
    }
    const textRegions = new Map<string, TextRegion>();
    const getTextRegion = (value: string): TextRegion => {
      const cached = textRegions.get(value);
      if (cached) return cached;
      let atlas = atlases.at(-1) ?? createAtlas();
      atlas.context.font = "32px sans-serif";
      const textWidth = atlas.context.measureText(value).width;
      const width = Math.ceil(textWidth) + 8;
      const height = 48;
      if (width > ATLAS_SIZE)
        throw new CadRenderLimitError(
          "CAD label exceeds the texture width budget.",
        );
      if (atlas.x + width > ATLAS_SIZE) {
        atlas.x = 0;
        atlas.y += height;
      }
      if (atlas.y + height > ATLAS_SIZE) atlas = createAtlas();
      atlas.context.font = "32px sans-serif";
      atlas.context.fillStyle = "white";
      atlas.context.textBaseline = "alphabetic";
      atlas.context.fillText(value, atlas.x + 4, atlas.y + 36);
      const region = {
        atlas,
        textWidth,
        width,
        u0: atlas.x / ATLAS_SIZE,
        u1: (atlas.x + width) / ATLAS_SIZE,
        v0: 1 - (atlas.y + height) / ATLAS_SIZE,
        v1: 1 - atlas.y / ATLAS_SIZE,
      };
      atlas.x += width;
      atlas.texture.needsUpdate = true;
      textRegions.set(value, region);
      return region;
    };
    const graphemes =
      typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
        : undefined;
    const total =
      prepared.batches.reduce((sum, b) => sum + b.positions.length / 3, 0) +
      prepared.texts.reduce((sum, t) => sum + t.value.length, 0);
    let complete = 0;
    let started = performance.now();
    const checkpoint = async () => {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (performance.now() - started < 4) return;
      await onProgress(
        Math.min(0.95, complete / Math.max(1, total)),
        unsubmitted,
      );
      unsubmitted = [];
      await nextCadFrame(signal);
      started = performance.now();
    };
    const addText = async (text: CadText) => {
      if (
        !text.value.trim() ||
        !Number.isFinite(text.height) ||
        text.height <= 0
      )
        return;
      if (text.value.length > 16384)
        throw new CadRenderLimitError(
          "CAD label exceeds the text length budget.",
        );
      const xAxis = new Vector3(...text.direction);
      const xScale = xAxis.length();
      if (!Number.isFinite(xScale) || xScale === 0) return;
      xAxis.normalize();
      const yAxis = text.vertical
        ? new Vector3(...text.vertical).normalize()
        : new Vector3(...text.normal).cross(xAxis).normalize();
      const horizontal =
        text.horizontalAlignment === "center"
          ? 0.5
          : text.horizontalAlignment === "right"
            ? 1
            : 0;
      const index = layerIndex(text.layerId);
      const lines = text.value.split("\n");
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const chunks = graphemes
          ? Array.from(graphemes.segment(lines[lineIndex]), (p) => p.segment)
          : Array.from(lines[lineIndex]);
        const regions = chunks.map(getTextRegion);
        const totalWidth = regions.reduce(
          (sum, region) => sum + region.textWidth,
          0,
        );
        let advance = 0;
        for (const region of regions) {
          const origin = new Vector3(...text.position)
            .addScaledVector(
              xAxis,
              ((advance - 4 - totalWidth * horizontal) / 32) *
                text.height *
                xScale,
            )
            .addScaledVector(
              yAxis,
              (-12 / 32 - lineIndex * 1.25) * text.height,
            );
          const x = xAxis
            .clone()
            .multiplyScalar((region.width / 32) * text.height * xScale);
          const y = yAxis.clone().multiplyScalar((48 / 32) * text.height);
          const a = origin,
            b = a.clone().add(x),
            c = b.clone().add(y),
            d = a.clone().add(y);
          for (const point of [a, b, c, d])
            for (let axis = 0; axis < 3; axis++) {
              const value = point.getComponent(axis);
              boundsMin[axis] = Math.min(boundsMin[axis], value);
              boundsMax[axis] = Math.max(boundsMax[axis], value);
            }
          instances.a.push(a.x, a.y, a.z);
          instances.b.push(b.x, b.y, b.z);
          instances.c.push(c.x, c.y, c.z);
          pushColor(instances.colorA, text.color, 0);
          // 字形复用面顶点颜色槽位保存 UV 与图集编号，不增加每实例附件。
          instances.colorB.push(region.u0, region.v0, region.atlas.index);
          instances.colorC.push(region.u1, region.v1, 0);
          instances.adaptive.push(text.adaptiveColor ? 1 : 0, 0, 0);
          instances.kinds.push(2);
          instances.layers.push(index);
          instances.mask |= 2;
          if (instances.kinds.length >= INSTANCE_CHUNK_SIZE) flush();
          advance += region.textWidth;
          complete++;
          if ((complete & 127) === 0) await checkpoint();
        }
      }
    };
    const batches = [...prepared.batches].sort(
      (a, b) => a.drawOrder - b.drawOrder,
    );
    const texts = [...prepared.texts].sort((a, b) => a.drawOrder - b.drawOrder);
    let batchIndex = 0,
      offset = 0,
      primitive = 0,
      textIndex = 0;
    let steps = 0;
    while (batchIndex < batches.length || textIndex < texts.length) {
      const batch = batches[batchIndex];
      const text = texts[textIndex];
      const order = batch
        ? (batch.drawOrders?.[primitive] ?? batch.drawOrder)
        : Infinity;
      if (text && text.drawOrder < order) {
        await addText(text);
        textIndex++;
      } else if (batch) {
        if (
          batch.positions.length !== batch.colors.length ||
          batch.positions.length > 96_000
        )
          throw new Error("Invalid CAD geometry payload.");
        const kind =
          batch.primitiveKinds?.[primitive] ??
          (batch.kind === "lines" ? 0 : batch.kind === "triangles" ? 1 : -1);
        if (kind !== 0 && kind !== 1)
          throw new Error("Invalid CAD primitive kind.");
        const size = (kind + 2) * 3;
        if (offset + size > batch.positions.length)
          throw new Error("Invalid CAD primitive boundary.");
        const layer = batch.layerIndices?.[primitive];
        const id =
          layer === undefined ? batch.layerId : prepared.layers[layer]?.id;
        if (id === undefined) throw new Error("Invalid CAD layer index.");
        const index = layerIndex(id);
        addPrimitive(batch, offset, kind, index);
        offset += size;
        primitive++;
        complete += size / 3;
        if (offset === batch.positions.length) {
          batchIndex++;
          offset = primitive = 0;
        }
      }
      if (++steps >= 128) {
        steps = 0;
        await checkpoint();
      }
    }
    flush();
    for (const atlas of atlases) atlas.texture.needsUpdate = true;
    for (let i = 0; i < unsubmitted.length; i += 32) {
      await onProgress(0.95, unsubmitted.slice(i, i + 32));
      await nextCadFrame(signal);
    }
    return {
      bounds,
      setTheme: (theme) => {
        foreground.setScalar(theme === "dark" ? 1 : 0);
      },
      dispose: () => {
        signal.removeEventListener("abort", dispose);
        dispose();
      },
      setLayerVisible: (id, visible) => {
        const index = layerIds.get(id);
        if (index === undefined) return;
        visibility[index * 4] = visible ? 255 : 0;
        visibilityTexture.needsUpdate = true;
      },
      setViewport: (width, height) => {
        uniforms.viewport.value.set(width, height);
      },
      setThreeDimensional: (enabled) => {
        threeDimensional = enabled;
        setPhase(0);
      },
    };
  } catch (error) {
    signal.removeEventListener("abort", dispose);
    dispose();
    throw error;
  }
}
