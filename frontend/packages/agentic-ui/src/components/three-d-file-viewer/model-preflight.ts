/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { MODEL_LIMITS, modelLimitError } from "./model-limits";

const corrupt = () => new Error("3D model metadata is corrupt or unsupported.");
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw corrupt();
  return value as Record<string, unknown>;
};

/** 在加载贴图、解压 buffer 和建立场景之前检查 glTF 的声明规模。 */
export const validateGLTFMetadata = (value: unknown) => {
  const json = record(value);
  for (const [key, limit] of [
    ["nodes", MODEL_LIMITS.nodes],
    ["materials", MODEL_LIMITS.materials],
    ["textures", MODEL_LIMITS.textures],
    ["images", MODEL_LIMITS.textures],
    ["accessors", MODEL_LIMITS.nodes * 8],
  ] as const) {
    const items = json[key];
    if (items !== undefined && (!Array.isArray(items) || items.length > limit))
      throw modelLimitError();
  }
  let bytes = 0;
  for (const buffer of (json.buffers ?? []) as unknown[]) {
    const length = record(buffer).byteLength;
    if (
      typeof length !== "number" ||
      !Number.isSafeInteger(length) ||
      length < 0
    )
      throw corrupt();
    bytes += length;
    if (bytes > MODEL_LIMITS.resourceBytes) throw modelLimitError();
  }
  const accessors = (json.accessors ?? []) as unknown[];
  const bufferViews = (json.bufferViews ?? []) as unknown[];
  const entryAt = (items: unknown[], index: unknown) => {
    if (
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= items.length
    )
      throw corrupt();
    return record(items[index]);
  };
  let allocatedBytes = 0;
  const reserve = (size: number) => {
    allocatedBytes += size;
    if (
      !Number.isSafeInteger(allocatedBytes) ||
      allocatedBytes > MODEL_LIMITS.geometryBytes
    )
      throw modelLimitError();
  };
  // GLTFLoader 按唯一 bufferView 复制/解压，accessor 通常共享这些副本。
  for (const bufferView of bufferViews) {
    const length = record(bufferView).byteLength;
    if (
      typeof length !== "number" ||
      !Number.isSafeInteger(length) ||
      length < 0
    )
      throw corrupt();
    if (length > MODEL_LIMITS.geometryUploadBytes) throw modelLimitError();
    reserve(length);
  }
  for (const accessor of accessors) {
    const entry = record(accessor),
      count = entry.count;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
      throw corrupt();
    if (count > MODEL_LIMITS.vertices * 3) throw modelLimitError();
    const components = (
      {
        SCALAR: 1,
        VEC2: 2,
        VEC3: 3,
        VEC4: 4,
        MAT2: 4,
        MAT3: 9,
        MAT4: 16,
      } as Record<string, number>
    )[String(entry.type)];
    const width = (
      { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 } as Record<
        string,
        number
      >
    )[String(entry.componentType)];
    if (!components || !width) throw corrupt();
    if (count * components * width > MODEL_LIMITS.geometryUploadBytes)
      throw modelLimitError();
    const view =
      entry.bufferView === undefined
        ? undefined
        : entryAt(bufferViews, entry.bufferView);
    const stride = view?.byteStride ?? components * width;
    if (
      typeof stride !== "number" ||
      !Number.isSafeInteger(stride) ||
      stride < components * width
    )
      throw corrupt();
    if (entry.sparse !== undefined) {
      const sparseCount = record(entry.sparse).count;
      if (
        typeof sparseCount !== "number" ||
        !Number.isSafeInteger(sparseCount) ||
        sparseCount < 0 ||
        sparseCount > count
      )
        throw corrupt();
    }
    // 隐式零数组需要完整分配；稀疏 accessor 会独占展开数组/克隆整个交错 stride。
    // 每个 accessor 只计一次，多个节点引用同一 accessor 不重复计入内存。
    if (!view || entry.sparse !== undefined) reserve(count * stride);
  }
  let calls = 0;
  const countOf = (index: unknown) => entryAt(accessors, index).count as number;
  const meshes = ((json.meshes ?? []) as unknown[]).map((mesh) => {
    const primitives = record(mesh).primitives;
    if (!Array.isArray(primitives)) throw corrupt();
    calls += primitives.length;
    if (calls > MODEL_LIMITS.drawCalls) throw modelLimitError();
    let vertices = 0,
      triangles = 0;
    for (const value of primitives) {
      const primitive = record(value);
      const position = record(primitive.attributes ?? {}).POSITION;
      if (position === undefined) continue;
      const count = countOf(position);
      vertices += count;
      triangles +=
        (primitive.indices === undefined ? count : countOf(primitive.indices)) /
        3;
    }
    return { vertices, triangles };
  });
  let vertices = 0,
    triangles = 0;
  for (const value of (json.nodes ?? []) as unknown[]) {
    const node = record(value);
    if (node.mesh === undefined) continue;
    const mesh = entryAt(meshes, node.mesh);
    const instancing = node.extensions
      ? record(node.extensions).EXT_mesh_gpu_instancing
      : undefined;
    let instances = 1;
    if (instancing !== undefined) {
      const attributes = Object.values(record(record(instancing).attributes));
      if (!attributes.length) throw corrupt();
      for (const attribute of attributes)
        instances = Math.max(instances, countOf(attribute));
    }
    vertices += (mesh.vertices as number) * instances;
    triangles += (mesh.triangles as number) * instances;
    if (vertices > MODEL_LIMITS.vertices || triangles > MODEL_LIMITS.triangles)
      throw modelLimitError();
  }
};

/** OBJ 的面会展开为非索引数组，先计算展开量，避免解析器扩容到数 GB 才拒绝。 */
export const validateOBJText = (text: string) => {
  if (text.includes("\r\n")) text = text.replace(/\r\n/g, "\n");
  if (text.includes("\\\n")) text = text.replace(/\\\n/g, "");
  let start = 0,
    vertices = 0,
    normalVertices = 0,
    uvVertices = 0,
    expanded = 0,
    objectVertices = 0;
  while (start < text.length) {
    const end = text.indexOf("\n", start);
    const stop = end < 0 ? text.length : end;
    let at = start;
    while (text[at] === " " || text[at] === "\t") at += 1;
    const first = text[at],
      second = text[at + 1];
    if (first === "v") {
      if (second === " " || second === "\t") vertices += 1;
      else if (second === "n") normalVertices += 1;
      else if (second === "t") uvVertices += 1;
      if (
        Math.max(vertices, normalVertices, uvVertices) > MODEL_LIMITS.vertices
      )
        throw modelLimitError();
    } else if (
      (first === "o" || first === "g") &&
      (second === " " || second === "\t")
    ) {
      objectVertices = 0;
    } else if (first === "f" && (second === " " || second === "\t")) {
      let count = 0,
        inToken = false;
      for (let i = at + 1; i < stop && text[i] !== "#"; i += 1) {
        const space = text[i] === " " || text[i] === "\t" || text[i] === "\r";
        if (!space && !inToken) count += 1;
        inToken = !space;
      }
      const size = Math.max(0, count - 2) * 3;
      expanded += size;
      objectVertices += size;
      if (
        expanded > MODEL_LIMITS.vertices ||
        objectVertices * 12 > MODEL_LIMITS.attributeBytes
      )
        throw modelLimitError();
    }
    start = stop + 1;
  }
};

/** FBX 压缩数组声明了展开长度；先检查再交给解析器分配/解压。 */
export const validateFBXBuffer = (buffer: ArrayBuffer) => {
  const bytes = new Uint8Array(buffer);
  const prefix = new TextDecoder().decode(bytes.subarray(0, 20));
  if (!prefix.startsWith("Kaydara FBX Binary")) {
    const text = new TextDecoder().decode(bytes);
    for (const match of text.matchAll(/:\s*\*(\d+)\s*\{/g))
      if (Number(match[1]) * 8 > MODEL_LIMITS.geometryUploadBytes)
        throw modelLimitError();
    return;
  }
  const view = new DataView(buffer);
  if (buffer.byteLength < 27) throw corrupt();
  const wide = view.getUint32(23, true) >= 7500;
  const word = wide ? 8 : 4,
    header = word * 3 + 1;
  const uint = (at: number) =>
    view.getUint32(at, true) +
    (wide ? view.getUint32(at + 4, true) * 4294967296 : 0);
  const stack = [{ offset: 27, end: buffer.byteLength, depth: 0 }];
  let nodes = 0,
    total = 0;
  while (stack.length) {
    let { offset, end, depth } = stack.pop()!;
    if (depth > MODEL_LIMITS.depth * 2) throw modelLimitError();
    while (offset + header <= end) {
      const nodeEnd = uint(offset);
      if (!nodeEnd) break;
      const count = uint(offset + word),
        propertiesBytes = uint(offset + word * 2);
      if (nodeEnd > end || nodeEnd <= offset || !Number.isSafeInteger(count))
        throw corrupt();
      nodes += 1;
      if (nodes > MODEL_LIMITS.nodes * 8 || count > MODEL_LIMITS.nodes * 8)
        throw modelLimitError();
      let property = offset + header + bytes[offset + header - 1];
      const propertiesEnd = property + propertiesBytes;
      if (propertiesEnd > nodeEnd) throw corrupt();
      for (let i = 0; i < count; i += 1) {
        if (property >= propertiesEnd) throw corrupt();
        const type = String.fromCharCode(bytes[property++]);
        if ("fdlibc".includes(type)) {
          if (property + 12 > propertiesEnd) throw corrupt();
          const length = view.getUint32(property, true),
            compressed = view.getUint32(property + 8, true);
          const stride =
            type === "d" || type === "l"
              ? 8
              : type === "b" || type === "c"
                ? 1
                : 4;
          const size = length * stride;
          total += size;
          if (
            size > MODEL_LIMITS.geometryUploadBytes ||
            total > MODEL_LIMITS.geometryBytes * 2
          )
            throw modelLimitError();
          property += 12 + compressed;
        } else if (type === "S" || type === "R") {
          if (property + 4 > propertiesEnd) throw corrupt();
          property += 4 + view.getUint32(property, true);
        } else {
          const size = (
            { Y: 2, C: 1, I: 4, F: 4, D: 8, L: 8 } as Record<string, number>
          )[type];
          if (!size) throw corrupt();
          property += size;
        }
        if (property > propertiesEnd) throw corrupt();
      }
      if (propertiesEnd < nodeEnd)
        stack.push({ offset: propertiesEnd, end: nodeEnd, depth: depth + 1 });
      offset = nodeEnd;
    }
  }
};
