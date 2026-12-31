// Offline diagnostics. No CAD kernel, on-disk cache, or preview-time integration.
import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  readSync,
  openSync,
  fstatSync,
  closeSync,
  constants,
} from 'node:fs';
import { pathToFileURL } from 'node:url';

const builds = new WeakMap();
function readInput(path) {
  const limit = 24 * 1024 * 1024;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(
      stat.isFile() && stat.size > 0 && stat.size <= limit,
      'Expected a regular STEP file up to 24 MiB',
    );
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, null);
      if (!n) break;
      size += n;
    }
    check(size === stat.size, 'File changed during inspection');
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}
const read = (path) => readFileSync(new URL(path, import.meta.url));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
function check(ok, message) {
  if (!ok) throw new Error(message);
}
export function loadKernel() {
  const manifest = JSON.parse(read('./prebuilt/manifest.json'));
  const worker = read('./prebuilt/ov-cad.js');
  check(
    manifest.abi === 2 && hash(worker) === manifest.workerSha256,
    'Mismatched prebuilt STEP worker artifact',
  );
  const targetWasm = new URL(
    './target/wasm32-unknown-unknown/release/ov_step_preview.wasm',
    import.meta.url,
  );
  let wasm;
  if (existsSync(targetWasm)) {
    wasm = readFileSync(targetWasm);
  } else {
    const match = /"(AGFzbQ[A-Za-z0-9+/=]+)"/.exec(worker.toString('utf8'));
    check(Boolean(match), 'Missing embedded WASM payload in prebuilt worker');
    wasm = Buffer.from(match[1], 'base64');
  }
  check(hash(wasm) === manifest.wasmSha256, 'Mismatched WASM digest');
  const kernel = new WebAssembly.Module(wasm);
  builds.set(kernel, manifest.wasmSha256);
  return kernel;
}

const add = (a, b) => a.map((v, i) => v + b[i]);
const sub = (a, b) => a.map((v, i) => v - b[i]);
const mul = (a, k) => a.map((v) => v * k);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = ([x, y, z], [a, b, c]) => [
  y * c - z * b,
  z * a - x * c,
  x * b - y * a,
];
const point = (a, i) => [a[3 * i], a[3 * i + 1], a[3 * i + 2]];

// Weld exactly coincident f32 positions only within one definition. Contact
// between separate occurrences is not evidence of a non-manifold shell.
export function inspectEdges(positions, indices, first, size) {
  const ids = new Map(),
    vertex = new Uint32Array(size),
    edges = new Map();
  let boundaryEdges = 0,
    nonManifoldEdges = 0,
    windingConflicts = 0;
  for (let i = 0; i < size; i++) {
    const key = point(positions, i + first).join(',');
    if (!ids.has(key)) ids.set(key, ids.size);
    vertex[i] = ids.get(key);
  }
  for (let i = 0; i < indices.length; i += 3) {
    for (let j = 0; j < 3; j++) {
      const a = vertex[indices[i + j] - first],
        b = vertex[indices[i + ((j + 1) % 3)] - first];
      // At most one million vertices, so a packed pair is an exact integer.
      const key = Math.min(a, b) * size + Math.max(a, b);
      const use = edges.get(key) ?? { degree: 0, balance: 0 };
      use.degree++;
      use.balance += a < b ? 1 : -1;
      edges.set(key, use);
    }
  }
  for (const { degree, balance } of edges.values()) {
    if (degree === 1) boundaryEdges++;
    else if (degree > 2) nonManifoldEdges++;
    else if (balance !== 0) windingConflicts++;
  }
  return { boundaryEdges, nonManifoldEdges, windingConflicts };
}

// Integrate in a local frame for numerical stability, then transform the
// centres. Negative shell contributions subtract voids. Never cap an open shell.
function integrate(
  positions,
  normals,
  indices,
  first,
  size,
  surface,
  faces,
  faceIndex,
  start,
) {
  const origin = point(positions, indices[0]);
  let area = 0,
    volume = 0,
    areaMoment = [0, 0, 0],
    moment = [0, 0, 0],
    opposed = 0,
    opposedArea = 0;
  const opposedFaces = new Set();
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2];
    for (const j of [a, b, c])
      check(j >= first && j < first + size, 'Index outside body');
    const x = sub(point(positions, a), origin),
      y = sub(point(positions, b), origin),
      z = sub(point(positions, c), origin);
    const normal = cross(sub(y, x), sub(z, x));
    const triArea = Math.hypot(...normal) / 2;
    check(triArea > 0 && Number.isFinite(triArea), 'Degenerate triangle');
    const n = add(add(point(normals, a), point(normals, b)), point(normals, c));
    if (dot(normal, n) < 0) {
      opposed++;
      opposedArea += triArea;
      while (faces[4 * faceIndex + 2] + faces[4 * faceIndex + 3] <= start + i)
        faceIndex++;
      opposedFaces.add(faces[4 * faceIndex]);
    }
    const sum = add(add(x, y), z);
    area += triArea;
    areaMoment = add(areaMoment, mul(sum, triArea / 3));
    if (!surface) {
      const v = dot(x, normal) / 6;
      volume += v;
      moment = add(moment, mul(sum, v / 4));
    }
  }
  check(
    surface || (Number.isFinite(volume) && volume > 0),
    'Nonpositive solid volume',
  );
  return {
    area,
    surfaceCenter: add(origin, mul(areaMoment, 1 / area)),
    volume: surface ? null : volume,
    centroid: surface ? null : add(origin, mul(moment, 1 / volume)),
    opposed,
    opposedArea,
    opposedFaces: [...opposedFaces],
    ...inspectEdges(positions, indices, first, size),
  };
}

export function decode(kernel, bytes) {
  const k = new WebAssembly.Instance(kernel, {}).exports;
  const ptr = k.step_input_v2(bytes.length);
  check(ptr, 'Invalid input length');
  new Uint8Array(k.memory.buffer, ptr, bytes.length).set(bytes);
  const status = k.step_parse_v2();
  check(status === 0, 'STEP parse status ' + status);
  const buf = k.memory.buffer,
    V = k.step_vertices(),
    I = k.step_count(),
    M = k.step_instance_count(),
    B = k.step_body_count();
  check(
    B > 0 && B <= 512 && (!M || B === M) && I > 0 && V > 0,
    'Invalid body count',
  );
  const rows = new Float32Array(buf, k.step_instances(), 20 * M);
  const parts = new Uint32Array(buf, k.step_bodies(), 4 * B);
  const positions = new Float32Array(buf, k.step_positions(), 3 * V);
  const normals = new Float32Array(buf, k.step_normals(), 3 * V);
  const indices = new Uint32Array(buf, k.step_indices(), I);
  const colors = k.step_colours()
    ? new Float32Array(buf, k.step_colours(), 3 * V)
    : null;
  const opacities = k.step_opacities?.()
    ? new Float32Array(buf, k.step_opacities(), V)
    : null;
  const materials = k.step_materials?.()
    ? new Float32Array(buf, k.step_materials(), 2 * V)
    : null;
  check(
    positions.every(Number.isFinite) && rows.every(Number.isFinite),
    'Non-finite geometry',
  );
  check(
    !colors || colors.every((x) => x >= 0 && x <= 1),
    'Invalid vertex colour',
  );
  check(
    !opacities || opacities.every((x) => x >= 0 && x <= 1),
    'Invalid vertex opacity',
  );
  check(
    !materials || materials.every((x) => Number.isFinite(x) && x >= 0 && x <= 1),
    'Invalid vertex material',
  );
  for (let j = 0; j < V; j++)
    check(
      Math.abs(Math.hypot(...point(normals, j)) - 1) < 1e-4,
      'Non-unit normal',
    );
  const faces = new Uint32Array(
    buf,
    k.step_face_ranges(),
    4 * k.step_face_count(),
  );
  const faceStarts = new Map();
  let cursor = 0;
  for (let i = 0; i < faces.length; i += 4) {
    const [id, v, start, count] = faces.subarray(i, i + 4);
    const stop = i + 4 < faces.length ? faces[i + 5] : V;
    check(
      id > 0 &&
        v < stop &&
        stop <= V &&
        start === cursor &&
        count > 0 &&
        count % 3 === 0 &&
        start + count <= I,
      'Invalid face range',
    );
    for (let j = start; j < start + count; j++) {
      const t = indices[j];
      check(t >= v && t < stop, 'Index outside face');
      if (colors)
        for (let c = 0; c < 3; c++)
          check(
            colors[3 * t + c] === colors[3 * v + c],
            'Inconsistent face colour',
          );
      if (opacities)
        check(opacities[t] === opacities[v], 'Inconsistent face opacity');
      if (materials)
        check(
          materials[2 * t] === materials[2 * v] &&
            materials[2 * t + 1] === materials[2 * v + 1],
          'Inconsistent face material',
        );
    }
    faceStarts.set(start, i / 4);
    cursor += count;
  }
  check(cursor === I, 'Missing face geometry');
  faceStarts.set(I, faces.length / 4);
  return {
    indices,
    positions,
    normals,
    rows,
    parts,
    colors,
    opacities,
    materials,
    faces,
    faceStarts,
  };
}

export function inspect(kernel, bytes) {
  const {
    indices,
    positions,
    normals,
    rows,
    parts,
    faceStarts,
    faces,
    colors,
    opacities,
    materials,
  } = decode(kernel, bytes);
  const output = createHash('sha256');
  for (const segment of [
    positions,
    normals,
    indices,
    colors,
    rows,
    parts,
    faces,
  ]) {
    output.update(String(segment?.byteLength ?? 0) + ':');
    if (segment) output.update(segment);
  }
  if (opacities) {
    output.update('opacity:' + String(opacities.byteLength) + ':');
    output.update(opacities);
  }
  if (materials) {
    output.update('material:' + String(materials.byteLength) + ':');
    output.update(materials);
  }
  const V = positions.length / 3,
    I = indices.length,
    B = parts.length / 4,
    M = rows.length / 20;
  const cache = new Map(),
    bodies = [];
  for (let j = 0; j < B; j++) {
    const [id, start, count, surface] = parts.subarray(4 * j, 4 * j + 4);
    check(
      id > 0 &&
        surface <= 1 &&
        count > 0 &&
        count % 3 === 0 &&
        start + count <= I,
      'Invalid index range',
    );
    check(
      faceStarts.has(start) && faceStarts.has(start + count),
      'Partial body face',
    );
    let first = 0,
      size = V,
      world = (p) => p,
      override = null;
    if (M) {
      const row = rows.subarray(20 * j, 20 * j + 20);
      [first, size] = row;
      check(
        row[2] === start &&
          row[3] === count &&
          Number.isInteger(first) &&
          Number.isInteger(size) &&
          first >= 0 &&
          size > 0 &&
          first + size <= V,
        'Invalid instance',
      );
      const x = point(row.subarray(4), 0),
        y = point(row.subarray(4), 1),
        z = point(row.subarray(4), 2);
      check(
        [x, y, z].every((a) => Math.abs(dot(a, a) - 1) < 1e-5) &&
          [dot(x, y), dot(y, z), dot(z, x)].every((d) => Math.abs(d) < 1e-5) &&
          Math.abs(dot(x, cross(y, z)) - 1) < 1e-5,
        'Non-rigid placement',
      );
      world = (p) =>
        [0, 1, 2].map(
          (i) => p[0] * x[i] + p[1] * y[i] + p[2] * z[i] + row[13 + i],
        );
      check(row[19] === 0 || row[19] === 1, 'Invalid override flag');
      if (row[19]) {
        override = Array.from(row.subarray(16, 19));
        check(
          override.every((c) => c >= 0 && c <= 1),
          'Invalid override',
        );
      }
    } else {
      const startFace = faceStarts.get(start);
      const endFace = faceStarts.get(start + count);
      first = faces[4 * startFace + 1];
      const stop = endFace < faces.length / 4 ? faces[4 * endFace + 1] : V;
      size = stop - first;
      check(size > 0 && first + size <= V, 'Invalid flat body vertex range');
    }
    if (!cache.has(start)) {
      const measures = integrate(
        positions,
        normals,
        indices.subarray(start, start + count),
        first,
        size,
        surface,
        faces,
        faceStarts.get(start),
        start,
      );
      cache.set(start, { id, first, size, count, surface, measures });
    }
    const entry = cache.get(start);
    check(
      entry.id === id &&
        entry.first === first &&
        entry.size === size &&
        entry.count === count &&
        entry.surface === surface,
      'Conflicting shared range',
    );
    const m = entry.measures;
    const faceCount = faceStarts.get(start + count) - faceStarts.get(start);
    bodies.push({
      id,
      start,
      count,
      faceCount,
      override,
      ...m,
      centroid: m.centroid && world(m.centroid),
      surfaceCenter: world(m.surfaceCenter),
    });
  }
  let end = 0;
  for (const [start, { count }] of [...cache].sort(([a], [b]) => a - b)) {
    check(start === end, 'Unclaimed or overlapping indices');
    end += count;
  }
  check(end === I && (M || cache.size === B), 'Incomplete mesh coverage');
  return {
    sha256: hash(bytes),
    wasmSha256: builds.get(kernel),
    outputSha256: output.digest('hex'),
    triangles: bodies.reduce((n, b) => n + b.count / 3, 0),
    bodies,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const kernel = loadKernel();
  if (!process.argv[2]) throw new Error('Expected STEP file paths');
  for (const [index, file] of process.argv.slice(2).entries()) {
    try {
      const result = inspect(kernel, readInput(file));
      if (
        result.bodies.some(
          (b) =>
            b.opposed ||
            b.nonManifoldEdges ||
            b.windingConflicts ||
            (b.volume !== null && b.boundaryEdges),
        )
      )
        process.exitCode = 1;
      console.log(JSON.stringify({ index, ...result }));
    } catch (e) {
      console.log(JSON.stringify({ index, error: e.code ?? e.message }));
      process.exitCode = 1;
    }
  }
}
