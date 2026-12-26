import { mount } from './helpers/module-dom.mjs';
import { initI18n } from '@openviking/react/i18n';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { VikingBotInteraction } from '@openviking/react/components/viking-bot/interaction';

const click = (node) => act(async () => node.click());
const key = (node, value) =>
  act(async () =>
    node.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: value,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
const submit = (view) =>
  act(async () =>
    view.container
      .querySelector('form')
      .dispatchEvent(
        new window.Event('submit', { bubbles: true, cancelable: true }),
      ),
  );
const input = async (node, value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    ).set.call(node, value);
    node.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
const request = {
  kind: 'schedule',
  defaultValue: { mode: 'daily', time: '10:30' },
};
const radio = (view, value) =>
  view.container.querySelector(`input[type=radio][value=${value}]`);
const weekday = (view) => view.container.querySelector('[role=combobox]');
const time = (view) =>
  view.container.querySelector('[data-field="schedule-time"] input');
const timePopup = () => document.querySelector('.arco-timepicker');
const select = async (view, label) => {
  await click(weekday(view));
  await click(
    [...document.querySelectorAll('.arco-select-option')].find(
      (node) => node.textContent === label,
    ),
  );
};

test('frequency changes preserve the weekday and time; disabled fields close their overlays', async () => {
  const answers = [];
  const render = (props = {}) =>
    h(VikingBotInteraction, {
      request,
      onSubmit: (value) => answers.push(value),
      ...props,
    });
  const view = await mount(render());
  try {
    await click(radio(view, 'weekly'));
    await select(view, 'Friday');
    assert.equal(time(view).value, '10:30');
    await click(radio(view, 'none'));
    assert.equal(time(view), null);
    await click(radio(view, 'daily'));
    await click(radio(view, 'weekly'));
    assert.equal(time(view).value, '10:30');
    assert.equal(weekday(view).textContent, 'Friday');
    await click(weekday(view));
    assert.ok(document.querySelector('.arco-select-option'));
    await view.render(render({ disabled: true }));
    assert.equal(document.querySelector('.arco-select-option'), null);
    assert.ok(
      [...view.container.querySelectorAll('input,button')].every(
        (node) => node.disabled,
      ),
    );
    await click(radio(view, 'none'));
    assert.equal(weekday(view).textContent, 'Friday');
    await view.render(render());
    await click(time(view));
    assert.ok(timePopup());
    await view.render(render({ submitting: true }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 250)));
    assert.equal(timePopup(), null);
    await view.render(render());
    assert.equal(timePopup(), null);
    await submit(view);
    assert.deepEqual(answers.at(-1), {
      kind: 'schedule',
      value: { mode: 'weekly', time: '10:30', weekday: 5 },
    });
  } finally {
    await view.unmount();
  }
});

test('time selection, no-schedule answers and cancellation use the public contract', async () => {
  await initI18n('zh');
  const answers = [];
  const view = await mount(
    h(VikingBotInteraction, {
      request,
      locale: 'zh-CN',
      onSubmit: (value) => answers.push(value),
      onCancel() {},
    }),
  );
  try {
    await input(time(view), '16:45');
    assert.equal(time(view).value, '16:45');
    await click(time(view));
    const hour17 = [
      ...document
        .querySelectorAll('.arco-timepicker-list')[0]
        .querySelectorAll('.arco-timepicker-cell'),
    ].find((node) => node.textContent?.trim() === '17');
    await click(hour17);
    assert.equal(time(view).value, '17:45');
    await submit(view);
    assert.deepEqual(answers.at(-1), {
      kind: 'schedule',
      value: { mode: 'daily', time: '17:45' },
    });
    await click(
      [...view.container.querySelectorAll('button')].find(
        (node) => node.getAttribute('aria-label') === '取消',
      ),
    );
    assert.equal(time(view).value, '10:30');
    await click(radio(view, 'none'));
    await submit(view);
    assert.deepEqual(answers.at(-1), {
      kind: 'schedule',
      value: { mode: 'none' },
    });
  } finally {
    await view.unmount();
  }
});
