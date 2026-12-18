import {
  act,
  assert,
  button,
  click,
  clipboard,
  mount,
  notificationError,
  test,
  tree,
} from './error-notification-copy-fixture.mjs';

test('a clipboard write completing after the notice closes produces no late feedback', async () => {
  let finish;
  clipboard(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = await mount(tree(new Error('Server reason')));
  await click(button('Export'));
  await click(button('Copy error details'));
  await view.unmount();
  await act(async () => finish());
  assert.equal(Boolean(document.querySelector('.ov-toast')), false);
  assert.equal(notificationError(), null);
});
