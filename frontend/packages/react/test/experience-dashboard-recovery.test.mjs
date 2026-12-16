import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { ExperienceDashboard } from '@openviking/react/modules/experience-dashboard';
import { OpenVikingProvider } from '@openviking/react/client';
import { mount, settle } from './helpers/module-dom.mjs';

const uri = 'viking://user/alice/memories/experiences/log.md';
const row = (n) => ({ uri: uri + '-' + n, name: 'record-' + n });
const click = async (node) => {
  assert.ok(node);
  await act(async () => node.click());
  await settle();
};
test('a failed later directory page retains the path back to the first page', async () => {
  const calls = [];
  const directory = (data, states) =>
    h(ExperienceDashboard, {
      uri: 'paged',
      kind: 'directory',
      data,
      states,
      onPageChange: (n) => calls.push(n),
    });
  const view = await mount(
    directory({
      items: [{ uri: 'a', name: 'a' }],
      page: 0,
      pageSize: 20,
      total: 45,
    }),
  );
  try {
    const pages = () => view.container.querySelectorAll('.ov-pagination__item');
    assert.equal(pages().length, 5);
    await click(pages()[3]);
    assert.deepEqual(calls, [2]);
    await view.render(
      directory(
        { items: [], page: 2, pageSize: 20 },
        { list: { error: new Error('fixture') } },
      ),
    );
    await click(pages()[0]);
    assert.deepEqual(calls, [2, 1]);
  } finally {
    await view.unmount();
  }
});
test('a static invalid distribution does not misrepresent counts or replace the timeline', async () => {
  const view = await mount(
    h(ExperienceDashboard, {
      kind: 'file',
      uri,
      data: {
        outcomes: [
          { outcome: 'success', count: 2 },
          { outcome: 'success', count: 3 },
        ],
        trajectories: [row(1)],
      },
    }),
  );
  try {
    assert.equal(
      view.container.querySelectorAll('.ov-experience-dashboard__outcome')
        .length,
      0,
    );
    assert.equal(
      view.container.querySelectorAll('.ov-experience-dashboard__timeline-item')
        .length,
      1,
    );
  } finally {
    await view.unmount();
  }
});
test('switching tabs retains appended pages, a change of service isolates them', async () => {
  const pages = [];
  const source = {
    outcomes: async () => [],
    sources: async () => [],
    trajectories: async ({ offset, startDate, endDate }) => {
      pages.push([offset, startDate, endDate]);
      return { items: [row(offset)], total: 2, hasMore: offset === 0 };
    },
  };
  const board = (loaders) =>
    h(
      OpenVikingProvider,
      null,
      h(ExperienceDashboard, {
        kind: 'file',
        uri,
        source: loaders,
        defaultDays: 14,
      }),
    );
  const view = await mount(board(source));
  try {
    await settle();
    const count = () =>
      view.container.querySelectorAll('.ov-experience-dashboard__timeline-item')
        .length;
    await click(
      view.container.querySelector(
        '.ov-experience-dashboard__load-more-action',
      ),
    );
    const tab = (n) => view.container.querySelectorAll('[role=tab]')[n];
    await click(tab(1));
    await click(tab(0));
    assert.equal(count(), 2);
    assert.equal(pages.length, 2);
    assert.deepEqual(pages[1].slice(1), pages[0].slice(1));
    assert.equal(
      (Date.parse(pages[0][2]) - Date.parse(pages[0][1])) / 86400000,
      6,
    );
    await view.render(
      board({
        ...source,
        trajectories: async () => ({ items: [], total: 0, hasMore: false }),
      }),
    );
    await settle();
    assert.equal(count(), 0);
  } finally {
    await view.unmount();
  }
});
