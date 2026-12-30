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
