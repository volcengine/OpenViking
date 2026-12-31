import {
  BufferAttribute,
  BufferGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  DoubleSide,
} from 'three';
import { modelLimitError } from '../model-limits';
export type Kernel = {
  memory: WebAssembly.Memory;
  step_input_v2: (n: number) => number;
  step_parse_v2: () => number;
  step_colours: () => number;
  step_opacities?: () => number;
  step_materials?: () => number;
  step_count: () => number;
  step_vertices: () => number;
  step_instances: () => number;
  step_instance_count: () => number;
  step_positions: () => number;
  step_normals: () => number;
  step_indices: () => number;
};

type MaterialSlot = {
  alpha: number;
  roughness: number;
  metalness: number;
};

const DEFAULT_ROUGHNESS = 0.72;
const DEFAULT_METALNESS = 0.06;

export function build(k: Kernel, bytes: Uint8Array) {
  const ptr = k.step_input_v2(bytes.length);
  if (!ptr) throw new Error('Invalid STEP input');
  new Uint8Array(k.memory.buffer, ptr, bytes.length).set(bytes);
  const status = k.step_parse_v2();
  if (status === 1) throw modelLimitError();
  if (status) throw new Error('Invalid or unsupported STEP solid');
  // Read views only after parsing (WASM memory.grow detaches old views).
  // A geometry owns compact copies, reused by every placement of the part.
  const buffer = k.memory.buffer;
  const count = k.step_count(),
    vertices = k.step_vertices(),
    instances = k.step_instance_count();
  if (
    !vertices ||
    vertices > 1_000_000 ||
    !count ||
    count % 3 ||
    count > 3_000_000 ||
    instances > 512
  )
    throw modelLimitError();
  const rows = new Float32Array(buffer, k.step_instances(), instances * 20);
  const opacityPtr = k.step_opacities?.() ?? 0;
  const allOpacities = opacityPtr
    ? new Float32Array(buffer, opacityPtr, vertices)
    : null;
  const materialPtr = k.step_materials?.() ?? 0;
  const allMaterials = materialPtr
    ? new Float32Array(buffer, materialPtr, vertices * 2)
    : null;
  const group = new Group();
  const geometries = new Map<
    number,
    {
      geometry: BufferGeometry;
      slots: MaterialSlot[];
      multiMaterial?: MeshStandardMaterial[];
    }
  >();
  const materials = new Map<string, MeshStandardMaterial>();
  const getMaterial = (
    override: boolean,
    rgb: ArrayLike<number>,
    vertexColors: boolean,
    slot: MaterialSlot,
  ) => {
    const clampedOpacity = Number.isFinite(slot.alpha)
      ? Math.min(1, Math.max(0, slot.alpha))
      : 1;
    const clampedRoughness = Number.isFinite(slot.roughness)
      ? Math.min(1, Math.max(0, slot.roughness))
      : DEFAULT_ROUGHNESS;
    const clampedMetalness = Number.isFinite(slot.metalness)
      ? Math.min(1, Math.max(0, slot.metalness))
      : DEFAULT_METALNESS;
    const qAlpha = Math.round(clampedOpacity * 255);
    const qRough = Math.round(clampedRoughness * 255);
    const qMetal = Math.round(clampedMetalness * 255);
    const key = `${override ? `${rgb[0]},${rgb[1]},${rgb[2]}` : vertexColors ? 'vc' : 'base'}:${qAlpha}:${qRough}:${qMetal}`;
    let material = materials.get(key);
    if (!material) {
      const transparent = qAlpha < 255;
      material = new MeshStandardMaterial({
        vertexColors,
        color: vertexColors ? 0xffffff : 0x4f8fba,
        side: DoubleSide,
        metalness: clampedMetalness,
        roughness: clampedRoughness,
        transparent,
        opacity: transparent ? clampedOpacity : 1,
        depthWrite: !transparent,
      });
      if (override) material.color.setRGB(rgb[0], rgb[1], rgb[2]);
      materials.set(key, material);
    }
    return material;
  };
  for (let i = 0; i < Math.max(1, instances); i++) {
    const row = rows.subarray(20 * i, 20 * i + 20);
    const [first, size, start, length] = instances
      ? row
      : [0, vertices, 0, count];
    if (
      ![first, size, start, length].every(Number.isInteger) ||
      first < 0 ||
      start < 0 ||
      size <= 0 ||
      length <= 0 ||
      length % 3 ||
      first + size > vertices ||
      start + length > count ||
      !row.every(Number.isFinite) ||
      (instances && row[19] !== 0 && row[19] !== 1)
    )
      throw modelLimitError();
    if (
      instances &&
      row[19] === 1 &&
      (row[16] < 0 ||
        row[16] > 1 ||
        row[17] < 0 ||
        row[17] > 1 ||
        row[18] < 0 ||
        row[18] > 1)
    )
      throw new Error('Invalid override colour');
    let entry = geometries.get(first);
    if (!entry) {
      const geometry = new BufferGeometry();
      for (const [name, ptr] of [
        ['position', k.step_positions()],
        ['normal', k.step_normals()],
        ['color', k.step_colours()],
      ] as const) {
        if (ptr)
          geometry.setAttribute(
            name,
            new BufferAttribute(
              new Float32Array(buffer, ptr + first * 12, size * 3).slice(),
              3,
            ),
          );
      }
      const indices = new Uint32Array(
        buffer,
        k.step_indices() + start * 4,
        length,
      ).slice();
      for (let j = 0; j < indices.length; j++) {
        if (indices[j] < first || indices[j] >= first + size)
          throw new Error('Invalid mesh index');
        indices[j] -= first;
      }
      let slots: MaterialSlot[] = [
        {
          alpha: 1,
          roughness: DEFAULT_ROUGHNESS,
          metalness: DEFAULT_METALNESS,
        },
      ];
      if (allOpacities || allMaterials) {
        const localOpacities = allOpacities
          ? allOpacities.subarray(first, first + size)
          : null;
        const localMaterials = allMaterials
          ? allMaterials.subarray(first * 2, (first + size) * 2)
          : null;
        const buckets = new Map<
          number,
          { slot: MaterialSlot; tris: number[] }
        >();
        for (let t = 0; t < indices.length; t += 3) {
          const v0 = indices[t];
          const alpha = localOpacities ? localOpacities[v0] : 1;
          const roughness = localMaterials
            ? localMaterials[v0 * 2]
            : DEFAULT_ROUGHNESS;
          const metalness = localMaterials
            ? localMaterials[v0 * 2 + 1]
            : DEFAULT_METALNESS;
          if (
            !Number.isFinite(alpha) ||
            alpha < 0 ||
            alpha > 1 ||
            !Number.isFinite(roughness) ||
            roughness < 0 ||
            roughness > 1 ||
            !Number.isFinite(metalness) ||
            metalness < 0 ||
            metalness > 1
          ) {
            throw new Error('Invalid STEP material');
          }
          const qa = Math.round(alpha * 255);
          const qr = Math.round(roughness * 255);
          const qm = Math.round(metalness * 255);
          const bkey = qa * 65536 + qr * 256 + qm;
          let bucket = buckets.get(bkey);
          if (!bucket) {
            bucket = {
              slot: {
                alpha: qa === 255 ? 1 : alpha,
                roughness,
                metalness,
              },
              tris: [],
            };
            buckets.set(bkey, bucket);
          }
          bucket.tris.push(indices[t], indices[t + 1], indices[t + 2]);
        }
        if (buckets.size === 1) {
          slots = [[...buckets.values()][0].slot];
        } else if (buckets.size > 1) {
          // Draw opaque groups before translucent groups for clean blending.
          const ordered = [...buckets.entries()].sort((a, b) => b[0] - a[0]);
          let cursor = 0;
          slots = [];
          for (let g = 0; g < ordered.length; g++) {
            const { slot, tris } = ordered[g][1];
            indices.set(tris, cursor);
            geometry.addGroup(cursor, tris.length, g);
            cursor += tris.length;
            slots.push(slot);
          }
        }
      }
      geometry.setIndex(new BufferAttribute(indices, 1));
      entry = { geometry, slots };
      geometries.set(first, entry);
    }
    const { geometry, slots } = entry;
    const override = row[19] === 1;
    const vertexColors = !override && geometry.hasAttribute('color');
    const defaultSlot: MaterialSlot = {
      alpha: 1,
      roughness: DEFAULT_ROUGHNESS,
      metalness: DEFAULT_METALNESS,
    };
    const material =
      override || slots.length === 1
        ? getMaterial(
            override,
            row.subarray(16, 19),
            vertexColors,
            override ? defaultSlot : slots[0],
          )
        : (entry.multiMaterial ??= slots.map((slot) =>
            getMaterial(false, row.subarray(16, 19), vertexColors, slot),
          ));
    const mesh = new Mesh(geometry, material);
    if (instances) {
      mesh.matrix.set(
        row[4],
        row[7],
        row[10],
        row[13],
        row[5],
        row[8],
        row[11],
        row[14],
        row[6],
        row[9],
        row[12],
        row[15],
        0,
        0,
        0,
        1,
      );
      mesh.matrix.decompose(mesh.position, mesh.quaternion, mesh.scale);
    }
    group.add(mesh);
  }
  return group;
}
