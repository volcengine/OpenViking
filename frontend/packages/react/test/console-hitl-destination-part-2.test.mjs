import {
  assert,
  card,
  click,
  customizeHitl,
  input,
  mountHitl,
  ok,
  recordingFetch,
  settle,
  submit,
  test,
} from './console-hitl-destination-fixture.mjs';

test('the custom destination opens the directory picker and can create and submit a subdirectory', async () => {
  const suggested = 'viking://resources/suggested';
  const destination = 'viking://resources/selected';
  const child = destination + '/new';
  let created;
  const fetch = recordingFetch(({ path, uri, init }) => {
    if (path === '/api/v1/fs/mkdir') {
      created = JSON.parse(init.body).uri;
      return ok({ uri: created });
    }
    if (path === '/api/v1/fs/ls') {
      return ok([
        { uri: uri === destination ? child : destination, isDir: true },
      ]);
    }
    return ok({ uri, isDir: true, access: 'manage' });
  });
  const view = await mountHitl(
    [card('compile_target', 'Target', { suggested_value: suggested })],
    { fetch, locale: 'en-US' },
  );
  try {
    await view.start();
    await customizeHitl(view);
    const trigger = view.container.querySelector(
      '.ov-viking-bot__compile-target button',
    );
    assert.equal(trigger.textContent, 'Custom save location');
    assert.equal(
      view.container.querySelector('input[type=radio]:checked').value,
      suggested,
    );
    await click(trigger);
    await settle();
    const picker = document.querySelector('.ov-context-picker');
    assert.ok(picker);
    assert.ok(
      ![...picker.querySelectorAll('button')].some(
        (button) => button.textContent === 'Enter a directory URI',
      ),
    );
    await click(
      picker.querySelector('[role="treeitem"][aria-label="selected"]'),
    );
    await settle();
    await click(
      [...picker.querySelectorAll('button')].find(({ textContent }) =>
        textContent.includes('New subdirectory'),
      ),
    );
    const create = document.querySelector('.ov-viking-bot__create-directory');
    await input(create.querySelector('input[name="directory-name"]'), 'new');
    await click(create.querySelector('button[type="submit"]'));
    await settle();
    assert.equal(created, child);
    const returned = document.querySelector('.ov-context-picker');
    assert.ok(
      returned
        .querySelector('.ov-context-picker__selection')
        .textContent.includes(child),
    );
    await click(
      returned.querySelector('.ov-context-picker__actions button:last-child'),
    );
    assert.equal(trigger.textContent, `Save to ${child}`);
    await submit(view);
    assert.equal(
      fetch.calls.findLast(({ path }) => path === '/api/v1/fs/stat').uri,
      child,
    );
    assert.equal(JSON.parse(view.requests[1].text).answers[0].value, child);
  } finally {
    await view.unmount();
  }
});
