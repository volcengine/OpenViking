import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount } from './helpers/module-dom.mjs';
import { ExperienceDashboard } from '@openviking/react/modules/experience-dashboard';

test('a metric header hint opens on focus instead of waiting for a native title', async () => {
  const view = await mount(
    h(ExperienceDashboard, {
      uri: 'hint-list',
      kind: 'directory',
      data: { items: [{ uri: 'a.md', name: 'a.md' }] },
    }),
  );
  try {
    // 说明触发器是按钮：键盘可达，读屏器按控件朗读；原生 title 两者都做不到。
    //
    // The hint trigger is a button: reachable by keyboard and announced as a control,
    // neither of which a native title offers.
    const hints = [
      ...view.container.querySelectorAll(
        '.ov-experience-dashboard__hint-label',
      ),
    ];
    assert.deepEqual(
      hints.map((hint) => hint.tagName),
      ['BUTTON', 'BUTTON'],
    );
    assert.deepEqual(
      hints.map((hint) => hint.textContent),
      ['Context injections', 'Experience recalls'],
    );
    assert.equal(
      view.container.querySelector('[role="columnheader"][title]'),
      null,
    );
    // 悬停提示有 300 毫秒延迟，聚焦后等它出现。
    //
    // The hint waits 300 ms before showing; wait for it after focusing.
    await act(async () => {
      hints[0].focus();
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    const surface = [...document.querySelectorAll('[role="tooltip"]')].find(
      (node) => node.textContent?.startsWith('Number of times'),
    );
    assert.ok(surface, 'focusing the hint shows its explanation');
  } finally {
    await view.unmount();
  }
});

test('metric help names the visible label and never describes a rate as a count', async () => {
  const view = await mount(
    h(ExperienceDashboard, {
      kind: 'file',
      uri: 'sample',
      data: {
        effect: { injectionCount: 4, recallCount: 8, injectionRate: 0.5 },
      },
    }),
  );
  try {
    const labels = view.container.querySelectorAll('dt');
    assert.equal(labels.length, 3);
    for (const label of [labels[0], labels[1]]) {
      const button = label.querySelector('button');
      assert.ok(
        button.getAttribute('aria-label').startsWith(button.textContent),
      );
    }
    assert.ok(!labels[2].querySelector('button'));
  } finally {
    await view.unmount();
  }
});
