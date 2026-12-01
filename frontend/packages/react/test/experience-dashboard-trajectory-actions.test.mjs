import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { ExperienceDashboard } from '@openviking/react/components/experience-dashboard';
import { mount } from './helpers/module-dom.mjs';

const trajectory = {
  uri: 'viking://user/a/memories/trajectories/t.md',
  name: 'Release verification',
};

const render = (onOpenUri) =>
  h(ExperienceDashboard, {
    uri: 'file',
    kind: 'file',
    data: { trajectories: [trajectory], trajectoryTotal: 1 },
    onOpenUri,
  });

test('a trajectory title is text and the open button owns the action', async () => {
  const opened = [];
  const view = await mount(render((uri) => opened.push(uri)));
  try {
    // 控制台把打开动作放在行尾的图标按钮上，标题只是文字。两处都调 onOpenUri
    // 会让同一行出现两个指向同一目标的入口。
    //
    // The console puts the open action on the icon button at the end of the row; the
    // title is text. Two triggers for one destination would offer the same trip twice.
    const title = view.container.querySelector(
      '.ov-experience-dashboard__trajectory-name',
    );
    assert.equal(title.tagName, 'STRONG');
    assert.equal(title.textContent, 'Release verification');
    assert.equal(
      title.closest('button'),
      null,
      'the title is not inside a button',
    );
    const open = view.container.querySelector(
      '.ov-experience-dashboard__icon-button[aria-label="Open"]',
    );
    assert.ok(open, 'the open button stays');
    await act(async () => open.click());
    assert.deepEqual(opened, [trajectory.uri]);
  } finally {
    await view.unmount();
  }
});

test('trajectory URI copies through an in-place text-only Popover', async () => {
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const writes = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (value) => writes.push(value) },
  });
  const view = await mount(render(undefined));
  try {
    const copy = view.container.querySelector(
      'button[aria-label="Copy trajectory URI"]',
    );
    const idleIcon = copy.querySelector('svg').outerHTML;
    await act(async () => copy.click());
    assert.deepEqual(writes, [trajectory.uri]);
    const popover = document.querySelector('.ov-path-copy-feedback');
    assert.equal(popover.textContent, 'Trajectory URI copied');
    assert.equal(popover.querySelector('svg'), null);
    assert.notEqual(copy.querySelector('svg').outerHTML, idleIcon);
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else delete navigator.clipboard;
    await view.unmount();
  }
});

test('the open button is disabled without a host callback', async () => {
  const view = await mount(render(undefined));
  try {
    const open = view.container.querySelector(
      '.ov-experience-dashboard__icon-button[aria-label="Open"]',
    );
    assert.equal(open.disabled, true);
  } finally {
    await view.unmount();
  }
});

test('a failed section retries through a secondary button', async () => {
  let retried = 0;
  const view = await mount(
    h(ExperienceDashboard, {
      uri: 'failed',
      kind: 'file',
      data: {},
      states: {
        outcomes: {
          error: new Error('Unavailable'),
          onRetry: () => retried++,
        },
      },
    }),
  );
  try {
    // 次要按钮：文字形态在成片留白里看不出是可点的控件。
    //
    // A secondary button: a text-only form reads as plain copy in that much whitespace.
    const button = [...view.container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Retry',
    );
    assert.ok(button);
    assert.match(button.className, /ov-button--secondary/);
    assert.match(button.className, /ov-button--small/);
    await act(async () => button.click());
    assert.equal(retried, 1);
  } finally {
    await view.unmount();
  }
});

test('host copy labels reach the trajectory URI action before SDK defaults', async () => {
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const writes = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (value) => writes.push(value) },
  });
  const view = await mount(
    h(ExperienceDashboard, {
      uri: 'file',
      kind: 'file',
      data: { trajectories: [trajectory], trajectoryTotal: 1 },
      labels: { copy: 'Custom copy', copied: 'Custom copied' },
    }),
  );
  try {
    // A host that only overrides `copy`/`copied` must still get its own text on
    // the URI button; the SDK wording is the last resort, not the first.
    const copy = view.container.querySelector(
      'button[aria-label="Custom copy"]',
    );
    assert.ok(copy, 'the URI action shows the host generic copy label');
    await act(async () => copy.click());
    assert.deepEqual(writes, [trajectory.uri]);
    assert.equal(
      document.querySelector('.ov-path-copy-feedback')?.textContent,
      'Custom copied',
    );
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else delete navigator.clipboard;
    await view.unmount();
  }
});
