import { mount } from './helpers/module-dom.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { getI18n } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'ui-i18n.js'))
);
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { WikiDashboard } from './helpers/internal-hooks.mjs';
import { ExperienceDashboard } from '@openviking/react/modules/experience-dashboard';

test('dashboard views render supplied states without a Provider or requests', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls++;
    throw new Error('Views must not request data');
  };
  let view;
  try {
    view = await mount(h(WikiDashboard, { kind: 'file', loading: true }));
    assert.equal(
      view.container.querySelector('[aria-busy]').getAttribute('aria-busy'),
      'true',
    );
    assert.match(view.container.textContent, /Pending conflicts/);
    assert.deepEqual(
      [...view.container.querySelectorAll('h2, h3')].map(
        (heading) => heading.textContent,
      ),
      ['All conflicts'],
    );
    assert.ok(view.container.querySelector('[aria-haspopup="listbox"]'));
    await view.render(
      h(WikiDashboard, {
        kind: 'file',
        data: { conflicts: [] },
      }),
    );
    assert.match(view.container.textContent, /No matching conflicts/);
    assert.equal(view.container.querySelector('dd').textContent, '0');
    await view.render(h(WikiDashboard, { kind: 'directory', loading: true }));
    assert.match(view.container.textContent, /Conflicting files/);
    assert.equal(
      view.container.querySelector('[aria-haspopup="listbox"]'),
      null,
    );
    await view.render(
      h(ExperienceDashboard, { uri: 'experience-view', kind: 'file' }),
    );
    assert.match(view.container.textContent, /No distribution data/);
    assert.doesNotMatch(view.container.textContent, /Provider/);
    assert.equal(calls, 0);
  } finally {
    if (view) await view.unmount();
    globalThis.fetch = original;
  }
});

test('dashboard labels inherit undefined defaults and preserve explicit empty strings', async () => {
  const view = await mount(
    h(ExperienceDashboard, {
      uri: 'id',
      kind: 'file',
      activeKey: 'source',
      data: { sources: [{ uri: 'source', name: 'source' }] },
      labels: { sourceCount: undefined, latest: '' },
    }),
  );
  try {
    assert.match(view.container.textContent, /Generated from 1 trajectories/);
    assert.equal(
      view.container.querySelector('summary strong').textContent,
      '',
    );
    await view.render(
      h(WikiDashboard, {
        kind: 'file',
        data: { conflicts: [] },
        labels: { title: undefined, severity: undefined, conflicts: '' },
      }),
    );
    assert.equal(
      view.container
        .querySelector('.ov-wiki-dashboard[role="region"]')
        .getAttribute('aria-label'),
      'Wiki dashboard',
    );
    assert.equal(view.container.querySelector('h2').textContent, '');
    assert.match(
      view.container
        .querySelector('[aria-haspopup="listbox"]')
        .getAttribute('aria-label'),
      /Severity/,
    );
    await act(() => getI18n().changeLanguage('zh'));
    await view.render(
      h(WikiDashboard, {
        kind: 'directory',
        locale: 'zh-CN',
        labels: { title: '' },
      }),
    );
    assert.equal(
      view.container
        .querySelector('.ov-wiki-dashboard')
        .getAttribute('aria-label'),
      'Wiki 看板',
    );
  } finally {
    await view.unmount();
  }
});
