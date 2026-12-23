import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, act } from 'react';
import { mount, settle, ok } from './helpers/module-dom.mjs';
import { Console, TaskNoticeCenter } from '@openviking/react/modules/console';
import { OpenVikingProvider } from '@openviking/react/client';
const click = async (node) =>
  act(async () => {
    node.focus();
    node.click();
  });
for (const owner of ['center', 'console'])
  for (const custom of [false, true])
    test(owner + ' service ' + custom, async () => {
      const native = [],
        managed = [],
        tasks = [{ id: 'demo', kind: 'compile', status: 'running' }];
      const fetch = async (url) => {
        native.push(String(url).split('?')[0]);
        return ok({ task_id: 'demo', status: 'completed' });
      };
      const service = custom
        ? {
            async getTask(id) {
              managed.push(id);
              return { id, status: 'completed' };
            },
          }
        : undefined;
      const child =
        owner === 'center'
          ? h(TaskNoticeCenter, { service, trackedTasks: tasks })
          : h(Console, {
              modes: ['command'],
              tasks: {
                service,
                tracked: tasks,
              },
            });
      const v = await mount(h(OpenVikingProvider, { fetch }, child));
      try {
        await settle();
        assert.equal(native.length, custom ? 0 : 1);
        if (!custom) assert.ok(native[0].endsWith('/demo'));
        assert.deepEqual(managed, custom ? ['demo'] : []);
      } finally {
        await v.unmount();
      }
    });

test('unpaired mode from JavaScript starts on the requested panel without locking it', async () => {
  const v = await mount(
    h(
      OpenVikingProvider,
      { fetch: async () => ok([]) },
      h(Console, {
        mode: 'command',
        conversation: { messages: [], slots: { composer: false } },
      }),
    ),
  );
  try {
    const modes = () => [...v.container.querySelectorAll('.ov-console__mode')];
    const pressed = () => modes().map((b) => b.getAttribute('aria-pressed'));
    const before = pressed();
    await click(modes()[0]);
    await settle();
    assert.deepEqual(before, ['false', 'true']);
    assert.deepEqual(pressed(), ['true', 'false']);
  } finally {
    await v.unmount();
  }
});

test('a surviving console reports new poll failures after its sibling leaves', async () => {
  const fetch = async () => ok([]);
  const task = (id) => ({ id, kind: 'compile', status: 'running' });
  const terminal = (tracked, service, key) =>
    h(Console, {
      key,
      modes: ['command'],
      tasks: { tracked, service },
    });
  const events = [],
    calls = [];
  const monitoring = { onEvent: (event) => events.push(event.name) };
  const service = {
    async getTask(id) {
      calls.push(id);
      if (id === 'later') throw new Error('retryable');
      return { id, status: 'completed' };
    },
  };
  const frame = (first, id) =>
    h(
      OpenVikingProvider,
      { fetch, monitoring },
      h(
        TaskNoticeCenter,
        { service, trackedTasks: [task('page')] },
        first ? terminal([task('first')], service, 'left') : null,
        terminal([task(id)], service, 'right'),
      ),
    );
  const view = await mount(frame(true, 'early'));
  try {
    await settle();
    await view.render(frame(false, 'later'));
    await settle();
    assert.equal(calls.filter((id) => id === 'later').length, 1);
    assert.equal(
      events.filter((name) => name === 'task_poll_request_fail').length,
      1,
    );
  } finally {
    await view.unmount();
  }
});
