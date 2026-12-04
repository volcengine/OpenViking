import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, StrictMode } from 'react';
import { FilePreview } from '@openviking/react/components/file-preview';
import { mount, deferred, settle } from './helpers/module-dom.mjs';
import { button, click } from './helpers/preview-native-dom.mjs';
import { setEditor, waitForEditor } from './helpers/preview-editor-dom.mjs';

for (const exit of ['controlled-switch', 'unmount', 'load-failure']) {
  test(`abandoned editing releases its host capability exactly once: ${exit}`, async () => {
    const cancelled = [];
    const reading = deferred();
    const editing = {
      loadContent: async () => {
        if (exit === 'load-failure') throw new Error('Read failed');
        return reading.promise;
      },
      save: async () => {},
      onCancel: (draft) => cancelled.push(draft),
    };
    const render = (activeKey = 'a') =>
      h(
        StrictMode,
        null,
        h(FilePreview, {
          activeKey,
          tabs: [
            {
              kind: 'file',
              key: 'a',
              source: { content: '', fileName: 'a.md' },
              editing,
            },
            { kind: 'content', key: 'b', content: 'Another tab' },
          ],
        }),
      );
    const view = await mount(render());
    let unmounted = false;
    try {
      await click(view.container.querySelector('button[aria-label="Edit"]'));
      if (exit === 'load-failure') {
        await click(button('Cancel', view.container));
      } else {
        await act(async () => reading.resolve('Original body'));
        await setEditor(await waitForEditor(view.container), 'Abandoned draft');
        if (exit === 'unmount') {
          await view.unmount();
          unmounted = true;
        } else await view.render(render('b'));
      }
      await settle();
      assert.deepEqual(cancelled, [
        exit === 'load-failure' ? '' : 'Abandoned draft',
      ]);
    } finally {
      reading.resolve('Late content');
      if (!unmounted) await view.unmount();
    }
    assert.equal(cancelled.length, 1);
  });
}
