import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h, StrictMode, useState } from 'react';
import { StackedNotification } from '@openviking/react/modules/console/stacked-notification';
import { TaskNoticeCenter } from '@openviking/react/modules/console';
import { mount } from './helpers/module-dom.mjs';

const item = (id) => ({ type: 'info', content: id, id, duration: 0 });
for (const style of ['standalone', 'native', 'workbench']) {
  test(
    style +
      ' reports each actual removal once, independent of folding or style',
    async () => {
      const events = [];
      const entry = {
        ...item('A'),
        onDismiss: () => events.push('dismiss'),
        onClose: () => events.push('closed'),
      };
      const remove = (id) => events.push(id);
      const render = (notices, variant = style) =>
        h(
          StrictMode,
          null,
          style === 'standalone'
            ? h(StackedNotification, { notices, onRemove: remove })
            : h(TaskNoticeCenter, {
                locale: 'en-US',
                notificationStyle: variant,
                extraNotices: notices,
                onRemoveExtraNotice: remove,
              }),
        );
      const v = await mount(render([entry]));
      try {
        await v.render(render([entry, item('B'), item('C'), item('D')]));
        assert.equal(document.querySelectorAll('.ov-notification').length, 3);
        await v.render(render([{ ...entry }]));
        assert.deepEqual(events, []);
        await act(async () =>
          document.querySelector('.ov-notification__close').click(),
        );
        assert.deepEqual(events, ['dismiss', 'A']);
        await v.render(render([], style === 'native' ? 'workbench' : 'native'));
        assert.deepEqual(events, ['dismiss', 'A', 'closed']);
        await v.render(render([entry]));
        await v.render(render([]));
        assert.deepEqual(events, ['dismiss', 'A', 'closed', 'closed']);
      } finally {
        await v.unmount();
      }
    },
  );
}

test('a hidden notification retains its deadline and uses the latest callback', async (t) => {
  const removed = [];
  const render = (ms, rev) =>
    h(StackedNotification, {
      notices: [
        { ...item('timed'), duration: ms },
        item('a'),
        item('b'),
        item('c'),
      ],
      onRemove: (id) => removed.push([id, rev]),
    });
  let update;
  function Host() {
    const [[ms, rev], set] = useState([0, 0]);
    update = (value, n) => act(async () => set([value, n]));
    return render(ms, rev);
  }
  const v = await mount(h(Host));
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    await update(100, 1);
    await act(async () => t.mock.timers.tick(60));
    await update(100, 2);
    await act(async () => t.mock.timers.tick(40));
    assert.deepEqual(removed, [['timed', 2]]);
  } finally {
    t.mock.timers.reset();
    await v.unmount();
  }
});

test('a rejected dismissal can be requested again without removing the notice early', async () => {
  const events = [];
  const render = (closable) =>
    h(StackedNotification, {
      notices: [
        { ...item('retry'), closable, onClose: () => events.push('closed') },
      ],
      onRemove: (id) => events.push(id),
    });
  const v = await mount(render(true));
  try {
    const close = () => document.querySelector('.ov-notification__close');
    await act(async () => close().click());
    await v.render(render(false));
    assert.equal(close(), null);
    await v.render(render(true));
    await act(async () => close().click());
    assert.deepEqual(events, ['retry', 'retry']);
    await v.render(h(StackedNotification, { notices: [], onRemove: () => {} }));
    assert.deepEqual(events, ['retry', 'retry', 'closed']);
  } finally {
    await v.unmount();
  }
});
