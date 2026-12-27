import assert from 'node:assert/strict';
import test from 'node:test';
import {
  card,
  click,
  directoryFetch,
  mountHitl,
  settle,
} from './helpers/console-hitl.mjs';

test('the source picker omits the bot description and leaves no blank footer', async () => {
  const description = '请选择需要整理成 Wiki 的源文件目录。';
  const view = await mountHitl(
    [card('compile_source', 'Source', { description })],
    { fetch: directoryFetch(['viking://resources']) },
  );
  try {
    await view.start();
    assert.ok(!view.container.textContent.includes(description));
    await click(view.container.querySelector('[aria-haspopup=dialog]'));
    await settle();
    const picker = document.querySelector('.ov-context-picker');
    assert.ok(picker.querySelector('.ov-file-tree'));
    assert.ok(!picker.textContent.includes(description));
    assert.equal(picker.querySelector('.ov-context-picker__tree-footer'), null);
  } finally {
    await view.unmount();
  }
});
