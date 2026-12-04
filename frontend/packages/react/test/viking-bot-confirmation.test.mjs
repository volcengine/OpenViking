import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount, settle } from './helpers/module-dom.mjs';
import { VikingBotConfirmation } from '@openviking/react/components/viking-bot/interaction';
import { VikingBotConfirmation as BundledConfirmation } from '@openviking/react/components/viking-bot';
import { notificationContent } from './helpers/feedback-dom.mjs';

const click = (node) => act(async () => node.click());
const submit = (view) =>
  act(async () => {
    view.container
      .querySelector('form')
      .dispatchEvent(
        new window.Event('submit', { bubbles: true, cancelable: true }),
      );
  });
const rows = [
  {
    label: 'Source',
    value:
      'viking://resources/research/meeting-notes\nviking://resources/research/references',
  },
  { label: 'Skill', value: 'viking://skills/llm-wiki' },
  { label: 'Output', value: 'viking://resources/research-wiki' },
  { label: 'Update', value: 'Daily 10:30 (Asia/Shanghai)' },
  { label: 'Additional instructions', value: 'Keep source citations' },
];

test('public confirmation preserves every row and reports editing without submitting', async () => {
  assert.equal(VikingBotConfirmation, BundledConfirmation);
  let edits = 0;
  let confirmations = 0;
  const render = (extra = {}) =>
    h(VikingBotConfirmation, {
      rows,
      onEdit: () => edits++,
      onConfirm: () => confirmations++,
      ...extra,
    });
  const view = await mount(render());
  try {
    assert.equal(view.container.querySelectorAll('dt').length, rows.length);
    const values = [...view.container.querySelectorAll('dd')];
    rows.forEach((row, index) => {
      const paths = values[index].querySelectorAll('.ov-middle-ellipsis-path');
      const rendered = paths.length
        ? [...paths].map((path) => path.textContent).join('\n')
        : values[index].textContent;
      assert.equal(rendered, row.value);
    });
    await click(view.container.querySelector('button[type=button]'));
    assert.equal(edits, 1);
    assert.equal(confirmations, 0);
    await view.render(
      render({ locale: 'zh-CN', labels: { edit: '检查配置' } }),
    );
    assert.match(view.container.textContent, /检查配置/);
    assert.match(view.container.textContent, /确认并提交/);
    await submit(view);
    assert.equal(confirmations, 1);
  } finally {
    await view.unmount();
  }
});

test('collapsed confirmation values show a hover tooltip and hover state only while truncated', async () => {
  const originalGetBoundingClientRect =
    HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function () {
    const rect = (width, height) => ({
      x: 0,
      y: 0,
      width,
      height,
      top: 0,
      right: width,
      bottom: height,
      left: 0,
      toJSON: () => ({}),
    });
    if (this.matches('[data-measure]')) {
      const width = (this.dataset.text ?? '').length * 8;
      return rect(width, 20);
    }
    if (this.matches('.ov-middle-ellipsis-path')) {
      return rect(120, 20);
    }
    return rect(240, 40);
  };

  const cases = [
    {
      label: 'Source',
      value: 'viking://resources/aaaaaaaa/bbbbbbbbbbbbbbbb/report%20final.md',
      shown: ['viking://resources/…/report final.md'],
      availableWidth: 300,
      collapsed: true,
    },
    {
      label: 'Skill',
      value: 'viking://skills/aaaaaaaa/bbbbbbbbbbbbbbbb/cccccccccccccccc',
      shown: ['viking://skills/…/cccccccccccccccc'],
      availableWidth: 280,
      collapsed: true,
    },
    {
      label: 'Output',
      value: 'viking://resources/aaaaaaaa/bbbbbbbbbbbbbbbb/cccccccccccccccc/',
      shown: ['viking://resources/…/cccccccccccccccc/'],
      availableWidth: 310,
      collapsed: true,
    },
    {
      label: 'Output with room to keep all but the penultimate level',
      value: 'viking://resources/alpha/bravo/charlie/final.md',
      shown: ['viking://resources/alpha/bravo/…/final.md'],
      availableWidth: 340,
      collapsed: true,
    },
    {
      label: 'Output with room to keep only the earlier middle level',
      value: 'viking://resources/alpha/bravo/charlie/final.md',
      shown: ['viking://resources/alpha/…/final.md'],
      availableWidth: 290,
      collapsed: true,
    },
    {
      label: 'Output with a root and one directory',
      value: 'viking://resources/embedding小模型调研_wiki',
      shown: ['viking://…/embedding小模型调研_wiki'],
      availableWidth: 260,
      collapsed: true,
    },
    {
      label: 'Output with a root that also needs to collapse',
      value: 'viking://resources/aaaaaaaa/bbbbbbbbbbbbbbbb/cccccccccccccccc/',
      shown: ['viking://…/cccccccccccccccc/'],
      availableWidth: 240,
      collapsed: true,
    },
    {
      label: 'Short source',
      value: 'viking://resources/short',
      shown: ['viking://resources/short'],
      availableWidth: 500,
      collapsed: false,
    },
    {
      label: 'Output with one directory and no middle segment',
      value: 'viking://embedding小模型调研_wiki',
      shown: ['viking://embedding小模型调研_wiki'],
      availableWidth: 80,
      collapsed: false,
      cssEllipsis: true,
    },
    {
      label: 'Output with enough room for the full path',
      value: 'viking://resources/embedding小模型调研_wiki',
      shown: ['viking://resources/embedding小模型调研_wiki'],
      availableWidth: 320,
      collapsed: false,
    },
  ];

  try {
    for (const item of cases) {
      const view = await mount(
        h(VikingBotConfirmation, {
          rows: [{ label: item.label, value: item.value }],
          onConfirm: () => undefined,
        }),
      );
      try {
        const row = [
          ...view.container.querySelectorAll(
            '.ov-viking-bot__confirmation-values > div',
          ),
        ].find((node) => node.querySelector('dt')?.textContent === item.label);
        const value = row.querySelector('dd');
        Object.defineProperty(value, 'clientWidth', {
          configurable: true,
          get: () => item.availableWidth,
        });
        if (item.cssEllipsis) {
          const full = value.querySelector('.ov-middle-ellipsis-path__full');
          Object.defineProperties(full, {
            clientWidth: { value: item.availableWidth },
            scrollWidth: { value: item.value.length * 8 },
          });
        }
        await act(async () => {
          window.dispatchEvent(new window.Event('resize'));
        });

        const paths = [...value.querySelectorAll('.ov-middle-ellipsis-path')];
        assert.deepEqual(
          paths.map((path) => path.textContent),
          item.shown,
        );
        const [path] = paths;
        const truncated = item.collapsed || Boolean(item.cssEllipsis);
        assert.equal(path.hasAttribute('data-truncated'), truncated);
        assert.equal(path.tabIndex, truncated ? 0 : -1);
        assert.equal(
          Boolean(path.querySelector('.ov-middle-ellipsis-path__ellipsis')),
          item.collapsed,
        );
        assert.equal(
          Boolean(path.querySelector('.ov-middle-ellipsis-path__full')),
          !item.collapsed,
        );
        await act(async () => {
          path.dispatchEvent(
            new window.MouseEvent('mouseover', { bubbles: true }),
          );
          await new Promise((resolve) => setTimeout(resolve, 10));
        });

        const tooltip = document.querySelector('[role="tooltip"]');
        if (truncated) {
          assert.equal(tooltip?.textContent, item.value);
        } else {
          assert.equal(Boolean(tooltip), false);
        }
      } finally {
        await view.unmount();
      }
    }
  } finally {
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  }
});

test('async confirmation locks both actions, retains rows after failure and permits retry', async () => {
  let finish;
  let attempts = 0;
  let edits = 0;
  const view = await mount(
    h(VikingBotConfirmation, {
      rows,
      onEdit: () => edits++,
      onConfirm: () => {
        attempts++;
        return new Promise((resolve, reject) => {
          finish = (error) => (error ? reject(error) : resolve());
        });
      },
    }),
  );
  try {
    await submit(view);
    assert.equal(attempts, 1);
    assert.ok(
      [...view.container.querySelectorAll('button')].every(
        (button) => button.disabled,
      ),
    );
    await submit(view);
    await click(view.container.querySelector('button[type=button]'));
    assert.equal(attempts, 1);
    assert.equal(edits, 0);
    await act(async () => finish(new Error('Offline')));
    await settle();
    assert.match(notificationContent().textContent, /Offline/);
    assert.equal(view.container.querySelectorAll('dd').length, rows.length);
    await submit(view);
    assert.equal(attempts, 2);
    await act(async () => finish());
    assert.ok(
      [...view.container.querySelectorAll('button')].every(
        (button) => !button.disabled,
      ),
    );
    await click(view.container.querySelector('button[type=button]'));
    assert.equal(edits, 1);
  } finally {
    await view.unmount();
  }
});

test('confirmation updates the fallback after a rejection without a reason', async () => {
  const render = (extra = {}) =>
    h(VikingBotConfirmation, {
      rows,
      onConfirm: () => Promise.reject(),
      ...extra,
    });
  const view = await mount(render());
  try {
    await submit(view);
    await settle();
    assert.equal(
      notificationContent().textContent,
      'Submission failed. Please try again.',
    );
    await view.render(render({ locale: 'zh-CN' }));
    assert.equal(notificationContent().textContent, '提交失败，请重试');
    await view.render(render({ labels: { submitFailed: 'Try again later' } }));
    assert.equal(notificationContent().textContent, 'Try again later');
  } finally {
    await view.unmount();
  }
});

test('pending confirmation uses the current fallback and preserves supplied errors', async () => {
  let reject;
  let attempts = 0;
  const onConfirm = () => {
    attempts++;
    return new Promise((_, fail) => {
      reject = fail;
    });
  };
  const render = (locale) =>
    h(VikingBotConfirmation, { rows, onConfirm, locale });
  const view = await mount(render('en-US'));
  try {
    await submit(view);
    await view.render(render('zh-CN'));
    await submit(view);
    assert.equal(attempts, 1);
    await act(async () => reject());
    await settle();
    assert.equal(notificationContent().textContent, '提交失败，请重试');

    await submit(view);
    assert.equal(attempts, 2);
    await act(async () => reject(new Error('Offline')));
    await settle();
    await view.render(render('en-US'));
    assert.equal(notificationContent().textContent, 'Offline');
  } finally {
    await view.unmount();
  }
});
