import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fixture,
  tree,
  mount,
  rootUri,
} from './helpers/preview-native-dom.mjs';

for (const [name, isDir, enabled = true] of [
  ['guide.md', false],
  ['README', false],
  ['folder', true],
  ['disabled-folder', true, false],
  ['folder.with.dots', true],
]) {
  test(`the native menu exports only directories: ${name}`, async () => {
    const uri = `${rootUri}/${name}`;
    let commands;
    const view = await mount(
      tree(fixture(uri, isDir), uri, {
        previewActions: enabled ? { exportPackEnabled: true } : undefined,
        slots: {
          actions: ({ defaultActions }) => {
            commands = defaultActions.flat().map((action) => action.key);
            return null;
          },
        },
      }),
    );
    try {
      assert.ok(commands);
      assert.equal(commands.includes('exportPack'), isDir && enabled);
      assert.equal(commands.includes('download'), !isDir);
    } finally {
      await view.unmount();
    }
  });
}
