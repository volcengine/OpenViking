import { afterEach } from 'node:test';
import { getI18n, initI18n } from '@openviking/react/i18n';
import { confirmationI18n } from './viking-bot-confirmation-fixture.mjs';
import {
  VikingBotConfirmation,
  act,
  assert,
  click,
  h,
  mount,
  notificationContent,
  rows,
  settle,
  submit,
  test,
} from './viking-bot-confirmation-fixture.mjs';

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
    await act(async () => {
      await getI18n().changeLanguage('zh');
      await confirmationI18n.getI18n().changeLanguage('zh');
    });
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
    await act(async () => {
      await getI18n().changeLanguage('zh');
      await confirmationI18n.getI18n().changeLanguage('zh');
    });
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

afterEach(async () => {
  await initI18n('en');
  await confirmationI18n.initI18n('en');
});
