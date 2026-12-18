import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { ExperienceDashboard } from '@openviking/react/modules/experience-dashboard';
import { OpenVikingProvider } from '@openviking/react/client';
import { mount, ok, recordingFetch, settle } from './helpers/module-dom.mjs';

const uri = 'viking://user/alice/memories/experiences/log.md';
const row = (n) => ({ uri: uri + '-' + n, name: 'record-' + n });
const click = async (node) => {
  assert.ok(node);
  await act(async () => node.click());
  await settle();
};
test('static reports never offer a time filter or issue a request', async () => {
  const fetch = recordingFetch(() => ok({}));
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch },
      h(ExperienceDashboard, {
        kind: 'file',
        uri,
        data: { trajectories: [row(1)] },
      }),
    ),
  );
  try {
    await settle();
    assert.equal(fetch.calls.length, 0);
    assert.ok(
      !view.container.querySelector('.ov-experience-dashboard__range-trigger'),
    );
    const open = view.container.querySelector(
      '.ov-experience-dashboard__path-actions button:disabled',
    );
    assert.ok(open);
  } finally {
    await view.unmount();
  }
});
test('native timeline advances by actual rows, locks same-turn load and retries the failed offset', async () => {
  const offsets = [];
  const fetch = recordingFetch(({ path, query }) => {
    if (path.endsWith('/outcomes')) return ok({ outcome_distribution: [] });
    if (path.endsWith('/trajectories')) {
      offsets.push(Number(query.offset));
      if (offsets.length === 2) throw new Error('retry');
      return ok({
        items: [{ uri: row(offsets.length).uri }],
        total: 2,
        has_more: offsets.length === 1,
        offset: Number(query.offset),
      });
    }
    return ok({});
  });
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch },
      h(ExperienceDashboard, {
        kind: 'file',
        uri,
        source: 'openviking',
        defaultDays: 0,
      }),
    ),
  );
  try {
    await settle();
    assert.deepEqual(offsets, [0]);
    assert.equal(
      fetch.calls.find((c) => c.path.endsWith('/trajectories')).query
        .start_date,
      undefined,
    );
    const more = () =>
      view.container.querySelector(
        '.ov-experience-dashboard__load-more-action',
      );
    const button = more();
    assert.ok(button);
    await act(async () => {
      button.click();
      button.click();
    });
    await settle();
    assert.deepEqual(offsets, [0, 1]);
    assert.ok(!more());
    assert.equal(
      view.container.querySelectorAll('.ov-experience-dashboard__timeline-item')
        .length,
      1,
    );
    await click(
      view.container.querySelector(
        '.ov-experience-dashboard__trajectories .arco-btn',
      ),
    );
    assert.deepEqual(offsets, [0, 1, 1]);
    assert.equal(
      view.container.querySelectorAll('.ov-experience-dashboard__timeline-item')
        .length,
      2,
    );
  } finally {
    await view.unmount();
  }
});
test('duplicate outcome buckets fail locally while the timeline remains usable', async () => {
  const source = {
    outcomes: async () => [
      { outcome: 'success', count: 2 },
      { outcome: 'success', count: 3 },
    ],
    trajectories: async () => ({ items: [row(1)], total: 1, hasMore: false }),
  };
  const view = await mount(
    h(
      OpenVikingProvider,
      null,
      h(ExperienceDashboard, { kind: 'file', uri, source }),
    ),
  );
  try {
    await settle();
    assert.ok(
      view.container.querySelector(
        '.ov-experience-dashboard__distribution .arco-btn',
      ),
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
