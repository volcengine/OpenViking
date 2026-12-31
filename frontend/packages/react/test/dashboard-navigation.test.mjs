import { mount } from './helpers/module-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';

import {
  ExperienceDashboard,
  OpenVikingProvider,
} from './helpers/internal-hooks.mjs';

test('a visible range re-queries only impact, and tab switching keeps the range', async () => {
  const { act } = await import('react');
  const calls = [];
  const source = {
    outcomes: async ({ startDate, endDate }) => {
      calls.push([startDate, endDate]);
      return [];
    },
    trajectories: async () => ({
      items: [{ uri: 't.md', name: 't' }],
      total: 2,
      hasMore: true,
    }),
    sources: async () => [],
    tests: async () => ({ items: [], total: 0 }),
  };
  const view = await mount(
    h(
      OpenVikingProvider,
      null,
      h(ExperienceDashboard, { uri: 'file', kind: 'file', source }),
    ),
  );
  const tab = async (n) =>
    act(async () => view.container.querySelectorAll('[role=tab]')[n].click());
  try {
    await act(async () =>
      view.container
        .querySelector('.ov-experience-dashboard__range-trigger')
        .click(),
    );
    const option = document.querySelectorAll('[role=option]')[2];
    assert.ok(option);
    await act(async () => option.click());
    const span = () => {
      const [start, end] = calls.at(-1);
      return (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
    };
    assert.equal(span(), 30);
    const count = calls.length;
    await tab(1);
    await tab(2);
    assert.equal(calls.length, count);
    await tab(0);
    assert.equal(span(), 30);
    assert.ok(
      !view.container.querySelector('.ov-experience-dashboard__pagination'),
    );
    assert.ok(
      view.container.querySelector(
        '.ov-experience-dashboard__load-more-action',
      ),
    );
  } finally {
    await view.unmount();
  }
});

test('a directory page uses the total and requests the zero-based last page', async () => {
  const { act } = await import('react');
  const calls = [];
  const view = await mount(
    h(ExperienceDashboard, {
      uri: 'paged',
      kind: 'directory',
      data: {
        items: [{ uri: 'a', name: 'a' }],
        page: 0,
        pageSize: 20,
        total: 45,
      },
      onPageChange: (n) => calls.push(n),
    }),
  );
  try {
    const pages = view.container.querySelectorAll(
      '.ov-experience-dashboard__page-label',
    );
    assert.equal(pages.length, 5);
    await act(async () => pages[3].click());
    assert.deepEqual(calls, [2]);
  } finally {
    await view.unmount();
  }
});
