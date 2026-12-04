import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fixture,
  h,
  mount,
  rootUri,
  tree,
} from './helpers/preview-native-dom.mjs';

for (const entry of ['treeFooter', 'slots']) {
  test(`the directory footer renders once outside tree scrolling: ${entry}`, async () => {
    const footer = h(
      'span',
      { 'data-testid': 'file-quota' },
      'Free file quota',
    );
    const props =
      entry === 'slots'
        ? { slots: { treeFooter: footer } }
        : { treeFooter: footer };
    const view = await mount(tree(fixture(rootUri, true), rootUri, props));
    try {
      const notices = view.container.querySelectorAll(
        '[data-testid="file-quota"]',
      );
      assert.equal(notices.length, 1);
      assert.ok(notices[0].closest('.ov-file-browser__tree-footer'));
      assert.equal(notices[0].closest('.ov-file-browser__tree-scroll'), null);
    } finally {
      await view.unmount();
    }
  });
}
