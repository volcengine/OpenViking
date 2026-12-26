import { afterEach } from 'node:test';
import { act } from 'react';
import { getI18n, initI18n } from '@openviking/react/i18n';
import { confirmationI18n } from './viking-bot-confirmation-fixture.mjs';
import {
  VikingBotConfirmation,
  assert,
  click,
  h,
  mount,
  rows,
  submit,
  test,
} from './viking-bot-confirmation-fixture.mjs';

test('confirmation preserves every row and reports editing without submitting', async () => {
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
    await act(async () => {
      await getI18n().changeLanguage('zh');
      await confirmationI18n.getI18n().changeLanguage('zh');
    });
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

test('confirmation cancellation uses the host callback and respects disabled states', async () => {
  let cancelled = 0;
  let confirmed = 0;
  const render = (extra = {}) =>
    h(VikingBotConfirmation, {
      rows,
      onCancel: () => cancelled++,
      onConfirm: () => confirmed++,
      ...extra,
    });
  const view = await mount(render());
  try {
    const close = () =>
      view.container.querySelector('.ov-viking-bot__interaction-close');
    assert.ok(close());
    await click(close());
    assert.equal(cancelled, 1);
    assert.equal(confirmed, 0);
    for (const blocked of [{ disabled: true }, { submitting: true }]) {
      await view.render(render(blocked));
      assert.equal(close().disabled, true);
      await click(close());
      assert.equal(cancelled, 1);
    }
    await view.render(render({ onCancel: undefined }));
    assert.equal(close(), null);
  } finally {
    await view.unmount();
  }
});

afterEach(async () => {
  await initI18n('en');
  await confirmationI18n.initI18n('en');
});
