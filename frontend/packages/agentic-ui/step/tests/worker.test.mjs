import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

const source = readFileSync(
  new URL('./cylinder.step', import.meta.url),
  'utf8',
);
const entry = new URL('../target/web/ov-cad.js', import.meta.url);

// Exercise the exact single-file worker and the structured clone transfer,
// including its inlined WASM. No server, network or browser globals required.
async function run(input, limit) {
  const thread = new Worker(
    `
    const {parentPort} = require('node:worker_threads');
    globalThis.self = globalThis;
    globalThis.postMessage = (message, transfers) => parentPort.postMessage(message, transfers);
    parentPort.on('message', data => globalThis.onmessage({data}));
    ${readFileSync(entry, 'utf8')}
  `,
    { eval: true },
  );
  const phases = [];
  try {
    const result = await new Promise((resolve, reject) => {
      thread.on('error', reject);
      thread.on('exit', (code) => reject(new Error('Worker exited: ' + code)));
      thread.on('message', (m) => {
        if (m.type === 'phase') phases.push(m.phase);
        if (m.type === 'error' || m.type === 'loaded') resolve(m);
      });
      thread.postMessage({
        format: 'step',
        source: new Blob([input]),
        maxFileBytes: limit,
      });
    });
    return { result, phases };
  } finally {
    await thread.terminate();
  }
}

test('embedded kernel returns a transferable mesh for a closed cylinder', async () => {
  const { result, phases } = await run(source);
  assert.equal(result.type, 'loaded', result.message);
  assert.deepEqual(phases, ['reading', 'parsing', 'preparing']);
  assert.ok(result.packet);
});

test('rejects truncated, invalid and oversized bodies, including a zero byte limit', async () => {
  for (const data of [source.slice(0, -30), 'invalid', '']) {
    const { result } = await run(data);
    assert.equal(result.type, 'error');
    assert.equal(result.packet, undefined);
  }
  const { result } = await run(source, 0);
  assert.equal(result.downloadReason, '3d-security-limit');
});

test('two occurrences load together and a broken second placement returns no packet', async () => {
  const placements = readFileSync(
    new URL('./placements.inc', import.meta.url),
    'utf8',
  );
  const assembly = source
    .replace('(#2),#3', '(#12,#2),#3')
    .replace('ENDSEC;\nEND-ISO', () => placements + 'ENDSEC;\nEND-ISO');
  const { result } = await run(assembly);
  assert.equal(result.type, 'loaded', result.message);
  assert.ok(result.packet);
  const broken = await run(assembly.replace('#12,#102', '#11,#102'));
  assert.equal(broken.result.type, 'error');
  assert.equal(broken.result.packet, undefined);
});

test('nested parts share buffers and retain distinct poses and appearance', async () => {
  const input = readFileSync(new URL('./nested.step', import.meta.url));
  const { result } = await run(input);
  assert.equal(result.type, 'loaded', result.message);
  const { object, geometries, materials } = result.packet;
  assert.equal(geometries.length, 1);
  assert.equal(object.children.length, 2);
  const [a, b] = object.children;
  assert.equal(a.geometry, b.geometry);
  assert.notEqual(a.material, b.material);
  assert.deepEqual(a.matrix.slice(12, 15), [20, 0, 9]);
  assert.deepEqual(b.matrix.slice(12, 15), [5, 0, 40]);
  assert.equal(materials.find((m) => m.uuid === a.material).color, 0xff0000);
  assert.equal(materials.find((m) => m.uuid === b.material).vertexColors, true);
  const array = geometries[0].attributes.color.array;
  assert.deepEqual([...array.slice(0, 3)], [1, 0, 0]);
  assert.deepEqual([...array.slice(-3)], [0, 1, 0]);
});

test('offline inspection checks source ids, closed mass properties and repeated bodies', async () => {
  const { loadKernel, inspect } = await import('../verify.mjs');
  const kernel = loadKernel();
  const sparse = source.replace(/#2(?!\d)/g, '#4294967295');
  const part = inspect(kernel, Buffer.from(sparse));
  const [body] = part.bodies;
  assert.equal(body.id, 4294967295);
  assert.equal(body.opposed, 0);
  assert.equal(body.faceCount, 3);
  assert.ok(Math.abs(body.volume / (40 * Math.PI) - 1) < 0.002);
  assert.ok(Math.abs(body.area / (48 * Math.PI) - 1) < 0.002);
  assert.ok(body.centroid.every((v, i) => Math.abs(v - [0, 0, 5][i]) < 1e-6));
  const tree = inspect(
    kernel,
    readFileSync(new URL('./nested.step', import.meta.url)),
  );
  assert.equal(tree.bodies.length, 2);
  assert.equal(tree.bodies[0].start, tree.bodies[1].start);
  assert.deepEqual(tree.bodies[0].override, [1, 0, 0]);
  assert.equal(tree.bodies[1].override, null);
  assert.equal(tree.triangles, (2 * tree.bodies[0].count) / 3);
  assert.throws(() => inspect(kernel, Buffer.from('bad')), /parse status/);

  // Open tessellated surface without an instance table must pass surface audit.
  const openSurface = `ISO-10303-21;HEADER;FILE_SCHEMA(('TEST'));ENDSEC;DATA;
#1=TESSELLATED_SHAPE_REPRESENTATION('',(#2),#3);
#2=TRIANGULATED_SURFACE_SET('',#6,4,$,(),((1,2,3)));
#3=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#4,#5)) REPRESENTATION_CONTEXT('',''));
#4=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
#5=(PLANE_ANGLE_UNIT() NAMED_UNIT(*) SI_UNIT($,.RADIAN.));
#6=COORDINATES_LIST('',4,((1.,0.,0.),(0.,1.,0.),(0.,0.,1.),(0.,0.,0.)));
ENDSEC;END-ISO-10303-21;`;
  const open = inspect(kernel, Buffer.from(openSurface));
  assert.equal(open.bodies.length, 1);
  assert.equal(open.bodies[0].volume, null);
  assert.equal(open.bodies[0].boundaryEdges, 3);
  assert.equal(open.bodies[0].opposed, 0);
  assert.equal(open.bodies[0].nonManifoldEdges, 0);
  assert.equal(open.bodies[0].windingConflicts, 0);
});

test('transparent STEP styles transfer transparent Three.js materials through the worker', async () => {
  const transparent = source.replace(
    'ENDSEC;\nEND-ISO-10303-21;',
    `#902=COLOUR_RGB('',1.,0.,0.);
#903=SURFACE_STYLE_TRANSPARENT(0.5);
#904=SURFACE_STYLE_RENDERING_WITH_PROPERTIES(.CONSTANT_SHADING.,#902,(#903));
#905=SURFACE_SIDE_STYLE('',(#904));
#906=SURFACE_STYLE_USAGE(.BOTH.,#905);
#907=PRESENTATION_STYLE_ASSIGNMENT((#906));
#908=STYLED_ITEM('',(#907),#2);
ENDSEC;\nEND-ISO-10303-21;`,
  );
  const { result } = await run(transparent);
  assert.equal(result.type, 'loaded', result.message);
  const mats = result.packet.materials;
  assert.equal(mats.length, 1);
  assert.equal(mats[0].transparent, true);
  assert.ok(Math.abs(mats[0].opacity - 0.5) < 1e-4);
  assert.equal(mats[0].depthWrite, false);
});

test('edge audit distinguishes seams, boundaries, and conflicting uses', async () => {
  const { inspectEdges } = await import('../verify.mjs');
  const p = new Float32Array([
    0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, -1, 0,
  ]);
  const check = (...idx) => inspectEdges(p, idx, 0, 6);
  assert.deepEqual(check(0, 1, 2, 3, 4, 5), {
    boundaryEdges: 4,
    nonManifoldEdges: 0,
    windingConflicts: 0,
  });
  assert.equal(check(0, 1, 2, 4, 3, 5).windingConflicts, 1);
  assert.equal(check(0, 1, 2, 3, 4, 5, 0, 1, 5).nonManifoldEdges, 1);
});
