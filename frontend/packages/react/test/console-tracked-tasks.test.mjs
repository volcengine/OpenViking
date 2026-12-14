import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { Console, TaskNoticeCenter } from '@openviking/react/modules/console';
import { OpenVikingProvider } from '@openviking/react/client';
import { mount, ok, settle } from './helpers/module-dom.mjs';

const fetch = async () => ok([]);
const task = (id) => ({ id, kind: 'command', status: 'running' });

function taskService(polls) {
  return {
    getTask(id, signal) {
      polls.push({ id, signal });
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
    },
  };
}

function terminal(tasks, service, key) {
  return h(Console, {
    key,
    mode: 'command',
    trackedTasks: tasks,
    taskService: service,
    conversation: { messages: [], slots: { composer: false } },
  });
}

test('clearing the host task list cancels its outstanding poll', async () => {
  const polls = [];
  const service = taskService(polls);
  const frame = (tasks) =>
    h(OpenVikingProvider, { fetch }, terminal(tasks, service));
  const view = await mount(frame([task('removed')]));
  try {
    const [poll] = polls;
    assert.equal(poll?.id, 'removed');
    await view.render(frame([]));
    assert.equal(poll.signal.aborted, true);
    await view.render(frame([task('removed')]));
    assert.equal(polls.filter(({ id }) => id === 'removed').length, 2);
  } finally {
    await view.unmount();
  }
});

test('consoles sharing a task keep its poll until the last owner leaves', async () => {
  const polls = [];
  const service = taskService(polls);
  const frame = (left, right) =>
    h(
      OpenVikingProvider,
      { fetch },
      h(
        TaskNoticeCenter,
        { service },
        terminal(left, service, 'left'),
        terminal(right, service, 'right'),
      ),
    );
  const view = await mount(frame([task('shared')], [task('shared')]));
  try {
    const [poll] = polls;
    assert.equal(poll?.id, 'shared');
    assert.equal(polls.length, 1);
    await view.render(frame([task('replacement')], [task('shared')]));
    assert.equal(poll.signal.aborted, false);
    assert.equal(polls.filter(({ id }) => id === 'shared').length, 1);
    await view.render(frame([task('replacement')], []));
    await settle();
    assert.equal(poll.signal.aborted, true);
  } finally {
    await view.unmount();
  }
});

test('the default task stack displays and dismisses host errors', async () => {
  const removed = [];
  const view = await mount(
    h(TaskNoticeCenter, {
      locale: 'en-US',
      extraNotices: [
        { id: 'request', type: 'error', content: 'Upload failed', duration: 0 },
      ],
      onRemoveExtraNotice: (id) => removed.push(id),
    }),
  );
  try {
    const card = document.querySelector(
      '.ov-task-notice-card.ov-notification--error',
    );
    assert.match(card.textContent, /Upload failed/);
    await act(async () => card.querySelector('button').click());
    assert.deepEqual(removed, ['request']);
  } finally {
    await view.unmount();
  }
});
