/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */

// 与主线程的防御性校验一致；先拒绝超限结果，再分配可转移数组。
const MAX_VERTICES = 5_000_000;
const MAX_TRIANGLES = 4_000_000;
const MAX_NODES = 50_000;
const MAX_DEPTH = 256;
const failure = (reason, message) =>
  Object.assign(new Error(message), { reason });
const limit = () =>
  failure("limit", "STEP geometry exceeds the 3D security limit.");
const corrupt = () =>
  failure("corrupt", "STEP geometry is corrupt or unsupported.");
const phase = (value, progress) => self.postMessage({ phase: value, progress });

const readSource = async (source, maxFileBytes) => {
  let blob;
  if (typeof source === "string") {
    const response = await fetch(source);
    if (!response.ok)
      throw failure("network", `STEP request failed: ${response.status}`);
    const total = Number(response.headers.get("content-length"));
    if (maxFileBytes !== false && total > maxFileBytes) {
      await response.body?.cancel();
      throw limit();
    }
    if (!response.body) throw corrupt();
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    let lastProgress = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (maxFileBytes !== false && size > maxFileBytes) {
          await reader.cancel();
          throw limit();
        }
        chunks.push(value);
        const now = performance.now();
        if (total > 0 && (now - lastProgress >= 100 || size >= total)) {
          phase("reading", Math.min(100, (size / total) * 100));
          lastProgress = now;
        }
      }
    } finally {
      reader.releaseLock();
    }
    blob = new Blob(chunks);
  } else {
    blob = source;
  }
  if (!(blob instanceof Blob)) throw corrupt();
  if (maxFileBytes !== false && blob.size > maxFileBytes) throw limit();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  phase("reading", 100);
  return bytes;
};

const validateResult = (result) => {
  if (
    !result?.success ||
    !Array.isArray(result.meshes) ||
    !result.meshes.length
  )
    throw corrupt();
  if (result.meshes.length > MAX_NODES) throw limit();
  let vertices = 0,
    triangles = 0,
    faces = 0;
  for (const mesh of result.meshes) {
    const positions = mesh.attributes?.position?.array;
    const indices = mesh.index?.array;
    if (
      !positions ||
      !indices ||
      Boolean(positions.length) !== Boolean(indices.length) ||
      positions.length % 3 ||
      indices.length % 3
    )
      throw corrupt();
    vertices += positions.length / 3;
    triangles += indices.length / 3;
    faces += mesh.brep_faces?.length ?? 0;
    if (
      vertices > MAX_VERTICES ||
      triangles > MAX_TRIANGLES ||
      faces > MAX_TRIANGLES
    )
      throw limit();
  }
  if (!triangles) throw corrupt();
  // 保留装配重复引用的渲染规模约束，避免只检查唯一网格。
  const used = new Set();
  let renderedVertices = 0,
    renderedTriangles = 0,
    nodes = 0,
    references = 0;
  const visitMesh = (index) => {
    const mesh = result.meshes[index];
    if (!Number.isInteger(index) || !mesh) throw corrupt();
    used.add(index);
    renderedVertices += mesh.attributes.position.array.length / 3;
    renderedTriangles += mesh.index.array.length / 3;
    if (renderedVertices > MAX_VERTICES || renderedTriangles > MAX_TRIANGLES)
      throw limit();
  };
  const stack = result.root ? [{ node: result.root, depth: 0 }] : [];
  while (stack.length) {
    const { node, depth } = stack.pop();
    if (!Array.isArray(node.meshes) || !Array.isArray(node.children))
      throw corrupt();
    nodes++;
    references += node.meshes.length;
    if (
      nodes + stack.length + node.children.length > MAX_NODES ||
      references > MAX_NODES ||
      depth > MAX_DEPTH
    )
      throw limit();
    node.meshes.forEach(visitMesh);
    for (const child of node.children)
      stack.push({ node: child, depth: depth + 1 });
  }
  result.meshes.forEach((_mesh, index) => {
    if (!used.has(index)) visitMesh(index);
  });
  for (const mesh of result.meshes) {
    const positions = mesh.attributes.position.array,
      indices = mesh.index.array;
    for (let i = 0; i < positions.length; i++)
      if (!Number.isFinite(Math.fround(positions[i]))) throw corrupt();
    for (let i = 0; i < indices.length; i++)
      if (
        !Number.isInteger(indices[i]) ||
        indices[i] < 0 ||
        indices[i] >= positions.length / 3
      )
        throw corrupt();
    const normals = mesh.attributes.normal?.array;
    if (normals) {
      if (normals.length !== positions.length) throw corrupt();
      for (let i = 0; i < normals.length; i++)
        if (!Number.isFinite(Math.fround(normals[i]))) throw corrupt();
    }
    for (const face of mesh.brep_faces ?? []) {
      if (
        !Number.isInteger(face.first) ||
        !Number.isInteger(face.last) ||
        face.first < 0 ||
        face.first > indices.length / 3 ||
        face.last < face.first - 1 ||
        face.last >= indices.length / 3
      )
        throw corrupt();
    }
  }
};

const normalizeArrays = (result) => {
  const transfer = [];
  for (const mesh of result.meshes) {
    mesh.attributes.position.array = Float32Array.from(
      mesh.attributes.position.array,
    );
    transfer.push(mesh.attributes.position.array.buffer);
    if (mesh.attributes.normal) {
      mesh.attributes.normal.array = Float32Array.from(
        mesh.attributes.normal.array,
      );
      transfer.push(mesh.attributes.normal.array.buffer);
    }
    mesh.index.array = Uint32Array.from(mesh.index.array);
    transfer.push(mesh.index.array.buffer);
  }
  return transfer;
};

self.addEventListener("message", async (event) => {
  const {
    source,
    runtimeUrl,
    wasmUrl,
    maxFileBytes = 80 * 1024 * 1024,
  } = event.data ?? {};
  const timings = {};
  const timed = async (name, action) => {
    const start = performance.now();
    try {
      return await action();
    } finally {
      timings[name] = performance.now() - start;
    }
  };
  try {
    phase("reading", 0);
    // 初始化与文件读取并行；完整字节只在 Worker 内展开。
    const [bytes, occt] = await Promise.all([
      timed("readMs", () => readSource(source, maxFileBytes)),
      timed("initializeMs", async () => {
        try {
          self.importScripts(runtimeUrl);
          return await self.occtimportjs({
            locateFile: (path) =>
              path.endsWith(".wasm") ? wasmUrl : new URL(path, runtimeUrl).href,
          });
        } catch (error) {
          throw failure(
            "unavailable",
            error instanceof Error ? error.message : String(error),
          );
        }
      }),
    ]);
    phase("parsing");
    const result = await timed("parseMs", () => occt.ReadStepFile(bytes, null));
    phase("preparing");
    await timed("validateMs", () => validateResult(result));
    const transfer = await timed("normalizeMs", () => normalizeArrays(result));
    self.postMessage({ result, timings }, transfer);
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : String(error),
      reason: error?.reason ?? "corrupt",
      timings,
    });
  }
});
