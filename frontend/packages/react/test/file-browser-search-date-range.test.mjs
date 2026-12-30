import { mount, ok } from './helpers/module-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';

test('search dates cannot be reversed using the calendar or keyboard', async () => {
  const view = await mount(
    h(
      OpenVikingProvider,
      { baseUrl: 'https://ov.test', fetch: async () => ok([]) },
      h(FileBrowser, { locale: 'en-US' }),
    ),
  );
  const click = (element) => act(async () => element.click());
  const field = (name) => document.querySelector(`input[aria-label="${name}"]`);
  const closePopups = async () => {
    await act(async () =>
      document.body.dispatchEvent(
        new window.MouseEvent('mousedown', { bubbles: true }),
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 250)));
  };
  const dayCell = (number) => {
    const active = [...document.querySelectorAll('.arco-picker-container')].at(
      -1,
    );
    return Array.from(
      active?.querySelectorAll('.arco-picker-cell-in-view') ?? [],
    ).find((cell) => cell.textContent?.trim() === String(number));
  };
  const now = new Date();
  const date = (day) =>
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${day}`;
  const enterDate = async (input, value) => {
    await click(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      ).set.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Enter',
          keyCode: 13,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  };

  try {
    await click(
      view.container.querySelector('.ov-file-browser__search-trigger'),
    );
    await click(document.querySelector('[aria-label="Advanced filters"]'));
    await click(document.querySelector('input[type="radio"]'));
    const start = field('Start date');
    const end = field('End date');
    await enterDate(start, date(15));
    assert.equal(start.value, date(15));
    await closePopups();

    await click(end);
    assert.ok(dayCell(14).classList.contains('arco-picker-cell-disabled'));
    assert.equal(
      dayCell(15).classList.contains('arco-picker-cell-disabled'),
      false,
    );
    await click(dayCell(14).querySelector('.arco-picker-date'));
    assert.equal(end.value, '');
    await click(dayCell(15).querySelector('.arco-picker-date'));
    assert.equal(end.value, date(15));
    await closePopups();

    await click(start);
    assert.ok(dayCell(16).classList.contains('arco-picker-cell-disabled'));

    const endClear = end
      .closest('.arco-picker')
      .querySelector('.arco-picker-clear-icon');
    await click(endClear);
    assert.equal(end.value, '');
    await enterDate(start, date(16));
    assert.equal(start.value, date(16));
  } finally {
    await view.unmount();
  }
});
