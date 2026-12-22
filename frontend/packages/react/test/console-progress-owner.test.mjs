import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h, act, useContext } from 'react';
import {
  TaskNoticeCenter,
  TaskNoticeHandleContext,
} from '@openviking/react/modules/console';
import { mount, settle } from './helpers/module-dom.mjs';

test('a page owner can push progress without a poll and remove its own notification', async () => {
  let handle;
  const requests = [],
    snapshots = [];
  function Owner() {
    handle = useContext(TaskNoticeHandleContext);
    return null;
  }
  const service = {
    getTask(id) {
      requests.push(id);
      return Promise.resolve({ id, status: 'running' });
    },
  };
  const notices = {
    getContent: ({ task }) => {
      snapshots.push([task.id, task.status]);
      return { title: 'Upload fixture' };
    },
  };
  const view = await mount(h(TaskNoticeCenter, { service, notices }, h(Owner)));
  try {
    await settle();
    assert.ok(handle);
    let key;
    await act(async () => {
      key = handle.track({ id: 'upload', kind: 'resource', status: 'running' });
    });
    await settle();
    assert.deepEqual(snapshots.at(-1), ['upload', 'running']);
    await act(async () => handle.update(key, { status: 'completed' }));
    assert.deepEqual(snapshots.at(-1), ['upload', 'completed']);
    await act(async () => handle.untrack(key));
    await settle();
    assert.deepEqual(requests, []);
    assert.ok(!document.body.textContent.includes('Upload fixture'));
  } finally {
    await view.unmount();
  }
});
