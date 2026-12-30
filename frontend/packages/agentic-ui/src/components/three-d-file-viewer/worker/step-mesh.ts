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
  step_count: () => number;
  step_vertices: () => number;
  step_instances: () => number;
  step_instance_count: () => number;
  step_positions: () => number;
  step_normals: () => number;
  step_indices: () => number;
};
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
  const group = new Group();
  const geometries = new Map<number, BufferGeometry>();
  const materials = new Map<string, MeshStandardMaterial>();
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
      !row.every(Number.isFinite)
    )
      throw modelLimitError();
    let geometry = geometries.get(first);
    if (!geometry) {
      geometry = new BufferGeometry();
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
      geometry.setIndex(new BufferAttribute(indices, 1));
      geometries.set(first, geometry);
    }
    const override = row[19] === 1;
    const key = override ? row.subarray(16, 19).join(',') : 'base';
    let material = materials.get(key);
    if (!material) {
      const vertexColors = !override && geometry.hasAttribute('color');
      material = new MeshStandardMaterial({
        vertexColors,
        color: vertexColors ? 0xffffff : 0x4f8fba,
        side: DoubleSide,
        metalness: 0.06,
        roughness: 0.72,
      });
      if (override) material.color.setRGB(row[16], row[17], row[18]);
      materials.set(key, material);
    }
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
