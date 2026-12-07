import { afterEach } from 'node:test';
import { getI18n, initI18n } from '@openviking/react/i18n';
import {
  OvClientError,
  act,
  assert,
  button,
  click,
  clipboard,
  h,
  join,
  mount,
  notificationError,
  pathToFileURL,
  test,
  tree,
} from './error-notification-copy-fixture.mjs';

test('copy includes the full message and existing diagnostics, without response objects or markup', async () => {
  const message = `Backend <reason>\n${'Unabridged error detail. '.repeat(200)}`;
  const copied = [];
  clipboard(async (value) => copied.push(value));
  const view = await mount(
    tree(
      new OvClientError({
        code: 'SERVER_ERROR',
        message,
        statusCode: 503,
        requestId: 'request-42',
        responseBody: { arbitraryResponse: true },
      }),
    ),
  );
  try {
    await click(button('Export'));
    const copy = button('Copy error details');
    assert.ok(copy.closest('.arco-notification-btn-wrapper'));
    await click(copy);
    assert.deepEqual(copied, [
      `Export · Operation failed\n${message}\nError code: SERVER_ERROR\nHTTP status: 503\nRequest ID: request-42`,
    ]);
    assert.equal(
      notificationError().querySelector('[role="status"]').textContent,
      'Copied',
    );
    assert.equal(button('Copy error details').disabled, false);
    await click(button('Copy error details'));
    assert.equal(
      notificationError().querySelector('[role="status"]').textContent,
      'Copied\u00a0',
    );
    await click(button('Copy error details'));
    assert.equal(
      notificationError().querySelector('[role="status"]').textContent,
      'Copied',
    );
    assert.equal(copied.length, 3);
    assert.equal(copied[2], copied[0]);
    assert.doesNotMatch(
      view.container.querySelector('.ov-file-preview').textContent,
      /Backend|SERVER_ERROR/,
    );
    assert.doesNotMatch(notificationError().textContent, /SERVER_ERROR/);
  } finally {
    await view.unmount();
  }
});

test('denied clipboard access reports an in-place failure and permits another copy', async () => {
  let fail = true;
  let copied;
  clipboard(async (value) => {
    if (fail) throw new Error('Denied');
    copied = value;
  });
  const view = await mount(tree(new Error('Server reason')));
  try {
    await click(button('Export'));
    await click(button('Copy error details'));
    assert.match(
      notificationError().querySelector('[role="status"]').textContent,
      /Could not copy/,
    );
    assert.match(notificationError().textContent, /Server reason/);
    assert.equal(button('Copy error details').disabled, false);
    fail = false;
    await click(button('Copy error details'));
    assert.equal(copied, 'Export · Operation failed\nServer reason');
    assert.equal(
      notificationError().querySelector('[role="status"]').textContent,
      'Copied',
    );
    assert.doesNotMatch(copied, /Could not copy|Copy error details/);
  } finally {
    await view.unmount();
  }
});

test('copy error details ignores a second click while a clipboard write is pending', async () => {
  let complete;
  let count = 0;
  clipboard(() => {
    count += 1;
    return new Promise((resolve) => {
      complete = resolve;
    });
  });
  const view = await mount(tree(new Error('Server reason')));
  try {
    await click(button('Export'));
    await click(button('Copy error details'));
    await click(button('Copy error details'));
    assert.equal(count, 1);
    await act(async () => complete());
    assert.equal(
      notificationError().querySelector('[role="status"]').textContent,
      'Copied',
    );
  } finally {
    await view.unmount();
  }
});

test('replacing the error lets the same button copy new details while an old write is pending', async () => {
  const { ErrorNotification } = await import(
    pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'error-feedback.js'))
  );
  const notice = (message) =>
    h(ErrorNotification, {
      title: 'Operation failed',
      identity: 'same-request',
      error: new Error(message),
      children: message,
    });
  const writes = [];
  clipboard(
    (value) =>
      new Promise((resolve, reject) => writes.push({ value, resolve, reject })),
  );
  const view = await mount(notice('First reason'));
  const status = () =>
    notificationError().querySelector('[role="status"]').textContent;
  try {
    const copy = button('Copy error details');
    await click(copy);
    await view.render(notice('Second reason'));
    assert.equal(status(), 'Copy error details');
    assert.equal(button('Copy error details'), copy);
    await click(copy);
    assert.deepEqual(
      writes.map(({ value }) => value),
      ['Operation failed\nFirst reason', 'Operation failed\nSecond reason'],
    );
    await act(async () => writes[1].resolve());
    assert.equal(status(), 'Copied');
    await act(async () => writes[0].reject(new Error('Denied')));
    assert.equal(status(), 'Copied');
  } finally {
    await view.unmount();
  }
});

test('copy labels follow locale and each notification copies only its own failure', async () => {
  const copied = [];
  clipboard(async (value) => copied.push(value));
  const first = new OvClientError({
    code: 'INVALID_ARGUMENT',
    message: 'First reason',
    requestId: 'first-request',
  });
  const view = await mount(tree(first));
  let other;
  try {
    await click(button('Export'));
    await act(() => getI18n().changeLanguage('zh'));
    await view.render(tree(first, 'zh-CN'));
    await click(button('复制错误信息'));
    assert.equal(
      copied[0],
      'Export · Operation failed\nFirst reason\n错误码: INVALID_ARGUMENT\nRequest ID: first-request',
    );
    await act(() => getI18n().changeLanguage('en'));
    other = await mount(tree(new Error('Second reason')));
    const exports = [...document.querySelectorAll('button')].filter(
      (node) => node.getAttribute('aria-label') === 'Export',
    );
    await click(exports[1]);
    const second = [
      ...document.querySelectorAll('.arco-notification-error'),
    ].find((node) => node.textContent.includes('Second reason'));
    await click(
      second?.querySelector('button[aria-label="Copy error details"]') ??
        [...(second?.querySelectorAll('button') ?? [])].find(
          (node) => node.textContent === 'Copy error details',
        ),
    );
    assert.equal(copied[1], 'Export · Operation failed\nSecond reason');
    assert.doesNotMatch(copied[1], /First reason|first-request/);
  } finally {
    await other?.unmount();
    await view.unmount();
  }
});

afterEach(() => initI18n('en'));
