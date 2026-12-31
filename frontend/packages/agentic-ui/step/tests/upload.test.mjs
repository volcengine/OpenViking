import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRslib } from '@rslib/core';
import {
  BoxGeometry,
  BufferGeometry,
  BufferAttribute,
  Group,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
} from 'three';

const root = fileURLToPath(new URL('../../', import.meta.url));
const viewer = './src/components/three-d-file-viewer';
const lib = await createRslib({
  cwd: root,
  config: {
    lib: [
      {
        format: 'esm',
        dts: false,
        source: {
          entry: {
            upload: viewer + '/model-upload.ts',
            presentation: viewer + '/model-presentation.ts',
            adapter: './src/components/file-viewer/adapters/model-3d/sniff.ts',
          },
        },
      },
    ],
    output: {
      target: 'node',
      externals: ['three'],
      distPath: { root: 'step/target/test-viewer' },
    },
  },
});
await lib.build();
const { warmModelForDisplay } = await import('../target/test-viewer/upload.js');
const { upgradeModelMaterials } =
  await import('../target/test-viewer/presentation.js');
const { sniff3D } = await import('../target/test-viewer/adapter.js');

function setup() {
  const object = new Group();
  const scene = new Scene().add(object);
  const camera = new PerspectiveCamera();
  const batches = [];
  const gl = { getExtension: () => null };
  const renderer = {
    getContext: () => gl,
    compile() {},
    render() {
      assert.equal(object.visible, false);
      const probes = [];
      scene.traverseVisible((node) => {
        if (node.isMesh) probes.push(node);
      });
      batches.push(probes);
    },
  };
  const controller = new AbortController();
  const run = (step = true) =>
    warmModelForDisplay(
      object,
      renderer,
      scene,
      camera,
      controller.signal,
      step,
    );
  return { object, scene, batches, controller, renderer, run };
}

test('STEP reuses materials and warms shared geometry once per distinct material', async () => {
  const { object, scene, batches, run } = setup();
  const box = new BoxGeometry();
  const a = new MeshStandardMaterial({ vertexColors: true });
  const b = new MeshStandardMaterial({ color: 0xff0000 });
  const first = new Mesh(box, a),
    second = new Mesh(box, a),
    third = new Mesh(box, b);
  second.position.x = 30;
  object.add(first, second, third);
  upgradeModelMaterials(object, false, true);
  assert.equal(first.material, second.material);
  assert.notEqual(first.material, third.material);
  await run();
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 2);
  assert.equal(batches[0][0].material.vertexColors, true);
  assert.equal(batches[0][1].material.color.getHex(), 0xff0000);
  assert.equal(object.visible, true);
  assert.deepEqual(scene.children, [object]);
  assert.deepEqual(object.children, [first, second, third]);
  assert.equal(second.position.x, 30);
});

test('STEP bounds batches by count and bytes', async () => {
  const { object, batches, run } = setup();
  const mat = new MeshStandardMaterial();
  for (let i = 0; i < 17; i++) object.add(new Mesh(new BoxGeometry(), mat));
  for (let i = 0; i < 2; i++) {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      'position',
      new BufferAttribute(new Float32Array(768 * 1024), 3),
    );
    object.add(new Mesh(geometry, mat));
  }
  await run();
  assert.deepEqual(
    batches.map((b) => b.length),
    [16, 2, 1],
  );
});

test('non-STEP materials and submissions remain independent', async () => {
  const { object, batches, run } = setup();
  const original = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
  object.add(original, original.clone());
  upgradeModelMaterials(object, false);
  assert.notEqual(object.children[0].material, object.children[1].material);
  await run(false);
  assert.deepEqual(
    batches.map((b) => b.length),
    [1, 1],
  );
});

test('abort while compiling and render failure leave no probes behind', async () => {
  for (const abort of [true, false]) {
    const { object, scene, renderer, controller, run } = setup();
    object.add(new Mesh(new BoxGeometry()), new Mesh(new BoxGeometry()));
    if (abort) renderer.compile = () => controller.abort();
    else
      renderer.render = () => {
        throw new Error('render failed');
      };
    await assert.rejects(
      run(),
      abort ? { name: 'AbortError' } : /render failed/,
    );
    assert.equal(object.visible, true);
    assert.deepEqual(scene.children, [object]);
  }
});

test('sniff3D detects STEP headers across UTF-8 BOM, UTF-16 LE/BE BOM, and leading comments', () => {
  const header = 'ISO-10303-21;\nHEADER;\nENDSEC;\n';
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(header, 'utf8')]);
  const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(header, 'utf16le')]);
  const leBody = Buffer.from(header, 'utf16le');
  const beBody = Buffer.alloc(leBody.length);
  for (let i = 0; i < leBody.length; i += 2) {
    beBody[i] = leBody[i + 1];
    beBody[i + 1] = leBody[i];
  }
  const utf16Be = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
  const commented = Buffer.from(`/* notice */\n  ${header}`, 'utf8');
  for (const sample of [utf8Bom, utf16Le, utf16Be, commented]) {
    assert.equal(sniff3D(new Uint8Array(sample), { fileName: 'part.stp' }), 'step');
  }

  // Linear-time comment scanning must not catastrophically backtrack on repeated comments.
  const pathological = Buffer.from(`${'/**/'.repeat(80)}X`, 'utf8');
  const start = performance.now();
  assert.equal(sniff3D(new Uint8Array(pathological), { fileName: 'unknown.bin' }), null);
  assert.ok(performance.now() - start < 50);
});

test('upgradeModelMaterials preserves depthWrite=false for transparent STEP materials', () => {
  const { object } = setup();
  const transparentMat = new MeshStandardMaterial({
    transparent: true,
    opacity: 0.45,
    depthWrite: false,
  });
  object.add(new Mesh(new BoxGeometry(), transparentMat));
  upgradeModelMaterials(object, true, true);
  assert.equal(object.children[0].material.transparent, true);
  assert.equal(object.children[0].material.depthWrite, false);
});
