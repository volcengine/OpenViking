import { initI18n } from '@openviking/react/i18n';
import { mount } from './helpers/module-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { ExperienceDashboard } from '@openviking/react/modules/experience-dashboard';

test('a bare percent in a trajectory URI is displayed safely without a loader', async () => {
  const view = await mount(
    h(ExperienceDashboard, {
      uri: 'file',
      kind: 'file',
      data: {
        trajectories: [
          {
            uri: 'viking://user/alice/memories/trajectories/discount-50%.md',
            name: '',
          },
        ],
        trajectoryTotal: 1,
      },
    }),
  );
  try {
    const loadMore = view.container.querySelector(
      '.ov-experience-dashboard__load-more-action',
    );
    assert.ok(!loadMore);

    // 文件名里的裸 % 会让 decodeURIComponent 抛错；回退后必须原样显示，而不是白屏。
    //
    // A bare % makes decodeURIComponent throw; the fallback must show the name as-is
    // rather than blanking the board.
    assert.equal(
      view.container.querySelector('.ov-experience-dashboard__trajectory-name')
        .textContent,
      'discount-50%.md',
    );
  } finally {
    await view.unmount();
  }
});

test('pagination names follow the interface language', async () => {
  await initI18n('zh');
  const view = await mount(
    h(ExperienceDashboard, {
      uri: 'paged-zh',
      kind: 'directory',

      data: {
        items: [{ uri: 'a.md', name: 'a.md' }],
        total: 200,
        page: 0,
        pageSize: 20,
      },
    }),
  );
  try {
    const labels = [...view.container.querySelectorAll('.ov-pagination__item')]
      .map((item) => item.getAttribute('aria-label'))
      .filter(Boolean);
    // 中文界面下页码与跳页的读屏名称都应是中文。
    //
    // Under zh-CN both the page and jump names must be Chinese.
    assert.ok(labels.includes('第 1 页'), labels.join(' | '));
    assert.ok(
      labels.some((label) => label.includes('跳转')),
      labels.join(' | '),
    );
    assert.ok(
      !labels.some((label) => /Page|Jump/.test(label)),
      labels.join(' | '),
    );
  } finally {
    await view.unmount();
  }
});

test('directory numbering follows the zero-based page, including a short last page', async () => {
  const renders = [];
  const list = ({ context, children }) => {
    renders.push(context.startIndex);
    return children;
  };
  const render = (page, pageSize) =>
    h(ExperienceDashboard, {
      uri: 'viking://resources/guides',
      kind: 'directory',
      data: {
        page,
        pageSize: pageSize ?? 20,
        items: [{ uri: 'guide.md', name: 'guide.md' }],
        total: 41,
      },
      slots: { sections: { list } },
    });
  const view = await mount(render(2));
  try {
    const rowNumber = () =>
      view.container.querySelector('[role="cell"]').textContent.trim();
    assert.equal(rowNumber(), '#41');
    assert.equal(renders.at(-1), 40);
    await view.render(render(1, 5));
    assert.equal(rowNumber(), '#6');
    assert.equal(renders.at(-1), 5);
    await view.render(render(0, 5));
    assert.equal(rowNumber(), '#1');
  } finally {
    await view.unmount();
  }
});

test('static test materials are enabled by presence and need no invented title', async () => {
  const view = await mount(
    h(ExperienceDashboard, {
      uri: 'test',
      kind: 'file',
      data: { testMaterials: [{ id: 'sample', content: 'Sample body' }] },
    }),
  );
  try {
    await act(async () =>
      view.container.querySelectorAll('[role=tab]')[2].click(),
    );
    assert.match(
      view.container.querySelector('article').textContent,
      /Sample body/,
    );
    await view.render(
      h(ExperienceDashboard, { uri: 'test', kind: 'file', data: {} }),
    );
    assert.equal(view.container.querySelectorAll('[role=tab]').length, 2);
    assert.equal(
      view.container
        .querySelectorAll('[role=tab]')[0]
        .getAttribute('aria-selected'),
      'true',
    );
  } finally {
    await view.unmount();
  }
});
